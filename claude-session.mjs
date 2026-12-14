import {spawn,execFile} from 'node:child_process';
import {realpathSync} from 'node:fs';
import {promisify} from 'node:util';
import {safeClaudeEnv} from './agents.mjs';

const exec=promisify(execFile);
const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const canonical=path=>{try{return realpathSync(path);}catch{return null;}};
const sdk=()=>import('@anthropic-ai/claude-agent-sdk');
const cwdOf=(row,cwd)=>typeof row?.cwd==='string'&&canonical(row.cwd)===cwd&&!row.archived;
const native=async(command,cwd,signal,env)=>{
  let status;
  try{status=JSON.parse((await exec(command,['auth','status','--json'],{cwd,signal,env,timeout:8000})).stdout);}
  catch{throw Error('Could not verify native Claude sign-in. No prompt was sent.');}
  if(!status.loggedIn||status.authMethod!=='claude.ai'||!['max','pro','ultra'].includes(status.subscriptionType)){
    throw Error('Claude resume needs a supported native subscription sign-in. No API fallback was attempted.');
  }
};

export function claudeAdapter({enabled=false,command='claude',listSessions,getSessionInfo,timeout=120_000}={}){
  async function guard(cwd){
    if(!enabled)throw Error('Claude resume is disabled until paid usage credits are verified off.');
    if(canonical(cwd)!==cwd)throw Error('The original checkout moved or is not accessible.');
    if(listSessions&&getSessionInfo)return {listSessions,getSessionInfo};
    try{return await sdk();}catch{throw Error('Claude’s local session reader is not installed.');}
  }
  return {
    enabled,requiresRelease:true,description:'No-tool consultation',
    async list(cwd){
      const reader=await guard(cwd);
      const rows=await reader.listSessions({dir:cwd,limit:100,includeWorktrees:false,includeProgrammatic:true});
      return rows.filter(row=>UUID.test(row?.sessionId??'')&&cwdOf(row,cwd))
        .map(row=>({id:row.sessionId,cwd,title:String(row.customTitle||row.summary||'Untitled Claude conversation').slice(0,160),status:'idle'}));
    },
    async send({id,cwd},text,signal,onText){
      if(!UUID.test(id??''))throw Error('Select an exact saved Claude session.');
      const reader=await guard(cwd);
      const env=safeClaudeEnv(process.env);
      await native(command,cwd,signal,env);
      if(!cwdOf(await reader.getSessionInfo(id,{dir:cwd}),cwd)){
        throw Error('The selected Claude conversation is no longer in this exact checkout. No prompt was sent.');
      }
      signal?.throwIfAborted();
      const args=['-p','--resume',id,'--tools','','--strict-mcp-config','--mcp-config','{"mcpServers":{}}',
        '--setting-sources','','--disable-slash-commands','--max-turns','1','--output-format','stream-json','--verbose'];
      return new Promise((resolve,reject)=>{
        const child=spawn(command,args,{cwd,env,signal,stdio:['pipe','pipe','pipe']});
        let buffer='', result,reply='', ended=false;
        function fail(reason){
          if(ended)return;
          ended=true;clearTimeout(timer);child.kill();reject(Error(reason));
        }
        const timer=setTimeout(()=>fail('Claude did not finish in time. Nothing was retried.'),timeout);
        child.stderr.resume();
        child.stdin.on('error',()=>{});
        child.on('error',()=>fail('Claude connection stopped; no fallback was attempted.'));
        function processLine(line){
          if(!line.trim())return;
          let row;
          try{row=JSON.parse(line);}catch{fail('Claude returned invalid session data.');return;}
          if(row.session_id!==undefined&&row.session_id!==id){fail('Claude returned a different session ID.');return;}
          if(row.type==='assistant'){
            const content=row.message?.content??[];
            if(content.some(x=>x?.type==='tool_use')){fail('Claude requested a tool in a no-tool session.');return;}
            reply=(reply+content.filter(x=>x?.type==='text').map(x=>x.text).join('')).slice(0,16000);
            if(reply)onText(reply);
          }
          if(row.type==='result')result=row;
        }
        child.stdout.setEncoding('utf8').on('data',chunk=>{
          if(ended)return;
          buffer+=chunk;
          const lines=buffer.split('\n'); buffer=lines.pop();
          if(buffer.length>2**21){fail('Claude returned an oversized session message.');return;}
          for(const line of lines){if(ended)break;if(line.length>2**21){fail('Claude returned an oversized session message.');return;}processLine(line);}
        });
        child.on('close',code=>{
          if(ended)return;
          processLine(buffer);
          if(ended)return;
          if(code!==0||result?.subtype!=='success'||result.is_error||result.session_id!==id){
            fail('Claude did not complete the selected session. No fallback was attempted.');return;
          }
          ended=true;clearTimeout(timer);
          resolve({reply:String(result.result??reply).slice(0,16000),permissionsDenied:false});
        });
        child.stdin.end(text);
      });
    }
  };
}
