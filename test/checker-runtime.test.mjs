// Runtime coverage for concurrent read-only checkers (managed-checker.mjs + managed-runtime.mjs).
// Dependency-free: node:test, node: builtins, a deterministic provider fixture, temp directories.
// Real temporary Git repositories and worktrees (managed-git.mjs + worktreeEvidence) are used
// whenever `git` can create repositories on this host. Only if it cannot (for example inside an
// agent sandbox that forbids creating .git directories) do the end-to-end tests fall back to an
// in-memory Git double with the same interface; that is reported as a diagnostic and the
// real-Git evidence test is skipped, never silently passed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,readdirSync,rmSync,realpathSync,symlinkSync,statSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {openManagedStore} from '../managed-store.mjs';
import {makeManagedRuntime} from '../managed-runtime.mjs';
import {makeManagedGit} from '../managed-git.mjs';
import {createChecker,addCheckpoint,pendingCheckpoint,recordFeedback,recordObservation,normalizeFeedback,deliverTo,
  checkerAttention,checkerSummary,openFeedback,worktreeEvidence,BOUNDS,CHECKER_TOOLS} from '../managed-checker.mjs';

const gitUsable=(()=>{
  let d;
  try{d=mkdtempSync(join(tmpdir(),'checker-git-probe-'));execFileSync('git',['init','-q'],{cwd:d,stdio:'ignore'});return true;}
  catch{return false;}
  finally{if(d)rmSync(d,{recursive:true,force:true});}
})();
const check={command:'node',args:['check.mjs']};
const gate=()=>{let open;const promise=new Promise(r=>{open=r;});return {open,promise};};
const done=(text='done')=>({text,usage:{tokens:4,costUsd:0}});
const write=(cwd,path,text)=>writeFileSync(join(cwd,path),text);
const aborted=signal=>new Promise((_,reject)=>{
  if(signal.aborted)reject(signal.reason);else signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
});
async function until(fn,message='Timed out',ms=20000){
  const end=Date.now()+ms;
  for(;;){const v=await fn();if(v)return v;if(Date.now()>end)throw Error(message);await delay(10);}
}
async function poll(fn,signal,ms=20000){
  const end=Date.now()+ms;
  for(;;){
    if(signal?.aborted)throw signal.reason??Error('aborted');
    const v=await fn();if(v)return v;
    if(Date.now()>end)throw Error('poll timed out');
    await delay(10);
  }
}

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

/**
 * Deterministic provider fixture: one handler per role. The provider declares checker support,
 * exactly like a real provider that implements the read-only checker role.
 */
function fixture(t,{lead,implementor,checker,runCheck,checkerIntervalMs=60000,supportsCheckers=true}={}){
  const d=realpathSync(mkdtempSync(join(tmpdir(),'checker-runtime-test-')));
  const root=join(d,'user');mkdirSync(root);
  writeFileSync(join(root,'one.txt'),'one\n');writeFileSync(join(root,'two.txt'),'two\n');
  writeFileSync(join(root,'check.mjs'),'console.log("fixture");\n');
  const verify=runCheck??(async()=>({exitCode:0,passed:true,output:'independent output'}));
  let git,evidence;
  if(gitUsable){
    const g=(...args)=>execFileSync('git',args,{cwd:root,stdio:'ignore'});
    g('init','-q');g('config','user.name','Fixture');g('config','user.email','fixture@example.test');g('add','.');g('-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','fixture');
    git=makeManagedGit({directory:join(d,'teams'),runCheck:verify});
  }else{
    git=gitDouble(join(d,'teams'));git.runCheck=verify;evidence=git.evidence;
    t.diagnostic('Real Git is unusable on this host; this run used the in-memory Git double.');
  }
  const calls=[];
  const handlers={lead,implementor,checker};
  const provider={supportsCheckers,async run(options){
    calls.push(options);
    const h=handlers[options.agent.role];
    if(!h)throw Error('Unexpected role '+options.agent.role);
    return h(options);
  }};
  const store=openManagedStore(join(d,'team.sqlite'));
  const runtime=makeManagedRuntime({store,provider,git,timers:false,checkerIntervalMs,...(evidence?{checkerEvidence:evidence}:{})});
  t.after(()=>{runtime.close();store.close();rmSync(d,{recursive:true,force:true});});
  return {runtime,store,git,evidence,provider,calls,d,root,
    create:input=>runtime.create({title:'Checker fixture',goal:'Change files with a live checker',path:root,checks:[check],...input}),
    current:id=>runtime.detail(id).run,
    events:id=>runtime.detail(id).events,
    checkerCalls:()=>calls.filter(c=>c.agent.role==='checker'),
  };
}

