// End-to-end checker coverage: the managed runtime (managed-runtime.mjs + managed-checker.mjs),
// the REAL managed-claude provider adapter driven by the deterministic SDK fixture
// (test/fixtures/checker-provider-fixture.mjs), SQLite state, and real temporary Git
// repositories and worktrees (managed-git.mjs + worktreeEvidence).
//
// registerCheckerE2E() is called from test/checker-provider.test.mjs so these tests run under that
// approved check. Loaded on its own (for example by a bare `node --test`), this module registers
// nothing, so the suite never runs twice.
//
// If `git` cannot create repositories on this host (for example inside a nested agent sandbox),
// the tests say so with a diagnostic and use an in-memory Git double with the same interface;
// the independent Mac and Linux runs exercise the real worktrees. The SDK, the sandboxed file
// operation and the shell are test doubles (see the fixture); no model, network or account is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,readdirSync,rmSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {openManagedStore} from '../managed-store.mjs';
import {makeManagedRuntime} from '../managed-runtime.mjs';
import {makeManagedGit} from '../managed-git.mjs';
import {CHECKER_SYSTEM_PROMPT} from '../managed-checker-prompt.mjs';
import {makeFixtureProvider,FIX_TOKEN,FIXED} from './fixtures/checker-provider-fixture.mjs';
import {runCheckers,checkersFor} from '../public/conversation.js';

const PREFIX='mcp__workstreams__';
const CHECK={command:'node',args:['calc.test.mjs']};
const gitUsable=(()=>{
  let d;
  try{d=mkdtempSync(join(tmpdir(),'checker-e2e-probe-'));execFileSync('git',['init','-q'],{cwd:d,stdio:'ignore'});return true;}
  catch{return false;}
  finally{if(d)rmSync(d,{recursive:true,force:true});}
})();
async function until(fn,message,ms=30000){
  const end=Date.now()+ms;
  for(;;){
    const v=await fn();if(v)return v;
    if(Date.now()>end)throw Error(typeof message==='function'?message():message);
    await delay(10);
  }
}
const teamCall=ctx=>async(action,input={})=>{
  const r=await ctx.call('team',{action,input});
  if(r.error)throw Error(action+': '+r.error);
  return r.value;
};

/** In-memory stand-in for managed-git.mjs, used only when real Git is unusable on this host. */
function gitDouble(dir){
  const snaps=new Map(),heads=new Map();let counter=0;
  const hash=()=>(++counter).toString(16).padStart(40,'0');
  const read=root=>Object.fromEntries(readdirSync(root,{withFileTypes:true}).filter(e=>e.isFile()).map(e=>[e.name,readFileSync(join(root,e.name),'utf8')]));
  const put=(root,files)=>{mkdirSync(root,{recursive:true});for(const [k,v] of Object.entries(files))writeFileSync(join(root,k),v);};
  const changed=(a,b)=>[...new Set([...Object.keys(a),...Object.keys(b)])].sort().filter(k=>a[k]!==b[k]);
  return {
    runCheck:null,
    prepare(run){const cwd=join(dir,run.id,'integration');put(cwd,read(run.root));const base=hash();heads.set(run.id,{head:base,landed:[]});return {base,cwd,branch:'integration'};},
    checkout(run,agent){
      const cwd=join(dir,run.id,'agent-'+agent.id),files=read(run.cwd),h=heads.get(run.id);
      put(cwd,files);snaps.set(cwd,{files,landed:h.landed.length});return {cwd,base:h.head,branch:'agent-'+agent.id};
    },
    integrate(run,agent){
      const s=snaps.get(agent.cwd),now=read(agent.cwd),files=changed(s.files,now),h=heads.get(run.id);
      const details={agentId:agent.id,base:agent.base,head:h.head,sourceCommit:hash(),changedFiles:files,untracked:[]};
      if(!files.length)return {...details,status:'noChange',conflicts:[]};
      const occupied=h.landed.slice(s.landed).flat(),conflicts=files.filter(x=>occupied.includes(x));
      if(conflicts.length)return {...details,status:'conflict',conflicts};
      for(const x of files)writeFileSync(join(run.cwd,x),now[x]);
      h.landed.push(files);h.head=hash();
      return {...details,head:h.head,status:'landed',conflicts:[]};
    },
    async verify(run,checks,signal){
      const h=heads.get(run.id),outcomes=[];
      for(const c of checks){const r=await this.runCheck(run.cwd,null,c,signal,120000);outcomes.push({...c,...r,independent:true});if(!r.passed)break;}
      return {base:run.base,head:h.head,clean:true,changedFiles:[],ok:checks.length>0&&outcomes.length===checks.length&&outcomes.every(x=>x.passed),checks:outcomes};
    },
    inspect(run){return {base:run.base,head:heads.get(run.id).head,clean:true,changedFiles:[],diff:'',untracked:[]};},
    async evidence({cwd,base}){
      const s=snaps.get(cwd),now=read(cwd),files=changed(s.files,now);
      const diff=files.map(x=>'--- a/'+x+'\n+++ b/'+x+'\n-'+(s.files[x]??'')+'+'+(now[x]??'')).join('\n');
      return {base,head:base,changedFiles:files,diff,diffTruncated:false,untracked:[],untrackedOmitted:0,empty:!files.length,
        digest:createHash('sha256').update(diff).digest('hex')};
    },
  };
}

