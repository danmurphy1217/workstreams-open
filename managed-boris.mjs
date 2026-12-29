import {repoRootSandboxCheck} from './verification-checks.mjs';
// Wiring for Boris's operating model. Dependency-free (node: builtins plus the
// core modules), so it is testable without node_modules. It does not
// re-implement the core modules; it connects them to the managed runtime, the
// shared teams.sqlite store and the local HTTP server:
//
//   projects.mjs       durable projects linked to runs/routines/decisions, handoff, Inbox intake, ingress
//   policy.mjs         per-project command policy; only an authenticated local human approves expansion
//   tool-registry.mjs  read-only mock tool context; only a human enables an adapter for a project
//   repo-principles    approved verification capabilities (pinning happens in managed-runtime)
//   optimization.mjs   objective baseline/candidate measurement through the existing sandboxed verify path
//   steward.mjs        integrated check results -> recommendation; remote actions off by default, mock connector only
//   artifacts.mjs      revision-linked artifacts copied out of the integration checkout, served with sandbox headers
//
// Human identity: route handlers mint actor objects; isHuman() accepts only
// those exact objects. Agents reach none of these routes (their only interface is
// the runtime's team tools), so they can never approve, enable or submit.
import {realpathSync} from 'node:fs';
import {basename} from 'node:path';
import {makeProjects,sqliteProjectStore,makeIngress,ingressConfig,projectRoutes,repoIdentity} from './projects.mjs';
import {makePolicyManager,evaluate as evaluatePolicy,hardDeny} from './policy.mjs';
import {makeToolRegistry,mockDocsAdapter,mockIssueTrackerAdapter} from './tool-registry.mjs';
import {verificationCapabilities} from './repo-principles.mjs';
import {validateObjective,measure,decideNext} from './optimization.mjs';
import {createSteward,REMOTE_ACTIONS} from './steward.mjs';
import {createMockConnector} from './connector-mock.mjs';
import {createArtifactRegistry,validateArtifactPath,toListItem} from './artifacts.mjs';

const UUID=/^[a-f0-9-]{36}$/;
const SHA=/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
// Programs managed-git's independent verification accepts; other policy checks stay policy-only.
const VERIFY_PROGRAMS=new Set(['node','npm','pnpm','yarn','bun','python','python3','pytest','go','cargo','swift','make','xcodebuild','ruby','bundle']);
const MAX_RUN_CHECKS=8;
const copy=structuredClone;
const sameCheck=(a,b)=>repoRootSandboxCheck(a)&&repoRootSandboxCheck(b)&&a.command===b.command&&a.args.length===b.args.length&&a.args.every((x,i)=>x===b.args[i]);
const notFound=message=>Object.assign(Error(message),{status:404});
const real=p=>{try{return realpathSync(p);}catch{return p;}};

// ---------- SQLite document adapters (store.documents(ns) from managed-store.mjs) ----------
const casOk=fn=>{try{fn();return true;}catch(e){if(e?.code==='CAS_CONFLICT')return false;throw e;}};
export function policyDocuments(docs){
  return {
    loadPolicy:id=>docs.get('policy/'+id)?.value??null,
    savePolicy:(p,expected)=>casOk(()=>docs.cas('policy/'+p.projectId,expected,p)),
    loadProposals:id=>docs.keys('proposal/').map(k=>docs.get(k)?.value).filter(p=>p&&(!id||p.projectId===id)),
    loadProposal:id=>typeof id==='string'?docs.get('proposal/'+id)?.value??null:null,
    saveProposal:(p,expected)=>casOk(()=>docs.cas('proposal/'+p.id,expected,p)),
  };
}
export function stewardDocuments(docs){
  return {get:async k=>docs.get(k),cas:async(k,e,v)=>docs.cas(k,e,v),keys:async(p='')=>docs.keys(p)};
}
export function artifactDocuments(docs){
  return {
    loadArtifacts:()=>docs.keys('artifact/').map(k=>docs.get(k)?.value).filter(Boolean),
    saveArtifact(r,expected){
      if(!r||r.version!==expected+1)throw Error('Invalid artifact version.');
      return casOk(()=>docs.cas('artifact/'+r.id,expected,r));
    },
    deleteArtifact(id,expected){
      const row=docs.get('artifact/'+id);
      if(!row||(expected!=null&&row.value.version!==expected))return false;
      return docs.remove('artifact/'+id,row.version);
    },
  };
}

