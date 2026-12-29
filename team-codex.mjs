import {execFileSync} from 'node:child_process';
import {codexConnection,requireIncludedCodex} from './codex-session.mjs';
import {leadSchema,workerSchema,leadPolicy,safeClaudeEnv} from './agents.mjs';
import {inspectFolder,reviewCheckout} from './workspaces.mjs';

const teamWorkerSchema={...workerSchema,properties:{...workerSchema.properties,outcome:{type:'string',enum:['completed','blocked']}},required:[...workerSchema.required,'outcome']};
const ID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const config={'sandbox_workspace_write.network_access':false,'web_search':'disabled'};
const isolation=['features.apps=false','features.plugins=false','features.hooks=false','features.multi_agent=false','features.multi_agent_v2=false',
  'sandbox_workspace_write.network_access=false','web_search="disabled"'].flatMap(x=>['-c',x]);

// Suppress native tools for this process only. Retain the CLI's existing login and session storage.
function isolatedFlags(command,cwd){
  let servers;
  try{
    servers=JSON.parse(execFileSync(command,['mcp','list',...isolation,'--json'],{
      cwd,env:safeClaudeEnv(process.env),encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:8000,maxBuffer:2**20
    }));
    if(!Array.isArray(servers)||servers.some(x=>!/^[a-zA-Z0-9_-]{1,120}$/.test(x?.name??'')))throw Error();
  }catch{throw Error('Could not isolate Codex external tools. No prompt was sent.');}
  const disabledTools=new Set(servers.map(x=>x.name));
  return {disabledTools,flags:[...isolation,...[...disabledTools].flatMap(name=>['-c','mcp_servers.'+name+'.enabled=false'])]};
}
async function catalogModel(rpc){
  const result=await rpc.ask('model/list',{limit:100});
  const known=result?.data?.filter(x=>typeof x.model==='string'&&/^[a-zA-Z0-9_.-]{1,100}$/.test(x.model))??[];
  const picked=known.find(x=>x.model==='gpt-5.6-luna')??known.find(x=>x.isDefault===true)??known[0];
  if(!picked)throw Error('Codex did not advertise an available model for this login. No prompt was sent.');
  return picked.model;
}

