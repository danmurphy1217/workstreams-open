// Checker UI: read-only checker status and observations under the existing Team drill-down.
// Dependency-free (node:test + a minimal fake DOM). The Chromium test at the end runs only when
// WORKSTREAMS_BROWSER_MODULE (and optionally CHROMIUM_PATH) are provided, like managed-ui.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {runCheckers,checkersFor,checkerSection,summarizeRun,mountManagedConversation,CHECKER_OBSERVATION_LIMIT,buildTeamTree,renderTeamTree,layoutTeamGraph} from '../public/conversation.js';

const RUN='33333333-3333-4333-8333-333333333333';
const LEAD='aaaaaaaa-0000-4000-8000-000000000001';
const W1='aaaaaaaa-0000-4000-8000-000000000002';
const W2='aaaaaaaa-0000-4000-8000-000000000003';
const C1='bbbbbbbb-0000-4000-8000-000000000001';
const C2='bbbbbbbb-0000-4000-8000-000000000002';

class Node{
  constructor(tag){this.tagName=tag.toUpperCase();this.children=[];this.dataset={};this.attributes=new Map();this.listeners=new Map();
    this._text='';this.className='';this.id='';this.type='';this.hidden=false;this.parentElement=null;this.tabIndex=-1;this.open=false;this.value='';
    const self=this;this.classList={add:c=>{self.className=(self.className+' '+c).trim();},remove:c=>{self.className=self.className.split(' ').filter(x=>x!==c).join(' ');}};}
  get textContent(){return this._text+this.children.map(c=>typeof c==='string'?c:c.textContent).join('');}
  set textContent(v){this._text=String(v);this.children=[];}
  append(...n){for(const c of n){if(typeof c!=='string'){c.parentElement?.children.splice(c.parentElement.children.indexOf(c),1);c.parentElement=this;}this.children.push(c);}}
  replaceChildren(...n){this.children=[];this._text='';this.append(...n);}
  before(n){const p=this.parentElement;n.parentElement=p;p.children.splice(p.children.indexOf(this),0,n);}
  after(n){const p=this.parentElement;n.parentElement=p;p.children.splice(p.children.indexOf(this)+1,0,n);}
  closest(sel){let n=this;while(n){if(n.tagName===sel.toUpperCase())return n;n=n.parentElement;}return null;}
  setAttribute(k,v){this.attributes.set(k,String(v));}
  getAttribute(k){return this.attributes.get(k)??null;}
  addEventListener(t,f){if(!this.listeners.has(t))this.listeners.set(t,[]);this.listeners.get(t).push(f);}
  click(){for(const f of this.listeners.get('click')??[])f({type:'click',currentTarget:this});}
  *walk(){yield this;for(const c of this.children)if(typeof c!=='string')yield* c.walk();}
}
const doc={createElement:tag=>new Node(tag)};
const all=(root,tag)=>[...root.walk()].filter(n=>n.tagName===tag.toUpperCase());

function observation(seq,over={}){
  return {seq,at:new Date(Date.UTC(2026,11,23,12,0,seq)).toISOString(),severity:'info',summary:'Observation '+seq,...over};
}
function fixtureRun(over={}){
  return {id:RUN,title:'Checker fixture',goal:'Ship',status:'working',decisions:[],direction:[],
    agents:[
      {id:LEAD,role:'lead',status:'idle'},
      {id:W1,role:'implementor',status:'running',assignment:'Build the store'},
      {id:W2,role:'implementor',status:'running',assignment:'Write the docs'},
      {id:C1,role:'checker',status:'running',checks:W1,sessionId:'sess-c1',model:'sonnet'},
    ],
    checkers:[
      {id:C1,implementorId:W1,status:'running',observations:[
        observation(1,{severity:'concern',summary:'Missing  restart\ntest',feedback:'Add a restart test for duplicate loops.',
          evidence:[{path:'managed-store.mjs',line:42,note:'no idempotency key'},'test output excerpt'],uncertainty:'Did not see the scheduler.',
          delivered:{implementor:true,lead:true}}),
        observation(2,{severity:'blocker',summary:'Observation ids are not unique',deliveredTo:['lead']}),
      ]},
      {id:C2,implementorId:W2,status:'quota',reason:'Provider limit reached; checker paused.',observations:[]},
    ],...over};
}

