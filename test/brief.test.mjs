import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { createCore } from '../core.mjs';
import { demoRuntime } from '../agents.mjs';
import { createTerminalBridge } from '../workspaces.mjs';

async function until(predicate){
  for(let i=0;i<120;i++){if(predicate())return;await wait(15);}
  assert.fail('Expected state was not reached');
}
function setup(t,runtime,bridge){
  const root=mkdtempSync(join(tmpdir(),'workstreams-brief-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const file=join(root,'state.json');
  return {root,file,core:createCore(runtime,file,{bridge})};
}
const proposal={approach:'Adopt a new storage dependency',reason:'The original store cannot handle the peak case',impact:'New dependency and migration.'};
const checkpoint={approach:'Extend the current store',built:'Implemented the local change',learning:'The old format accepts empty keys',reportedChecks:'Worker reports the unit test passed',next:'Check the migration'};
test('a declared course change pauses before dispatch and requires an explicit matching approval',async t=>{
  const ran=[];
  const runtime={...demoRuntime,
    async lead(s){
      if(s.brief.decisions.length===1&&ran.length===1)return {action:'delegate',text:'Implement the approved change',tasks:['approved change']};
      if(s.brief.decisions.length===1)return {action:'finish',text:'Verified for review',tasks:[]};
      if(ran.length===0)return {action:'delegate',text:'Plan narrow work',tasks:['routine change'],checkpoint:{approach:checkpoint.approach}};
      return {action:'propose_change',text:'Choose a course before more work',tasks:[],proposal,checkpoint};
    },
    async worker(s,w){ran.push(w.task);return {text:'Routine report',denials:[]};}
  };
  const {file,core}=setup(t,runtime);
  const s=core.create({title:'Migration',goal:'Improve startup'});
  core.act(s.id,'start',{});
  await until(()=>s.status==='decision');
  const id=s.brief.pending.id;
  assert.deepEqual(ran,['routine change']);
  assert.equal(s.brief.baseline,checkpoint.approach);
  assert.equal(s.brief.checkpoints[0].learning,checkpoint.learning);
  assert.deepEqual(s.brief.checkpoints[0].workerIds,[s.workers[0].id]);
  assert.equal(s.brief.approach,checkpoint.approach);
  assert.throws(()=>core.act(s.id,'delegate',{text:'Do it'}),/Resolve the proposed change/);
  assert.throws(()=>core.act(s.id,'start',{}),/Resolve the proposed change/);
  core.act(s.id,'message',{text:'Tell me more first'});
  assert.equal(s.status,'decision');
  const restored=createCore(runtime,file);
  const after=restored.list()[0];
  assert.equal(after.brief.pending.id,id);
  assert.throws(()=>restored.act(s.id,'resolve-change',{proposalId:'stale',decision:'approve'}),/not the pending/);
  restored.act(s.id,'resolve-change',{proposalId:id,decision:'approve'});
  await until(()=>after.status==='review');
  assert.deepEqual(ran,['routine change','approved change']);
  assert.equal(after.brief.baseline,checkpoint.approach);
  assert.equal(after.brief.approach,proposal.approach);
  assert.throws(()=>restored.act(s.id,'resolve-change',{proposalId:id,decision:'approve'}),/not the pending/);
});
test('decline preserves original approach and a proposal bundled with tasks is never dispatched',async t=>{
  let dispatch=0;
  const runtime={...demoRuntime,
    async lead(s){
      if(s.brief.decisions.length)return {action:'finish',text:'No change required',tasks:[],checkpoint:{approach:'Kept the original plan'}};
      return {action:'propose_change',text:'Decide first',tasks:s.title==='Invalid'?['unsafe ordering']:[],proposal};
    },
    async worker(){dispatch++;return {text:'unexpected',denials:[]};}
  };
  const {core}=setup(t,runtime);
  const a=core.create({title:'Invalid',goal:'Reject proposal with tasks'});
  core.act(a.id,'start',{});
  await until(()=>a.status==='paused');
  assert.equal(a.brief.pending,null);
  const b=core.create({title:'Decline',goal:'Continue original'});
  b.brief.baseline='Original plan';
  b.brief.approach='Original plan';
  core.act(b.id,'start',{});
  await until(()=>b.status==='decision');
  core.act(b.id,'resolve-change',{proposalId:b.brief.pending.id,decision:'decline'});
  await until(()=>b.status==='review');
  assert.equal(b.brief.approach,'Original plan');
  assert.equal(b.brief.decisions[0].decision,'decline');
  assert.equal(dispatch,0);
});
test('the mirror shares one in-flight read, sends no input, and stores no terminal output',async t=>{
  let reads=0, sent=0;
  let release;
  const bridge={
    attach(id,cwd){return {transport:'tmux',id,cwd};},
    capture(){reads++;return new Promise(r=>{release=r;});},
    stage(){sent++;}
  };
  const {root,core}=setup(t,demoRuntime,bridge);
  const s=core.create({title:'Terminal',goal:'Observe',checkout:'folder',path:root,transport:'tmux',terminalId:'%8'});
  const a=core.screen(s.id),b=core.screen(s.id);
  await until(()=>reads===1);
  release('raw visible output');
  assert.deepEqual(await Promise.all([a,b]),['raw visible output','raw visible output']);
  assert.equal(sent,0);
  assert.equal(s.timeline.length,0);
  assert.equal(JSON.stringify(s).includes('raw visible output'),false);
});
test('tmux mirror discards a snapshot if the terminal changes while reading',async t=>{
  let cwd, count=0;
  const call=()=>['21','%8','32','0','agy',cwd].join('\t');
  const bridge=createTerminalBridge(call,async(_bin,args)=>{
    if(args[0]==='display-message'){
      count++;
      return count===1?call():['21','%8','99','0','zsh',cwd].join('\t');
    }
    return 'discard this output';
  });
  const {root,core}=setup(t,demoRuntime,bridge);
  cwd=root;
  const s=core.create({title:'Mirror',goal:'Observe',checkout:'folder',path:root,transport:'tmux',terminalId:'%8'});
  await assert.rejects(core.screen(s.id),/changed/);
  assert.equal(s.timeline.length,0);
});

test('an executor escalates before the next task, while another workstream keeps moving',async t=>{
  const assigned=[];
  const runtime={...demoRuntime,
    async lead(s){
      if(s.workers.length)return {action:'finish',text:'Ready for review',tasks:[]};
      if(s.title==='Needs decision')return {action:'delegate',text:'Keep it narrow',tasks:['First','Do not dispatch second'],checkpoint:{approach:'Use existing storage'}};
      return {action:'delegate',text:'Independent work',tasks:['Independent task']};
    },
    async worker(s,w){
      assigned.push(w.task);
      if(w.task==='First')return {text:'No out-of-scope changes made.',learning:'Current storage has an overlooked limit.',reportedChecks:'Load test still needed.',proposal,denials:[]};
      return {text:'Done',denials:[]};
    }
  };
  const {core}=setup(t,runtime);
  const a=core.create({title:'Needs decision',goal:'Improve startup'});
  const b=core.create({title:'Keep moving',goal:'Separate independent work'});
  core.act(a.id,'start',{});
  core.act(b.id,'start',{});
  await until(()=>a.status==='decision'&&b.status==='review');
  assert.equal(assigned.includes('Do not dispatch second'),false);
  assert.ok(assigned.includes('Independent task'));
  assert.equal(a.workers[0].status,'blocked');
  assert.equal(a.brief.pending.source,a.workers[0].id);
  assert.equal(a.brief.checkpoints[0].learning,'Current storage has an overlooked limit.');
});

test('the sample exposes course-change review through the real localhost endpoint',async t=>{
  const {makeSample}=await import('../sample.mjs');
  const {makeServer}=await import('../server.mjs');
  const {root}=setup(t,demoRuntime);
  const sample=makeSample(root);
  const core=createCore(sample.runtime,join(root,'sample-state.json'));
  const server=makeServer(core,sample.runtime);
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>server.close(r)));
  const base='http://127.0.0.1:'+server.address().port;
  const post=async(path,data)=>{
    const r=await fetch(base+path,{method:'POST',headers:{origin:base,'content-type':'application/json'},body:JSON.stringify(data)});
    return {status:r.status,value:await r.json()};
  };
  const {value:s}=await post('/api/streams',{title:'Learn the flow',goal:'Try the approval checkpoint'});
  const path='/api/streams/'+s.id;
  assert.equal((await post(path+'/start',{})).status,200);
  for(let i=0;i<110&&!core.list()[0].brief.pending;i++)await wait(25);
  const proposal=core.list()[0].brief.pending;
  assert.ok(proposal);
  assert.equal((await post(path+'/resolve-change',{proposalId:proposal.id,decision:'decline'})).status,200);
  await until(()=>core.list()[0].status==='review');
  assert.equal(core.list()[0].brief.decisions[0].decision,'decline');
  assert.equal(core.list()[0].brief.checkpoints.at(-1).reportedChecks,'Simulation only.');
});