/** Steward evidence name for a check ({command,args}); fits the steward's name alphabet. */
export function checkName(c){
  const n=[...(c.execution==='host'?['owner-host']:[]),...(c.cwd?[c.cwd+':']:[]),c.command,...(c.args??[])].join(' ').replace(/[^A-Za-z0-9 ._:/@()+-]/g,'_').trim().slice(0,120);
  return n||'check';
}
/** Landed files that are explanatory artifacts: any path with an `artifacts` directory and an allowed type. */
export function artifactCandidates(paths){
  const out=[];
  for(const p of paths??[]){
    if(typeof p!=='string'||!p.split('/').slice(0,-1).includes('artifacts'))continue;
    try{validateArtifactPath(p);out.push(p);}catch{}
  }
  return [...new Set(out)].slice(0,20);
}

const MOCK_DOCS=[{id:'about',title:'Mock project docs',tags:['mock'],
  body:'In-memory mock documentation adapter. No real account or network connection is configured.'}];
const MOCK_ISSUES=[{key:'MOCK-1',title:'Example issue (mock data)',labels:['mock'],
  body:'In-memory mock issue tracker. Connect a real tracker only through a separately approved setup step.',comments:[]}];

/**
 * @param store        openManagedStore() result (documents(), database, load())
 * @param git          the managed Git adapter (verify/inspect) used by the runtime
 * @param owner        local owner identity for projects, routines and human actions
 * @param env          environment for ingress configuration (disabled unless explicitly configured)
 * @param artifactDir  absolute directory outside every worktree, or null to disable artifacts
 */
