import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
const id='11111111-1111-4111-8111-111111111111';
test('real browser reopens long conversation at latest lead message, preserves history and draft through polling', {skip:!process.env.WORKSTREAMS_BROWSER_MODULE}, async t=>{
 const now=new Date().toISOString(),pause='Provider quota or billing limit stopped the run.';
 const run={id,title:'Workstreams conversation fixture',goal:'Finish the goal and verify the integrated candidate. '+('Prior work, acceptance criteria, maintain the current scope and preserve all existing records. '.repeat(10)),root:'/tmp/fixture',status:'paused',reason:pause,
  createdAt:now,updatedAt:now,agents:[{id:'lead',role:'lead',status:'idle',model:'sonnet'},{id:'worker',role:'implementor',title:'Integration wiring',status:'interrupted'}],decisions:[],usage:{turns:187,tokens:900,costUsd:0},limits:{}};
 const dialogue=Array.from({length:36},(_,i)=>({seq:i+1,role:i%3===0?'user':'lead',text:'Message '+(i+1)+' '+('history text '.repeat(12)),at:now}));
 dialogue.push({seq:37,role:'lead',text:'LATEST ORCHESTRATOR MESSAGE: integrated worker is awaiting verification.',at:now});
 const events=[{seq:38,type:'run_paused',at:now,data:{reason:pause}},{seq:39,type:'usage',at:now,data:{agentId:'worker',tokens:12}}];
 const state={mode:'Claude team',managedEnabled:true,teamEnabled:true,streams:[],providers:[],models:[]};
 const posted=[];
 const assets=new Set(['index.html','app.js','workflow.js','native-ui.js','conversation.js','style.css','boris-ui.js','routines.js','routines.html']);
 const server=createServer(async(req,res)=>{
  const path=req.url.split('?')[0],name=path==='/'?'index.html':path.slice(1);
  if(assets.has(name)){res.setHeader('Content-Type',name.endsWith('.html')?'text/html':name.endsWith('.css')?'text/css':'text/javascript');res.end(await readFile(new URL('../public/'+name,import.meta.url)));return}
  if(name==='terminal.js'||name==='terminal.css'){res.end();return}
  let value={};
  if(path==='/api/state')value=state;
  else if(path==='/api/managed/runs')value=[run];
  else if(path==='/api/managed/runs/'+id)value={run,dialogue,events,workspace:{collections:[]}};
  else if(req.method==='POST'&&path.endsWith('/direction')){let body='';for await(const b of req)body+=b;posted.push(JSON.parse(body));value=run}
  res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const {chromium}=await import(process.env.WORKSTREAMS_BROWSER_MODULE);
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,args:['--no-sandbox']});
 t.after(async()=>{await browser.close();await new Promise(r=>{server.close(r);server.closeAllConnections()});});
 const page=await browser.newPage({viewport:{width:1280,height:800}});page.setDefaultTimeout(8000);
 const origin='http://127.0.0.1:'+server.address().port;
 const latest=page.locator('#managed-dialogue [data-latest=true]');
 const visible=()=>latest.evaluate(el=>{const r=el.getBoundingClientRect(),p=el.parentElement.getBoundingClientRect();return r.bottom>p.top&&r.top<p.bottom&&r.bottom>0&&r.top<innerHeight;});
 await page.goto(origin+'/#managed/'+id);
 await latest.waitFor();assert.match(await latest.textContent(),/LATEST ORCHESTRATOR MESSAGE/);
 assert.equal(await visible(),true,'latest lead in visible conversation and viewport');
 assert.match(await page.locator('#managed-summary').textContent(),/Paused/);
 assert.equal(await page.locator('#managed-team-details').evaluate(e=>e.open),false);
 assert.equal(await page.locator('#managed-details').isVisible(),false);
 assert.match(await page.locator('#managed-now').innerText(),/Provider quota/);
 assert.equal(await page.locator('#managed-summary').isVisible(),false);
 const log=page.locator('details').filter({has:page.locator('#managed-events')});assert.equal(await log.evaluate(e=>e.open),false);
 await page.locator('#managed-direction-text').fill('  exact draft  \n');
 await page.locator('#managed-dialogue').evaluate(e=>e.scrollTop=50);
 await page.waitForTimeout(100);
 const oldTop=await page.locator('#managed-dialogue').evaluate(e=>e.scrollTop);
 run.status='working';run.agents[1].status='running';
 events.push({seq:40,type:'run_started',at:now},{seq:41,type:'agent_started',at:now,data:{agentId:'worker'}});
 dialogue.push({seq:42,role:'lead',text:'New orchestrator progress after reset.',at:now});
 await page.waitForFunction(()=>document.querySelector('#managed-dialogue [data-latest=true]')?.textContent.includes('New orchestrator progress'));
 const summary=await page.locator('#managed-summary').textContent();
 assert.match(await page.locator('#managed-now').innerText(),/implementor working/i);
 assert.match(summary,/implementor running/i);assert.doesNotMatch(summary,/Provider quota or billing limit stopped the run|Run paused/i);
 assert.match(await page.locator('#managed-events').textContent(),/Provider quota or billing limit stopped the run/);
 assert.equal(await page.locator('#managed-direction-text').inputValue(),'  exact draft  \n');
 assert.ok(Math.abs(await page.locator('#managed-dialogue').evaluate(e=>e.scrollTop)-oldTop)<10,'reader scroll preserved');
 await page.locator('#managed-jump').click();
 assert.equal(await visible(),true,'jump reveals latest');
 await page.reload();await latest.waitFor();assert.match(await latest.textContent(),/New orchestrator progress/);assert.equal(await visible(),true,'latest visible on reopen');
 assert.equal(await page.locator('#managed-direction-text').inputValue(),'  exact draft  \n');
 await page.locator('#managed-direction button').click();await page.waitForFunction(()=>document.querySelector('#managed-direction-text').value==='');
 assert.deepEqual(posted,[{text:'  exact draft  \n'}]);
 // The runtime is authoritative: verification success is a Workstreams notice
 // appended even when the model is idle, then acceptance closes the loop.
 run.status='review';run.evidence={ok:true,head:'8545de9d',checks:[{passed:true},{passed:true}]};
 dialogue.push({seq:43,role:'lead',text:"I'll message you when the result is in.",at:now});
 events.push({seq:44,type:'ready_for_review',at:now,data:{checks:2}});
 await page.waitForFunction(()=>document.querySelector('#managed-dialogue [data-latest=true]')?.textContent.includes('all 2 configured verification commands passed'));
 assert.equal(await latest.getAttribute('data-from'),'system');
 assert.match(await latest.textContent(),/Workstreams/);
 // A checkpoint review resumes the team; it must not say Done.
 run.status='planning';events.push({seq:45,type:'review_accepted',at:now,data:{continues:true}});
 await page.waitForFunction(()=>document.querySelector('#managed-dialogue [data-latest=true]')?.textContent.includes('orchestrator will continue'));
 assert.notEqual(await page.locator('#managed-status').textContent(),'Done');
 assert.equal(await page.locator('#managed-dialogue [data-from=system]').count(),2);
 run.status='done';run.completion={head:'8545de9d',summary:'All goal criteria met.',checks:2,at:now};
 events.push({seq:47,type:'goal_completed',at:now,data:run.completion});
 await page.waitForFunction(()=>document.querySelector('#managed-dialogue [data-latest=true]')?.textContent.includes('Goal completed'));
 assert.match(await page.locator('#managed-now').innerText(),/Goal completed/);
 await page.reload();await latest.waitFor();
 assert.match(await latest.textContent(),/Goal completed/);
 assert.equal(await visible(),true);
 assert.equal(await page.locator('#managed-dialogue [data-from=system]').count(),3);
 // Older accepted-only runs are accurately labeled, with an explicit continue.
 delete run.completion;events.pop();await page.waitForFunction(()=>document.querySelector('#managed-status')?.textContent==='Reviewed (legacy)');
 assert.equal(await page.locator('#managed-resume').textContent(),'Continue');
});
