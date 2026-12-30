import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';

const id='11111111-1111-4111-8111-111111111111',other='22222222-2222-4222-8222-222222222222';
test('mobile navigation, chat scrolling, decision sheet, team drill-down and composer work at phone sizes', {skip:!process.env.WORKSTREAMS_BROWSER_MODULE}, async t=>{
  const now=new Date().toISOString(),run={id,title:'Review the long integration workstream with a descriptive title',goal:'Verify the candidate.',root:'/tmp/mobile-fixture',status:'decision',createdAt:now,updatedAt:now,agents:[{id:'lead',role:'lead',status:'idle',model:'sonnet'},{id:'worker',role:'implementor',title:'Integration wiring',status:'blocked'}],decisions:[{id:'decision-1',status:'pending',text:'A required decision. '+('Explain the tradeoff in plain language. '.repeat(85))}],usage:{turns:5,tokens:9,costUsd:0},limits:{}};
  const run2={...run,id:other,title:'Other independent workstream',status:'paused',decisions:[]};
  const dialogue=Array.from({length:35},(_,i)=>({seq:i+1,role:i%3===0?'user':'lead',text:'Message '+(i+1)+' '+('Earlier context. '.repeat(13)),at:now}));
  dialogue.push({seq:36,role:'lead',text:'LATEST ORCHESTRATOR MESSAGE: waiting for a decision.',at:now});
  const state={mode:'Claude team',managedEnabled:true,teamEnabled:true,streams:[],providers:[],models:[]},posted=[],decisionPosts=[];
  const assets=new Set(['index.html','app.js','workflow.js','native-ui.js','conversation.js','style.css','boris-ui.js','routines.js','routines.html']);
  const server=createServer(async(req,res)=>{
    const path=req.url.split('?')[0],name=path==='/'?'index.html':path.slice(1);
    if(assets.has(name)){res.setHeader('Content-Type',name.endsWith('.html')?'text/html':name.endsWith('.css')?'text/css':'text/javascript');res.end(await readFile(new URL('../public/'+name,import.meta.url)));return;}
    if(name==='terminal.js'||name==='terminal.css'){res.end();return;}
    let value={};
    if(path==='/api/state')value=state;
    else if(path==='/api/managed/runs')value=[run,run2];
    else if(path==='/api/managed/runs/'+id)value={run,dialogue,events:[],workspace:{collections:[]}};
    else if(path==='/api/managed/runs/'+other)value={run:run2,dialogue:[],events:[],workspace:{collections:[]}};
    else if(req.method==='POST'&&path.endsWith('/decision')){
      let body='';for await(const b of req)body+=b;decisionPosts.push(JSON.parse(body));
      if(decisionPosts.length===1){res.statusCode=409;value={error:'Decision changed; retry.'};}
      else{run.decisions=[];run.status='working';value=run;}
    }
    else if(req.method==='POST'&&path.endsWith('/direction')){let body='';for await(const b of req)body+=b;posted.push(JSON.parse(body));value=run;}
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const {chromium}=await import(process.env.WORKSTREAMS_BROWSER_MODULE);
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,args:['--no-sandbox']});
  t.after(async()=>{await browser.close();await new Promise(r=>{server.close(r);server.closeAllConnections();});});
  const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,deviceScaleFactor:2});
  page.setDefaultTimeout(8000);
  const origin='http://127.0.0.1:'+server.address().port;
  const toggle=page.locator('#mobile-nav-toggle'),rail=page.locator('#workstream-navigation'),scroll=page.locator('#managed-dialogue'),composer=page.locator('#managed-direction'),latest=scroll.locator('[data-latest=true]');
  const inViewport=(locator)=>locator.evaluate(el=>{const r=el.getBoundingClientRect();return r.top>=-1&&r.bottom<=visualViewport.height+1&&r.left>=-1&&r.right<=innerWidth+1;});
  const noOverflow=()=>page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1&&document.documentElement.scrollHeight<=innerHeight+1);
  await page.goto(origin+'/#managed/'+id);await latest.waitFor();
  assert.equal(await rail.isVisible(),false,'rail should not consume conversation space');
  assert.equal(await toggle.isVisible(),true);
  assert.equal(await inViewport(composer),true,'composer visible without page scrolling');
  assert.equal(await noOverflow(),true,'no document overflow');
  assert.ok(await scroll.evaluate(e=>e.clientHeight)>300,'conversation has the majority of available height');
  assert.match(await latest.textContent(),/LATEST ORCHESTRATOR MESSAGE/);
  assert.equal(await latest.evaluate(e=>e.getBoundingClientRect().bottom<=e.parentElement.getBoundingClientRect().bottom+1),true,'decision banner must not clip the newest short message');
  assert.equal(await page.locator('#managed-jump').isVisible(),false);
  await page.locator('#managed-direction-text').fill('Exact mobile draft');
  await scroll.evaluate(e=>e.scrollTop=30);
  await page.locator('#managed-mobile-decisions').click();
  const decisionDialog=page.locator('#mobile-decisions-dialog');
  assert.equal(await decisionDialog.isVisible(),true);
  const decisionSlot=page.locator('#mobile-decisions-slot');
  assert.ok(await decisionSlot.evaluate(e=>e.scrollHeight>e.clientHeight),'long decision gets its own scrollable sheet');
  await decisionSlot.evaluate(e=>e.scrollTop=e.scrollHeight);
  assert.equal(await decisionDialog.getByRole('button',{name:'Approve',exact:true}).isVisible(),true);
  await page.locator('#mobile-decisions-close').click();
  assert.equal(await decisionDialog.isVisible(),false);
  assert.equal(await page.locator('#managed-direction-text').inputValue(),'Exact mobile draft');
  await toggle.click();assert.equal(await rail.isVisible(),true);
  assert.equal(await toggle.getAttribute('aria-expanded'),'true');
  assert.equal(await page.locator('main').evaluate(e=>e.inert),true);
  await rail.getByRole('button',{name:'Inbox'}).click();
  assert.equal(await rail.isVisible(),false);assert.equal(await page.locator('#inbox').isVisible(),true);
  assert.equal(await page.locator('main').evaluate(e=>e.inert),false);
  await toggle.click();
  await rail.getByRole('button',{name:/Review the long integration/}).click();
  await latest.waitFor();
  assert.equal(await rail.isVisible(),false);
  assert.equal(await page.locator('#managed-direction-text').inputValue(),'Exact mobile draft');
  await page.locator('#managed-team-open').click();
  const drawer=page.locator('#managed-details');
  assert.equal(await drawer.isVisible(),true);
  await page.locator('#managed-agents button[data-node-key]').first().click();
  assert.equal(await page.locator('#managed-agent-inspector').isVisible(),true);
  assert.equal(await page.locator('.team-map').isVisible(),false,'agent inspector replaces graph on phone');
  await page.locator('#managed-agent-close').click();
  assert.equal(await page.locator('.team-map').isVisible(),true);
  await page.locator('#managed-details-close').click();
  await page.setViewportSize({width:320,height:568});
  await page.waitForTimeout(150);
  assert.equal(await noOverflow(),true,'no page overflow on compact phone');
  assert.equal(await inViewport(composer),true);
  await page.setViewportSize({width:390,height:420});
  await page.waitForTimeout(150);
  assert.equal(await inViewport(composer),true,'composer stays reachable in reduced viewport');
  await composer.getByRole('button',{name:'Send'}).click();
  await page.waitForFunction(()=>document.querySelector('#managed-direction-text').value==='');
  assert.deepEqual(posted,[{text:'Exact mobile draft'}]);
  await page.setViewportSize({width:390,height:844});
  await page.locator('#managed-mobile-decisions').click();
  const approve=decisionDialog.getByRole('button',{name:'Approve',exact:true});
  await approve.click();
  await page.locator('#mobile-decisions-error').waitFor();
  assert.match(await page.locator('#mobile-decisions-error').textContent(),/Decision changed/);
  await approve.click();
  await decisionDialog.waitFor({state:'hidden'});
  assert.deepEqual(decisionPosts,[{id:'decision-1',choice:'approve'},{id:'decision-1',choice:'approve'}]);
  assert.equal(await page.locator('#managed-mobile-decisions').isVisible(),false);
  await page.setViewportSize({width:1280,height:800});
  await page.waitForTimeout(150);
  assert.equal(await toggle.isVisible(),false);
  assert.equal(await rail.isVisible(),true,'desktop retains its navigation rail');
});