export function makeCodexTeam({command='codex',timeout=300_000}={}){
  function prepare(s){
    if(s.checkout?.kind!=='git')throw Error('Choose a separate Git worktree for your team.');
    const c=inspectFolder(s.checkout.cwd);
    if(c.cwd!==s.checkout.cwd||c.repository!==s.checkout.repository||c.branch!==s.checkout.branch||
       (!c.branch&&c.head!==s.checkout.head))throw Error('The team checkout moved or changed branches.');
    return c.cwd;
  }
  async function use(cwd,signal,fn,allowCredits){
    signal?.throwIfAborted();
    const {disabledTools,flags}=isolatedFlags(command,cwd);
    const rpc=codexConnection(command,cwd,signal,{flags});
    try{
      await rpc.ask('initialize',{clientInfo:{name:'workstreams-teams',title:'Workstreams Teams',version:'0.1.0'}});
      rpc.notify('initialized');
      await requireIncludedCodex(rpc,{allowCredits,disabledTools});
      return await fn(rpc,flags);
    }finally{rpc.close();}
  }
  async function run(s,worker,prompt,signal,onEvent,onThread){
    const cwd=prepare(s), lead=!worker;
    const sandbox=lead?'read-only':'workspace-write';
    return use(cwd,signal,async rpc=>{
      const model=await catalogModel(rpc);
      const opened=await rpc.ask('thread/start',{cwd,model,modelProvider:'openai',serviceTier:'default',
        approvalPolicy:'never',sandbox,config,ephemeral:lead,
        ...(lead?{developerInstructions:leadPolicy}:{developerInstructions:
          'You are an executor, not the lead. Execute only the explicit task in the supplied checkout. Use the shell and editing tools to do the task, then report completed only if you did the work and ran its stated check. Report blocked if you cannot do it. Do not publish, commit, deploy, change credentials, spawn other agents, or broaden the scope. Test locally. Report any blocker honestly.'})});
      const thread=opened?.thread,id=thread?.id;
      if(!ID.test(id??'')||thread.cwd!==cwd||thread.modelProvider!=='openai'||
         opened.approvalPolicy!=='never'||opened.sandbox?.type!==(lead?'readOnly':'workspaceWrite')||
         opened.sandbox.networkAccess!==false||(!lead&&thread.ephemeral))
        throw Error('Codex did not confirm the expected account, checkout, and sandbox. No prompt was sent.');
      if(worker)onThread?.(id);
      let turnId,done,timer;const buffered=[],items=new Map();
      const completion=new Promise(resolve=>{done=resolve;});
      function listen(method,p){
        if(p?.threadId!==id)return;
        if(!turnId){if(buffered.length<256)buffered.push([method,p]);return;}
        if((p.turnId??p.turn?.id)!==turnId)return;
        if(method==='item/started'&&p.item?.type==='collabAgentToolCall'){
          rpc.close();return;
        }
        if(method==='item/completed'){
          const i=p.item;
          if(i?.type==='agentMessage'&&typeof i.text==='string')items.set(i.id,i.text);
          if(worker&&i?.type==='commandExecution')onEvent('Command '+(i.status??'finished')+': '+String(i.command??'').slice(0,350));
        }
        if(method==='turn/completed')done(p.turn);
      }
      rpc.listen(listen);
      const response=await rpc.ask('turn/start',{threadId:id,cwd,approvalPolicy:'never',serviceTier:'default',
        sandboxPolicy:lead?{type:'readOnly',networkAccess:false}:{type:'workspaceWrite',writableRoots:[cwd],
          networkAccess:false,excludeTmpdirEnvVar:true,excludeSlashTmp:true},
        outputSchema:lead?leadSchema:teamWorkerSchema,input:[{type:'text',text:prompt,text_elements:[]}]});
      turnId=response?.turn?.id;
      if(!turnId)throw Error('Codex did not return a turn identifier.');
      for(const [m,p] of buffered)listen(m,p);
      try{
        const turn=await Promise.race([completion,rpc.closed.then(e=>{throw e;}),new Promise((_,reject)=>{
          timer=setTimeout(()=>reject(Error('Executor turn timed out. Review its checkout before resuming.')),timeout);
        })]);
        if(turn?.status!=='completed'){
          const detail=String(turn?.error?.message??'');
          if(/429|rate.limit|usage limit|capacity/i.test(detail))throw Object.assign(Error('Codex rate-limited this run. No new turn or provider fallback was started.'),{quota:true});
          if(detail.includes('model_not_found'))throw Error('Codex rejected the selected model for this login. No fallback was used.');
          throw Error('Codex did not complete this turn. No fallback was used.');
        }
        const last=[...items.values()].at(-1);
        if(!last||last.length>20_000)throw Error('Codex returned no valid handoff.');
        try{return JSON.parse(last);}catch{throw Error('Codex returned an invalid handoff.');}
      }finally{clearTimeout(timer);}
    },s.teamAllowCredits===true);
  }
  return {
    mode:'Codex team',prepare,
    lead(s,signal,onEvent){
      return run(s,false,JSON.stringify({
        goal:s.goal,guidance:s.guidance,brief:s.brief,messages:s.messages.slice(-16),
        reports:s.workers.slice(-12).map(({task,status,report})=>({task,status,report}))
      }),signal,onEvent);
    },
    async worker(s,w,signal,onEvent,onThread){
      const out=await run(s,true,JSON.stringify({task:w.task,guidance:s.guidance,approach:s.brief?.approach,
        recentWork:s.workers.filter(x=>x!==w).slice(-3).map(({task,status,report})=>({task,status,report}))}),signal,onEvent,onThread);
      if(!out||!['completed','blocked'].includes(out.outcome)||typeof out.summary!=='string'||!out.summary.trim()||typeof out.learning!=='string'||
         typeof out.reportedChecks!=='string'||!Object.hasOwn(out,'proposal'))throw Error('Executor returned an invalid checkpoint.');
      if(out.outcome==='blocked'&&out.proposal==null)throw Error('Executor was blocked: '+out.summary.slice(0,300));
      return {text:out.summary,reportedChecks:out.reportedChecks,learning:out.learning,proposal:out.proposal,denials:[]};
    },
    async inspect(s){
      const cwd=prepare(s);
      const result=reviewCheckout(s.checkout);
      const ok=(()=>{try{execFileSync('git',['diff','--check','HEAD','--'],{cwd,stdio:'ignore',timeout:10000});return true;}catch{return false;}})();
      return {...result,check:ok?'git diff --check passed (tracked changes only).':'git diff --check did not pass.'};
    },
    async nativeLaunch(s,w){
      const cwd=prepare(s),id=w.nativeSession;
      if(!ID.test(id??''))throw Error('No native executor session is available.');
      return use(cwd,null,async (rpc,flags)=>{
        const {thread}=await rpc.ask('thread/read',{threadId:id,includeTurns:false});
        if(thread?.id!==id||thread.cwd!==cwd||thread.modelProvider!=='openai'||
           !['idle','notLoaded'].includes(thread.status?.type))throw Error('The exact executor session is not idle in this checkout.');
        return {command,cwd,args:['resume','--model',await catalogModel(rpc),'--sandbox','read-only','--ask-for-approval','never',...flags,id]};
      },s.teamAllowCredits===true);
    }
  };
}
