import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {buildManagedCreation,managedInboxEntries,managedFromHash,accountProfileOption,accountProfileStatus,runAccountFact,runAccountLine,wrongAccountGuidance} from '../public/workflow.js';

const fixture='/tmp/managed-ui-fixture';
const preview={input:fixture,value:{kind:'git',root:fixture,branch:'main',head:'0123456789abcdef'}};
const initialFields={title:'Ship a fixture',goal:'Pass the local checks',path:fixture,checkout:'worktree',transport:'team',managedChecks:'npm test'};
const runId='23632de6-9fc4-4a55-b578-56f6fa247fe0';
const PID='p_0123456789abcdef';

test('managed creation omits optional values, validates explicit checks, and does not enable spending',()=>{
  assert.deepEqual(buildManagedCreation({fields:initialFields,preview}),{
    title:initialFields.title,goal:initialFields.goal,guidance:undefined,path:fixture,limits:{},checks:[{command:'npm',args:['test']}]
  });
  const fields={...initialFields,managedConcurrency:'2',managedMinutes:'4',managedCost:'0.25',managedRetries:'0',
    managedChecks:'["npm", "test"]\n["git", "diff", "--check"]',leadModel:'haiku',implementorModel:'sonnet',
    teamAllowCredits:true};
  const built=buildManagedCreation({fields,preview});
  assert.deepEqual(built.limits,{concurrency:2,elapsedMs:240000,maxCostUsd:0.25,maxRetries:0});
  assert.deepEqual(built.checks,[{command:'npm',args:['test']},{command:'git',args:['diff','--check']}]);
  assert.equal(built.leadModel,'haiku');
  assert.equal(built.implementorModel,'sonnet');
  assert.equal(Object.hasOwn(built,'teamAllowCredits'),false);
  assert.equal(Object.hasOwn(built,'includedOnlyConfirmed'),false);
  assert.equal(buildManagedCreation({fields:{...fields,managedIncludedOnly:'on'},preview}).includedOnlyConfirmed,true);
  assert.throws(()=>buildManagedCreation({fields:{...fields,leadModel:'fable'},preview}),/Fable is included/);
  assert.equal(buildManagedCreation({fields:{...fields,leadModel:'fable',fableIncludedConfirmed:'on'},preview}).fableIncludedConfirmed,true);
  assert.throws(()=>buildManagedCreation({fields:{...fields,managedChecks:'npm test && exit'},preview}),/simple command/);
  assert.throws(()=>buildManagedCreation({fields:{...fields,managedChecks:''},preview}),/at least one/);
  const objective={metric:'passing tests',direction:'maximize',target:20,checkRef:'check-1',parser:{kind:'node-test',field:'pass'}};
  assert.deepEqual(buildManagedCreation({fields:{...initialFields,managedObjective:JSON.stringify(objective)},preview}).objective,objective);
  assert.throws(()=>buildManagedCreation({fields:{...initialFields,managedObjective:'not-json'},preview}),/JSON object/);
  assert.throws(()=>buildManagedCreation({fields:{...fields,managedConcurrency:'-1'},preview}),/valid numbers/);
});

test('managed creation sends profileId only when an account profile was chosen',()=>{
  const base=buildManagedCreation({fields:initialFields,preview});
  // Absent or empty (profiles unavailable): request is byte-for-byte unchanged.
  assert.deepEqual(buildManagedCreation({fields:{...initialFields,accountProfile:''},preview}),base);
  assert.equal(Object.hasOwn(buildManagedCreation({fields:{...initialFields,accountProfile:''},preview}),'profileId'),false);
  const named=buildManagedCreation({fields:{...initialFields,accountProfile:PID},preview});
  assert.deepEqual(named,{...base,profileId:PID});
  assert.equal(Object.keys(named).at(-1),'profileId');
  assert.equal(buildManagedCreation({fields:{...initialFields,accountProfile:'default'},preview}).profileId,'default');
  for(const bad of ['p_123','../x','Default','p_0123456789ABCDEF'])
    assert.throws(()=>buildManagedCreation({fields:{...initialFields,accountProfile:bad},preview}),/account profile/);
});

