import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync,rmSync,readFileSync,realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { buildCreation,attentionItems,inboxEntries,inboxHistory,compareReviewPatches,reviewFeedbackMessage,streamFromHash } from '../public/workflow.js';
import { makeSample } from '../sample.mjs';
import { makeServer } from '../server.mjs';
import { createCore } from '../core.mjs';
import { demoRuntime } from '../agents.mjs';
import { sessionRegistry } from '../sessions.mjs';

test('in-browser creation rules reject stale or busy choices and resume without a manufactured goal',()=>{
  const preview={input:'/repo',value:{cwd:'/repo',root:'/repo',kind:'git',head:'base',branch:'main'}};
  const fields={path:'/repo',checkout:'folder',transport:'saved',title:'',goal:''};
  const selectedSession={id:'s1',status:'idle',title:'Existing eval session',cwd:'/repo'};
  const args={fields,preview,provider:'sample',selectedSession};
  assert.throws(()=>buildCreation({...args,fields:{...fields,path:'/other'}}),/Check the chosen folder/);
  assert.throws(()=>buildCreation({...args,selectedSession:{...selectedSession,status:'active'}}),/released conversation/);
  const data=buildCreation(args);
  assert.equal(data.title,'Existing eval session');
  assert.equal(data.sessionId,'s1');
  assert.equal(data.provider,'sample');
  assert.ok(!Object.hasOwn(data,'nativeSkipPermissions'));
  assert.equal(buildCreation({...args,skipPermissions:true}).nativeSkipPermissions,true);
  assert.ok(!Object.hasOwn(buildCreation({...args,skipPermissions:true,
    fields:{...fields,checkout:'demo',transport:'demo'}}),'nativeSkipPermissions'));
  assert.ok(!Object.hasOwn(data,'transport'));
  const worktree=buildCreation({...args,fields:{...fields,checkout:'worktree'}});
  assert.equal(worktree.baseHead,'base');
  assert.equal(worktree.expectedBranch,'main');
  assert.equal(streamFromHash('#998c037a-dd64-493a-9888-61b117f5d0b7'),'998c037a-dd64-493a-9888-61b117f5d0b7');
  assert.equal(streamFromHash('#invalid'),null);
});

test('attention lists only actionable streams, with labels and destinations',()=>{
  const streams=[
    {id:'a',title:'Planning',status:'decision',brief:{pending:{}}},
    {id:'b',title:'Working',status:'running'},
    {id:'c',title:'Demo test',status:'review'},
    {id:'d',title:'Real review',status:'review',nativeProvider:'agy'},
    {id:'e',title:'Question',status:'decision'},
    {id:'f',title:'Done',status:'done'}
  ];
  assert.deepEqual(attentionItems(streams,{demoMode:true}),[
    {id:'a',title:'Planning',reason:'Decision needed · Demo',target:'proposal-title'},
    {id:'c',title:'Demo test',reason:'Ready for review · Demo',target:'actions'},
    {id:'d',title:'Real review',reason:'Ready for review',target:'actions'},
    {id:'e',title:'Question',reason:'Decision needed · Demo',target:'decision'}
  ]);
  assert.deepEqual(attentionItems([{...streams[0],status:'done'}]),[]);
});

test('inbox shows contemporaneous asks and evidence, and tracks resolved work',()=>{
  const earlier={revision:1,capturedAt:'2026-12-14T13:00:00Z',diff:'first diff'};
  const latest={revision:2,capturedAt:'2026-12-14T14:00:00Z',diff:'second diff'};
  const ask={id:'question',title:'Exporter',status:'decision',revision:1,messages:[{from:'lead',at:'1',text:'CSV or JSON?'}]};
  const proposal={id:'proposal',title:'Confirmation',status:'decision',revision:2,brief:{pending:{id:'p',approach:'Skip the optional migration',reason:'Avoid breaking old clients',impact:'Read-only compatibility'},checkpoints:[{revision:1,built:'Not current'}]}};
  const review={id:'review',title:'Backfill',status:'review',revision:2,evidence:latest,evidenceHistory:[earlier],timeline:[{from:'you',at:'2026-12-14T13:15:00Z',text:'Marked done.'}],brief:{decisions:[{decision:'approve',approach:'Keep old file names',resolvedAt:'2026-12-14T13:45:00Z'}]}};
  const native={id:'native',title:'CLI',nativeProvider:'agy',status:'connected',messages:[{from:'agent',text:'Approve?'}]};
  const items=inboxEntries([ask,proposal,review,native],{demoMode:true});
  assert.deepEqual(items.map(i=>i.kind),['question','proposal','review']);
  assert.equal(items[0].ask,'CSV or JSON?');
  assert.notEqual(items[0].key,inboxEntries([{...ask,messages:[{from:'lead',at:'2',text:'CSV or JSON?'}]}])[0].key);
  assert.equal(items[1].proposal.reason,'Avoid breaking old clients');
  assert.equal(items[1].progress,null);
  assert.equal(items[2].evidence.diff,'second diff');
  assert.equal(items[2].prior.diff,'first diff');
  assert.equal(items[2].priorDecision.approach,'Keep old file names');
  assert.equal(inboxEntries([{...review,evidence:earlier}])[0].evidence,null);
  assert.deepEqual(inboxHistory([review]).map(e=>[e.outcome,e.text,e.changed]),[
    ['Approved','Keep old file names',undefined],['Marked done','Revision 1',true]
  ]);
});