test('runCheckers normalizes runtime state, merges checker agents and orders observations newest first',()=>{
  const checkers=runCheckers(fixtureRun(),{});
  assert.deepEqual(checkers.map(c=>[c.id,c.implementorId,c.status,c.live]),[[C1,W1,'running',true],[C2,W2,'quota',false]]);
  const [c1,c2]=checkers;
  assert.equal(c1.sessionId,'sess-c1','session id from the checker agent');
  assert.equal(c1.agentId,C1);
  assert.equal(c1.model,'sonnet');
  assert.equal(c1.statusText,'Checking');
  assert.equal(c2.statusText,'Paused: provider limit reached');
  assert.equal(c2.reason,'Provider limit reached; checker paused.');
  assert.deepEqual(c1.observations.map(o=>o.summary),['Observation ids are not unique','Missing restart test']);
  const concern=c1.observations[1];
  assert.equal(concern.severity,'concern');
  assert.equal(concern.feedback,'Add a restart test for duplicate loops.');
  assert.deepEqual(concern.evidence,['managed-store.mjs:42 — no idempotency key','test output excerpt']);
  assert.equal(concern.uncertainty,'Did not see the scheduler.');
  assert.equal(concern.delivered,'Sent to the implementor and lead.');
  assert.equal(c1.observations[0].delivered,'Sent to the lead.');
  assert.equal(c1.open,2);
  assert.equal(c1.blockers.length,1);
  assert.deepEqual(checkersFor(checkers,W2).map(c=>c.id),[C2]);
  assert.deepEqual(checkersFor(checkers,LEAD),[]);
});

test('observations are bounded for display; detail state wins; self-checking records are dropped',()=>{
  const many=Array.from({length:12},(_,i)=>observation(i+1));
  const run=fixtureRun({checkers:[{id:C1,implementorId:W1,status:'running',observations:many}]});
  const [c]=runCheckers(run,{});
  assert.equal(c.observations.length,CHECKER_OBSERVATION_LIMIT);
  assert.equal(c.total,12);
  assert.deepEqual(c.observations.map(o=>o.summary),['Observation 12','Observation 11','Observation 10','Observation 9','Observation 8']);
  // Fresher detail.checkers take priority over the run list (no duplicate cards).
  const fresh=runCheckers(run,{checkers:[{id:C1,implementorId:W1,status:'waiting',observations:[]}]});
  assert.equal(fresh.length,1);assert.equal(fresh[0].status,'waiting');
  // Agent-only checker (no checkers[] list) is still shown; a self-pointing checker is not.
  const agentOnly=runCheckers({agents:[{id:W1,role:'implementor'},{id:C1,role:'checker',checks:W1,status:'running'},
    {id:C2,role:'checker',checks:C2,status:'running'}]},null);
  assert.deepEqual(agentOnly.map(c=>c.id),[C1]);
  // Malformed input is tolerated.
  assert.deepEqual(runCheckers({checkers:[null,'x',{},{id:C1,observations:[null,{summary:''},{text:'Plain text'}]}]},null)
    .map(c=>[c.id,c.implementorId,c.observations.map(o=>o.summary)]),[[C1,null,['Plain text']]]);
  assert.deepEqual(runCheckers(null,null),[]);
});