test('reopening a reviewed stream archives its previous check and diff before the next worker runs',async t=>{
  let version=0;
  let statusAtSecondWorker;
  const runtime={...demoRuntime,
    async lead(s){
      if(s.workers.length===version) return {action:'delegate',text:'Implement this revision',tasks:['Revision '+(version+1)]};
      return version===0?
        {action:'finish',text:'First revision ready',tasks:[],checkpoint:{built:'First revision',reportedChecks:'First revision checks'}}:
        {action:'ask',text:'Second revision needs input',tasks:[],checkpoint:{built:'Second revision'}};
    },
    async worker(s,w){
      if(w.task==='Revision 2')statusAtSecondWorker=s.evidence;
      return {text:'Changed '+w.task,denials:[]};
    },
    async inspect(){return {check:'First revision verified',files:'first.txt',diff:'first patch'};}
  };
  const {core,file}=setup(t,runtime);
  const s=core.create({title:'Revisions',goal:'Improve work'});
  core.act(s.id,'start',{});
  await until(()=>s.status==='review');
  assert.equal(s.evidence.check,'First revision verified');
  version=1;
  core.act(s.id,'message',{text:'Please revise it'});
  await until(()=>s.status==='decision');
  assert.equal(statusAtSecondWorker,null);
  assert.equal(s.evidence,null);
  assert.equal(s.evidenceHistory.length,1);
  assert.equal(s.evidenceHistory[0].diff,'first patch');
  assert.equal(s.evidenceHistory[0].revision,1);
  assert.equal(s.revision,2);
  assert.equal(s.brief.checkpoints.find(c=>c.reportedChecks).revision,1);
  const reopened=createCore(runtime,file).list()[0];
  assert.equal(reopened.evidence,null);
  assert.equal(reopened.evidenceHistory[0].check,'First revision verified');
});
