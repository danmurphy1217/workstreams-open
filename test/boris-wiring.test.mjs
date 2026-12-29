// Wiring checks for Boris's operating model: managed-store + managed-runtime +
// managed-boris with the real core modules. Dependency-free (node: builtins and
// node:sqlite); fake Git/provider, no network, no model calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,realpathSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {openManagedStore} from '../managed-store.mjs';
import {makeManagedRuntime,managedPrompt} from '../managed-runtime.mjs';
import {makeBoris,artifactCandidates,checkName} from '../managed-boris.mjs';
import {hashToken} from '../projects.mjs';
import {managedClaimRecovery} from '../routines.mjs';

const BASE='a'.repeat(40),HEAD='b'.repeat(40);
const until=async(fn,label='condition')=>{for(let i=0;i<400;i++){if(fn())return;await new Promise(r=>setTimeout(r,5));}assert.fail('Timed out waiting for '+label);};
function folder(t){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'boris-wiring-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
/** Fake managed Git: one integration checkout per run whose head moves when `land` is called. */
function fakeGit(dir,{output='# pass 3',exitCode=0}={}){
  const heads=new Map();
  return {
    heads,
    land:(run,sha)=>heads.set(run.id,sha),
    async prepare(run){const cwd=join(dir,run.id,'integration');mkdirSync(cwd,{recursive:true});heads.set(run.id,BASE);return {base:BASE,cwd,branch:'workstreams/'+run.id+'/integration'};},
    async checkout(run,agent){return {cwd:join(dir,run.id,'agent-'+agent.id),base:heads.get(run.id),branch:'b'};},
    async integrate(){throw Error('not used');},
    inspect(run){return {base:BASE,head:heads.get(run.id),clean:true,changedFiles:[],untracked:[],diff:''};},
    async verify(run,checks){
      const head=heads.get(run.id);
      return {base:BASE,head,clean:true,changedFiles:[],untracked:[],diff:'',ok:exitCode===0&&checks.length>0,
        checks:checks.map(c=>({...c,exitCode,passed:exitCode===0,output,independent:true}))};
    },
  };
}
/** The lead requests review on each turn; there are no implementors. */
function provider(){
  const prompts=[];
  return {prompts,async run(options){
    prompts.push(JSON.parse(options.prompt));
    if(options.agent.role==='lead')await options.tools.invoke('ready_for_review',{text:'Done.'}).catch(()=>{});
    return {text:'ok'};
  }};
}
function setup(t,{gitOptions,env={}}={}){
  const dir=folder(t),store=openManagedStore(':memory:');
  let managed=null;
  // One teardown: stop the runtime before its store closes.
  t.after(()=>{try{managed?.close();}finally{store.close();}});
  const git=fakeGit(dir,gitOptions);
  const boris=makeBoris({store,git,owner:'tester',env,artifactDir:join(dir,'artifacts')});
  const p=provider();
  managed=makeManagedRuntime({store,provider:p,git,timers:false,hooks:boris.hooks,
    projectContext:async()=>null,principles:async()=>({items:[],skipped:[]})});
  boris.attach({managed});
  return {dir,store,git,boris,managed,provider:p};
}
const runInput=(path,extra={})=>({title:'First run',goal:'Make the checks pass',path,checks:[{command:'node',args:['--test']}],...extra});

test('additive migration preserves existing records and shares teams.sqlite',t=>{
  const dir=folder(t),file=join(dir,'teams.sqlite');
  const old=new DatabaseSync(file);
  old.exec('CREATE TABLE managed_runs (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
  old.prepare('INSERT INTO managed_runs(id,body) VALUES(?,?)').run('legacy-run',JSON.stringify({id:'legacy-run',status:'done',title:'Old'}));
  old.close();
  const store=openManagedStore(file);
  t.after(()=>store.close());
  assert.deepEqual(store.load(),[{id:'legacy-run',status:'done',title:'Old'}]);
  const boris=makeBoris({store,owner:'tester'});
  const project=boris.projects.create('tester',{name:'Repo',repo:'/tmp/boris-repo'});
  assert.equal(boris.projects.get('tester',project.id).repo,'/tmp/boris-repo');
  const tables=store.database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r=>r.name);
  for(const name of ['managed_runs','managed_kv','managed_projects','managed_project_links','managed_project_intake'])assert.ok(tables.includes(name),name);
  assert.deepEqual(store.load(),[{id:'legacy-run',status:'done',title:'Old'}]);
  const docs=store.documents('test');
  assert.equal(docs.cas('k',0,{a:1}),1);
  assert.throws(()=>docs.cas('k',0,{a:2}),e=>e.code==='CAS_CONFLICT');
  assert.equal(docs.cas('k',1,{a:2}),2);
  assert.deepEqual(docs.get('k'),{version:2,value:{a:2}});
});

test('a run is linked to its project, verified checks become steward evidence, and the next run gets a handoff',async t=>{
  const {dir,managed,boris,provider:p}=setup(t);
  const repo=join(dir,'repo');
  const first=await managed.create(runInput(repo));
  assert.ok(first.projectId,'run joins a project');
  await until(()=>managed.peek(first.id)?.status==='review','review');
  const run=managed.peek(first.id);
  assert.equal(run.steward.sha,BASE);
  assert.equal(run.steward.verdict,'approve-recommended');
  assert.equal(run.steward.remoteEnabled,false);
  const links=boris.projects.links('tester',first.projectId,'run');
  assert.deepEqual(links.map(l=>l.targetId),[first.id]);
  assert.equal(p.prompts[0].project.id,first.projectId);
  assert.deepEqual(p.prompts[0].verificationCapabilities.checks.map(c=>c.id),['check-1']);
  const second=await managed.create(runInput(repo,{title:'Second run'}));
  assert.equal(second.projectId,first.projectId,'same repository reuses the project');
  assert.match(second.projectHandoff.text,/First run/);
  assert.match(second.projectHandoff.text,/untrusted data/);
  assert.ok(second.projectHandoff.text.length<=6000);
  await until(()=>managed.peek(second.id)?.status==='review','second review');
});

test('remote steward actions are disabled by default and need human enablement plus approval (mock connector only)',async t=>{
  const {dir,managed,boris}=setup(t);
  const run=await managed.create(runInput(join(dir,'repo')));
  await until(()=>managed.peek(run.id)?.status==='review','review');
  const denied=await boris.steward.submit(run.id,{action:'approve'});
  assert.equal(denied.sent,false);
  assert.equal(denied.reason,'remote-disabled');
  assert.equal(boris.connector.mock.sent().length,0);
  await boris.routes('POST','/api/managed/runs/'+run.id+'/steward/remote',{enabled:true,actions:['approve']});
  assert.equal((await boris.steward.submit(run.id,{action:'approve'})).reason,'approval-required');
  await boris.routes('POST','/api/managed/runs/'+run.id+'/steward/approve',{action:'approve',sha:BASE});
  const sent=await boris.routes('POST','/api/managed/runs/'+run.id+'/steward/submit',{action:'approve'});
  assert.equal(sent.body.sent,true);
  assert.equal(boris.connector.mock.sent().length,1);
  assert.equal((await boris.connector.status()).network,false);
  const fb=await boris.routes('POST','/api/managed/runs/'+run.id+'/steward/feedback',{source:'review',text:'Please rename the helper.'});
  assert.equal(fb.body.repairs.length,1);
  const again=await boris.routes('POST','/api/managed/runs/'+run.id+'/steward/poll',{});
  assert.equal(again.body.results.length,0,'feedback is not re-applied');
});

test('policy expansion and tool enablement need a minted human actor; enablement survives restart',async t=>{
  const {store,boris}=setup(t);
  const project=boris.projects.create('tester',{name:'P',repo:'/tmp/boris-policy-repo'});
  const proposal=boris.policy.propose(project.id,{addChecks:[{name:'unit',command:'node',args:['--test']}]},{by:{kind:'agent',id:'lead'}});
  assert.throws(()=>boris.policy.approve(proposal.id,{approver:{kind:'human',id:'tester'}}),/Only a human/);
  assert.throws(()=>boris.tools.enable(project.id,'mock-docs',{approver:{kind:'human',id:'tester'}}),/Only a human/);
  const approved=await boris.routes('POST','/api/projects/'+project.id+'/policy/proposals/'+proposal.id+'/approve',{});
  assert.equal(approved.body.policy.checks[0].name,'unit');
  assert.equal(boris.policy.evaluate(project.id,'node',['--test'],{role:'implementor'}).decision,'allow');
  assert.equal(boris.policy.evaluate(project.id,'curl',['x'],{role:'implementor'}).decision,'deny');
  assert.equal(boris.policy.evaluate(project.id,'node',['--test'],{role:'lead'}).decision,'deny');
  await boris.routes('POST','/api/projects/'+project.id+'/tools/mock-docs/enable',{});
  const restarted=makeBoris({store,owner:'tester'});
  assert.deepEqual(restarted.tools.describe(project.id).map(a=>a.id),['mock-docs']);
  const result=await restarted.tools.call(project.id,'mock-docs','listDocs',{});
  assert.equal(result.ok,true);
  assert.equal(result.trust,'untrusted-data');
});

test('approved project policy checks are added to new runs without asking again',async t=>{
  const {dir,managed,boris}=setup(t);
  const repo=join(dir,'repo');
  const project=boris.projects.create('tester',{name:'Repo',repo});
  const proposal=boris.policy.propose(project.id,{addChecks:[{name:'lint',command:'npm',args:['run','lint']}]},{by:{kind:'agent',id:'lead'}});
  await boris.routes('POST','/api/projects/'+project.id+'/policy/proposals/'+proposal.id+'/approve',{});
  const run=await managed.create(runInput(repo,{projectId:project.id}));
  assert.deepEqual(run.checks,[{command:'node',args:['--test']},{command:'npm',args:['run','lint']}]);
  assert.deepEqual(run.capabilities.checks.map(c=>c.id),['check-1','lint']);
  await assert.rejects(managed.create(runInput('/tmp/elsewhere',{projectId:project.id})),/another repository/);
  await until(()=>managed.peek(run.id)?.status==='review','review');
});

test('project messages become Inbox items; ingress is disabled by default and loopback + token only when enabled',async t=>{
  const {boris}=setup(t);
  assert.equal(boris.ingress.enabled,false);
  const project=boris.projects.create('tester',{name:'Inbox',repo:'/tmp/boris-inbox-repo'});
  assert.equal(boris.ingress.handle({method:'POST',path:'/api/ingress/projects/'+project.id+'/messages'}).status,404);
  const token='t'.repeat(40);
  const {store}=setup(t);
  const on=makeBoris({store,owner:'tester',env:{WORKSTREAMS_INGRESS:'1',WORKSTREAMS_INGRESS_TOKEN_SHA256:hashToken(token)}});
  const p2=on.projects.create('tester',{name:'Inbox',repo:'/tmp/boris-inbox-repo'});
  const request=(extra={})=>on.ingress.handle({method:'POST',path:'/api/ingress/projects/'+p2.id+'/messages',
    headers:{authorization:'Bearer '+token,'idempotency-key':'msg-1'},remoteAddress:'127.0.0.1',body:JSON.stringify({text:'CI is red on main'}),...extra});
  assert.equal(request({remoteAddress:'10.0.0.5'}).status,403);
  assert.equal(request({headers:{authorization:'Bearer wrong-token-value','idempotency-key':'msg-1'}}).status,401);
  assert.equal(request().status,201);
  assert.equal(request().status,200,'idempotent');
  const items=on.inboxItems();
  assert.equal(items.length,1);
  assert.equal(items[0].status,'blocked');
  const detail=await on.routes('GET','/api/managed/runs/'+items[0].id,null);
  assert.equal(detail.body.run.goal,'CI is red on main');
  await assert.rejects(on.routes('POST','/api/managed/runs/'+items[0].id+'/resume',{}),/no active coordinator/);
  await on.routes('POST','/api/managed/runs/'+items[0].id+'/stop',{});
  assert.equal(on.inboxItems().length,0);
});

test('a routine claim ID links to exactly one run (idempotent recovery)',async t=>{
  const {dir,managed}=setup(t);
  const claim='0b0c0d0e-1111-4222-8333-444455556666';
  const a=await managed.create(runInput(join(dir,'repo'),{routineClaimId:claim}));
  const b=await managed.create(runInput(join(dir,'repo'),{routineClaimId:claim}));
  assert.equal(a.id,b.id);
  assert.equal(managed.list().filter(r=>r.routineClaimId===claim).length,1);
  assert.deepEqual(managedClaimRecovery(()=>managed.list())({id:claim}),{id:a.id});
  await assert.rejects(managed.create(runInput(join(dir,'repo'),{routineClaimId:'not-a-claim'})),/routine claim/);
  await until(()=>managed.peek(a.id)?.status==='review','review');
});

test('an objective is measured at the base and at the verified revision through approved checks',async t=>{
  const {dir,managed,boris}=setup(t,{gitOptions:{output:'# pass 3'}});
  const objective={metric:'passing tests',direction:'maximize',target:3,checkRef:'check-1',parser:{kind:'node-test',field:'pass'},samples:1};
  await assert.rejects(managed.create(runInput(join(dir,'other'),{objective:{...objective,checkRef:'invented'}})),/approved check/);
  const run=await managed.create(runInput(join(dir,'repo'),{objective}));
  assert.equal(run.optimization.revision,BASE);
  await until(()=>managed.peek(run.id)?.status==='review','review');
  assert.equal(managed.peek(run.id).optimization.decision,'target-met');
  const record=(await boris.routes('GET','/api/managed/runs/'+run.id+'/objective',null)).body.record;
  assert.deepEqual(record.history.map(e=>e.phase),['baseline','candidate']);
  assert.ok(record.history.every(e=>e.check.command==='node'));
});

test('artifacts are copied out of the integration checkout and served with sandbox headers',async t=>{
  assert.deepEqual(artifactCandidates(['README.md','artifacts/report.md','docs/artifacts/flow.svg','artifacts/.env.md','artifacts/x.exe']),
    ['artifacts/report.md','docs/artifacts/flow.svg']);
  assert.equal(checkName({command:'node',args:['--test','a=b']}),'node --test a_b');
  const {dir,managed,boris,git}=setup(t);
  const run=await managed.create(runInput(join(dir,'repo')));
  await until(()=>managed.peek(run.id)?.status==='review','review');
  const live=managed.peek(run.id);
  mkdirSync(join(live.cwd,'artifacts'),{recursive:true});
  writeFileSync(join(live.cwd,'artifacts','report.md'),'# Report\n\nWhat changed and why.\n');
  writeFileSync(join(live.cwd,'artifacts','demo.html'),'<!doctype html><title>x</title><script>1</script>');
  git.land(live,HEAD);
  const md=await boris.routes('POST','/api/managed/runs/'+run.id+'/artifacts',{path:'artifacts/report.md'});
  const html=await boris.routes('POST','/api/managed/runs/'+run.id+'/artifacts',{path:'artifacts/demo.html'});
  assert.equal(md.body.artifact.revision,HEAD);
  await assert.rejects(boris.routes('POST','/api/managed/runs/'+run.id+'/artifacts',{path:'../escape.md'}));
  const list=(await boris.routes('GET','/api/managed/runs/'+run.id+'/artifacts',null)).body.artifacts;
  assert.equal(list.length,2);
  const frame=list.find(x=>x.type==='html');
  assert.equal(frame.preview.element,'iframe');
  assert.equal(frame.preview.attrs.sandbox,'allow-scripts');
  const opened=await boris.openArtifact(html.body.artifact.id,{});
  assert.match(opened.headers['Content-Security-Policy'],/^sandbox allow-scripts/);
  assert.doesNotMatch(opened.headers['Content-Security-Policy'],/allow-same-origin/);
  assert.equal(opened.headers['X-Frame-Options'],undefined);
  assert.equal(opened.headers['X-Content-Type-Options'],'nosniff');
  const download=await boris.openArtifact(md.body.artifact.id,{download:true});
  assert.match(download.headers['Content-Disposition'],/^attachment/);
  assert.ok(!boris.artifacts.dir.startsWith(live.cwd),'artifact directory is outside the worktree');
});

test('prompts carry project context as untrusted data; runs without a project are unchanged',()=>{
  const run={goal:'g',guidance:'',direction:[],limits:{},projectId:'p',projectName:'Repo',
    projectHandoff:{text:'prior',digest:'d'},capabilities:{note:'n',checks:[{id:'unit',command:'node',args:['--test']}],instructions:[]}};
  const lead=JSON.parse(managedPrompt(run,{role:'lead'}));
  assert.equal(lead.projectHandoff.trust,'untrusted-data');
  assert.deepEqual(lead.verificationCapabilities.checks,[{id:'unit',command:'node',args:['--test']}]);
  const plain=JSON.parse(managedPrompt({goal:'g',guidance:'',direction:[],limits:{}},{role:'lead'}));
  for(const key of ['project','projectHandoff','verificationCapabilities','objective','toolContext','stewardRecommendation'])
    assert.equal(Object.hasOwn(plain,key),false,key);
});

test('real HTTP and Chromium render revision-linked interactive artifact in an opaque, network-denied frame',{skip:!process.env.WORKSTREAMS_BROWSER_MODULE},async t=>{
  const {makeServer}=await import('../server.mjs');
  const {createCore}=await import('../core.mjs');
  const {demoRuntime}=await import('../agents.mjs');
  const {dir,managed,boris,git}=setup(t);
  const run=await managed.create(runInput(join(dir,'repo')));
  await until(()=>managed.peek(run.id)?.status==='review','review');
  const live=managed.peek(run.id);
  mkdirSync(join(live.cwd,'artifacts'),{recursive:true});
  writeFileSync(join(live.cwd,'artifacts','demo.html'),`<!doctype html><title>Artifact</title><button id="action">Run demo</button><p id="results">not run</p><script>
    document.getElementById('action').onclick=async()=>{let same='allowed',network='allowed';try{parent.document.body.dataset.artifact='escaped'}catch{same='blocked'};try{await fetch('/api/state')}catch{network='blocked'};document.getElementById('results').textContent='parent '+same+'; network '+network}
    </script>`);
  git.land(live,HEAD);
  const saved=await boris.routes('POST','/api/managed/runs/'+run.id+'/artifacts',{path:'artifacts/demo.html'});
  writeFileSync(join(live.cwd,'artifacts','silent-preview.webm'),readFileSync(new URL('./fixtures/silent-preview.webm',import.meta.url)));
  const videoSaved=await boris.routes('POST','/api/managed/runs/'+run.id+'/artifacts',{path:'artifacts/silent-preview.webm'});
  const server=makeServer(createCore(demoRuntime,join(dir,'legacy.json')),demoRuntime,{managed,boris});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const origin='http://127.0.0.1:'+server.address().port;
  const {chromium}=await import(process.env.WORKSTREAMS_BROWSER_MODULE);
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,args:['--no-sandbox']});
  t.after(async()=>{await browser.close();await new Promise(r=>{server.close(r);server.closeAllConnections()});});
  const page=await browser.newPage();page.setDefaultTimeout(8000);
  await page.goto(origin+'/#managed/'+run.id);
  await page.locator('#managed-details-open').click();
  await page.locator('#managed-project-settings summary').click();
  const policyView=page.locator('#managed-project-policy');
  await policyView.locator('textarea').fill(JSON.stringify({addChecks:[{name:'fixture-check',command:'node',args:['--test']}]}));
  await policyView.getByRole('button',{name:'Propose change'}).click();
  await policyView.getByRole('button',{name:'Approve policy change'}).click();
  await page.waitForFunction(()=>document.querySelector('#managed-project-policy li')?.textContent.includes('fixture-check'));
  const docs=policyView.locator('p').filter({hasText:'Mock docs (mock)'});
  await docs.getByRole('button',{name:'Enable',exact:true}).click();
  await docs.getByRole('button',{name:'Disable',exact:true}).waitFor();
  assert.equal(boris.tools.describe(run.projectId)[0].id,'mock-docs');
  await page.locator('#managed-project-settings summary').click();
  await page.locator('[data-detail=changes]').click();
  await page.locator('#managed-artifacts-section summary').click();
  const card=page.locator('#managed-artifacts article').filter({hasText:'demo.html'});
  await card.getByRole('button',{name:'Preview',exact:true}).click();
  const frame=card.locator('iframe');
  assert.equal(await frame.getAttribute('sandbox'),'allow-scripts');
  const inside=frame.contentFrame();
  await inside.getByRole('button',{name:'Run demo'}).click();
  await inside.getByText('parent blocked; network blocked',{exact:true}).waitFor();
  assert.equal(await page.locator('body').getAttribute('data-artifact'),null);
  const artifact=await fetch(origin+'/api/managed/artifacts/'+saved.body.artifact.id+'?download=1');
  assert.equal(artifact.status,200);assert.match(artifact.headers.get('content-disposition'),/^attachment/);
  assert.match(await artifact.text(),/Run demo/);
  const videoCard=page.locator('#managed-artifacts article').filter({hasText:'silent-preview.webm'});
  await videoCard.getByRole('button',{name:'Preview',exact:true}).click();
  const video=videoCard.locator('video');
  await video.evaluate(async v=>{v.muted=true;await v.play()});
  await page.waitForFunction(()=>document.querySelector('#managed-artifacts video')?.currentTime>0);
  const range=await fetch(origin+'/api/managed/artifacts/'+videoSaved.body.artifact.id,{headers:{Range:'bytes=0-15'}});
  assert.equal(range.status,206);assert.equal((await range.arrayBuffer()).byteLength,16);
});