test('review compares recorded rounds and batches anchored feedback without silently dropping lines',()=>{
  assert.deepEqual(compareReviewPatches('same\n+old','same\n+new'),{
    lines:[['same','same'],['removed','+old'],['added','+new']],limited:false
  });
  assert.deepEqual(compareReviewPatches('same','same'),{lines:[],limited:false});
  assert.equal(compareReviewPatches('line\n'.repeat(650),'updated').limited,true);
  const feedback=reviewFeedbackMessage(2,[{part:'Patch',quote:'+old\n+next',note:'Preserve the original field.'},
    {part:'Recorded checks',quote:'Tests passed.',note:'Which tests?'}]);
  assert.match(feedback,/revision 2/);
  assert.ok(feedback.includes('> +old\n> +next\nPreserve the original field.'));
  assert.ok(feedback.includes('[Recorded checks]\n> Tests passed.\nWhich tests?'));
  assert.throws(()=>reviewFeedbackMessage(2,[{part:'Patch',quote:'',note:'Missing anchor'}]),/note or exceeds/);
  assert.throws(()=>reviewFeedbackMessage(2,Array.from({length:3},()=>({part:'General',quote:'',note:'a'.repeat(900)}))),/2,000/);
});

test('developer journey: preview and adopt, start isolated sibling, receive reply, then reopen app',async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'workstreams-journey-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const sample=makeSample(dir),cwd=sample.cwd;
  const registry=sessionRegistry({sample:sample.entry});
  const state=join(dir,'state.json');
  const core=createCore(demoRuntime,state,{sessions:registry});
  const server=makeServer(core,demoRuntime,{sampleFolder:cwd});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>server.close(r)));
  const base='http://127.0.0.1:'+server.address().port;
  const post=async(path,data)=>{
    const r=await fetch(base+path,{method:'POST',headers:{origin:base,'content-type':'application/json'},body:JSON.stringify(data)});
    return {code:r.status,data:await r.json()};
  };
  const page=await (await fetch(base)).text();
  assert.equal((page.match(/id="new"/g)??[]).length,1);
  assert.doesNotMatch(page,/id="resume-open"|id="resume-first"/);
  assert.match(page,/id="start-choices"[\s\S]*Start a team[\s\S]*Resume a session[\s\S]*id="workspace-path"/);
  assert.match(page,/<details class="crew" id="crew">/);
  assert.equal((await fetch(base+'/workflow.js')).status,200);
  const manifest=await(await fetch(base+'/api/state')).json();
  assert.ok(manifest.providers[0].simulated);
  assert.equal(manifest.sampleFolder,cwd);
  const preview={input:cwd,value:(await post('/api/inspect-folder',{path:cwd})).data};
  assert.equal(preview.value.dirty,true);
  const discovered=(await post('/api/saved-sessions',{path:cwd,provider:'sample'})).data;
  assert.equal(discovered.length,2);
  const busy=await post('/api/streams',{title:'Busy',goal:'Continue',checkout:'folder',path:cwd,provider:'sample',sessionId:'sample-busy'});
  assert.equal(busy.code,400);
  const original=readFileSync(join(cwd,'notes.txt'),'utf8');
  const adopted=await post('/api/streams',buildCreation({fields:{path:cwd,checkout:'folder',transport:'saved'},
    preview,provider:'sample',selectedSession:discovered.find(s=>s.status==='idle')}));
  assert.equal(adopted.code,201);
  const id=adopted.data.id;
  const accepted=await post('/api/streams/'+id+'/session-message',{text:'What did we decide?'});
  assert.equal(accepted.code,200);
  const sibling=await post('/api/streams',buildCreation({fields:{path:cwd,checkout:'worktree',title:'Separate tasks',goal:'Check UI'},
    preview}));
  assert.equal(sibling.code,201);
  assert.notEqual(sibling.data.checkout.cwd,adopted.data.checkout.cwd);
  assert.equal(sibling.data.checkout.name,adopted.data.workspace.name);
  assert.equal((await post('/api/streams/'+sibling.data.id+'/start',{})).code,200);
  for(let i=0;i<160&&core.list().some(s=>s.status==='running');i++)await wait(25);
  assert.ok(core.list().find(s=>s.id===id).timeline.some(x=>x.from==='agent'&&x.text.includes('smoke test')));
  assert.equal(readFileSync(join(cwd,'notes.txt'),'utf8'),original);
  assert.doesNotMatch(readFileSync(join(sibling.data.checkout.cwd,'notes.txt'),'utf8'),/Uncommitted/);
  const restored=createCore(demoRuntime,state,{sessions:registry}).list();
  assert.equal(restored.find(s=>s.id===id).session.id,'sample-released');
  assert.equal(restored.find(s=>s.id===sibling.data.id).checkout.managed,true);
  assert.equal( (await post('/api/streams/'+id+'/disconnect',{})).code,200);
  assert.equal( (await post('/api/streams/'+id+'/session-message',{text:'Should not route'})).code,400);
});