test('summary keeps its four facts, does not count checkers as implementors and surfaces checker blockers as advisory',()=>{
  const run=fixtureRun();
  const {items}=summarizeRun(run,{events:[]});
  assert.deepEqual(items.map(i=>i.id),['underway','outcome','attention','latest']);
  const by=Object.fromEntries(items.map(i=>[i.id,i]));
  assert.equal(by.underway.text,'2 implementors running: “Build the store”, “Write the docs”; 1 read-only checker reviewing.');
  assert.equal(by.attention.label,'Checker blocker');
  assert.equal(by.attention.tone,'neutral','advisory, not a request for user approval');
  assert.equal(by.attention.text,'Checker for Implementor “Build the store” flagged: Observation ids are not unique Sent to the lead.');
  // Lead decisions (the Inbox path for material blockers) always take priority.
  const decision=summarizeRun({...run,status:'decision',decisions:[{id:'d',status:'pending',text:'Checker found a blocker; proceed?'}]},{});
  assert.equal(decision.items.find(i=>i.id==='attention').text,'Decision needed: “Checker found a blocker; proceed?”');
  // Resolved blockers no longer draw attention; runs without checkers are unchanged.
  const resolved=fixtureRun({checkers:[{id:C1,implementorId:W1,status:'done',observations:[observation(3,{severity:'blocker',resolved:true})]}]});
  assert.equal(summarizeRun(resolved,{}).items.find(i=>i.id==='attention').text,'Nothing is waiting on you.');
  assert.equal(summarizeRun(resolved,{}).items[0].text,'2 implementors running: “Build the store”, “Write the docs”.');
});

test('checker section is read-only: observations, evidence, uncertainty, and only a session inspector',()=>{
  const [c1,c2]=runCheckers(fixtureRun(),{});
  const inspected=[];
  const section=checkerSection(doc,c1,{onInspect:c=>inspected.push(c.agentId)});
  assert.equal(section.dataset.checkerId,C1);
  assert.match(section.textContent,/^Checker · Checking/);
  const items=all(section,'li').filter(li=>li.dataset.severity);
  assert.deepEqual(items.map(li=>li.dataset.severity),['blocker','concern']);
  assert.match(items[1].textContent,/Concern: Missing restart test/);
  assert.match(items[1].textContent,/Suggested: Add a restart test/);
  assert.match(items[1].textContent,/managed-store\.mjs:42 — no idempotency key/);
  assert.match(items[1].textContent,/Uncertain: Did not see the scheduler\./);
  assert.match(items[1].textContent,/Sent to the implementor and lead\./);
  const buttons=all(section,'button');
  assert.deepEqual(buttons.map(b=>b.textContent),['Inspect checker session']);
  buttons[0].click();
  assert.deepEqual(inspected,[C1]);
  assert.match(section.textContent,/not a security review/);
  const quiet=checkerSection(doc,c2,{onInspect:()=>{}});
  assert.equal(all(quiet,'button').length,0,'no session, no controls');
  assert.match(quiet.textContent,/No observations yet\./);
  assert.match(quiet.textContent,/Provider limit reached; checker paused\./);
  assert.doesNotMatch(section.textContent+quiet.textContent,/Approve|Decline|Land|Merge/);
});

test('mounted view keeps the existing layout with checkers present',()=>{
  const h=(tag,id,...kids)=>{const e=doc.createElement(tag);if(id)e.id=id;e.append(...kids);return e;};
  const dialogue=h('div','managed-dialogue');
  const team=h('section',null,h('h2','managed-team-title'),h('div','managed-agents'));
  const root=h('section','managed-view',h('div','managed-decisions'),h('section',null,dialogue),
    h('form','managed-direction',h('textarea','managed-direction-text')),team);
  const page={...doc,getElementById:id=>[...root.walk()].find(n=>n.id===id)??null};
  const ui=mountManagedConversation(page,{});
  ui.render(fixtureRun(),{dialogue:[{seq:1,role:'lead',text:'Plan ready'}],events:[]});
  const facts=page.getElementById('managed-summary-facts');
  assert.deepEqual(facts.children.filter(c=>c.tagName==='DT').map(c=>c.textContent),['Underway','Latest outcome','Checker blocker','Latest lead message']);
  assert.equal(page.getElementById('managed-team-details').open,false,'Team drill-down stays closed');
});