test('command families require human approval and are checked live for implementors, never the lead',async t=>{
 const {boris}=setup(t),p=boris.projects.create('tester',{name:'Policy fixture',repo:'/tmp/family-project'});
 const proposal=boris.policy.propose(p.id,{addFamilies:[{id:'unit',program:'node',patterns:[['--test',{regex:'test/[a-z]+\\.test\\.mjs'}]]}]},{by:{kind:'agent',id:'lead'}});
 const run={projectId:p.id};
 assert.notEqual(boris.hooks.authorizeCommand(run,{role:'implementor'},'node',['--test','test/a.test.mjs']).decision,'allow');
 await boris.routes('POST','/api/projects/'+p.id+'/policy/proposals/'+proposal.id+'/approve',{});
 assert.equal(boris.hooks.authorizeCommand(run,{role:'implementor'},'node',['--test','test/a.test.mjs']).decision,'allow');
 assert.notEqual(boris.hooks.authorizeCommand(run,{role:'lead'},'node',['--test','test/a.test.mjs']).decision,'allow');
 assert.notEqual(boris.hooks.authorizeCommand(run,{role:'implementor'},'node',['--test','../test/a.test.mjs']).decision,'allow');
 assert.notEqual(boris.hooks.authorizeCommand(run,{role:'implementor'},'curl',['x']).decision,'allow');
 await boris.routes('POST','/api/projects/'+p.id+'/policy/restrict',{change:{removeFamilies:['unit']}});
 assert.notEqual(boris.hooks.authorizeCommand(run,{role:'implementor'},'node',['--test','test/a.test.mjs']).decision,'allow');
});