test('account profile labels and run account summary use only label/plan/status, never emails or fingerprints',()=>{
  const hex='ab'.repeat(32);
  const team={id:'default',kind:'default',label:'Default',loggedIn:true,eligible:true,plan:'team',workspaceLabel:'Acme',workspace:hex,identity:hex};
  assert.equal(accountProfileStatus(team),'Signed in · Team · Acme');
  assert.equal(accountProfileOption(team),'Default (native login) — Signed in · Team · Acme');
  assert.equal(accountProfileStatus({id:PID,kind:'named',label:'Personal',loggedIn:false,checkedAt:'2026-01-01T00:00:00Z'}),'Signed out');
  assert.equal(accountProfileStatus({id:PID,kind:'named',label:'Personal',loggedIn:true,eligible:false,plan:null,checkedAt:'x'}),'Not eligible');
  assert.equal(accountProfileOption({id:PID,kind:'named',label:'Personal',loggedIn:true,eligible:true,plan:'max',workspaceLabel:null,checkedAt:'x'}),'Personal — Signed in · Max');
  assert.equal(accountProfileStatus({id:'default',kind:'default'}),'Not checked yet');
  assert.ok(!accountProfileOption(team).includes(hex));

  assert.equal(runAccountLine({profileId:PID,profileLabel:'Personal',providerAccount:{plan:'max',identity:hex,email:'me@example.com'}}),'Account: Personal · Max');
  assert.equal(runAccountLine({profileId:'default',profileLabel:'Default',providerAccount:{plan:'team',workspace:hex}}),'Account: Default (native login) · Team');
  assert.equal(runAccountLine({providerAccount:{plan:'pro'}}),'Account: Default (native login) · Pro');
  assert.equal(runAccountLine({}),'Account: Default (native login)');
  assert.deepEqual(runAccountFact({profileId:PID,profileLabel:'Work',providerAccount:{plan:'team'}}),{label:'Account',text:'Work · Team'});
  const line=runAccountLine({profileId:PID,profileLabel:'Personal',providerAccount:{plan:'max',identity:hex,email:'me@example.com'}});
  assert.ok(!line.includes('example.com')&&!line.includes(hex));
});

test('wrong-account guidance for named and default/legacy runs counts other live default-login teams',()=>{
  const reason='The active Claude account is a different account than this run.';
  assert.equal(wrongAccountGuidance({id:'a',status:'working',reason}),null);
  assert.equal(wrongAccountGuidance({id:'a',status:'failed',reason:'Token limit reached'}),null);
  const named=wrongAccountGuidance({id:'a',status:'paused',reason,profileId:PID,profileLabel:'Personal'});
  assert.equal(named.kind,'named');
  assert.equal(named.text,'This team is pinned to profile Personal. Sign that profile back in (Manage Claude accounts → copy its sign-in command), then Resume.');
  const runs=[
    {id:'a',status:'failed'},
    {id:'b',status:'working'},
    {id:'c',status:'verifying',profileId:'default'},
    {id:'d',status:'working',profileId:PID},
    {id:'e',status:'paused'},
    {id:'f',status:'planning',profileId:''},
  ];
  for(const r of ['Switch back to the original account.','Sign the default Claude Code login back into your personal Claude subscription.','Claude Code is not signed in.',reason]){
    const g=wrongAccountGuidance({id:'a',status:'failed',reason:r},runs);
    assert.equal(g.kind,'default',r);
    assert.match(g.text,/^This team was created under the default Claude Code login\. Sign the default login back into that account \(claude auth login\), confirm included-only usage, then Resume\. Named profiles cannot resume this session\. Wait until no other default-login team is running\.$/);
    assert.equal(g.otherDefaultRuns,3);
    assert.equal(g.note,'3 other default-login teams are running now.');
  }
  const one=wrongAccountGuidance({id:'a',status:'failed',reason,profileId:'default'},[{id:'b',status:'working'}]);
  assert.equal(one.note,'1 other default-login team is running now.');
  assert.equal(wrongAccountGuidance({id:'a',status:'failed',reason},[]).note,'No other default-login team is running now.');
});

test('managed Inbox uses only pending decisions and actionable terminal states',()=>{
  const run={id:runId,title:'Fixture',status:'decision',decisions:[
    {id:'old',status:'approved',text:'Old'}, {id:'current',status:'pending',text:'Does this need scope?'}
  ]};
  assert.deepEqual(managedInboxEntries([run]).map(e=>[e.kind,e.decision?.id]),[['decision','current']]);
  assert.deepEqual(managedInboxEntries([{...run,status:'review',decisions:[]}]).map(e=>e.kind),['review']);
  assert.equal(managedInboxEntries([{...run,status:'working',decisions:[]}]).length,0);
  assert.equal(managedFromHash('#managed/'+runId),runId);
  assert.equal(managedFromHash('#managed/not-a-run'),null);
});