test('concurrent read-only checkers review live implementors; evidence-backed feedback drives a repair before landing',async t=>{
  const both=gate(),checkerRuns=[],subjectStatusAtFirstCheck=[],implementorSaw=new Map(),spawned=[];
  let leadRound=0,reviewed=false,inflight=0,maxInflight=0,sharedNote;
  const f=fixture(t,{
    lead:async({tools:{invoke}})=>{
      if(++leadRound===1){
        await invoke('coordination_write',{action:'put',collection:'conventions',key:'style',value:{text:'Replace placeholders.'}});
        spawned.push(await invoke('spawn_implementor',{assignment:'one.txt'}),await invoke('spawn_implementor',{assignment:'two.txt'}));
      }else{
        const s=await invoke('team_status');
        assert.ok(Array.isArray(s.checkers));
        if(!reviewed&&s.agents.filter(a=>a.status==='landed').length===2){reviewed=true;await invoke('ready_for_review',{text:'Both fixed'});}
      }
      return done();
    },
    implementor:async({agent,cwd,tools:{invoke},signal})=>{
      write(cwd,agent.assignment,'BUG\n');
      assert.equal((await invoke('request_check',{text:'First draft'})).queued,true);
      const fb=await poll(async()=>{const r=await invoke('read_feedback');return r.feedback.length&&r.feedback;},signal);
      implementorSaw.set(agent.assignment,fb);
      write(cwd,agent.assignment,agent.assignment+' fixed\n');
      await invoke('report_landed',{text:'Replaced the placeholder per checker feedback.'});
      return done();
    },
    checker:async options=>{
      const {tools:{invoke},evidence,signal}=options;
      checkerRuns.push(options);inflight++;maxInflight=Math.max(maxInflight,inflight);
      try{
        const s=await invoke('team_status');
        sharedNote=(await invoke('coordination_query',{action:'get',collection:'conventions',key:'style'}))?.value?.text;
        const file=evidence.changedFiles[0];
        if(evidence.diff.includes('BUG')){
          subjectStatusAtFirstCheck.push(s.subject.status);
          if(inflight>=2)both.open();
          await Promise.race([both.promise,aborted(signal)]);
          const sent=await invoke('send_feedback',{severity:'concern',key:'placeholder',summary:'Placeholder BUG left in '+file,
            suggestion:'Replace BUG with the intended content.',uncertainty:'The intended text is not specified.',evidence:[{path:file,line:1,quote:'BUG'}]});
          assert.equal(sent.deliveredTo,'implementor');
          await invoke('record_observation',{verdict:'concerns',summary:'A placeholder remains.'});
        }else{
          await invoke('record_observation',{verdict:'ok',summary:'Placeholder replaced.',resolves:s.checker.openFeedback.map(x=>x.id)});
        }
      }finally{inflight--;}
      return {text:'reviewed',usage:{tokens:3,costUsd:0}};
    },
  });
  const {id}=await f.create();
  const run=await until(()=>f.current(id).status==='review'&&f.current(id),'run did not reach review');
  // Genuinely concurrent: both checkers were in flight together while both implementors were still running.
  assert.equal(maxInflight,2);
  assert.deepEqual(subjectStatusAtFirstCheck,['running','running']);
  assert.equal(sharedNote,'Replace placeholders.');
  // One durable checker per implementor; none for the lead; never itself.
  const implementors=run.agents.filter(a=>a.role==='implementor');
  assert.equal(run.checkers.length,2);
  assert.deepEqual(run.checkers.map(k=>k.subjectId).sort(),implementors.map(a=>a.id).sort());
  assert.ok(run.checkers.every(k=>k.id!==k.subjectId&&!run.agents.some(a=>a.id===k.id)));
  assert.deepEqual(spawned.map(s=>s.checkerId).sort(),run.checkers.map(k=>k.id).sort());
  // Read-only provider contract: subject worktree, no commands, distinct identity.
  for(const o of checkerRuns){
    const subject=implementors.find(a=>a.id===o.agent.subjectId);
    assert.equal(o.agent.role,'checker');assert.equal(o.readOnly,true);
    assert.equal(o.cwd,subject.cwd);assert.equal(o.subject.cwd,subject.cwd);
    assert.deepEqual(o.limits.commands,[]);assert.deepEqual(o.limits.checks,[]);
    assert.notEqual(o.agent.id,subject.id);
    assert.equal(JSON.parse(o.prompt).role,'checker');
  }
  // Direct feedback with evidence reached each implementor, which repaired before landing.
  for(const file of ['one.txt','two.txt']){
    const fb=implementorSaw.get(file);
    assert.equal(fb[0].severity,'concern');assert.deepEqual(fb[0].evidence,[{path:file,line:1,quote:'BUG'}]);
    assert.match(fb[0].suggestion,/Replace BUG/);
    assert.equal(readFileSync(join(run.cwd,file),'utf8'),file+' fixed\n');
  }
  // Recheck closed the loop: items resolved, observations recorded per seq.
  for(const k of run.checkers){
    assert.equal(openFeedback(k).length,0);
    assert.deepEqual(k.observations.map(o=>o.verdict),['concerns','ok']);
    assert.equal(new Set(k.observations.map(o=>o.seq)).size,k.observations.length);
    assert.equal(k.status,'idle');assert.equal(k.checkedSeq,k.seq);
    assert.ok(k.usage.turns>=2);
  }
  assert.equal(run.evidence.ok,true);
  const types=f.events(id).map(e=>e.type);
  for(const type of ['checker_assigned','checker_started','checker_feedback','checker_observation','checker_observed'])assert.ok(types.includes(type),type);
  assert.ok(run.usage.turns>=run.checkers.reduce((s,k)=>s+k.usage.turns,0)+3);
});

