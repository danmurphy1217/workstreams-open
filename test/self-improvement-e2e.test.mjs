import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {makeServer} from '../server.mjs';
import {createCore} from '../core.mjs';
import {demoRuntime} from '../agents.mjs';
import {openManagedStore} from '../managed-store.mjs';
import {makeManagedRuntime,managedLimits} from '../managed-runtime.mjs';
import {makeManagedGit} from '../managed-git.mjs';
import {makeRoutines,routineRoutes,managedStarter,managedRunStatus} from '../routines.mjs';

function fixture(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'workstreams-routines-e2e-')));
  const repo=join(root,'repo');mkdirSync(repo);
  const git=(...args)=>execFileSync('git',args,{cwd:repo,stdio:'ignore'});
  git('init','-q');git('config','user.name','Fixture');git('config','user.email','fixture@example.test');writeFileSync(join(repo,'AGENTS.md'),'Committed project guidance.\n');
  writeFileSync(join(repo,'check.mjs'),'console.log("verified fixture");\n');
  git('add','.');git('-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','fixture');
  const state=join(root,'state.sqlite'),store=openManagedStore(state);
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  return {root,repo,state,store,git};
}

test('real HTTP and Chromium create paused routine, enable, run once, surface actual managed preflight blocker, pause',{skip:!process.env.WORKSTREAMS_BROWSER_MODULE},async t=>{
  const f=fixture(t);let now=1700000000000,preflights=0,prompts=0;
  const managed=makeManagedRuntime({store:f.store,git:makeManagedGit({directory:join(f.root,'teams')}),
    provider:{preflight:async({includedOnlyConfirmed})=>{preflights++;assert.equal(includedOnlyConfirmed,true);throw Error('Fixture subscription unavailable. No prompt sent.');},run:async()=>{prompts++;throw Error('must not invoke model');}},clock:()=>now,timers:false});
  const owner='fixture';
  const routines=makeRoutines({store:f.store,validateLimits:managedLimits,start:managedStarter(managed),runStatus:managedRunStatus(managed),clock:()=>now});
  const server=makeServer(createCore(demoRuntime,join(f.root,'legacy.json')),demoRuntime,{managed,routineRoutes:routineRoutes({routines,owner,listRuns:()=>managed.list()})});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const origin='http://127.0.0.1:'+server.address().port;
  const {chromium}=await import(process.env.WORKSTREAMS_BROWSER_MODULE);
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,args:['--no-sandbox']});
  t.after(async()=>{await browser.close();await new Promise(r=>{server.close(r);server.closeAllConnections();});managed.close();});
  const page=await browser.newPage();page.setDefaultTimeout(8000);page.setDefaultNavigationTimeout(8000);
  await page.goto(origin);
  await page.locator('#open-routines').click();
  await page.getByText('No routines yet.',{exact:true}).waitFor();
  const resp=await fetch(origin+'/routines.html');
  assert.match(resp.headers.get('content-security-policy'),/script-src 'self';/);
  assert.match(await resp.text(),/<script type="module" src="\/routines.js"><\/script>/);
  await page.locator('[name=title]').fill('Weekly fixture');
  await page.locator('[name=repo]').fill(f.repo);
  await page.locator('[name=goal]').fill('Run check without a model charge');
  await page.locator('[name=checks]').fill('node check.mjs');
  await page.locator('[name=every]').fill('15');
  await page.locator('[name=confirm]').check();
  await page.getByRole('button',{name:'Create routine'}).click();
  await page.getByText('Weekly fixture',{exact:true}).waitFor();
  let [routine]=routines.list(owner);assert.equal(routine.enabled,false);assert.equal(preflights,0);
  await page.getByRole('button',{name:'Enable',exact:true}).click();
  await page.getByText('Enabled',{exact:true}).waitFor();
  [routine]=routines.list(owner);assert.equal(routine.enabled,true);assert.equal(routine.includedOnlyConfirmed,true);
  now=routine.nextRunAt+1;
  await Promise.all([routines.tick(),routines.tick()]);await routines.tick();
  assert.equal(preflights,1);assert.equal(prompts,0);assert.equal(managed.list().length,1);
  [routine]=routines.list(owner);assert.equal(routine.lastResult.status,'failed');assert.match(routine.blocker.reason,/Fixture subscription unavailable/);
  await page.goto(origin+'/#inbox');
  await page.getByRole('heading',{name:'Routine: Weekly fixture'}).waitFor();
  const card=page.locator('#managed-inbox article').filter({hasText:'Routine: Weekly fixture'});
  await card.getByRole('button',{name:'Open workstream'}).click();
  await page.locator('#managed-title').waitFor();assert.equal(await page.locator('#managed-title').textContent(),'Routine: Weekly fixture');
  await page.locator('#managed-details-open').click();
  await page.locator('#managed-stop').click();
  for(let i=0;i<50&&routines.list(owner)[0].enabled;i++)await delay(50);
  [routine]=routines.list(owner);assert.equal(routine.enabled,false);assert.equal(routine.blocker,null);
  now+=100000000;await routines.tick();assert.equal(preflights,1);
  assert.equal(f.store.loadRoutines()[0].enabled,false);
});

test('actual runtime pins identical committed guidance across lead/worker, never a later dirty edit',async t=>{
  const f=fixture(t),seen=[];
  const managed=makeManagedRuntime({store:f.store,git:makeManagedGit({directory:join(f.root,'teams'),runCheck:async()=>({exitCode:0,passed:true,output:'verified'})}),
    provider:{run:async({agent,tools:{invoke},prompt})=>{
      const p=JSON.parse(prompt);seen.push({role:agent.role,p});
      if(agent.role==='lead'){
        const state=await invoke('team_status');
        if(!state.agents.some(a=>a.role==='implementor')){
          writeFileSync(join(f.repo,'AGENTS.md'),'Later dirty local content.\n');
          await invoke('spawn_implementor',{assignment:'Write separate checkout'});
        }else if(state.agents.some(a=>a.role==='implementor'&&a.status==='landed'))await invoke('ready_for_review',{text:'Verified'});
      }else await invoke('report_landed',{text:'Checked pinned guidance'});
      return {usage:{turns:1,tokens:10}};
    }},timers:false});
  t.after(()=>managed.close());
  const r=await managed.create({title:'Pin',goal:'Check consistent context',path:f.repo,checks:[{command:'node',args:['check.mjs']}],includedOnlyConfirmed:true});
  for(let i=0;i<300&&managed.detail(r.id).run.status!=='review';i++)await delay(10);
  const result=managed.detail(r.id).run;assert.equal(result.status,'review');assert.ok(seen.some(x=>x.role==='implementor'));
  const lead=seen.find(x=>x.role==='lead').p,worker=seen.find(x=>x.role==='implementor').p;
  assert.equal(lead.projectContext,worker.projectContext);assert.ok(lead.projectContext);
  assert.match(lead.projectContext,/Committed project guidance/);assert.doesNotMatch(lead.projectContext,/Later dirty/);
  assert.equal(result.projectContext.commit,result.base);
});