test('app renders checkers inside the Team drill-down with no new start choices, routes or approvals',async()=>{
  const app=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');
  // app.js must still parse (module imports removed; body compiled but never run).
  const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
  assert.doesNotThrow(()=>new AsyncFunction(app.replace(/^import .*$/gm,'')));
  assert.match(app,/import \{ mountManagedConversation,buildTeamTree,renderTeamTree,checkerSection \} from '\.\/conversation\.js'/);
  assert.match(app,/buildTeamTree\(run,detail\)/);
  assert.doesNotMatch(app,/\/api\/managed\/runs\/[^']*checker/i,'no checker-specific API action');
  const choices=/<div id="start-choices"[^>]*>([\s\S]*?)<\/div>/.exec(html)[1];
  assert.equal((choices.match(/<button/g)??[]).length,2);
  assert.match(html,/<summary>|managed-team-title/);
});

test('docs describe checker behaviour and limitations honestly',async()=>{
  const readme=await readFile(new URL('../README.md',import.meta.url),'utf8');
  const doc=await readFile(new URL('../docs/managed-teams.md',import.meta.url),'utf8');
  for(const text of [readme,doc]){
    assert.match(text,/checker/i);
    assert.match(text,/not a security boundary/i);
  }
  assert.match(doc,/Team and native sessions/);
});

test('browser shows checker observations under the implementor in the Team drill-down',{skip:!process.env.WORKSTREAMS_BROWSER_MODULE},async t=>{
  const run={...fixtureRun(),root:'/tmp/checker-ui',usage:{turns:1,tokens:1,costUsd:0},createdAt:new Date().toISOString()};
  const state={mode:'Claude team',managedEnabled:true,teamEnabled:true,streams:[],providers:[],models:[]};
  const posted=[];
  const assets=new Map([['/','index.html'],['/app.js','app.js'],['/workflow.js','workflow.js'],['/native-ui.js','native-ui.js'],['/conversation.js','conversation.js'],['/style.css','style.css']]);
  const server=createServer(async(req,res)=>{
    const path=req.url?.split('?')[0];
    if(assets.has(path)){
      res.setHeader('Content-Type',path==='/'?'text/html':path.endsWith('.css')?'text/css':'text/javascript');
      res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self'; script-src 'self'");
      res.end(await readFile(new URL('../public/'+assets.get(path),import.meta.url)));return;
    }
    if(req.method==='POST')posted.push(path);
    let output={};
    if(path==='/api/state')output=state;
    else if(path==='/api/managed/runs')output=[run];
    else if(path==='/api/managed/runs/'+RUN)output={run,workspace:{collections:[]},events:[],dialogue:[{seq:1,role:'lead',text:'Plan ready'}]};
    else if(path===`/api/managed/runs/${RUN}/agents/${C1}/session`)output={messages:[{role:'assistant',text:'Checked store',blocks:[{kind:'text',text:'Checked store'},{kind:'tool_use',text:'Tool: repo_read'}]},{role:'user',text:'Tool result: noisy output',blocks:[{kind:'tool_result',text:'Tool result: noisy output'}]}],nextOffset:null,previousOffset:null};
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify(output));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>{server.close(r);server.closeAllConnections();}));
  const {chromium}=await import(process.env.WORKSTREAMS_BROWSER_MODULE);
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,args:['--no-sandbox']});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.goto('http://127.0.0.1:'+server.address().port+'/#managed/'+RUN);
  await page.waitForFunction(()=>/Checker blocker/.test(document.querySelector('#managed-summary')?.textContent??''));
  assert.equal(await page.locator('#managed-team-details').evaluate(d=>d.open),false);
  assert.equal(await page.locator('#managed-agents').isVisible(),false);
  await page.locator('#managed-team-open').click();
  const tree=page.locator('#managed-agents .team-tree');
  assert.equal(await tree.isVisible(),true);
  assert.equal(await tree.locator('[data-node-key]').count(),5,'one orchestrator, two implementors and their checkers');
  assert.equal(await tree.locator('[data-role=implementor]').count(),2);
  assert.equal(await tree.locator('svg path').count(),4);
  const leadBounds=await tree.locator('[data-role=lead]').boundingBox();
  const workerBounds=await tree.locator('[data-role=implementor]').first().boundingBox();
  assert.ok(workerBounds.x>leadBounds.x+leadBounds.width,'delegated nodes occupy a separate graph column');
  const worker=tree.locator('[data-node-key="agent:'+W1+'"]');
  const checker=tree.locator('[data-node-key="checker:'+C1+'"]');
  assert.match(await worker.textContent(),/Build the store/);
  assert.match(await checker.textContent(),/Checking/);
  assert.equal(await tree.locator('[data-node="checker:'+C1+'"]').getAttribute('data-parent-key'),'agent:'+W1);
  assert.equal(await tree.locator('[data-node="checker:'+C2+'"]').getAttribute('data-parent-key'),'agent:'+W2);
  assert.equal(await page.locator('#managed-agent-inspector').isVisible(),false,'no raw reports until node selection');
  await worker.click();
  assert.equal(await page.locator('#managed-agent-inspector-title').textContent(),'Build the store');
  assert.match(await page.locator('#managed-agent-content').textContent(),/Build the store/);
  run.agents[1].status='blocked';run.agents[1].reason='Needs a repair';
  await page.waitForFunction(id=>document.querySelector('[data-node-key="agent:'+id+'"]')?.dataset.status==='blocked',W1);
  assert.equal(await worker.getAttribute('aria-pressed'),'true','selection survives data refresh');
  assert.match(await page.locator('#managed-agent-content').textContent(),/Needs a repair/);
  await checker.click();
  assert.match(await page.locator('#managed-agent-content').textContent(),/Blocker: Observation ids are not unique/);
  await page.locator('#managed-agent-content').getByRole('button',{name:'Inspect checker session',exact:true}).click();
  await page.waitForFunction(()=>/Checked store/.test(document.querySelector('#managed-session-messages')?.textContent??''));
  assert.equal(await page.locator('.session-tools').count(),1);
  assert.equal(await page.locator('.session-tools').evaluate(el=>el.open),false);
  assert.equal(await page.getByText('noisy output',{exact:true}).isVisible(),false);
  await page.locator('.session-tools summary').click();
  assert.equal(await page.getByText('noisy output',{exact:true}).isVisible(),true);
  await page.locator('#managed-session-close').click();
  await page.locator('#managed-agent-close').click();
  assert.equal(await page.locator('#managed-agent-inspector').isVisible(),false);
  assert.equal(await checker.getAttribute('aria-pressed'),'false');
  // Actual nested descendants in the browser (under the same CSP as production).
  const child='aaaaaaaa-0000-4000-8000-000000000004';
  const grandchild='aaaaaaaa-0000-4000-8000-000000000005';
  run.agents.push({id:child,role:'implementor',parentAgentId:W1,title:'Delegated subtask',status:'running'},{id:grandchild,role:'implementor',parentAgentId:child,title:'Nested verification',status:'queued'});
  await page.locator('[data-node-key="agent:'+grandchild+'"]').waitFor();
  assert.equal(await tree.locator('path[data-from="agent:'+child+'"][data-to="agent:'+grandchild+'"]').count(),1);
  await page.locator('#team-fit').click();
  const childBox=await tree.locator('[data-node-key="agent:'+child+'"]').boundingBox();
  const grandchildBox=await tree.locator('[data-node-key="agent:'+grandchild+'"]').boundingBox();
  assert.ok(grandchildBox.x>childBox.x+childBox.width);
  await tree.locator('[data-node-key="agent:'+grandchild+'"]').click();
  assert.equal(await page.locator('#managed-agent-inspector-title').textContent(),'Nested verification');
  assert.deepEqual(posted,[],'viewing checkers never posts an action');
});