test('feedback is not lost when the implementor finishes first: blocker goes to the lead and is carried into a repair',async t=>{
  let leadRound=0,original,repair,reviewed=false;const leadReasons=[],leadAttention=[];
  const f=fixture(t,{
    lead:async({prompt,tools:{invoke}})=>{
      const p=JSON.parse(prompt);leadReasons.push(...p.eventReasons);
      if(p.checkerAttention)leadAttention.push(...p.checkerAttention);
      if(++leadRound===1){original=await invoke('spawn_implementor',{assignment:'one.txt'});return done();}
      const s=await invoke('team_status');
      if(!repair&&p.checkerAttention?.some(x=>x.severity==='blocker'))
        repair=await invoke('spawn_implementor',{assignment:'Repair one.txt per checker blocker',repairOf:original.agentId});
      else if(repair&&!reviewed&&s.agents.filter(a=>a.role==='implementor').every(a=>a.status==='landed')){
        reviewed=true;await invoke('ready_for_review',{text:'Repair landed'});
      }
      return done();
    },
    implementor:async({agent,prompt,cwd,tools:{invoke}})=>{
      if(agent.assignment==='one.txt'){
        write(cwd,'one.txt','unsafe\n');
        await invoke('report_landed',{text:'Done quickly.'});
      }else{
        const p=JSON.parse(prompt);
        assert.equal(p.checkerFeedback.items[0].severity,'blocker');
        assert.match(p.checkerFeedback.items[0].summary,/unsafe/);
        write(cwd,'one.txt','safe\n');
        await invoke('report_landed',{text:'Repaired per checker.'});
      }
      return done();
    },
    checker:async({agent,evidence,tools:{invoke},signal})=>{
      const s=await invoke('team_status');
      if(evidence.diff.includes('+unsafe')){
        // Wait until the implementor's session has ended, then report a material blocker.
        await poll(async()=>(await invoke('team_status')).subject.status!=='running',signal);
        const sent=await invoke('send_feedback',{severity:'blocker',summary:'one.txt contains unsafe content',
          evidence:[{path:'one.txt',quote:'unsafe'}],suggestion:'Replace it with safe content.'});
        assert.equal(sent.deliveredTo,'lead');
        await invoke('record_observation',{verdict:'blocker',summary:'Unsafe content landed.'});
      }else await invoke('record_observation',{verdict:'ok',summary:'Looks fine.'});
      assert.equal(s.checker.id,agent.id);
      return done('checked');
    },
  });
  const {id}=await f.create();
  const run=await until(()=>f.current(id).status==='review'&&f.current(id),'run did not reach review');
  const first=run.checkers.find(k=>k.subjectId===original.agentId);
  const blocker=first.feedback.find(x=>x.severity==='blocker');
  assert.ok(blocker.leadNotifiedAt,'blocker routed to the lead');
  assert.equal(blocker.status,'delivered','carried into the repair implementor prompt');
  assert.ok(leadReasons.some(r=>/^Checker blocker for implementor/.test(r)&&r.includes(original.agentId)));
  assert.ok(leadAttention.some(x=>x.id===blocker.id));
  const repairAgent=run.agents.find(a=>a.id===repair.agentId);
  assert.equal(repairAgent.repairOf,original.agentId);
  // The repair has its own, distinct checker.
  const second=run.checkers.find(k=>k.subjectId===repair.agentId);
  assert.ok(second&&second.id!==first.id&&second.id===repair.checkerId);
  assert.equal(readFileSync(join(run.cwd,'one.txt'),'utf8'),'safe\n');
  assert.ok(f.events(id).some(e=>e.type==='checker_feedback_routed'&&e.data.why==='implementor is not running'));
});

test('feedback the implementor never read is routed to the lead when it finishes',async t=>{
  let sent=false,leadRound=0,reviewed=false,id;const leadReasons=[];
  const f=fixture(t,{
    lead:async({prompt,tools:{invoke}})=>{
      leadReasons.push(...JSON.parse(prompt).eventReasons);
      if(++leadRound===1){await invoke('spawn_implementor',{assignment:'one.txt'});return done();}
      const s=await invoke('team_status');
      if(!reviewed&&s.agents.some(a=>a.status==='landed')&&s.checkers.every(k=>k.status==='idle'&&k.checkedSeq===k.seq)){
        reviewed=true;await invoke('ready_for_review',{text:'Landed'});
      }
      return done();
    },
    implementor:async({cwd,tools:{invoke},signal})=>{
      write(cwd,'one.txt','draft\n');
      await invoke('request_check',{});
      await poll(()=>sent,signal);
      await invoke('report_landed',{text:'Finished without reading feedback.'});
      return done();
    },
    checker:async({evidence,tools:{invoke}})=>{
      if(!sent){
        const r=await invoke('send_feedback',{severity:'concern',key:'naming',summary:'Draft text is a placeholder',evidence:[{path:'one.txt',quote:'draft'}]});
        assert.equal(r.deliveredTo,'implementor');
        // A concern for a running implementor goes to the implementor, not (yet) to the lead.
        assert.equal(f.current(id).checkers[0].feedback[0].leadNotifiedAt,null);
        sent=true;
      }
      await invoke('record_observation',{verdict:evidence.diff.includes('draft')?'concerns':'ok',summary:'Reviewed.'});
      return done();
    },
  });
  ({id}=await f.create());
  const run=await until(()=>f.current(id).status==='review'&&f.current(id),'run did not reach review');
  const item=run.checkers[0].feedback[0];
  assert.equal(item.status,'open');assert.ok(item.leadNotifiedAt);
  assert.ok(leadReasons.some(r=>/finished before receiving it/.test(r)&&r.includes(item.id)));
  assert.ok(f.events(id).some(e=>e.type==='checker_feedback_routed'&&e.data.why==='implementor finished before receiving it'));
});