/** A committed repository plus one store and Git layer shared by every runtime opened on it (restart = new runtime). */
function setup(t,{runCheck}){
  const d=realpathSync(mkdtempSync(join(tmpdir(),'checker-e2e-')));
  const root=join(d,'repo');mkdirSync(root);
  writeFileSync(join(root,'README.md'),'fixture\n');
  writeFileSync(join(root,'calc.test.mjs'),"import {add} from './calc.mjs';\nif(add(2,3)!==5)throw Error('add is wrong');\n");
  let git,evidence;
  if(gitUsable){
    const g=(...args)=>execFileSync('git',args,{cwd:root,stdio:'ignore'});
    g('init','-q');g('config','user.name','Fixture');g('config','user.email','fixture@example.test');g('add','.');g('-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','fixture');
    git=makeManagedGit({directory:join(d,'teams'),runCheck});
  }else{
    git=gitDouble(join(d,'teams'));git.runCheck=runCheck;evidence=git.evidence;
    t.diagnostic('Real Git is unusable on this host; this run used the in-memory Git double instead of real worktrees.');
  }
  const store=openManagedStore(join(d,'team.sqlite'));
  const runtimes=[];
  t.after(()=>{for(const r of runtimes)r.close();store.close();rmSync(d,{recursive:true,force:true});});
  const open=provider=>{
    const r=makeManagedRuntime({store,provider,git,timers:false,checkerIntervalMs:0,...(evidence?{checkerEvidence:evidence}:{})});
    runtimes.push(r);return r;
  };
  const create=runtime=>runtime.create({title:'Checker e2e',goal:'Implement add() in calc.mjs',path:root,checks:[CHECK],includedOnlyConfirmed:true});
  return {root,store,open,create};
}
const status=(runtime,id)=>{const r=runtime.detail(id).run;return r.status+(r.reason?' ('+r.reason+')':'');};