test('team tree uses only recorded delegation, checker and repair relationships',()=>{
  const repaired='repair-1',orphan='checker-orphan';
  const run=fixtureRun();
  run.agents.push({id:repaired,role:'implementor',title:'Repair store',assignment:'Repair',status:'queued',repairOf:W1});
  run.checkers.push({id:orphan,subjectId:'missing',status:'idle'});
  const graph=buildTeamTree(run,{});
  const by=new Map(graph.nodes.map(n=>[n.key,n]));
  assert.equal(graph.root.key,'agent:'+LEAD);
  assert.equal(graph.implementors,3);assert.equal(graph.checkers,3);
  assert.equal(by.get('agent:'+W1).parentKey,graph.root.key);
  assert.equal(by.get('agent:'+W2).parentKey,graph.root.key);
  assert.equal(by.get('agent:'+repaired).parentKey,'agent:'+W1);
  assert.equal(by.get('agent:'+repaired).relation,'repair');
  assert.equal(by.get('checker:'+C1).parentKey,'agent:'+W1);
  assert.equal(by.get('checker:'+C2).parentKey,'agent:'+W2);
  assert.equal(by.get('checker:'+orphan).relation,'unlinked-checker');
  assert.equal(by.get('checker:'+orphan).parentKey,graph.root.key);
  const clicks=[];const root=renderTeamTree(doc,graph,{onSelect:key=>clicks.push(key)});
  const controls=all(root,'button');
  assert.equal(controls.length,7);assert.ok(controls.every(b=>b.getAttribute('aria-pressed')==='false'));
  controls.find(b=>b.dataset.nodeKey==='checker:'+C1).click();
  assert.deepEqual(clicks,['checker:'+C1]);
  assert.match(root.textContent,/Repair of this assignment/);
});