test('an independent integrated check failure still routes repair while checkers are active',async t=>{
  let verifications=0,leadRound=0,first,repair;const requested=new Set();
  const f=fixture(t,{
    runCheck:async()=>++verifications===1?{exitCode:1,passed:false,output:'integrated test failed'}:{exitCode:0,passed:true,output:'ok'},
    lead:async({prompt,tools:{invoke}})=>{
      const p=JSON.parse(prompt);
      if(++leadRound===1){first=await invoke('spawn_implementor',{assignment:'one.txt'});return done();}
      const s=await invoke('team_status'),impls=s.agents.filter(a=>a.role==='implementor');
      if(p.lastVerified?.ok===false&&!repair)
        repair=await invoke('spawn_implementor',{assignment:'Repair one.txt after the failed integrated check',repairOf:first.agentId});
      else if(impls.every(a=>a.status==='landed')&&!requested.has(impls.length)&&(impls.length===1?!p.lastVerified:true)){
        requested.add(impls.length);await invoke('ready_for_review',{text:'Ready'});
      }
      return done();
    },
    implementor:async({agent,prompt,cwd,tools:{invoke}})=>{
      const p=JSON.parse(prompt);
      if(agent.assignment==='one.txt')write(cwd,'one.txt','broken\n');
      else{assert.equal(p.lastFailedVerification.checks[0].output,'integrated test failed');write(cwd,'one.txt','repaired\n');}
      await invoke('report_landed',{text:'Changed one.txt'});
      return done();
    },
    checker:async({tools:{invoke}})=>{await invoke('record_observation',{verdict:'ok',summary:'No issues seen.'});return done();},
  });
  const {id}=await f.create();
  const run=await until(()=>f.current(id).status==='review'&&f.current(id),'run did not reach review');
  assert.equal(verifications,2);assert.equal(run.evidence.ok,true);
  assert.ok(f.events(id).some(e=>e.type==='verification_failed'));
  assert.equal(run.agents.find(a=>a.id===repair.agentId).repairOf,first.agentId);
  assert.equal(run.checkers.length,2);
  const repairCheck=f.checkerCalls().find(o=>o.agent.subjectId===repair.agentId);
  assert.equal(JSON.parse(repairCheck.prompt).lastFailedVerification.checks[0].output,'integrated test failed');
  assert.equal(readFileSync(join(run.cwd,'one.txt'),'utf8'),'repaired\n');
});

test('provider quota during a checker pauses the run; resume re-runs the same checkpoint idempotently',async t=>{
  let checkerCall=0,leadRound=0,reviewed=false;const seqs=[],duplicates=[];
  const f=fixture(t,{
    lead:async({tools:{invoke}})=>{
      if(++leadRound===1){await invoke('spawn_implementor',{assignment:'one.txt'});return done();}
      const s=await invoke('team_status');
      if(!reviewed&&s.agents.some(a=>a.status==='landed')&&s.checkers.every(k=>k.status==='idle'&&k.checkedSeq===k.seq)){
        reviewed=true;await invoke('ready_for_review',{text:'Landed and checked'});
      }
      return done();
    },
    implementor:async({cwd,tools:{invoke}})=>{write(cwd,'one.txt','new\n');await invoke('report_landed',{text:'Changed'});return done();},
    checker:async({prompt,tools:{invoke},signal})=>{
      checkerCall++;seqs.push(JSON.parse(prompt).checkpoint.seq);
      await poll(async()=>(await invoke('team_status')).subject.status==='landed',signal);
      const r=await invoke('send_feedback',{severity:'info',key:'k1',summary:'Consider a trailing comment.'});
      duplicates.push(r.duplicate);
      if(checkerCall===1)throw Object.assign(Error('Claude reported a usage limit.'),{quota:true});
      await invoke('record_observation',{verdict:'ok',summary:'Fine.'});
      return done();
    },
  });
  const {id}=await f.create();
  const paused=await until(()=>f.current(id).status==='paused'&&f.current(id),'quota did not pause the run');
  assert.match(paused.reason,/quota/);
  assert.equal(paused.checkers[0].status,'interrupted');
  assert.ok(paused.checkers[0].checkedSeq<paused.checkers[0].seq,'checkpoint still pending');
  await delay(50);assert.equal(checkerCall,1,'no fallback or retry while paused');
  await f.runtime.action(id,'resume');
  const run=await until(()=>f.current(id).status==='review'&&f.current(id),'run did not reach review after resume');
  assert.equal(checkerCall,2);assert.deepEqual(seqs,[seqs[0],seqs[0]]);
  assert.deepEqual(duplicates,[false,true]);
  const k=run.checkers[0];
  assert.equal(k.feedback.length,1);assert.equal(k.observations.length,1);assert.equal(k.observations[0].seq,seqs[0]);
});