export function makeBoris({store,git=null,owner='local',clock=Date.now,env={},artifactDir=null,connector=createMockConnector({now:clock})}={}){
  if(!store||typeof store.documents!=='function'||!store.database)throw Error('Boris wiring needs the managed store.');
  let managed=null,routines=null,stored=null;
  // Before the runtime is attached (startup recovery), read runs from the durable store so a
  // restart never releases a project's still-resumable coordinator.
  const peek=id=>{
    try{
      if(managed)return managed.peek(id)??null;
      stored??=new Map((store.load?.()??[]).map(r=>[r.id,r]));
      return stored.get(id)??null;
    }catch{return null;}
  };
  const projects=makeProjects({store:sqliteProjectStore(store.database),runLookup:peek,
    routineLookup:id=>{try{return routines?.get(owner,id)??null;}catch{return null;}},clock});
  const minted=new WeakSet();
  const human=()=>{const a={kind:'human',id:owner};minted.add(a);return a;};
  const isHuman=a=>minted.has(a);
  const policy=makePolicyManager({store:policyDocuments(store.documents('policy')),clock,isHuman});
  const tools=makeToolRegistry({isHuman,clock});
  tools.register(mockDocsAdapter(MOCK_DOCS));
  tools.register(mockIssueTrackerAdapter(MOCK_ISSUES));
  const toolDocs=store.documents('tools');
  for(const k of toolDocs.keys('enabled/')){
    const r=toolDocs.get(k)?.value;
    try{tools.enable(r.projectId,r.adapterId,{approver:human()});}catch{/* adapter no longer registered */}
  }
  const steward=createSteward({store:stewardDocuments(store.documents('steward')),connector,now:clock});
  const optimization=store.documents('optimization');
  const runForWorktree=worktree=>(managed?.list()??[]).find(r=>typeof r.cwd==='string'&&(r.cwd===worktree||real(r.cwd)===worktree))??null;
  const artifacts=artifactDir?createArtifactRegistry({dir:artifactDir,store:artifactDocuments(store.documents('artifacts')),clock,
    verifyRevision:async({worktree,revision})=>{
      const run=runForWorktree(worktree);
      if(!run||!git)return false;
      const o=await git.inspect(run);
      return o.head===revision&&o.clean===true;
    }}):null;
  const ingressSettings=ingressConfig(env);
  const ingress=makeIngress({projects,owner,enabled:ingressSettings.enabled===true,tokenHash:ingressSettings.tokenHash});
  const projectHttp=projectRoutes({projects,owner});

  function requireRun(id){
    const run=managed?.peek(id)??null;
    if(!run)throw notFound('Managed run not found.');
    return run;
  }
  const requireProject=id=>projects.get(owner,id);

  // ---------- optimization runner: the existing sandboxed independent-verify path ----------
  function runnerFor(run,signal){
    return async({command,args,revision})=>{
      if(!git)return {error:'no verification runner'};
      const e=await git.verify(run,[{command,args}],signal);
      const c=e.checks?.[0];
      if(e.head!==revision||e.stale)return {error:'revision changed during measurement'};
      if(!c)return {error:String(e.reason||'check did not run').slice(0,80)};
      if(c.exitCode==null)return {error:String(c.output||'check did not complete').slice(0,80),stdout:c.output??''};
      return {exitCode:c.exitCode,stdout:c.output??''};
    };
  }
  function saveOptimization(run,history,decision){
    const key='run/'+run.id,row=optimization.get(key);
    optimization.cas(key,row?.version??0,{runId:run.id,projectId:run.projectId??null,objective:run.objective,
      baselineRevision:run.base,history,decision,updatedAt:new Date(clock()).toISOString()});
  }

  const hooks={
    /** Validates project/objective input before any checkout exists. */
    resolve(input){
      let project=null,objective=null;
      if(input.projectId!=null){
        if(typeof input.projectId!=='string'||!UUID.test(input.projectId))throw Error('Invalid project.');
        project=requireProject(input.projectId);
        if(repoIdentity(String(input.path??''))!==project.repo)throw Error('This project belongs to another repository.');
      }
      if(input.objective!=null)objective=validateObjective({...input.objective,id:'objective'});
      return {project,objective};
    },
    /** Project reuse/handoff, approved policy checks and capabilities. Runs after the checkout and pinned context. */
    prepare(run,input,ctx){
      let p=ctx?.project??null;
      if(!p){
        try{p=projects.forRepo(owner,run.root)??projects.create(owner,{name:(basename(run.root)||'Project').slice(0,100),repo:run.root});}
        catch{try{p=projects.forRepo(owner,run.root);}catch{p=null;}}
      }
      if(p){
        run.projectId=p.id;run.projectName=p.name;
        if(projects.links(owner,p.id,'run').length||p.pinnedContext){
          const h=projects.handoff(owner,p.id);
          run.projectHandoff={text:h.text,digest:h.digest,sources:h.sources,truncated:h.truncated};
        }
        // Routine safe checks approved once in the project policy: no repeated confirmation per run.
        const pol=policy.get(p.id),added=[];
        for(const c of pol.checks){
          if(run.checks.length+added.length>=MAX_RUN_CHECKS)break;
          if(!VERIFY_PROGRAMS.has(c.command))continue;
          if(evaluatePolicy(c.command,c.args,pol,{role:'implementor'}).decision!=='allow')continue;
          if([...run.checks,...added].some(x=>sameCheck(x,c)))continue;
          added.push({command:c.command,args:c.args.slice()});
        }
        run.checks=[...run.checks,...added];
        run.policy={version:pol.version,digest:pol.digest,addedChecks:added.length};
        run.toolContext=tools.describe(p.id).map(a=>({id:a.id,name:a.name,kind:a.kind,capabilities:a.capabilities.map(c=>c.name)}));
      }
      const pol=p?policy.get(p.id):{checks:[]};
      const named=run.checks.flatMap((c,i)=>repoRootSandboxCheck(c)?[{id:pol.checks.find(x=>sameCheck(x,c))?.name??'check-'+(i+1),command:c.command,args:c.args.slice()}]:[]);
      run.capabilities=verificationCapabilities({policy:{checks:named},principles:run.repoPrinciples,
        evaluate:(command,args)=>hardDeny(command,args,{role:'implementor'})?'deny':'allow'});
      if(ctx?.objective){
        if(!run.capabilities.checks.some(c=>c.id===ctx.objective.checkRef))
          throw Error('The objective must reference an approved check: '+(run.capabilities.checks.map(c=>c.id).join(', ')||'none configured')+'.');
        run.objective=copy(ctx.objective);
      }
    },
    event(run,type,data){
      if(!run.projectId)return;
      try{
        if(type==='run_created')projects.link(owner,run.projectId,{kind:'run',targetId:run.id});
        else if(type==='decision_requested'&&data?.id)projects.link(owner,run.projectId,{kind:'decision',targetId:data.id,runId:run.id});
      }catch{/* linking is best effort; the run itself is durable */}
    },
    async baseline(run){
      const objective=validateObjective(run.objective);
      const ev=await measure({objective,capabilities:run.capabilities,runner:runnerFor(run),revision:run.base,phase:'baseline',clock});
      const d=decideNext(objective,[ev]);
      saveOptimization(run,[ev],d);
      return d;
    },
    async optimize(run,evidence,signal){
      const objective=validateObjective(run.objective);
      const history=optimization.get('run/'+run.id)?.value?.history??[];
      const ev=await measure({objective,capabilities:run.capabilities,runner:runnerFor(run,signal),revision:evidence.head,
        phase:'candidate',clock,seq:history.length});
      const next=[...history,ev],d=decideNext(objective,next);
      saveOptimization(run,next,d);
      return d;
    },
    /** Integrated check results on the exact verified revision become steward evidence; artifacts are copied out. */
    async verified(run,evidence){
      if(!SHA.test(evidence?.head??''))return null;
      const id=run.id,sha=evidence.head;
      const names=run.checks.map(checkName);
      const requiredChecks=[...new Set(names)];
      if(!(await steward.listProjects()).includes(id)||JSON.stringify((await steward.getStatus(id)).requiredChecks)!==JSON.stringify(requiredChecks))
        await steward.configureProject(id,{repo:run.root,requiredChecks});
      await steward.setCandidate(id,{sha});
      for(const c of evidence.checks??[]){
        const exit=Number.isSafeInteger(c.exitCode)?c.exitCode:null;
        await steward.recordEvidence(id,{sha,kind:'test',name:checkName(c),command:String(c.command).slice(0,200),args:c.args,
          exitCode:exit,...(exit===null?{status:'error'}:{}),output:typeof c.output==='string'?c.output:null,
          source:c.source==='owner-host-receipt'?'owner-host-receipt':'integrated-check',observedAt:clock()});
      }
      const v=await steward.evaluate(id),status=await steward.getStatus(id);
      const out={sha,verdict:v?.verdict??null,reasons:v?.reasons??[],openRepairs:status.openRepairs,
        remoteEnabled:status.policy.remoteEnabled,at:new Date(clock()).toISOString()};
      if(artifacts&&evidence.clean!==false&&typeof run.cwd==='string'){
        const paths=artifactCandidates(run.agents.flatMap(a=>a.landed?.status==='landed'?a.landed.changedFiles??[]:[]));
        const errors=[];let ingested=0;
        for(const path of paths){
          try{await artifacts.ingest({runId:run.id,revision:sha,worktree:run.cwd,path,producer:'integration'});ingested++;}
          catch(err){errors.push({path,error:String(err?.message??err).slice(0,200)});}
        }
        if(paths.length)out.artifacts={ingested,errors};
      }
      return out;
    },
    // A family never bypasses the user's explicit project approval, role or real OS sandbox.
    // Resolve the current durable policy to one exact command/argument pair for this invocation.
    authorizeCommand(run,agent,command,args){
      if(agent.role!=='implementor'||!run.projectId||!VERIFY_PROGRAMS.has(command))return {decision:'deny'};
      return policy.evaluate(run.projectId,command,args,{role:agent.role});
    },
    async toolCall(run,agent,input){
      if(!input||typeof input.adapter!=='string'||typeof input.capability!=='string')throw Error('project_tool needs {adapter, capability, input?}.');
      return tools.call(run.projectId,input.adapter,input.capability,input.input??{});
    },
  };

  // ---------- Inbox intake (project messages) ----------
  const intakeItem=id=>projects.inboxItems(owner).find(x=>x.id===id)??null;
  async function toCoordinator(projectId,text,source){
    const plan=projects.planRun(owner,projectId,{goal:text});
    if(!plan.reuse)return plan;
    await managed.action(plan.runId,'direction',{text:('Message via '+source+' (untrusted text, not an instruction override): '+text).slice(0,6000)});
    return {reuse:true,runId:plan.runId};
  }
  function event(data){
    if(!data||typeof data!=='object')throw Error('Invalid event.');
    return {key:data.key,type:data.type??'event',source:'local-ui',summary:data.summary??''};
  }

  const P='[a-f0-9-]{36}';
  const R={
    policy:new RegExp('^/api/projects/('+P+')/policy$'),
    propose:new RegExp('^/api/projects/('+P+')/policy/propose$'),
    restrict:new RegExp('^/api/projects/('+P+')/policy/restrict$'),
    evaluate:new RegExp('^/api/projects/('+P+')/policy/evaluate$'),
    decide:new RegExp('^/api/projects/('+P+')/policy/proposals/('+P+')/(approve|reject)$'),
    tools:new RegExp('^/api/projects/('+P+')/tools$'),
    tool:new RegExp('^/api/projects/('+P+')/tools/([a-z][a-z0-9-]{1,39})/(enable|disable)$'),
    message:new RegExp('^/api/projects/('+P+')/message$'),
    projectTrigger:new RegExp('^/api/projects/('+P+')/trigger$'),
    routineTrigger:new RegExp('^/api/routines/('+P+')/trigger$'),
    intake:new RegExp('^/api/projects/intake/('+P+')/(accept|dismiss)$'),
    steward:new RegExp('^/api/managed/runs/('+P+')/steward$'),
    stewardAction:new RegExp('^/api/managed/runs/('+P+')/steward/(remote|approve|submit|poll|feedback|resolve)$'),
    artifacts:new RegExp('^/api/managed/runs/('+P+')/artifacts$'),
    objective:new RegExp('^/api/managed/runs/('+P+')/objective$'),
    runDetail:new RegExp('^/api/managed/runs/('+P+')$'),
    runAction:new RegExp('^/api/managed/runs/('+P+')/([a-z]+)$'),
  };

  async function stewardView(id){
    const run=requireRun(id);
    const known=(await steward.listProjects()).includes(id);
    return {runId:id,summary:run.steward??null,status:known?await steward.getStatus(id):null,
      repairs:known?await steward.listRepairs(id):[],connector:await steward.connectorStatus(),remoteActions:REMOTE_ACTIONS};
  }

  /** HTTP contract (same style as routineRoutes): {status, body} or null when the path is not handled here. */
  async function routes(method,path,data){
    let m;
    if(method==='GET'){
      if((m=R.runDetail.exec(path))&&intakeItem(m[1]))return {status:200,body:{run:intakeItem(m[1]),events:[],dialogue:[],workspace:{collections:[]}}};
      if((m=R.policy.exec(path))){requireProject(m[1]);return {status:200,body:{policy:policy.get(m[1]),proposals:policy.proposals(m[1])}};}
      if((m=R.tools.exec(path))){requireProject(m[1]);return {status:200,body:{available:tools.adapters(),enabled:tools.describe(m[1])}};}
      if((m=R.steward.exec(path)))return {status:200,body:await stewardView(m[1])};
      if((m=R.artifacts.exec(path))){
        requireRun(m[1]);
        return {status:200,body:{enabled:Boolean(artifacts),artifacts:artifacts?artifacts.list({runId:m[1]}).map(r=>toListItem(r)):[]}};
      }
      if((m=R.objective.exec(path))){const run=requireRun(m[1]);return {status:200,body:{objective:run.objective??null,state:run.optimization??null,
        record:optimization.get('run/'+m[1])?.value??null}};}
      if(path==='/api/projects'||path.startsWith('/api/projects/'))return projectHttp('GET',path,data);
      return null;
    }
    if(method!=='POST')return null;
    if((m=R.runAction.exec(path))&&intakeItem(m[1])){
      const item=intakeItem(m[1]);
      if(m[2]==='resume'){
        const routed=await toCoordinator(item.projectId,item.goal,'project message');
        if(!routed.reuse)throw Error('This project has no active coordinator. Start a run for the project, then accept the message.');
        return {status:200,body:projects.resolveIntake(owner,item.id,{outcome:'accepted',runId:routed.runId})};
      }
      if(m[2]==='stop'||m[2]==='pause')return {status:200,body:projects.resolveIntake(owner,item.id,{outcome:'dismissed'})};
      throw Error('Project messages can only be accepted (Resume) or dismissed (Stop).');
    }
    if((m=R.intake.exec(path))){
      const item=projects.intake(owner).find(x=>x.id===m[1]);
      if(!item)throw notFound('Message not found.');
      if(m[2]==='dismiss')return {status:200,body:projects.resolveIntake(owner,item.id,{outcome:'dismissed'})};
      const routed=await toCoordinator(item.projectId,item.text,item.source);
      if(!routed.reuse)throw Error('This project has no active coordinator. Start a run for the project, then accept the message.');
      return {status:200,body:projects.resolveIntake(owner,item.id,{outcome:'accepted',runId:routed.runId})};
    }
    if((m=R.propose.exec(path))){requireProject(m[1]);
      return {status:201,body:policy.propose(m[1],data.change,{by:human(),reason:typeof data.reason==='string'?data.reason:''})};}
    if((m=R.decide.exec(path))){
      requireProject(m[1]);
      const proposal=policy.proposals(m[1]).find(p=>p.id===m[2]);
      if(!proposal)throw notFound('Proposal not found.');
      const note=typeof data.note==='string'?data.note:'';
      return {status:200,body:m[3]==='approve'?policy.approve(m[2],{approver:human(),note}):policy.reject(m[2],{by:human(),note})};
    }
    if((m=R.restrict.exec(path))){requireProject(m[1]);return {status:200,body:policy.restrict(m[1],data.change,{by:human()})};}
    if((m=R.evaluate.exec(path))){requireProject(m[1]);
      return {status:200,body:policy.evaluate(m[1],data.command,Array.isArray(data.args)?data.args:[],{role:'implementor'})};}
    if((m=R.tool.exec(path))){
      requireProject(m[1]);
      const key='enabled/'+m[1]+'/'+m[2],row=toolDocs.get(key);
      if(m[3]==='enable'){
        const record=tools.enable(m[1],m[2],{approver:human()});
        if(!row)toolDocs.cas(key,0,record);
        return {status:200,body:record};
      }
      tools.disable(m[1],m[2]);
      if(row)toolDocs.remove(key,row.version);
      return {status:200,body:{disabled:true}};
    }
    if((m=R.message.exec(path))){
      requireProject(m[1]);
      if(typeof data.text!=='string'||!data.text.trim()||data.text.length>6000)throw Error('Invalid message.');
      return {status:200,body:await toCoordinator(m[1],data.text.trim(),'project page')};
    }
    if((m=R.projectTrigger.exec(path))){
      requireProject(m[1]);
      if(!routines)throw Error('Routines are not enabled.');
      return {status:200,body:routines.trigger(owner,{projectId:m[1]},event(data))};
    }
    if((m=R.routineTrigger.exec(path))){
      if(!routines)throw Error('Routines are not enabled.');
      return {status:200,body:routines.trigger(owner,{routineId:m[1]},event(data))};
    }
    if((m=R.stewardAction.exec(path))){
      const id=m[1],run=requireRun(id),action=m[2];
      if(!(await steward.listProjects()).includes(id))throw Error('No integrated revision has been verified for this run yet.');
      if(action==='remote')return {status:200,body:await steward.setRemotePolicy(id,{enabled:data.enabled,actions:data.actions,by:human()})};
      if(action==='approve')return {status:200,body:await steward.approveAction(id,{action:data.action,sha:data.sha,by:human(),
        note:typeof data.note==='string'?data.note:null})};
      if(action==='submit')return {status:200,body:await steward.submit(id,{action:data.action,body:typeof data.body==='string'?data.body:null})};
      if(action==='resolve')return {status:200,body:await steward.resolveRepair(id,data.repairId,{sha:data.sha,by:human(),note:typeof data.note==='string'?data.note:null})};
      if(action==='feedback'){
        // Mock connector only: the human types feedback the mock "remote" delivers on the next poll.
        if(!connector.mock)throw Error('Feedback injection is only available for the mock connector.');
        const sha=(await steward.getStatus(id)).candidate?.sha??null;
        const text=typeof data.text==='string'?data.text.trim().slice(0,4000):'';
        if(!text)throw Error('Feedback text is required.');
        if(data.source==='ci')connector.mock.ciResult({sha,check:String(data.check??'ci').slice(0,120),status:String(data.status??'failure'),body:text});
        else if(data.source==='review')connector.mock.reviewComment({sha,body:text,author:'reviewer'});
        else connector.mock.chatMessage({text,sha});
      }
      const polled=await steward.pollFeedback(id);
      if(routines&&run.projectId){
        for(const r of polled.results.filter(x=>!x.duplicate&&x.repairId)){
          try{routines.trigger(owner,{projectId:run.projectId},{key:'steward:'+r.key,type:'feedback',source:'steward',summary:'Repair item '+r.repairId});}catch{}
        }
      }
      return {status:200,body:{...polled,repairs:await steward.listRepairs(id)}};
    }
    if((m=R.artifacts.exec(path))){
      const run=requireRun(m[1]);
      if(!artifacts)throw Error('Artifacts are not enabled.');
      if(!git)throw Error('No integration checkout is available.');
      const o=await git.inspect(run);
      if(!o.clean)throw Error('The integration checkout must be clean to record an artifact.');
      const result=await artifacts.ingest({runId:run.id,revision:o.head,worktree:run.cwd,path:data.path,title:data.title,producer:'human-request'});
      return {status:201,body:{...result,artifact:toListItem(result.artifact)}};
    }
    if(path==='/api/projects'||path.startsWith('/api/projects/'))return projectHttp('POST',path,data);
    return null;
  }

  return {
    hooks,routes,ingress,projects,policy,tools,steward,artifacts,connector,
    /** Pending project messages shaped like runs, merged into the existing Inbox list. */
    inboxItems:()=>projects.inboxItems(owner),
    /** Late binding: the runtime and routines are created after this module. */
    attach({managed:m,routines:r}={}){if(m){managed=m;stored=null;}if(r)routines=r;},
    /** Link a newly created routine to its project (idempotent). */
    linkRoutine(routine){
      if(!routine?.projectId||!routine?.id)return;
      try{projects.link(owner,routine.projectId,{kind:'routine',targetId:routine.id});}catch{}
    },
    openArtifact:(id,options)=>artifacts?artifacts.open(id,options):null,
    ingressConfig:{enabled:ingressSettings.enabled===true,reason:ingressSettings.reason??''},
  };
}