test('empty, historical and cyclic repair data stay visible without inventing edges',()=>{
  const empty=buildTeamTree({agents:[]},{});
  assert.equal(empty.root.statusText,'Not started');assert.equal(empty.nodes.length,1);
  const run=fixtureRun({agents:[{id:W1,role:'implementor',assignment:'A',repairOf:W2,status:'landed'},{id:W2,role:'implementor',assignment:'B',repairOf:W1,status:'paused'}],checkers:[]});
  const graph=buildTeamTree(run,{});
  assert.equal(graph.root.children.length,2);
  assert.deepEqual(graph.root.children.map(n=>n.relation),['unlinked-repair','unlinked-repair']);
  assert.deepEqual(graph.root.children.map(n=>n.statusText),['Integrated','Paused']);
});


test('real graph layout scales to nested delegates without overlap or fake edges',()=>{
  const run=fixtureRun({checkers:[]});
  run.agents=run.agents.filter(a=>a.role!=='checker');
  for(let i=0;i<18;i++)run.agents.push({id:'nested-'+i,role:'implementor',parentAgentId:i<5?W1:'nested-'+(i-5),title:'Nested task '+i,status:'running'});
  const graph=buildTeamTree(run,{}),layout=layoutTeamGraph(graph),pos=layout.positions;
  assert.equal(graph.nodes.length,21);
  for(const node of graph.nodes.filter(n=>n.parentKey)){
    const child=pos.get(node.key),parent=pos.get(node.parentKey);
    assert.ok(child.x>=parent.x+parent.w);
  }
  const values=[...pos.values()];
  for(let i=0;i<values.length;i++)for(let j=i+1;j<values.length;j++){
    const a=values[i],b=values[j];
    assert.ok(a.x+a.w<=b.x||b.x+b.w<=a.x||a.y+a.h<=b.y||b.y+b.h<=a.y,'nodes never overlap');
  }
  assert.equal(graph.nodes.find(n=>n.key==='agent:nested-6').parentKey,'agent:nested-1');
});