test('restart: a crashed checker is interrupted, not resumed by itself, and runs exactly once after resume',async t=>{
  const running=gate();
  const f=fixture(t,{
    lead:async({tools:{invoke}})=>{
      const s=await invoke('team_status');
      if(!s.agents.some(a=>a.role==='implementor'))await invoke('spawn_implementor',{assignment:'one.txt'});
      return done();
    },
    implementor:async({cwd,tools:{invoke},signal})=>{write(cwd,'one.txt','work\n');await invoke('request_check',{});return aborted(signal);},
    checker:async({signal})=>{running.open();return aborted(signal);},
  });
  const {id}=await f.create();
  await running.promise;
  const seq=await until(()=>f.current(id).checkers[0]?.runningSeq);
  f.runtime.close();
  // Simulate a hard crash mid-review on top of the clean shutdown.
  const saved=f.store.load().find(r=>r.id===id);
  saved.status='working';saved.checkers[0].status='running';saved.checkers[0].runningSeq=seq;f.store.save(saved);
  const calls=[];let inflight=0,maxInflight=0;
  const provider={supportsCheckers:true,async run(o){
    calls.push(o);
    if(o.agent.role!=='checker')return done();
    inflight++;maxInflight=Math.max(maxInflight,inflight);
    try{await delay(20);await o.tools.invoke('record_observation',{verdict:'ok',summary:'Reviewed after restart.'});}
    finally{inflight--;}
    return done();
  }};
  const reopened=makeManagedRuntime({store:f.store,provider,git:f.git,timers:false,checkerIntervalMs:60000,...(f.evidence?{checkerEvidence:f.evidence}:{})});
  try{
    let run=reopened.detail(id).run;
    assert.equal(run.status,'paused');assert.equal(run.checkers[0].status,'interrupted');assert.equal(run.checkers[0].runningSeq,null);
    assert.ok(reopened.detail(id).events.some(e=>e.type==='restart_interrupted'));
    await delay(50);assert.equal(calls.length,0,'nothing resumes by itself');
    await reopened.action(id,'resume');
    run=await until(()=>{const r=reopened.detail(id).run;return r.checkers[0].checkedSeq===seq&&r.checkers[0].status==='idle'&&r;},'checker did not re-run');
    await delay(100);
    const checks=calls.filter(o=>o.agent.role==='checker');
    assert.equal(checks.length,1);assert.equal(maxInflight,1);
    assert.equal(JSON.parse(checks[0].prompt).checkpoint.seq,seq);
    assert.equal(run.checkers[0].observations.length,1);
    assert.equal(reopened.detail(id).run.checkers.length,1,'no duplicate checker after restart');
  }finally{reopened.close();}
});

test('role permissions, opt-out, checker failure isolation, lead recheck and cancellation',async t=>{
  let leadRound=0,one,two,rechecked=false,stopped=false,checkerCall=0;const forbidden=[];
  const f=fixture(t,{
    lead:async({prompt,tools:{invoke}})=>{
      const reasons=JSON.parse(prompt).eventReasons.join('\n');
      if(++leadRound===1){
        await assert.rejects(invoke('send_feedback',{severity:'info',summary:'x'}),/not available/);
        await assert.rejects(invoke('record_observation',{verdict:'ok',summary:'x'}),/not available/);
        one=await invoke('spawn_implementor',{assignment:'one.txt'});
        two=await invoke('spawn_implementor',{assignment:'two.txt',checker:false});
        assert.ok(one.checkerId);assert.equal(two.checkerId,undefined);
        await assert.rejects(invoke('redirect_agent',{agentId:one.checkerId,assignment:'x'}),/follows its implementor/);
      }
      if(/failed repeatedly/.test(reasons)&&!rechecked){
        rechecked=true;
        assert.equal((await invoke('wake_agent',{agentId:one.checkerId,text:'Retry after transient failure'})).status,'idle');
      }
      if(/Checker blocker/.test(reasons)&&!stopped){stopped=true;await invoke('stop_agent',{agentId:one.agentId});}
      return done();
    },
    implementor:async({agent,cwd,tools:{invoke},signal})=>{
      if(agent.assignment==='two.txt'){
        assert.equal((await invoke('request_check',{})).queued,false);
        await assert.rejects(invoke('send_feedback',{severity:'info',summary:'self'}),/not available/);
        write(cwd,'two.txt','two changed\n');await invoke('report_landed',{text:'Done'});return done();
      }
      write(cwd,'one.txt','one changed\n');await invoke('request_check',{});
      return aborted(signal);
    },
    checker:async({tools:{invoke},signal})=>{
      if(++checkerCall<=2)throw Error('transient checker failure');
      for(const [name,input] of [['report_landed',{text:'x'}],['report_blocked',{text:'x'}],['coordination_write',{action:'put',collection:'notes',key:'k',value:1}],
        ['spawn_implementor',{assignment:'x'}],['ready_for_review',{text:'x'}],['complete_goal',{text:'x'}],['request_decision',{kind:'scope',text:'x'}],
        ['read_feedback',{}],['request_check',{}],['stop_agent',{agentId:one.agentId}],['inspect_changes',{}],['project_tool',{}]]){
        await assert.rejects(invoke(name,input),/not available/);forbidden.push(name);
      }
      await assert.rejects(invoke('send_feedback',{severity:'info',summary:'x',approved:true}),/Invalid team tool input/);
      await assert.rejects(invoke('send_feedback',{severity:'info',summary:'x',verdict:'approve'}),/Unexpected checker feedback/);
      await assert.rejects(invoke('record_observation',{verdict:'approved',summary:'x'}),/verdict/);
      await invoke('send_feedback',{severity:'blocker',summary:'Change is incomplete',evidence:[{path:'one.txt'}]});
      return aborted(signal);
    },
  });
  const {id}=await f.create({limits:{maxRetries:1}});
  const run=await until(()=>{const r=f.current(id);return r.checkers[0]?.status==='stopped'&&r.agents.find(a=>a.id===two?.agentId)?.status==='landed'&&r;},'checker was not stopped');
  assert.equal(run.checkers.length,1);assert.equal(run.checkers[0].subjectId,one.agentId);
  assert.equal(run.agents.find(a=>a.id===one.agentId).status,'stopped');
  assert.equal(f.events(id).filter(e=>e.type==='checker_failed').length,2);
  assert.ok(!['failed','paused'].includes(run.status),'a checker failure does not stop the run');
  assert.equal(forbidden.length,12);assert.ok(forbidden.includes('complete_goal'));assert.equal(checkerCall,3);
  assert.equal(run.checkers[0].checkedSeq,run.checkers[0].seq,'stopping drops pending checkpoints');
  assert.ok(f.checkerCalls().every(o=>o.agent.subjectId===one.agentId));
});

