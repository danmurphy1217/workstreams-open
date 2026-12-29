import {spawn} from 'node:child_process';
import {realpathSync} from 'node:fs';
import {safeClaudeEnv} from './agents.mjs';

const sessionId=/^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|thr_[a-zA-Z0-9_-]{3,100})$/i;
function exactPath(value){
  try{return realpathSync(value);}catch{return null;}
}
export function codexConnection(command,cwd,signal,{flags=[]}={}){
  // This child owns only its stdio. Never attach to or kill the user's CLI process.
  const child=spawn(command,['app-server',...flags],{cwd,env:safeClaudeEnv(process.env),stdio:['pipe','pipe','pipe']});
  let finish, buffer='', seq=0, ended=false, listener=()=>{};
  const closed=new Promise(resolve=>{finish=resolve;});
  const calls=new Map();
  const abort=()=>stop(Error('Codex request interrupted. No retry was attempted.'));
  function stop(reason){
    if(ended)return;
    ended=true;
    signal?.removeEventListener('abort',abort);
    for(const call of calls.values()){clearTimeout(call.timer);call.reject(reason);}
    calls.clear();finish(reason);child.kill();
  }
  child.on('error',()=>stop(Error('Could not start the installed Codex CLI.')));
  child.on('close',()=>stop(Error('Codex stopped before the requested operation completed.')));
  child.stdin.on('error',()=>stop(Error('Codex connection closed.')));
  child.stderr.resume();
  if(signal?.aborted)abort();else signal?.addEventListener('abort',abort,{once:true});
  function write(x){if(!ended)child.stdin.write(JSON.stringify(x)+'\n');}
  child.stdout.setEncoding('utf8').on('data',chunk=>{
    if(ended)return;
    buffer+=chunk;
    const lines=buffer.split('\n');buffer=lines.pop();
    if(buffer.length>2**21){stop(Error('Codex returned an oversized message.'));return;}
    for(const line of lines){
      if(!line.trim())continue;
      if(line.length>2**21){stop(Error('Codex returned an oversized message.'));return;}
      let data;try{data=JSON.parse(line);}catch{stop(Error('Codex returned invalid app-server data.'));return;}
      if(data?.method&&data.id!==undefined){
        stop(Error('Codex requested an action outside this read-only connection. No action was approved.'));return;
      }
      if(data?.method){listener(data.method,data.params);continue;}
      const call=calls.get(data?.id);
      if(call){
        calls.delete(data.id);clearTimeout(call.timer);
        if(data.error||!Object.hasOwn(data,'result'))call.reject(Error('Codex did not complete '+call.method+'. No fallback was attempted.'));
        else call.resolve(data.result);
      }
    }
  });
  return {
    ask(method,params,ms=12000){
      if(ended)return Promise.reject(Error('Codex connection is closed.'));
      return new Promise((resolve,reject)=>{
        const id=++seq;
        const timer=setTimeout(()=>stop(Error('Codex timed out during '+method+'. No automatic retry.')),ms);
        calls.set(id,{method,resolve,reject,timer});
        write({id,method,params});
      });
    },
    notify(method){write({method});},
    listen(fn){listener=fn;},
    closed,
    close(){stop(Error('Codex connection closed.'));}
  };
}
const available=thread=>['idle','notLoaded'].includes(thread?.status?.type);
const exact=(thread,cwd,id)=>thread?.id===id&&sessionId.test(id)&&exactPath(thread.cwd)===cwd&&!thread.ephemeral;
const same=(row,cwd)=>typeof row?.id==='string'&&exact(row,cwd,row.id);

export async function requireIncludedCodex(rpc,{allowCredits=false,disabledTools=new Set()}={}){
  const {account}=await rpc.ask('account/read',{refreshToken:false});
  if(account?.type!=='chatgpt')throw Error('Codex needs native ChatGPT sign-in. No API billing fallback was attempted.');
  const limits=await rpc.ask('account/rateLimits/read',{});
  // Refuse ambiguous, metered or exhausted accounts rather than spend credits.
  const primary=limits?.rateLimits?.primary, secondary=limits?.rateLimits?.secondary, credits=limits?.rateLimits?.credits;
  if(!primary||!Number.isFinite(primary.usedPercent)||primary.usedPercent>=100||
    (secondary&&(!Number.isFinite(secondary.usedPercent)||secondary.usedPercent>=100))||
    (credits?.hasCredits!==false&&!(allowCredits&&credits?.hasCredits===true))||credits?.unlimited!==false){
    throw Error('Could not verify remaining included Codex usage without paid credits. No turn was started.');
  }
  if(limits?.ordinaryUsageAllowed===false)throw Error('Codex reports no included usage. No turn was started.');
  const serverList=await rpc.ask('mcpServerStatus/list',{limit:100});
  const disabled=row=>disabledTools.has(row?.name)&&row.runtimeStatus===null&&row.serverInfo===null&&
    row.authStatus==='unsupported'&&row.tools&&Object.keys(row.tools).length===0&&
    Array.isArray(row.resources)&&!row.resources.length&&Array.isArray(row.resourceTemplates)&&!row.resourceTemplates.length;
  if(!Array.isArray(serverList?.data)||serverList.data.some(row=>!disabled(row))||serverList.nextCursor)
    throw Error('Codex exposed external tools. Workstreams did not send a prompt.');
}

