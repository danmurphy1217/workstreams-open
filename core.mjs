import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import {userText} from './user-text.mjs';
import { models } from './agents.mjs';
import { createCheckout, inspectFolder, reviewCheckout, createTerminalBridge } from './workspaces.mjs';
import { nativeTerminals } from './native-terminal.mjs';
import { sessionRegistry } from './sessions.mjs';
import { newBrief, normalizeCheckpoint, normalizeProposal, recordCheckpoint } from './brief.mjs';

const now=()=>new Date().toISOString();
const latestDirection=s=>s.messages.findLast(m=>m.from==='you');
function instruction(text,max,noun){
  if(typeof text!=='string'||!text.trim()||text.length>max){
    throw Error(`Enter a ${noun} of 1 to ${max.toLocaleString('en-US')} characters.`);
  }
  return text;
}
const clean=(x,max=2000)=>typeof x==='string'?x.trim().slice(0,max):'';
export function createCore(runtime,file,{bridge=createTerminalBridge(),sessions=sessionRegistry(),native=nativeTerminals()}={}) {
  mkdirSync(dirname(file),{recursive:true,mode:0o700});
  const streams=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):[];
  const controllers=new Map();
  const screenReads=new Map();
  const store=()=>{writeFileSync(file+'.tmp',JSON.stringify(streams,null,2),{mode:0o600});renameSync(file+'.tmp',file);};
  function archiveEvidence(s){
    if(!s.evidence)return;
    s.evidenceHistory.push({...s.evidence,revision:s.evidence.revision??s.revision,capturedAt:s.evidence.capturedAt??null});
    s.evidence=null;
  }
  function event(s,from,text) {
    s.timeline.push({at:now(),from,text:from==='you'?text:clean(text,from==='agent'?16000:4200)});
    if(s.timeline.length>150) s.timeline.shift();
    store();
  }
  for(const s of streams){
    s.brief??=newBrief();
    s.revision??=0;
    s.evidenceHistory??=[];
    if(s.evidence){
      if(!['review','done'].includes(s.status))archiveEvidence(s);
      else s.evidence={...s.evidence,revision:s.evidence.revision??s.revision,capturedAt:s.evidence.capturedAt??null};
    }
  }
  for(const s of streams) if(s.status==='running'){
    s.status=s.session?'connected':'paused';
    s.partial='';
    for(const w of s.workers) if(w.status==='running') w.status='interrupted';
    event(s,'system','Previous server stopped. Inspect the worktree before resuming.');
  }
  if(streams.length)store();
  function get(id){
    const s=streams.find(v=>v.id===id);
    if(!s) throw Error('Workstream not found.');
    return s;
  }
  function message(s,from,text){
    s.messages.push({at:now(),from,text:from==='you'?text:clean(text,from==='agent'?16000:4200)});
    event(s,from,text);
  }
  function propose(s,proposal,source,text){
    if(!s.brief.baseline)s.brief.baseline=s.brief.approach||s.goal;
    if(!s.brief.approach)s.brief.approach=s.brief.baseline;
    s.brief.pending={id:randomUUID(),...proposal,source,at:now(),before:s.brief.approach};
    s.status='decision';
    message(s,source==='lead'?'lead':'system',text);
  }
  async function run(s,direct){
    const engine=s.team?runtime.team:runtime;
    const controller=new AbortController();
    controllers.set(s.id,controller);
    const {signal}=controller;
    archiveEvidence(s);
    s.revision++;
    s.status='running';
    store();
    let left=6;
    let lastCheckpointWorker=s.workers.length;
    let refreshes=0;
    function directionArrived(previous){
      if(latestDirection(s)===previous)return false;
      if(++refreshes>6)throw Error('New direction is still waiting. Resume to give the lead your latest message.');
      return true;
    }
    async function worker(task) {
      if(--left<0) throw Error('Run limit reached. Review progress before resuming.');
      signal.throwIfAborted();
      const w={id:randomUUID(),task,model:s.team?'Codex':s.executor,status:'running',report:'',activity:[]};
      s.workers.push(w);
      event(s,'system','Assigned: '+w.task);
      try{
        const out=await engine.worker(s,w,signal,text=>{
          w.activity.push({at:now(),text:clean(text,1200)});
          if(w.activity.length>40) w.activity.shift();
          store();
        },id=>{w.nativeSession=id;store();});
        signal.throwIfAborted();
        w.report=clean(out.text,4000)+(out.denials.length?'\nPermissions denied: '+out.denials.join(', '):'');
        const proposal=normalizeProposal(out.proposal);
        if(out.proposal!=null&&!proposal)throw Error('Executor returned an invalid proposed change. No other tasks were dispatched.');
        if(out.learning||out.reportedChecks||proposal){
          recordCheckpoint(s.brief,normalizeCheckpoint({
            built:w.report,learning:out.learning,reportedChecks:out.reportedChecks
          }),now(),[w.id],s.revision);
        }
        if(proposal){
          w.status='blocked';
          propose(s,proposal,w.id,'An executor reported a change that needs your decision before more work.');
          return false;
        }
        w.status='completed';
        return true;
      }catch(err){
        w.status=signal.aborted?'interrupted':'failed';
        w.report=clean(err.message,400);
        if(s.team&&w.nativeSession&&!signal.aborted&&!err.quota){
          event(s,'system','Executor stopped: '+w.report);
          return null; // Give the lead a chance to replan with the failure in its reports.
        }
        throw err;
      }finally{store();}
    }
    try{
      signal.throwIfAborted();
      s.cwd=await engine.prepare(s);
      store();
      if(direct&&!(await worker(direct)))return;
      while(left>=0) {
        signal.throwIfAborted();
        const direction=latestDirection(s);
        const p=await engine.lead(s,signal,text=>event(s,'system',text));
        signal.throwIfAborted();
        if(directionArrived(direction))continue;
        const proposal=normalizeProposal(p?.proposal);
        if(!p || !['delegate','ask','finish','propose_change'].includes(p.action) || !clean(p.text) || !Array.isArray(p.tasks) ||
          p.tasks.length>3 || p.tasks.some(t=>!clean(t)) || (p.action==='delegate')!==Boolean(p.tasks.length) ||
          (p.action==='propose_change')!==Boolean(proposal) || (p.proposal!=null&&!proposal)) {
          throw Error('Lead returned an invalid action. No further work was dispatched.');
        }
        let inspection;
        if(p.action==='finish'){
          inspection=await engine.inspect(s);
          signal.throwIfAborted();
          if(directionArrived(direction))continue;
        }
        // Accept the initial approach from the lead; later approved changes are recorded through the decision endpoint.
        // Never treat a proposal checkpoint as the current approach.
        const checkpoint=normalizeCheckpoint(p.checkpoint);
        if(proposal&&checkpoint)checkpoint.approach='';
        recordCheckpoint(s.brief,checkpoint,now(),s.workers.slice(lastCheckpointWorker).map(w=>w.id),s.revision);
        lastCheckpointWorker=s.workers.length;
        if(proposal){
          propose(s,proposal,'lead',p.text);
          return;
        }
        if(p.action==='finish'){
          message(s,'lead',p.text);
          s.evidence={...inspection,revision:s.revision,capturedAt:now()};
          s.status='review';
          event(s,'system','Ready for your review. Nothing was merged or published.');
          return;
        }
        message(s,'lead',p.text);
        if(p.action==='ask'){
          s.status='decision';
          store();
          return;
        }
        for(const task of p.tasks){
          const result=await worker(clean(task));
          if(result===false)return;
          if(result===null)break;
          if(directionArrived(direction))break;
        }
      }
    }catch(err){
      s.status=signal.aborted?'paused':err.quota?'quota':'paused';
      event(s,'system',signal.aborted?'Interrupted. Inspect work before resuming.':err.message);
    }finally{controllers.delete(s.id);store();}
  }
  async function sendToSession(s,text){
    const entry=sessions.get(s.session.provider);
    const current=inspectFolder(s.checkout.cwd);
    if(current.cwd!==s.checkout.cwd || current.kind!==s.checkout.kind ||
      current.repository!==s.checkout.repository || current.branch!==s.checkout.branch) {
      throw Error('The connected checkout moved or changed branches. Reconnect before sending.');
    }
    if(s.checkout.kind==='git'&&!s.checkout.branch&&current.head!==s.checkout.head){
      throw Error('The detached checkout moved. Reconnect before sending.');
    }
    if(controllers.has(s.id))throw Error('A message is already running in this conversation.');
    if(controllers.size>=2)throw Error('Two workstreams are already running.');
    if([...controllers.keys()].some(k=>get(k).checkout?.root===s.checkout.root))throw Error('This checkout already has an active writer.');
    const controller=new AbortController();
    controllers.set(s.id,controller);
    s.status='running';
    s.partial='';
    message(s,'you',text);
    async function turn(){
      try{
        const result=await entry.adapter.send(s.session,text,controller.signal,partial=>{
          s.partial=clean(partial,16000);
        });
        controller.signal.throwIfAborted();
        if(result.reply)message(s,'agent',clean(result.reply,16000));
        else event(s,'system','The session ended without text output.');
        if(result.permissionsDenied)event(s,'system','Tool permissions were not granted in this preview.');
        s.status='connected';
      }catch(err){
        s.status='connected';
        event(s,'system',controller.signal.aborted?'Message interrupted. Nothing was retried.':err.message);
      }finally{
        s.partial='';
        controllers.delete(s.id);
        store();
      }
    }
    void turn();
    return s;
  }
  function start(s,direct){
    if(s.team&&!runtime.team)throw Error('The team provider is not enabled. No demo or fallback was started.');
    if(s.team&&direct)throw Error('Give the orchestrator the direction; it assigns the executors.');
    if(s.brief.pending)throw Error('Resolve the proposed change explicitly before dispatching more work.');
    if(s.terminal||s.session||s.nativeProvider) throw Error('This is an existing session. Use its conversation panel, not Start work.');
    if(s.checkout&&[...controllers.keys()].some(k=>get(k).checkout?.root===s.checkout.root))throw Error('An executor already owns this checkout.');
    if(controllers.has(s.id)) throw Error('Already running. Interrupt before redirecting a worker.');
    if(controllers.size>=2) throw Error('Two workstreams are already running. Pause one or try again when it finishes.');
    if((s.team||runtime.mode==='Claude Code') && s.workers.length>=60) throw Error('This workstream has reached its executor limit.');
    void run(s,direct);
  }
  return {
    list:()=>streams.map(s=>native.has(s.id)?{...s,nativeTerminal:true,nativeAttention:native.attention?.(s.id)??null}:s),
    hasNativeTerminal:id=>native.has(id),
    attachNativeTerminal(id,socket){native.attach(id,socket);},
    async openExecutorTerminal(id,workerId){
      const s=get(id),w=s.workers.find(x=>x.id===workerId);
      if(!s.team||!runtime.team||!w?.nativeSession||w.status==='running')throw Error('Wait for the executor to release its native session.');
      if(!native.has(w.id))await native.start(w.id,()=>runtime.team.nativeLaunch(s,w));
      return {id:w.id};
    },
    async openNativeTerminal(id){
      const s=get(id);
      if((!s.session&&!s.nativeProvider)||s.status!=='connected'||controllers.has(id))throw Error('Choose an idle CLI workstream.');
      const current=inspectFolder(s.checkout.cwd);
      if(current.cwd!==s.checkout.cwd||current.kind!==s.checkout.kind||current.repository!==s.checkout.repository||
        current.branch!==s.checkout.branch||(!current.branch&&current.head!==s.checkout.head)){
        throw Error('The checkout changed since it was connected. Reconnect to the correct folder.');
      }
      const {adapter}=sessions.get(s.session?.provider??s.nativeProvider);
      const options={skipPermissions:s.nativeSkipPermissions===true&&adapter.nativePermissionBypass===true};
      if(s.session){
        if(!adapter.nativeLaunch)throw Error('The native terminal is not available for this provider.');
        await native.start(id,()=>adapter.nativeLaunch(s.session,options));
      }else{
        if(s.nativeStarted)throw Error('This CLI has exited. End this workstream and resume its saved conversation to keep the same context.');
        if(!adapter.nativeStart)throw Error('The provider cannot open a fresh native CLI.');
        await native.start(id,()=>adapter.nativeStart(s.checkout.cwd,options));
        s.nativeStarted=true;store();
      }
      return {id};
    },
    inspect(path){return inspectFolder(path);},
    terminals(path){return bridge.list(path);},
    providers:()=>sessions.available(),
    conversations(path,provider){
      const workspace=inspectFolder(path);
      return sessions.get(provider).adapter.list(workspace.cwd);
    },
    async connect(data){
      if(data.checkout!=='folder'||data.terminalId)throw Error('Resume in the exact original folder, without a terminal bridge.');
      const entry=sessions.get(data.provider);
      if(entry.adapter.requiresRelease&&data.released!==true){
        throw Error('Close the original session and confirm it is released before connecting.');
      }
      const candidates=await this.conversations(data.path,data.provider);
      const selected=candidates.find(x=>x.id===data.sessionId);
      if(!selected)throw Error('Select a saved conversation from this exact folder.');
      if(selected.status!=='idle')throw Error('Close the original session before adopting it. Its history and files stay where they are.');
      if(streams.some(s=>s.session?.provider===data.provider&&s.session?.id===selected.id&&s.status!=='done')){
        throw Error('That saved conversation is already connected.');
      }
      return this.create(data,{...selected,provider:data.provider});
    },
    sendSession(id,text){
      const s=get(id);
      if(!s.session||s.status==='done')throw Error('No active saved conversation is connected to this workstream.');
      if(native.has(id))throw Error('Use the native terminal while this session is open.');
      return sendToSession(s,userText(text,'Message'));
    },
    nativeReview(id){
      const s=get(id);
      if(!s.checkout||(s.checkout.kind!=='git')||(!s.session&&!s.nativeProvider))throw Error('Select a native Git workstream first.');
      return reviewCheckout(s.checkout);
    },
    async screen(id){
      const s=get(id);
      if(!s.terminal)throw Error('This workstream has no attached terminal.');
      if(screenReads.has(id))return screenReads.get(id);
      const request=Promise.resolve().then(()=>s.terminal.transport==='tmux'?
        bridge.capture(s.terminal):bridge.cmuxCapture(s.terminal));
      screenReads.set(id,request);
      try{return await request;}
      finally{screenReads.delete(id);}
    },
    create(data,session=null){
      const title=clean(data.title,100),goal=userText(data.goal,'Goal',{optional:true}),guidance=userText(data.guidance,'Guidance',{optional:true});
      const nativeProvider=data.nativeProvider??null;
      if(Object.hasOwn(data,'nativeSkipPermissions')&&typeof data.nativeSkipPermissions!=='boolean'){
        throw Error('Choose whether to skip native CLI tool approvals.');
      }
      const nativeSkipPermissions=data.nativeSkipPermissions===true;
      if(nativeSkipPermissions){
        const provider=session?.provider??nativeProvider;
        const adapter=provider?sessions.get(provider).adapter:null;
        if(!adapter||adapter.nativePermissionBypass!==true||
          (session?!adapter.nativeLaunch:!adapter.nativeStart)){
          throw Error('Skipping tool approvals is only available for a supported native Antigravity terminal.');
        }
      }
      if(!title||(!goal&&!nativeProvider))throw Error('A name and outcome are required.');
      if(nativeProvider){
        if(session||data.terminalId||!['folder','worktree'].includes(data.checkout))throw Error('Choose a folder or worktree for the new CLI.');
        if(!sessions.get(nativeProvider).adapter.nativeStart)throw Error('This provider cannot start a new CLI.');
      }
      if(Object.hasOwn(data,'team')&&typeof data.team!=='boolean')throw Error('Invalid workstream type.');
      const team=data.team===true;
      if(Object.hasOwn(data,'teamAllowCredits')&&typeof data.teamAllowCredits!=='boolean')throw Error('Invalid Codex credit selection.');
      if(data.teamAllowCredits===true&&!team)throw Error('Codex credit permission applies only to a team.');
      const teamAllowCredits=team&&data.teamAllowCredits===true;
      if(team&&(!runtime.team||nativeProvider||session||data.terminalId||data.checkout!=='worktree'))
        throw Error('Start a team on a separate Git worktree with an enabled team provider.');
      const id=randomUUID();
      const kind=data.checkout??(runtime.mode.startsWith('Demo')?'demo':'configured');
      if(!['demo','configured','folder','worktree'].includes(kind))throw Error('Choose a valid checkout option.');
      if(kind==='demo'&&!runtime.mode.startsWith('Demo'))throw Error('Demo mode is available on a demo server only.');
      if(data.terminalId && kind!=='folder')throw Error('An existing session must stay in its original folder.');
      let workspace=null,checkout=null,terminal=null;
      if(kind==='folder'||kind==='worktree'){
        workspace=inspectFolder(data.path);
        if(Object.hasOwn(data,'expectedRoot')&&(data.expectedRoot!==workspace.root||
          data.expectedBranch!==(workspace.branch??null))){
          throw Error('The checkout changed since you checked this folder. Check it again before creating.');
        }
        if(kind==='worktree'&&Object.hasOwn(data,'baseHead')&&data.baseHead!==workspace.head){
          throw Error('The base commit changed since you checked this folder. Check it again before creating.');
        }
        if(kind==='folder'){
          if(streams.some(x=>x.status!=='done'&&x.checkout?.root===workspace.root))throw Error('This checkout already has a workstream. Create a new worktree instead.');
          checkout=workspace;
        }else checkout=createCheckout({workspace,title,id,directory:dirname(file)});
      }
      if(data.terminalId) {
        if(data.transport==='tmux') terminal=bridge.attach(data.terminalId,checkout.cwd);
        else if(data.transport==='cmux') terminal=bridge.cmuxTarget(data.terminalId,checkout.cwd);
        else throw Error('Choose tmux or cmux.');
        if(streams.some(x=>x.terminal?.transport===terminal.transport&&x.terminal?.id===terminal.id&&x.status!=='done'))throw Error('This terminal is already assigned.');
      }
      const s={id,title,goal,guidance,team,teamAllowCredits,lead:'opus',executor:'opus',status:session||nativeProvider?'connected':'draft',createdAt:now(),cwd:null,timeline:[],workers:[],messages:[],evidence:null,evidenceHistory:[],revision:0,workspace,checkout,terminal,session,nativeProvider,nativeSkipPermissions,partial:'',brief:newBrief()};
      streams.unshift(s);store();return s;
    },
    act(id,action,data){
      const s=get(id);
      if(action==='resolve-change'){
        const proposal=s.brief.pending;
        if(!proposal||s.status!=='decision'||controllers.has(id)||data.proposalId!==proposal.id){
          throw Error('That proposal is not the pending decision. Refresh before deciding.');
        }
        if(!['approve','decline'].includes(data.decision))throw Error('Choose whether to approve or decline the proposal.');
        const approved=data.decision==='approve';
        if(approved)s.brief.approach=proposal.approach;
        s.brief.decisions.push({...proposal,decision:data.decision,resolvedAt:now()});
        s.brief.pending=null;
        s.status='paused';
        s.brief.next=approved?'Continue with the approved approach.':'Continue within the previously agreed approach.';
        message(s,'you',(approved?'Approved the proposed change: ':'Declined the proposed change: ')+proposal.approach);
        // Other streams remain independent. If two are already running, keep this stream paused instead of dropping the decision.
        if(controllers.size<2&&(!s.checkout||![...controllers.keys()].some(k=>get(k).checkout?.root===s.checkout.root)))start(s);
        return s;
      }
      if(action==='disconnect'){
        if(native.has(id))throw Error('Exit the native CLI before disconnecting this conversation.');
        if((!s.session&&!s.nativeProvider)||s.status!=='connected'||controllers.has(id))throw Error('Interrupt or wait for the current reply before disconnecting.');
        s.status='done';event(s,'system','Disconnected. The saved conversation and its checkout were not deleted.');
        return s;
      }
      if((s.session||s.nativeProvider)&&action!=='stop')throw Error('Use the connected conversation panel.');
      if(action==='stage'){
        if(!s.terminal)throw Error('Connect a terminal first.');
        if(s.terminal.transport==='tmux')bridge.stage(s.terminal,data.text);
        else bridge.cmuxStage(s.terminal,data.text,data.confirmed===true);
        event(s,'you','Staged in terminal (not submitted): '+clean(data.text));
        return s;
      }
      if(action==='models'){
        if(!models.includes(data.lead)||!models.includes(data.executor)) throw Error('Unknown model.');
        s.lead=data.lead;s.executor=data.executor;store();
      }else if(action==='stop'){
        if(!controllers.has(id)) throw Error('This workstream is not running.');
        controllers.get(id).abort();
      }else if(action==='message'){
        const text=userText(data.text,'Message');
        const active=controllers.has(id);
        if(!active && !s.brief.pending && controllers.size>=2) throw Error('Two workstreams are already running.');
        message(s,'you',text);
        if(active)event(s,'system','Direction queued for the lead’s next decision. This does not interrupt an executor.');
        if(!active&&!s.brief.pending) start(s);
      }else if(action==='delegate'){
        start(s,instruction(data.text,2000,'task'));
      }else if(action==='start') start(s);
      else if(action==='accept'){
        if(s.status!=='review') throw Error('Only a workstream ready for review can be marked done.');
        s.status='done';event(s,'you','Marked done.');
      }else throw Error('Unknown action.');
      return s;
    }
  };
}