test('backpressure: checker sessions use their own pool and coalesce, never starving implementors',async t=>{
  let leadRound=0,reviewed=false,checkerARunning=false,bStarted=false,aInflight=0,bStartedDuringCheckerA=null;
  const f=fixture(t,{
    lead:async({tools:{invoke}})=>{
      if(++leadRound===1){await invoke('spawn_implementor',{assignment:'one.txt'});await invoke('spawn_implementor',{assignment:'two.txt'});return done();}
      const s=await invoke('team_status');
      if(!reviewed&&s.agents.filter(a=>a.status==='landed').length===2){reviewed=true;await invoke('ready_for_review',{text:'Both'});}
      return done();
    },
    implementor:async({agent,cwd,tools:{invoke},signal,onHeartbeat})=>{
      if(agent.assignment==='two.txt'){bStarted=true;bStartedDuringCheckerA=aInflight>0;write(cwd,'two.txt','2\n');await invoke('report_landed',{text:'ok'});return done();}
      write(cwd,'one.txt','1\n');await invoke('request_check',{});
      await poll(()=>checkerARunning,signal);
      for(let i=0;i<3;i++){await invoke('request_check',{text:'again '+i});onHeartbeat();}
      write(cwd,'one.txt','1 final\n');
      await invoke('report_landed',{text:'ok'});
      return done();
    },
    checker:async({agent,tools:{invoke},signal})=>{
      const s=await invoke('team_status');
      if(s.subject.assignment==='one.txt'){
        aInflight++;checkerARunning=true;
        try{if(s.checker.checkedSeq===0)await poll(()=>bStarted,signal);}finally{aInflight--;}
      }
      await invoke('record_observation',{verdict:'ok',summary:'ok'});
      return done(agent.id);
    },
  });
  const {id}=await f.create({limits:{concurrency:1}});
  const run=await until(()=>f.current(id).status==='review'&&f.current(id),'run did not reach review');
  assert.equal(bStartedDuringCheckerA,true,'queued implementor started while a checker was running');
  const a=run.checkers.find(k=>k.subjectId===run.agents.find(x=>x.assignment==='one.txt').id);
  const aCalls=f.checkerCalls().filter(o=>o.agent.id===a.id);
  assert.equal(aCalls.length,2,'pending checkpoints coalesced into one follow-up review');
  const last=a.checkpoints.at(-1);
  assert.equal(last.kind,'report');assert.ok(last.coalesced>=3);
  assert.equal(a.seq,2);
});

test('progress checkpoints skip unchanged or empty evidence without a model session',async t=>{
  let id,leadRound=0,reviewed=false,checkerCalls=0;
  const settled=()=>{if(!id)return false;const k=f.current(id).checkers[0];return k&&k.status==='idle'&&k.checkedSeq===k.seq;};
  const f=fixture(t,{
    checkerIntervalMs:0,
    lead:async({tools:{invoke}})=>{
      if(++leadRound===1){await invoke('spawn_implementor',{assignment:'one.txt'});return done();}
      const s=await invoke('team_status');
      if(!reviewed&&s.agents.some(a=>a.status==='landed')){reviewed=true;await invoke('ready_for_review',{text:'ok'});}
      return done();
    },
    implementor:async({cwd,tools:{invoke},onHeartbeat})=>{
      for(let i=0;i<3;i++){onHeartbeat();await until(settled);}
      assert.equal(checkerCalls,0,'empty evidence needs no review');
      write(cwd,'one.txt','changed\n');onHeartbeat();
      await until(()=>checkerCalls===1&&settled());
      for(let i=0;i<3;i++){onHeartbeat();await until(settled);}
      assert.equal(checkerCalls,1,'unchanged evidence is not reviewed again');
      await invoke('report_landed',{text:'done'});
      return done();
    },
    checker:async({tools:{invoke}})=>{checkerCalls++;await invoke('record_observation',{verdict:'ok',summary:'ok'});return done();},
  });
  ({id}=await f.create());
  const run=await until(()=>f.current(id).status==='review'&&f.current(id),'run did not reach review');
  assert.equal(checkerCalls,2);
  assert.deepEqual(run.checkers[0].observations.map(o=>o.verdict),['ok','ok']);
});