export function registerCheckerE2E(){
  test('e2e: concurrent checker and implementor, routed feedback, failed integrated check routes a repair, recheck',async t=>{
    let verifications=0,original=null,repair=null;const leadPrompts=[];
    const env=setup(t,{runCheck:async cwd=>{
      verifications++;
      let source='';try{source=readFileSync(join(cwd,'calc.mjs'),'utf8');}catch{}
      return source.includes('a+b')?{exitCode:0,passed:true,output:'add ok'}:{exitCode:1,passed:false,output:'add is wrong: add(2,3)!==5'};
    }});
    const fx=await makeFixtureProvider({behaviors:{async lead(ctx){
      const team=teamCall(ctx),p=ctx.parsed;leadPrompts.push(p);
      const s=await team('team_status'),impls=s.agents.filter(a=>a.role==='implementor');
      if(!impls.length){original=await team('spawn_implementor',{assignment:'Write add() in calc.mjs'});return {text:'Assigned add().'};}
      if(p.lastVerified?.ok===false&&!repair){
        repair=await team('spawn_implementor',{assignment:'Repair add() after the failed integrated check',repairOf:original.agentId});
        return {text:'Assigned a repair.'};
      }
      // Checker feedback is advisory: the lead may request review with a concern open; verification decides.
      if(impls.every(a=>a.status==='landed')&&p.lastVerified?.ok!==true){await team('ready_for_review',{text:'add() integrated'});return {text:'Requested review.'};}
      return {text:'Waiting.'};
    }}});
    assert.equal(fx.provider.supportsCheckers,true,'the real provider declares the checker role');
    const runtime=env.open(fx.provider);
    const {id}=await env.create(runtime);
    const run=await until(()=>{const r=runtime.detail(id).run;return r.status==='review'&&r;},()=>'run did not reach review: '+status(runtime,id));
    assert.equal(run.evidence.ok,true);
    assert.equal(run.checkers.length,2,'one durable checker per implementor, none for the lead');
    const kOrig=run.checkers.find(k=>k.subjectId===original.agentId),kRep=run.checkers.find(k=>k.subjectId===repair.agentId);
    assert.ok(kOrig&&kRep&&kOrig.id!==kRep.id);
    assert.ok(run.checkers.every(k=>k.id!==k.subjectId&&!run.agents.some(a=>a.id===k.id)),'no self-checking');

    // Genuinely concurrent sessions through the real provider adapter.
    assert.ok(fx.overlapped(original.agentId,kOrig.id),'the checker reviewed while its implementor was running');
    // Least privilege at launch: read-only native tools, checker prompt, the subject's checkout.
    const launches=fx.launches.filter(l=>l.role==='checker');
    assert.ok(launches.length>=3,'initial review, recheck after the report, and the repair review');
    for(const l of launches){
      assert.deepEqual(l.allowedTools,['team','repo_list','repo_read'].map(n=>PREFIX+n));
      assert.equal(l.systemPrompt,CHECKER_SYSTEM_PROMPT);
      const subject=run.agents.find(a=>a.id===run.checkers.find(k=>k.id===l.agentId).subjectId);
      assert.equal(l.cwd,subject.cwd,'the checker reads its own implementor\'s checkout');
    }
    // The provider's checker actions reach the runtime (no vocabulary mismatch) and the checker only read.
    const ids=new Set(run.checkers.map(k=>k.id));
    const used=fx.log.filter(e=>ids.has(e.agentId)&&e.type==='tool');
    assert.deepEqual(used.filter(e=>e.error),[],'every checker tool call succeeded');
    assert.ok(used.every(e=>['repo_read','repo_list','team'].includes(e.name)));
    assert.deepEqual([...new Set(used.filter(e=>e.name==='team').map(e=>e.action))].sort(),['report_checked','report_observation']);

    // Direct, evidence-backed feedback; idempotent across the recheck; routed to the lead; carried into the repair.
    assert.equal(kOrig.feedback.length,1,'the same checkpoint id is recorded once across reviews');
    const item=kOrig.feedback[0];
    assert.equal(item.severity,'concern');assert.equal(item.summary,'add() subtracts instead of adding.');
    assert.ok(item.details.includes(FIX_TOKEN));
    assert.deepEqual(item.evidence,[{path:'calc.mjs',line:1,quote:'returns a-b'}]);
    assert.ok(item.uncertainty);
    assert.ok(item.leadNotifiedAt,'routed to the lead when the implementor finished without reading it');
    assert.equal(item.status,'delivered','delivered through the repair implementor prompt');
    assert.ok(kOrig.observations.length>=2,'rechecked after the implementor reported');
    assert.ok(kOrig.observations.every(o=>o.verdict==='concerns'));
    assert.equal(new Set(kOrig.observations.map(o=>o.seq)).size,kOrig.observations.length);
    assert.ok(kRep.observations.length>=1&&kRep.feedback.every(f=>f.severity==='info'),'the repair checker reviewed the fix');
    const events=runtime.detail(id).events;
    assert.ok(events.some(e=>e.type==='checker_feedback_routed'&&e.data.why==='implementor finished before receiving it'));
    assert.ok(leadPrompts.some(p=>p.checkerAttention?.some(x=>x.id===item.id)),'the lead saw the open concern');

    // An independent integrated test failure still routes a repair, and only a passing re-verification enables review.
    const failed=events.findIndex(e=>e.type==='verification_failed');
    const spawned=events.findIndex(e=>e.type==='implementor_spawned'&&e.data.agentId===repair.agentId);
    assert.ok(failed>=0&&spawned>failed,'repair assigned after the failed integrated check');
    assert.equal(verifications,2);
    assert.ok(leadPrompts.some(p=>p.lastVerified?.ok===false&&p.lastVerified.checks[0].output.includes('add is wrong')));
    assert.equal(run.agents.find(a=>a.id===repair.agentId).repairOf,original.agentId);
    assert.ok(fx.log.some(e=>e.agentId===repair.agentId&&e.type==='wrote'&&e.repair===true),'the repair prompt carried the checker feedback');
    assert.equal(readFileSync(join(run.cwd,'calc.mjs'),'utf8'),FIXED);

    // The UI reads the runtime shape: checker feedback under the implementor it checks.
    const ui=runCheckers(run,{});
    const [view]=checkersFor(ui,original.agentId);
    assert.ok(view,'checker shown under its implementor');
    const concern=view.observations.find(o=>o.severity==='concern');
    assert.equal(concern.summary,'add() subtracts instead of adding.');
    assert.ok(concern.feedback.includes(FIX_TOKEN));
    assert.deepEqual(concern.evidence,['calc.mjs:1 — returns a-b']);
    assert.equal(concern.delivered,'Sent to the implementor and lead.');
    assert.ok(view.observations.some(o=>/^Review: concerns raised/.test(o.summary)));
    assert.equal(checkersFor(ui,repair.agentId).length,1);
    // Native session inspection accepts checker ids (the fixture SDK has no transcript to return).
    assert.ok(kOrig.sessionId,'the checker native session id is recorded');
    await assert.rejects(async()=>runtime.inspectSession(id,kOrig.id),e=>/native session/.test(e.message)&&!/does not belong/.test(e.message));
    await assert.rejects(async()=>runtime.inspectSession(id,'not-an-agent'),/does not belong/);
  });

  test('e2e: restart mid-review leaves the checker interrupted, never self-resumes, then resumes without duplicate reviews',async t=>{
    const env=setup(t,{runCheck:async()=>({exitCode:0,passed:true,output:'ok'})});
    let requested=false;
    const lead=async ctx=>{
      const team=teamCall(ctx),s=await team('team_status'),impls=s.agents.filter(a=>a.role==='implementor');
      if(!impls.length){await team('spawn_implementor',{assignment:'Write add() in calc.mjs'});return {text:'Assigned.'};}
      for(const a of impls)if(['interrupted','blocked','failed'].includes(a.status))await team('wake_agent',{agentId:a.id});
      if(impls.every(a=>a.status==='landed')&&!requested){requested=true;await team('ready_for_review',{text:'Landed.'});}
      return {text:'Coordinating.'};
    };
    const fx1=await makeFixtureProvider({options:{overlapMs:10000},behaviors:{lead,async checker(ctx){
      ctx.emit({type:'checker_blocked'});
      await ctx.waitFor(e=>e.type==='release',10000);
      return {text:'released'};
    }}});
    const first=env.open(fx1.provider);
    const {id}=await env.create(first);
    await until(()=>fx1.log.some(e=>e.type==='checker_blocked'),()=>'checker did not start: '+status(first,id));
    const before=first.detail(id).run,impl=before.agents.find(a=>a.role==='implementor');
    assert.equal(before.checkers[0].status,'running');
    assert.equal(impl.status,'running','implementor and checker are live together');
    const seq=before.checkers[0].runningSeq;
    first.close();
    fx1.emit({type:'release'});fx1.emit({type:'observed',target:impl.id});
    // Simulate a hard crash mid-review on top of the clean shutdown.
    const saved=env.store.load().find(r=>r.id===id);
    saved.status='working';saved.checkers[0].status='running';saved.checkers[0].runningSeq=seq;env.store.save(saved);
    const startedBefore=env.store.events(id).filter(e=>e.type==='checker_started').length;

    const fx2=await makeFixtureProvider({behaviors:{lead}});
    const second=env.open(fx2.provider);
    let run=second.detail(id).run;
    assert.equal(run.status,'paused');
    assert.equal(run.checkers.length,1);
    assert.equal(run.checkers[0].status,'interrupted');assert.equal(run.checkers[0].runningSeq,null);
    assert.ok(second.detail(id).events.some(e=>e.type==='restart_interrupted'));
    await delay(100);
    assert.equal(fx2.launches.length,0,'nothing resumes by itself after restart');
    await second.action(id,'resume');
    run=await until(()=>{const r=second.detail(id).run;return r.status==='review'&&r;},()=>'resumed run did not reach review: '+status(second,id));
    const k=run.checkers[0];
    assert.equal(run.checkers.length,1,'no duplicate checker after restart');
    const after=second.detail(id).events.filter(e=>e.type==='checker_started').slice(startedBefore).map(e=>e.data.seq);
    assert.ok(after.length>=1,'the pending review ran after resume');
    assert.equal(new Set(after).size,after.length,'no checkpoint was reviewed twice after restart');
    assert.ok(after.every(s=>s>=seq),'no older checkpoint was replayed');
    assert.equal(new Set(k.observations.map(o=>o.seq)).size,k.observations.length);
    assert.equal(k.feedback.filter(f=>f.summary==='add() subtracts instead of adding.').length,1);
    assert.equal(k.status,'idle');
    assert.ok(fx2.overlapped(impl.id,k.id),'after resume the checker again ran alongside its implementor');
    // Advisory, not a veto: the open concern did not block the verified review.
    assert.equal(run.evidence.ok,true);
  });
}
