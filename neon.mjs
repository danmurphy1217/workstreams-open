import { execFile, spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { promisify } from 'node:util';
import { safeClaudeEnv } from './agents.mjs';

const execute=promisify(execFile);
const includedUsage=['--settings','{"useG1Credits":false,"notifications":true}'];
const nativeArgs=skipPermissions=>skipPermissions===true?
  [...includedUsage,'--dangerously-skip-permissions']:[...includedUsage];
const UUID=/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const exactPath=value=>{
  try{return realpathSync(value);}catch{return null;}
};
const deployed=(caps,name)=>Object.hasOwn(caps??{},name)&&Boolean(caps[name]);

export function parseOwnership(text) {
  const map=new Map();
  const lines=text.split('\n');
  if(!lines.some(line=>/^\s*ID\s+SIZE\s+MODIFIED\s+STATUS\s+TITLE\s*$/.test(line))) {
    if(/^\s*(Saved conversations:\s*0|No saved conversations)\b/i.test(text))return map;
    throw Error('Antigravity did not return a recognized session ownership list.');
  }
  for(const line of lines){
    const match=/^\s*([\da-f-]{36})\s+(?:\d+(?:\.\d+)?)\s*[KMGTPE]?i?B\s+\S+\s+\S+\s+(active|idle)(?:\s|$)/i.exec(line);
    if(match&&UUID.test(match[1])){
      const id=match[1].toLowerCase();
      if(map.has(id))throw Error('Antigravity reported duplicate conversation IDs.');
      map.set(id,match[2].toLowerCase());
    }
  }
  return map;
}

function rpc(command,cwd,signal){
  const child=spawn(command,['acp'],{
    cwd,env:safeClaudeEnv(process.env),stdio:['pipe','pipe','pipe'],shell:false
  });
  const pending=new Map();
  let seq=0,buffer='',finished=false,permissionRequests=0,listener=()=>{};
  const write=(data)=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',...data})+'\n');
  const rejectAll=err=>{
    if(finished)return; finished=true;
    for(const call of pending.values()){clearTimeout(call.timer);call.reject(err);}
    pending.clear();
    child.kill();
  };
  const abort=()=>rejectAll(Object.assign(Error('Antigravity turn interrupted.'),{name:'AbortError'}));
  if(signal?.aborted)abort();else signal?.addEventListener('abort',abort,{once:true});
  child.on('error',()=>rejectAll(Error('Could not start the installed Antigravity CLI.')));
  child.on('close',()=>rejectAll(Error('Antigravity closed before finishing this request.')));
  child.stdin.on('error',()=>rejectAll(Error('The Antigravity connection closed.')));
  child.stderr.resume(); // Never expose provider diagnostics or credentials in the UI.
  child.stdout.setEncoding('utf8').on('data',chunk=>{
    if(finished)return;
    buffer+=chunk;
    const lines=buffer.split('\n');buffer=lines.pop();
    if(buffer.length>2**20){rejectAll(Error('Antigravity returned an oversized event.'));return;}
    for(const line of lines){
      if(!line.trim())continue;
      if(line.length>2**20){rejectAll(Error('Antigravity returned an oversized event.'));return;}
      let x;try{x=JSON.parse(line);}catch{rejectAll(Error('Antigravity returned invalid ACP data.'));return;}
      if(x?.jsonrpc!=='2.0'){rejectAll(Error('Antigravity returned an unsupported ACP response.'));return;}
      if(typeof x.method==='string'){
        if(x.method==='session/request_permission'&&Object.hasOwn(x,'id')){
          permissionRequests++;
          write({id:x.id,result:{outcome:{outcome:'cancelled'}}});
        }else if(Object.hasOwn(x,'id')){
          write({id:x.id,error:{code:-32601,message:'Workstreams does not proxy tools or approvals in this preview.'}});
        }else if(x.method==='session/update') listener(x.params);
      }else if(pending.has(x.id)){
        const item=pending.get(x.id);pending.delete(x.id);clearTimeout(item.timer);
        if(x.error){
          const message=x.error.code===-32000?'Sign in to Antigravity using its own CLI first.':
            x.error.code===-32002?'Antigravity could not resume that saved conversation. No new conversation was started.':
            'Antigravity rejected '+item.method+'. No fallback was attempted.';
          item.reject(Error(message));
        }else if(!Object.hasOwn(x,'result'))item.reject(Error('Antigravity returned no ACP result.'));
        else item.resolve(x.result);
      }
    }
  });
  return {
    ask(method,params,ms=10000){
      if(finished)return Promise.reject(Error('Antigravity connection is closed.'));
      return new Promise((resolve,reject)=>{
        const id=++seq;
        const timer=setTimeout(()=>rejectAll(Error('Antigravity timed out during '+method+'. No automatic retry.')),ms);
        pending.set(id,{resolve,reject,timer,method});
        write({id,method,params});
      });
    },
    listen(fn){listener=fn;},
    denied:()=>permissionRequests,
    close(){signal?.removeEventListener('abort',abort);rejectAll(Error('Antigravity connection closed.'));}
  };
}

export function neonAdapter({enabled=false,command='agy'}={}) {
  const guard=()=>{if(!enabled)throw Error('Antigravity resume is disabled. Verify included usage and turn off paid credits before enabling it.');};
  async function ownership(cwd){
    try{
      const {stdout}=await execute(command,['conversations','list','--limit','0'],
        {cwd,env:safeClaudeEnv(process.env),timeout:7000,maxBuffer:512*1024,encoding:'utf8'});
      return parseOwnership(stdout);
    }catch(e){
      if(e.message==='Antigravity did not return a recognized session ownership list.')throw e;
      throw Error('Could not verify which Antigravity sessions are open. Nothing was resumed.');
    }
  }
  async function withDiscovery(cwd,signal,task){
    guard();
    const real=exactPath(cwd);
    if(!real||real!==cwd)throw Error('The selected folder moved or is no longer accessible.');
    const states=await ownership(cwd);
    signal?.throwIfAborted();
    const connection=rpc(command,cwd,signal);
    try{
      const init=await connection.ask('initialize',{protocolVersion:1,clientCapabilities:{},
        clientInfo:{name:'workstreams',version:'0.1.0'}});
      const caps=init?.agentCapabilities?.sessionCapabilities;
      if(init?.protocolVersion!==1||!deployed(caps,'list')||!deployed(caps,'resume')){
        throw Error('This Antigravity version does not advertise both session listing and resuming.');
      }
      const entries=[];
      let cursor;
      const cursors=new Set();
      for(let page=0;page<6;page++){
        const r=await connection.ask('session/list',{cwd,...(cursor?{cursor}:{})});
        if(!Array.isArray(r?.sessions))throw Error('Antigravity did not return a session list.');
        for(const item of r.sessions){
          if(!UUID.test(item?.sessionId??'')||typeof item.cwd!=='string'||exactPath(item.cwd)!==cwd)continue;
          const id=item.sessionId.toLowerCase();
          if(entries.some(x=>x.id===id))continue;
          entries.push({id,title:typeof item.title==='string'?item.title.slice(0,160):'Untitled conversation',
            cwd,updatedAt:typeof item.updatedAt==='string'?item.updatedAt.slice(0,45):null,status:states.get(id)??'unverified'});
        }
        cursor=r.nextCursor;
        if(!cursor)break;
        if(typeof cursor!=='string'||cursors.has(cursor))throw Error('Antigravity returned an invalid session cursor.');
        cursors.add(cursor);
      }
      return await task(connection,caps,entries);
    }finally{connection.close();}
  }
  return {
    enabled,
    nativePermissionBypass:true,
    list(cwd){return withDiscovery(cwd,null,(_,__,entries)=>entries);},
    nativeStart(cwd,{skipPermissions}={}){
      guard();
      if(exactPath(cwd)!==cwd)throw Error('The selected folder moved or is no longer accessible.');
      return {command,args:nativeArgs(skipPermissions),cwd,attentionProtocol:'agy-osc9'};
    },
    async nativeLaunch({cwd,id},{skipPermissions}={}){
      if(!UUID.test(id??''))throw Error('Select a saved Antigravity conversation.');
      return withDiscovery(cwd,null,async (_,__,entries)=>{
        if(entries.find(x=>x.id===id)?.status!=='idle'||(await ownership(cwd)).get(id)!=='idle'){
          throw Error('The selected conversation is not idle in this exact folder. Close its original CLI first.');
        }
        return {command,args:[...nativeArgs(skipPermissions),'--conversation',id],cwd,attentionProtocol:'agy-osc9'};
      });
    },
    async send({cwd,id},text,signal,onText){
      if(!UUID.test(id??''))throw Error('A full Antigravity conversation ID is required.');
      return withDiscovery(cwd,signal,async (acp,caps,entries)=>{
        const target=entries.find(x=>x.id===id);
        if(!target)throw Error('The selected conversation was not found in this exact folder.');
        // Check again immediately before asking ACP to take ownership. This is not a cross-process lock.
        const status=(await ownership(cwd)).get(id);
        if(status!=='idle')throw Error(status==='active'?'This conversation is still open in Antigravity. Close it there before resuming here.':'Could not verify that Antigravity released this conversation.');
        signal?.throwIfAborted();
        let resumed=false;
        try{
          const session=await acp.ask('session/resume',{sessionId:id,cwd,mcpServers:[]});
          resumed=true;
          if(!session?.modes?.availableModes?.some(m=>m.id==='plan'))throw Error('Antigravity did not advertise Plan mode. No prompt was sent.');
          if(session.modes.currentModeId!=='plan')await acp.ask('session/set_mode',{sessionId:id,modeId:'plan'});
          let reply='';
          acp.listen(p=>{
            if(p?.sessionId!==id||p.update?.sessionUpdate!=='agent_message_chunk'||p.update?.content?.type!=='text')return;
            const value=p.update.content.text;
            if(typeof value!=='string')return;
            reply=(reply+value).slice(0,16000);
            onText(reply);
          });
          const outcome=await acp.ask('session/prompt',{sessionId:id,prompt:[{type:'text',text}]},120000);
          if(outcome?.stopReason!=='end_turn')throw Error('Antigravity stopped before completing the reply.');
          return {reply,permissionsDenied:acp.denied()};
        }finally{
          if(resumed&&deployed(caps,'close')&&!signal?.aborted){
            await acp.ask('session/close',{sessionId:id},3000).catch(()=>{});
          }
        }
      });
    }
  };
}