test('checkers are off without provider support or when the run opts out; existing behaviour is unchanged',async t=>{
  for(const [supportsCheckers,input] of [[false,{}],[true,{checkers:false}]]){
    let leadRound=0,reviewed=false;
    const f=fixture(t,{supportsCheckers,
      lead:async({tools:{invoke},prompt})=>{
        assert.equal(JSON.parse(prompt).checkers,undefined);
        if(++leadRound===1){const r=await invoke('spawn_implementor',{assignment:'one.txt'});assert.equal(r.checkerId,undefined);return done();}
        const s=await invoke('team_status');assert.equal(s.checkers,undefined);
        if(!reviewed&&s.agents.some(a=>a.status==='landed')){reviewed=true;await invoke('ready_for_review',{text:'ok'});}
        return done();
      },
      implementor:async({cwd,tools:{invoke},feedback})=>{
        assert.equal(feedback,undefined);
        assert.equal((await invoke('request_check',{})).queued,false);
        write(cwd,'one.txt','x\n');await invoke('report_landed',{text:'ok'});return done();
      },
    });
    const {id}=await f.create(input);
    const run=await until(()=>f.current(id).status==='review'&&f.current(id));
    assert.equal(run.checkerMode,undefined);assert.equal(run.checkers,undefined);
    assert.equal(f.checkerCalls().length,0);
  }
});

test('provider feedback.take delivers each new item once to a running implementor',async t=>{
  let id,taken=[],leadRound=0,reviewed=false,sentOnce=false;
  const f=fixture(t,{
    lead:async({tools:{invoke}})=>{
      if(++leadRound===1){await invoke('spawn_implementor',{assignment:'one.txt'});return done();}
      const s=await invoke('team_status');
      if(!reviewed&&s.agents.some(a=>a.status==='landed')){reviewed=true;await invoke('ready_for_review',{text:'ok'});}
      return done();
    },
    implementor:async({cwd,tools:{invoke},feedback,signal})=>{
      assert.equal(typeof feedback.take,'function');
      write(cwd,'one.txt','v1\n');await invoke('request_check',{});
      taken=await poll(()=>{const x=feedback.take();return x.length&&x;},signal);
      assert.deepEqual(feedback.take(),[],'already delivered items are not repeated');
      await invoke('report_landed',{text:'ok'});return done();
    },
    checker:async({tools:{invoke}})=>{
      if(!sentOnce){sentOnce=true;await invoke('send_feedback',{severity:'info',summary:'Nit: add a newline at the end',key:'nit'});}
      await invoke('record_observation',{verdict:'ok',summary:'ok'});return done();
    },
  });
  ({id}=await f.create());
  const run=await until(()=>f.current(id).status==='review'&&f.current(id));
  assert.equal(taken.length,1);assert.equal(taken[0].summary,'Nit: add a newline at the end');
  assert.equal(run.checkers[0].feedback[0].status,'delivered');
});