test('browser opens a managed team, routes decisions, and keeps resume separate',{skip:!process.env.WORKSTREAMS_BROWSER_MODULE},async t=>{
  const state={mode:'Claude team',managedEnabled:true,teamEnabled:true,streams:[],providers:[],models:[]};
  const posted=[];
  let run=null;
  const assets=new Map([['/','index.html'],['/app.js','app.js'],['/workflow.js','workflow.js'],['/native-ui.js','native-ui.js'],['/conversation.js','conversation.js'],['/style.css','style.css']]);
  const server=createServer(async(req,res)=>{
    const path=req.url?.split('?')[0];
    if(assets.has(path)){
      res.setHeader('Content-Type',path==='/'?'text/html':path.endsWith('.css')?'text/css':'text/javascript');
      res.end(await readFile(new URL('../public/'+assets.get(path),import.meta.url)));
      return;
    }
    if(path==='/terminal.js'||path==='/terminal.css'){res.end();return;}
    let input={};
    if(req.method==='POST'){
      let body='';for await(const chunk of req)body+=chunk;
      input=JSON.parse(body);posted.push({path,input});
    }
    let output={};
    if(path==='/api/state')output=state;
    else if(path==='/api/inspect-folder')output=preview.value;
    else if(path==='/api/managed/runs'){
      if(req.method==='POST')run={id:runId,title:input.title,goal:input.goal,root:input.path,
        status:'decision',agents:[{id:'a1',role:'lead',status:'waiting',model:'sonnet'}],
        decisions:[{id:'d1',text:'Approve this scope?',status:'pending'}],usage:{turns:1,tokens:12,costUsd:0},
        createdAt:new Date().toISOString()};
      output=req.method==='POST'?run:run?[run]:[];
    }else if(path==='/api/managed/runs/'+runId) output={run,workspace:{collections:[]},events:[]};
    else if(path==='/api/managed/runs/'+runId+'/decision'){
      run.status='working';run.decisions[0].status='approved';output=run;
    }else if(path==='/api/managed/runs/'+runId+'/resume'){
      run.status='working';run.reason='';run.limits={maxTokens:null,maxTurns:null,elapsedMs:null,maxCostUsd:null};output=run;
    }else if(path==='/api/managed/runs/'+runId+'/direction')output=run;
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify(output));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>{server.close(r);server.closeAllConnections();}));
  const {chromium}=await import(process.env.WORKSTREAMS_BROWSER_MODULE);
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,args:['--no-sandbox']});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  page.setDefaultTimeout(8000);page.setDefaultNavigationTimeout(8000);
  await page.goto('http://127.0.0.1:'+server.address().port);
  await page.locator('#new').click();
  const choices=page.locator('#start-choices button');
  assert.deepEqual(await choices.allTextContents(),['Start a team','Resume a session']);
  assert.deepEqual(await choices.evaluateAll(nodes=>nodes.map(n=>n.getAttribute('aria-pressed'))),['false','false']);
  await page.getByRole('button',{name:'Resume a session',exact:true}).click();
  assert.equal(await page.locator('#saved-picker').isVisible(),true);
  assert.equal(await page.locator('#managed-setup').isVisible(),false);
  await page.getByRole('button',{name:'Start a team',exact:true}).click();
  assert.equal(await page.locator('#saved-picker').isVisible(),false);
  await page.locator('#workspace-path').fill(fixture);
  await page.locator('#workspace-path').press('Tab');
  await page.waitForFunction(()=>document.querySelector('#workspace-info').textContent&&!document.querySelector('#workspace-info').textContent.includes('Checking'));
  assert.equal(await page.locator('#workstream-name').isVisible(),false);
  assert.equal(await page.locator('[name=managedChecks]').isVisible(),false);
  assert.equal(await page.locator('#managed-included-only').isVisible(),false);
  assert.equal(await page.locator('#workstream-name').inputValue(),'');
  const longGoal='Entire brief: '+('Task 🧭 café\n').repeat(2100)+' END OF BRIEF';
  await page.locator('#workstream-goal').focus();
  await page.keyboard.insertText(longGoal);
  assert.equal(await page.locator('#workstream-goal').inputValue(),longGoal);
  const longGuidance='Constraints: '+('Preserve exact details.\n').repeat(1100)+' END GUIDANCE';
  await page.locator('#create-optional summary').click();
  await page.locator('[name=guidance]').focus();await page.keyboard.insertText(longGuidance);
  assert.equal(await page.locator('[name=guidance]').inputValue(),longGuidance);
  await page.locator('#create-submit').click();
  assert.equal(await page.locator('#workstream-goal').isVisible(),false);
  assert.equal(await page.locator('#managed-included-only').isVisible(),true);
  // Without accountProfiles in /api/state the account picker stays hidden (default-only).
  assert.equal(await page.locator('#account-profile-label').isVisible(),false);
  assert.equal(await page.locator('#managed-accounts').isVisible(),false);
  assert.equal(posted.some(p=>p.path==='/api/managed/runs'),false,'no model starts before exact checks and billing approval');
  await page.locator('[name=managedChecks]').fill('["npm","test"]');
  assert.equal(await page.locator('#managed-included-only').isChecked(),false);
  await page.locator('#managed-included-only').check();
  await page.locator('#managed-setup summary').click();
  await page.locator('[name=leadModel]').selectOption('fable');
  assert.equal(await page.locator('#fable-included-confirmed').isVisible(),true);
  assert.equal(await page.locator('#fable-included-confirmed').evaluate(e=>e.required),true);
  await page.locator('#fable-included-confirmed').check();
  await page.getByRole('button',{name:'Start workstream',exact:true}).click();
  await page.locator('#managed-title').waitFor({state:'visible'});
  assert.equal(await page.locator('#managed-title').textContent(),longGoal.trim().replace(/\s+/g,' ').slice(0,100));
  assert.equal(posted.find(p=>p.path==='/api/managed/runs').input.goal,longGoal);
  assert.equal(posted.find(p=>p.path==='/api/managed/runs').input.guidance,longGuidance);
  assert.deepEqual(posted.find(p=>p.path==='/api/managed/runs').input.checks,[{command:'npm',args:['test']}]);
  assert.equal(posted.find(p=>p.path==='/api/managed/runs').input.includedOnlyConfirmed,true);
  assert.equal(posted.find(p=>p.path==='/api/managed/runs').input.leadModel,'fable');
  assert.equal(posted.find(p=>p.path==='/api/managed/runs').input.fableIncludedConfirmed,true);
  assert.equal(Object.hasOwn(posted.find(p=>p.path==='/api/managed/runs').input,'profileId'),false);
  // Lead-conversation-first view: factual summary on top, team/native sessions folded away.
  await page.waitForFunction(()=>/Decision needed: “Approve this scope\?”/.test(document.querySelector('#managed-summary')?.textContent??''));
  assert.equal(await page.locator('#managed-team-details').evaluate(d=>d.open),false);
  assert.equal(await page.locator('#managed-details').isVisible(),false);
  assert.equal(await page.locator('#managed-summary').isVisible(),false,'no duplicate summary in the conversation');
  assert.equal(await page.locator('#managed-dialogue').isVisible(),true);
  assert.equal(await page.locator('#managed-decisions h2').textContent(),'Decision needed');
  await page.locator('#managed-details-open').click();
  assert.equal(await page.locator('#managed-summary').isVisible(),true);
  await page.locator('[data-detail=team]').click();
  assert.equal(await page.locator('#managed-agents').isVisible(),true);
  assert.equal(await page.locator('#managed-summary').isVisible(),false);
  assert.equal(await page.locator('#managed-agents .team-node[data-role=lead]').count(),1);
  await page.locator('#managed-details-close').click();
  await page.locator('#managed-direction-text').fill('Draft kept across polls');
  await page.waitForTimeout(1900);
  assert.equal(await page.locator('#managed-direction-text').inputValue(),'Draft kept across polls');
  await page.locator('#open-inbox').click();
  await page.locator('#managed-inbox').getByRole('button',{name:'Approve',exact:true}).click();
  await page.waitForFunction(()=>!document.querySelector('#managed-inbox button'));
  assert.deepEqual(posted.find(p=>p.path.endsWith('/decision')).input,{id:'d1',choice:'approve'});
  assert.equal(posted.some(p=>p.path.startsWith('/api/streams')),false);
  run.status='paused';run.reason='Measured model usage reached the run limit.';
  run.limits={maxTokens:100,maxTurns:40,elapsedMs:900000,maxCostUsd:null};
  await page.goto('http://127.0.0.1:'+server.address().port+'/?test=resume#managed/'+runId);
  const resume=page.getByRole('button',{name:'Resume without work limits',exact:true});
  await resume.waitFor({state:'visible'});
  assert.equal(await page.locator('#managed-direction-text').inputValue(),'Draft kept across polls','draft survives reload');
  await resume.click();
  await page.waitForFunction(()=>document.querySelector('#managed-status').textContent.toLowerCase()==='working');
  assert.deepEqual(posted.find(p=>p.path.endsWith('/resume')).input,{clearWorkLimits:true});
  const longMessage='Follow-up: '+('More detail 🧭\n').repeat(2000)+' END MESSAGE';
  await page.locator('#managed-direction-text').fill('');await page.locator('#managed-direction-text').focus();
  await page.keyboard.insertText(longMessage);
  assert.equal(await page.locator('#managed-direction-text').inputValue(),longMessage);
  await page.locator('#managed-direction button').click();
  await page.waitForFunction(()=>document.querySelector('#managed-direction-text').value==='');
  assert.equal(posted.find(p=>p.path.endsWith('/direction')).input.text,longMessage);
});