test('if the branch moves after preview, worktree creation stops without creating a workstream',t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'workstreams-base-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const {cwd}=makeSample(dir);
  const core=createCore(demoRuntime,join(dir,'app-state.json'));
  const preview={input:cwd,value:core.inspect(cwd)};
  const data=buildCreation({fields:{path:cwd,checkout:'worktree',title:'Pinned base',goal:'Do not drift'},preview});
  execFileSync('git',['-c','core.hooksPath=/dev/null','-c','commit.gpgSign=false',
    '-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','--allow-empty','-m','Move main'],{cwd,stdio:'ignore'});
  assert.throws(()=>core.create(data),/base commit changed/);
  assert.equal(core.list().length,0);
});

test('the brief cannot present old app checks or executor claims as verification for the current revision',async()=>{
  const {currentReview,currentReportedChecks}=await import('../public/workflow.js');
  const s={revision:2,status:'decision',evidence:{revision:1,check:'Previous'},brief:{checkpoints:[{revision:1,reportedChecks:'Previous'}]}};
  assert.equal(currentReview(s),null);
  assert.equal(currentReportedChecks(s),undefined);
  s.status='review';
  assert.equal(currentReview(s),null);
  s.evidence={revision:2,check:'Current'};
  s.brief.checkpoints.push({revision:2,reportedChecks:'Current report'});
  assert.equal(currentReview(s).check,'Current');
  assert.equal(currentReportedChecks(s),'Current report');
});

test('saved-session boundary preserves the actual input in the provider and the reopened transcript',async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'workstreams-limit-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const sample=makeSample(dir),state=join(dir,'state.json'),received=[];
  const sessions=sessionRegistry({sample:{...sample.entry,adapter:{...sample.entry.adapter,
    async send(session,text){received.push(text);return {reply:'Got it'};}
  }}});
  const core=createCore(demoRuntime,state,{sessions});
  const s=await core.connect({checkout:'folder',path:sample.cwd,provider:'sample',sessionId:'sample-released',title:'Resume fixture',goal:'Check saved messages'});
  const text=' '+ 'A'.repeat(21995)+'END ';
  assert.equal(text.length,22000);
  assert.throws(()=>core.sendSession(s.id,'x'.repeat(100001)),/100,000 characters/);
  assert.deepEqual(received,[]);
  await core.sendSession(s.id,text);
  assert.deepEqual(received,[text]);
  const saved=createCore(demoRuntime,state,{sessions}).list()[0];
  assert.equal(saved.timeline.find(x=>x.from==='you').text,text);
  assert.equal(saved.messages.find(x=>x.from==='you').text,text);
});