test('checker records: coalescing checkpoints, idempotent and bounded feedback/observations, no approval smuggling',()=>{
  assert.throws(()=>createChecker({id:'lead',role:'lead'},{model:'sonnet',at:'t'}),/implementors only/);
  assert.throws(()=>createChecker({id:'k',role:'checker'},{model:'sonnet',at:'t'}),/implementors only/);
  const k=createChecker({id:'impl',role:'implementor',cwd:'/x'},{model:'sonnet',at:'t0'});
  assert.notEqual(k.id,'impl');assert.equal(k.subjectId,'impl');
  assert.equal(pendingCheckpoint(k),null);
  const a=addCheckpoint(k,'progress','','t1');
  assert.equal(a.seq,1);
  k.runningSeq=1;
  addCheckpoint(k,'progress','','t2');addCheckpoint(k,'report','landed','t3');const c=addCheckpoint(k,'request','later','t4');
  assert.equal(k.seq,2);assert.equal(c.kind,'report','strongest kind wins');assert.equal(c.note,'landed');assert.equal(c.coalesced,2);
  k.runningSeq=null;k.checkedSeq=1;assert.equal(pendingCheckpoint(k).seq,2);
  for(let i=0;i<40;i++){k.checkedSeq=k.seq;addCheckpoint(k,'progress','','t');}
  assert.equal(k.checkpoints.length,BOUNDS.checkpoints);
  // Idempotent feedback (keyed and content-hashed) and observations per seq.
  const one=recordFeedback(k,5,{severity:'concern',summary:'s',key:'a'},'t');
  assert.equal(recordFeedback(k,5,{severity:'concern',summary:'changed',key:'a'},'t').duplicate,true);
  const h1=recordFeedback(k,5,{severity:'info',summary:'same'},'t'),h2=recordFeedback(k,5,{severity:'info',summary:'same'},'t');
  assert.equal(h2.duplicate,true);assert.equal(h1.item.id,h2.item.id);
  assert.notEqual(recordFeedback(k,6,{severity:'info',summary:'same'},'t').item.id,h1.item.id);
  assert.equal(recordObservation(k,5,{verdict:'ok',summary:'x',resolves:[one.item.id]},'t').resolved[0],one.item.id);
  assert.equal(recordObservation(k,5,{verdict:'blocker',summary:'y'},'t').duplicate,true);
  assert.equal(k.feedback.find(x=>x.id===one.item.id).status,'resolved');
  // Unknown/approval keys and bad shapes are refused.
  for(const bad of [{severity:'info',summary:'x',approved:true},{severity:'approve',summary:'x'},{severity:'info'},
    {severity:'info',summary:'x',evidence:[{}]},{severity:'info',summary:'x',key:'../x'},{severity:'info',summary:'x'.repeat(601)}])
    assert.throws(()=>normalizeFeedback(bad));
  // Per-checkpoint and total bounds; unresolved material items survive pruning.
  for(let i=0;i<10;i++)recordFeedback(k,7,{severity:'info',summary:'i'+i},'t');
  assert.throws(()=>{for(let i=0;i<5;i++)recordFeedback(k,7,{severity:'info',summary:'more'+i},'t');},/at most 12/);
  for(let s=8;s<16;s++)for(let i=0;i<8;i++)recordFeedback(k,s,{severity:s%2?'blocker':'info',summary:'b'+s+'-'+i},'t');
  assert.ok(k.feedback.length<=BOUNDS.feedback);
  assert.equal(k.feedback.filter(x=>x.severity==='blocker').length,32,'material items are never pruned');
  // Delivery and attention views.
  const run={checkers:[k]};
  const delivered=deliverTo(run,{id:'impl'},'t9',{onlyNew:true});
  assert.ok(delivered.length>0&&delivered.length<=BOUNDS.promptFeedback);
  assert.deepEqual(deliverTo(run,{id:'impl'},'t9',{onlyNew:true}).filter(x=>delivered.some(d=>d.id===x.id)),[]);
  assert.deepEqual(deliverTo(run,{id:'other'},'t9'),[]);
  assert.equal(deliverTo(run,{id:'repair',repairOf:'impl'},'t9').length>0,true);
  assert.ok(checkerAttention(run).every(x=>x.severity!=='info'&&x.subjectId==='impl'));
  assert.ok(checkerSummary(k).openFeedback.length<=BOUNDS.promptFeedback);
  assert.ok(!CHECKER_TOOLS.has('report_landed')&&!CHECKER_TOOLS.has('coordination_write')&&!CHECKER_TOOLS.has('ready_for_review'));
});

test('worktree evidence is bounded, read-only and skips credential-like and symlinked files (real Git)',{skip:gitUsable?false:'Real Git cannot create repositories on this host.'},async t=>{
  const d=realpathSync(mkdtempSync(join(tmpdir(),'checker-evidence-')));
  t.after(()=>rmSync(d,{recursive:true,force:true}));
  const g=(...args)=>execFileSync('git',args,{cwd:d,stdio:['ignore','pipe','ignore']}).toString().trim();
  g('init','-q');writeFileSync(join(d,'a.txt'),'a\n');g('add','.');g('-c','user.name=F','-c','user.email=f@example.test','commit','-qm','base');
  const base=g('rev-parse','HEAD');
  const before=await worktreeEvidence({cwd:d,base});
  assert.equal(before.empty,true);
  writeFileSync(join(d,'a.txt'),'a changed\n'+'x'.repeat(BOUNDS.diff));
  writeFileSync(join(d,'new.txt'),'new file\n');writeFileSync(join(d,'.env'),'SECRET=1\n');
  writeFileSync(join(d,'outside.txt'),'outside\n');
  mkdirSync(join(d,'dir'));symlinkSync(join(d,'outside.txt'),join(d,'dir','link.txt'));
  const indexBefore=statSync(join(d,'.git','index')).mtimeMs;
  const e=await worktreeEvidence({cwd:d,base});
  assert.equal(e.empty,false);assert.deepEqual(e.changedFiles,['a.txt']);
  assert.equal(e.diffTruncated,true);assert.ok(e.diff.length<=BOUNDS.diff);
  assert.equal(e.untracked.find(u=>u.path==='new.txt').text,'new file\n');
  assert.ok(!e.untracked.some(u=>u.text?.includes('SECRET')),'credential-like file content is not included');
  assert.ok(e.untracked.find(u=>u.path==='.env')?.skipped);
  assert.ok(e.untracked.find(u=>u.path==='dir/link.txt')?.skipped);
  assert.equal(statSync(join(d,'.git','index')).mtimeMs,indexBefore,'evidence does not refresh the index');
  assert.equal(existsSync(join(d,'.git','index.lock')),false);
  assert.equal((await worktreeEvidence({cwd:d,base})).digest,e.digest,'digest is stable for unchanged trees');
  await assert.rejects(worktreeEvidence({cwd:d,base:'not-a-hash'}),/base revision/);
  await assert.rejects(worktreeEvidence({cwd:'relative',base}),/worktree/);
});