export function codexAdapter({enabled=false,command='codex',timeout=120_000}={}){
  async function use(cwd,signal,fn){
    if(!enabled)throw Error('Codex resume is disabled.');
    if(exactPath(cwd)!==cwd)throw Error('The original checkout moved or is not accessible.');
    const rpc=codexConnection(command,cwd,signal);
    try{
      await rpc.ask('initialize',{clientInfo:{name:'workstreams',title:'Workstreams',version:'0.1.0'}});
      rpc.notify('initialized');
      return await fn(rpc);
    }finally{rpc.close();}
  }
  return {
    enabled, requiresRelease:true,description:'Read-only consultation',
    list(cwd){return use(cwd,null,async rpc=>{
      const result=[], seen=new Set();
      let cursor;
      for(let i=0;i<8;i++){
        const page=await rpc.ask('thread/list',{cwd,limit:40,archived:false,...(cursor?{cursor}:{})});
        if(!Array.isArray(page?.data))throw Error('Codex did not return saved sessions.');
        for(const row of page.data){
          if(!same(row,cwd)||seen.has(row.id))continue;
          seen.add(row.id);
          result.push({id:row.id,cwd,title:(row.name||row.preview||'Untitled Codex conversation').slice(0,160),
            status:available(row)?'idle':row.status?.type==='active'?'active':'unverified'});
        }
        if(!page.nextCursor)break;
        if(typeof page.nextCursor!=='string'||cursor===page.nextCursor)throw Error('Codex returned an invalid session cursor.');
        cursor=page.nextCursor;
      }
      return result;
    });},
    send({id,cwd},text,signal,onText){
      if(typeof id!=='string'||!sessionId.test(id))return Promise.reject(Error('Select an exact saved Codex session.'));
      return use(cwd,signal,async rpc=>{
        await requireIncludedCodex(rpc);
        const {thread}=await rpc.ask('thread/read',{threadId:id,includeTurns:false});
        if(!exact(thread,cwd,id)||!available(thread)||thread.modelProvider!=='openai')throw Error('The exact saved Codex session is no longer available. No turn was started.');
        const goal=await rpc.ask('thread/goal/get',{threadId:id});
        if(goal?.goal&& !['complete','paused'].includes(goal.goal.status))throw Error('Pause the existing Codex goal before reconnecting.');
        const {thread:resumed}=await rpc.ask('thread/resume',{threadId:id,cwd,approvalPolicy:'never',sandbox:'read-only',excludeTurns:true});
        if(!exact(resumed,cwd,id)||!available(resumed)||resumed.modelProvider!=='openai')throw Error('Codex did not resume the selected idle session. No turn was started.');
        let turnId, done, items=new Map(), waiting=[];
        const completion=new Promise(resolve=>{done=resolve;});
        function handle(method,params){
          if(params?.threadId!==id)return;
          if(!turnId){if(waiting.length<512)waiting.push([method,params]);return;}
          if((params.turnId??params.turn?.id)!==turnId)return;
          if(method==='item/agentMessage/delta'&&typeof params.delta==='string'){
            items.set(params.itemId,((items.get(params.itemId)??'')+params.delta).slice(0,16000));
            onText([...items.values()].join('\n').slice(0,16000));
          }
          if(method==='item/completed'&&params.item?.type==='agentMessage'&&typeof params.item.text==='string'){
            items.set(params.item.id,params.item.text.slice(0,16000));
            onText([...items.values()].join('\n').slice(0,16000));
          }
          if(method==='turn/completed')done(params.turn.status);
        }
        rpc.listen(handle);
        const opened=await rpc.ask('turn/start',{threadId:id,cwd,approvalPolicy:'never',
          sandboxPolicy:{type:'readOnly',access:{type:'restricted',includePlatformDefaults:true,readableRoots:[cwd]}},
          input:[{type:'text',text,text_elements:[]}]});
        turnId=opened?.turn?.id;
        if(typeof turnId!=='string'||!turnId)throw Error('Codex returned no turn identifier.');
        for(const event of waiting)handle(...event);
        waiting=[];
        let timer;
        try{
          const status=await Promise.race([completion,rpc.closed.then(reason=>{throw reason;}),new Promise((_,reject)=>{
            timer=setTimeout(()=>reject(Error('Codex did not finish in time. Nothing was retried.')),timeout);
          })]);
          if(status!=='completed')throw Error('Codex did not complete this turn. Nothing was retried.');
          return {reply:[...items.values()].join('\n').slice(0,16000),permissionsDenied:false};
        }finally{clearTimeout(timer);}
      });
    }
  };
}
