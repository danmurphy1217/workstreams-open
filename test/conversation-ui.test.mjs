import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {
  summarizeRun,shouldStickToBottom,planDialogueUpdate,scrollDecision,conversationMessages,latestLeadMessage,
  createConversationView,createDraftStore,draftAfterSend,mountManagedConversation,clip,messageBlocks
} from '../public/conversation.js';

// ---------- minimal fake DOM (only what conversation.js touches) ----------
const HEIGHT={article:60,p:20};
class FakeElement{
  constructor(doc,tag){
    this.ownerDocument=doc;this.tagName=tag.toUpperCase();this.children=[];this.parentElement=null;
    this.dataset={};this.attributes=new Map();this.listeners=new Map();this.hidden=false;this.id='';this.className='';
    this._text='';this.value='';this.open=false;this.tabIndex=-1;this.type='';
    this._scrollTop=0;this.clientHeight=0;this.focused=false;
    const self=this;
    this.classList={
      add:(...c)=>{const s=new Set(self.className.split(' ').filter(Boolean));c.forEach(x=>s.add(x));self.className=[...s].join(' ');},
      remove:(...c)=>{self.className=self.className.split(' ').filter(x=>x&&!c.includes(x)).join(' ');},
      contains:c=>self.className.split(' ').includes(c)
    };
  }
  get textContent(){return this._text+this.children.map(c=>typeof c==='string'?c:c.textContent).join('');}
  set textContent(v){this._text=String(v);this.children=[];}
  get height(){return HEIGHT[this.tagName.toLowerCase()]??0;}
  get scrollHeight(){return this.children.reduce((sum,c)=>sum+(typeof c==='string'?0:c.height),0);}
  get scrollTop(){return this._scrollTop;}
  set scrollTop(v){this._scrollTop=Math.max(0,Math.min(v,Math.max(0,this.scrollHeight-this.clientHeight)));}
  setAttribute(k,v){this.attributes.set(k,String(v));}
  getAttribute(k){return this.attributes.get(k)??null;}
  _adopt(node){if(typeof node!=='string'){node.parentElement?._detach(node);node.parentElement=this;}return node;}
  _detach(node){this.children=this.children.filter(c=>c!==node);node.parentElement=null;}
  append(...nodes){for(const n of nodes)this.children.push(this._adopt(n));}
  replaceChildren(...nodes){for(const c of this.children)if(typeof c!=='string')c.parentElement=null;this.children=[];this._text='';this.append(...nodes);}
  remove(){this.parentElement?._detach(this);}
  before(node){const p=this.parentElement;p._adopt(node);p.children.splice(p.children.indexOf(this),0,node);}
  after(node){const p=this.parentElement;p._adopt(node);p.children.splice(p.children.indexOf(this)+1,0,node);}
  closest(sel){let n=this;while(n){if(n.tagName===sel.toUpperCase())return n;n=n.parentElement;}return null;}
  addEventListener(type,fn){if(!this.listeners.has(type))this.listeners.set(type,[]);this.listeners.get(type).push(fn);}
  dispatch(type){for(const fn of this.listeners.get(type)??[])fn({type,currentTarget:this});}
  click(){this.dispatch('click');}
  focus(){this.focused=true;}
  // Like block:'nearest': scroll only as far as needed to show this child.
  scrollIntoView(){
    const p=this.parentElement;let top=0;
    for(const c of p.children){if(c===this)break;top+=c.height;}
    if(top<p.scrollTop)p.scrollTop=top;
    else if(top+this.height>p.scrollTop+p.clientHeight)p.scrollTop=top+this.height-p.clientHeight;
  }
  *walk(){yield this;for(const c of this.children)if(typeof c!=='string')yield* c.walk();}
}
function fakeDocument(){
  const doc={createElement:tag=>new FakeElement(doc,tag)};
  const h=(tag,id,...kids)=>{const e=doc.createElement(tag);if(id)e.id=id;e.append(...kids);return e;};
  const dialogue=h('div','managed-dialogue');dialogue.clientHeight=600;
  const leadPanel=h('section',null,h('h2','managed-lead-heading'),dialogue);leadPanel.className='managed-panel';
  const teamPanel=h('section',null,h('h2','managed-team-title'),h('div','managed-agents'));teamPanel.className='managed-panel';
  doc.root=h('section','managed-view',h('div','managed-decisions'),leadPanel,
    h('form','managed-direction',h('textarea','managed-direction-text')),teamPanel);
  doc.getElementById=id=>{for(const n of doc.root.walk())if(n.id===id)return n;return null;};
  return doc;
}
function memoryStorage(){
  const m=new Map();
  return {getItem:k=>m.has(k)?m.get(k):null,setItem:(k,v)=>m.set(k,String(v)),removeItem:k=>m.delete(k),map:m};
}
const deepFreeze=o=>{if(o&&typeof o==='object'){Object.freeze(o);Object.values(o).forEach(deepFreeze);}return o;};

const RUN_A='11111111-1111-4111-8111-111111111111',RUN_B='22222222-2222-4222-8222-222222222222';
// Every third message is from the user; the rest are from the lead.
function dialogue(n,start=1){
  return Array.from({length:n},(_,i)=>{
    const seq=start+i;
    return {seq,role:seq%3===0?'user':'lead',at:new Date(Date.UTC(2026,11,23,10,0,seq)).toISOString(),text:'Message '+seq};
  });
}
function baseRun(over={}){
  return {id:RUN_A,title:'Fixture',goal:'Ship',status:'working',agents:[
    {id:'lead',role:'lead',status:'idle',lastText:'Fallback lead text'},
    {id:'w1',role:'implementor',status:'running',assignment:'Build the conversation view'},
    {id:'w2',role:'implementor',status:'landed',assignment:'Write projects module',landed:{head:'abcdef0123456789'}}
  ],decisions:[],direction:[],checks:[{command:'npm',args:['test']}],...over};
}

// ---------- pure helpers ----------
test('scroll helpers stick only near the bottom and never yank a reader',()=>{
  assert.equal(shouldStickToBottom({scrollHeight:1000,scrollTop:400,clientHeight:600}),true);
  assert.equal(shouldStickToBottom({scrollHeight:1000,scrollTop:360,clientHeight:600}),true);
  assert.equal(shouldStickToBottom({scrollHeight:1000,scrollTop:300,clientHeight:600}),false);
  assert.equal(shouldStickToBottom({scrollHeight:1000,scrollTop:300,clientHeight:600},120),true);
  assert.equal(scrollDecision({entering:true,nearBottom:false,added:0}),'bottom');
  assert.equal(scrollDecision({nearBottom:true,added:2}),'bottom');
  assert.equal(scrollDecision({nearBottom:false,added:2}),'notify');
  assert.equal(scrollDecision({nearBottom:false,added:0}),'keep');
});

test('dialogue update plans append, slide a capped window, or rebuild',()=>{
  assert.deepEqual(planDialogueUpdate([],['a']),{mode:'reset',drop:0,append:['a']});
  assert.deepEqual(planDialogueUpdate(['a','b'],['a','b']),{mode:'none',drop:0,append:[]});
  assert.deepEqual(planDialogueUpdate(['a','b'],['a','b','c']),{mode:'patch',drop:0,append:['c']});
  assert.deepEqual(planDialogueUpdate(['a','b','c'],['b','c','d']),{mode:'patch',drop:1,append:['d']});
  assert.equal(planDialogueUpdate(['x','y'],['a','b']).mode,'reset');
  assert.equal(planDialogueUpdate(['last:1'],['seq:1','seq:2']).mode,'reset');
});

test('conversation prefers durable dialogue, falls back to run state, and appends the review summary',()=>{
  const run=baseRun({direction:[{id:'d1',text:'Please focus',createdAt:'2026-12-23T10:00:00.000Z'}]});
  const fallback=conversationMessages(run,null);
  assert.deepEqual(fallback.map(m=>[m.role,m.text]),[['user','Please focus'],['lead','Fallback lead text']]);
  assert.equal(fallback[0].key,'dir:d1');
  const msgs=conversationMessages(run,{dialogue:dialogue(4)});
  assert.deepEqual(msgs.map(m=>m.key),['seq:1','seq:2','seq:3','seq:4']);
  assert.equal(latestLeadMessage(msgs).text,'Message 4');
  const review=conversationMessages({...run,status:'review',reviewSummary:'All done'},{dialogue:dialogue(2)});
  assert.equal(review.at(-1).label,'Ready for review');
  assert.equal(review.at(-1).text,'All done');
});

test('summary is factual: built from durable status, agents, decisions and latest events only',()=>{
  const events=[
    {seq:1,type:'run_started',at:'2026-12-23T10:00:00.000Z',data:null},
    {seq:2,type:'integration_landed',at:'2026-12-23T10:05:00.000Z',data:{agentId:'w2',head:'abcdef0123456789'}},
    {seq:3,type:'usage',at:'2026-12-23T10:06:00.000Z',data:{tokens:5}}
  ];
  const run=deepFreeze(baseRun());
  const detail=deepFreeze({events,dialogue:dialogue(5)});
  const {items}=summarizeRun(run,detail);
  const by=Object.fromEntries(items.map(i=>[i.id,i]));
  assert.deepEqual(items.map(i=>i.id),['underway','outcome','attention','latest']);
  assert.equal(by.underway.text,'1 implementor running: “Build the conversation view”.');
  assert.equal(by.outcome.text,'Implementor “Write projects module” was integrated at abcdef01.');
  assert.equal(by.outcome.at,'2026-12-23T10:05:00.000Z');
  assert.equal(by.attention.text,'Nothing is waiting on you.');
  assert.equal(by.latest.text,'Message 5');
  assert.equal(by.latest.key,'seq:5');
  assert.deepEqual(summarizeRun(run,detail),summarizeRun(run,detail),'deterministic');

  const decision=summarizeRun(baseRun({status:'decision',agents:[{id:'lead',role:'lead',status:'idle'}],
    decisions:[{id:'x',status:'approved',text:'Old'},{id:'d',status:'pending',text:'Approve   this\nscope?'},{id:'e',status:'pending',text:'Second'}]}),{});
  const attention=decision.items.find(i=>i.id==='attention');
  assert.equal(attention.text,'Decision needed: “Approve this scope?” (+1 more)');
  assert.equal(attention.tone,'attention');
  assert.equal(decision.items[0].text,'Nothing is running; work is waiting on your decision.');
  assert.equal(decision.items.find(i=>i.id==='outcome').text,'No outcome recorded yet.');
  assert.equal(decision.items.find(i=>i.id==='latest').text,'No message from the lead yet.');

  const blocked=summarizeRun(baseRun({status:'blocked',reason:'Independent verification has not passed.',agents:[],
    evidence:{ok:false,head:'1234567890',reason:'npm test failed'}}),{events:[]});
  assert.deepEqual(blocked.items.find(i=>i.id==='attention'),{id:'attention',label:'Blocked',tone:'attention',text:'Independent verification has not passed.'});
  assert.equal(blocked.items.find(i=>i.id==='outcome').text,'Independent verification did not pass: npm test failed');

  const verifying=summarizeRun(baseRun({status:'verifying',agents:[]}),{events:[{seq:9,type:'verification_started',data:{checks:3}}]});
  assert.equal(verifying.items[0].text,'Workstreams is running 3 independent checks on the integrated candidate.');

  const failedCheck=summarizeRun(baseRun({status:'working'}),{events:[{seq:4,type:'verification_failed',at:'2026-12-23T11:00:00.000Z',data:{head:'feedbeef00',reason:'2 tests failed'}}]});
  assert.equal(failedCheck.items.find(i=>i.id==='outcome').text,'Independent verification failed at feedbeef: 2 tests failed');

  const review=summarizeRun(baseRun({status:'review',agents:[],evidence:{ok:true,head:'aa'}}),{events:[{seq:1,type:'ready_for_review',data:{checks:2}}]});
  assert.equal(review.items.find(i=>i.id==='outcome').text,'Independent verification passed (2 checks); ready for review.');
  assert.equal(review.items.find(i=>i.id==='attention').text,'Verified work is ready for your review.');

  const paused=summarizeRun(baseRun({status:'paused',reason:'Paused by user.',agents:[]}),{});
  assert.equal(paused.items.find(i=>i.id==='attention').text,'Paused by user. Resume to continue.');

  const agentBlock=summarizeRun(baseRun({status:'planning',agents:[{id:'lead',role:'lead',status:'running'},
    {id:'w3',role:'implementor',status:'blocked',title:'Docs',reason:'Missing fixture'}]}),{});
  assert.equal(agentBlock.items[0].text,'Lead is working.');
  assert.equal(agentBlock.items.find(i=>i.id==='attention').text,'Implementor “Docs”: Missing fixture The lead has been notified.');

  assert.deepEqual(summarizeRun(null),{items:[]});
  assert.equal(clip('a'.repeat(200),10).length,10);
});

test('composer drafts persist per run and are cleared only when the sent text is unchanged',()=>{
  const storage=memoryStorage();
  const drafts=createDraftStore(storage);
  drafts.set(RUN_A,'  exact   input\nwith newline ');
  assert.equal(createDraftStore(storage).get(RUN_A),'  exact   input\nwith newline ','survives reload via storage');
  drafts.set(RUN_A,'');
  assert.equal(storage.map.size,0);
  assert.equal(draftAfterSend('hello ','hello'),'');
  assert.equal(draftAfterSend('hello and more','hello'),'hello and more');
  const broken=createDraftStore({getItem(){throw Error('blocked');},setItem(){throw Error('blocked');},removeItem(){}});
  broken.set(RUN_B,'x');assert.equal(broken.get(RUN_B),'x');
});

// ---------- fake-DOM behaviour ----------
test('long conversation: newest visible on entry, no yank while reading history, jump control, window slide keeps place',()=>{
  const doc=fakeDocument();
  const list=doc.getElementById('managed-dialogue');
  const jump=doc.createElement('button');
  const view=createConversationView({list,jump,createEntry:m=>{const e=doc.createElement('article');e.dataset.key=m.key;e.textContent=m.text;return e;},
    createEmpty:()=>doc.createElement('p')});
  const toMsgs=d=>conversationMessages(baseRun(),{dialogue:d});

  // Entry while the detail is still loading (fallback), then the durable dialogue arrives.
  assert.equal(view.update(toMsgs([]),{settled:false}).action,'bottom');
  let r=view.update(toMsgs(dialogue(100)));
  assert.equal(r.action,'bottom');
  assert.equal(list.children.length,100);
  assert.equal(list.scrollTop,100*60-600,'newest message visible on entry');
  assert.equal(jump.hidden,true);
  assert.equal(list.children.filter(c=>c.dataset.latest==='true').map(c=>c.dataset.key).join(),'seq:100');

  // Polls with identical data do nothing.
  assert.equal(view.update(toMsgs(dialogue(100))).action,'keep');

  // At the bottom, a new message follows.
  r=view.update(toMsgs(dialogue(100,2)));
  assert.equal(r.action,'bottom');
  assert.equal(list.scrollTop,list.scrollHeight-600);

  // Reader scrolls up into history.
  list.scrollTop=1200;view.onScroll();
  assert.equal(jump.hidden,false);
  assert.equal(jump.textContent,'Jump to latest ↓');
  const firstVisible=()=>list.children[Math.floor(list.scrollTop/60)].dataset.key;
  const reading=firstVisible();

  // Capped window slides by one (oldest dropped, newest appended): reader stays on the same message.
  r=view.update(toMsgs(dialogue(100,3)));
  assert.equal(r.action,'notify');
  assert.equal(firstVisible(),reading,'not yanked');
  assert.equal(jump.hidden,false);
  assert.equal(jump.textContent,'1 new message ↓');
  r=view.update(toMsgs(dialogue(101,3)));
  assert.equal(r.unseen,2);
  assert.equal(jump.textContent,'2 new messages ↓');
  assert.equal(firstVisible(),reading);
  assert.equal(list.children.at(-1).dataset.latest,'true');

  // Jump to latest.
  view.jumpToLatest();
  assert.equal(list.scrollTop,list.scrollHeight-600);
  assert.equal(jump.hidden,true);
  assert.equal(view.unseen,0);

  // Scrolling back to the bottom manually also clears the counter.
  list.scrollTop=0;view.onScroll();view.update(toMsgs(dialogue(102,3)));
  list.scrollTop=list.scrollHeight;view.onScroll();
  assert.equal(jump.hidden,true);assert.equal(view.unseen,0);

  // Sending a message reveals the newest message even if scrolled up.
  list.scrollTop=0;view.onScroll();view.revealNext();
  assert.equal(view.update(toMsgs(dialogue(103,3))).action,'bottom');
  assert.equal(list.scrollTop,list.scrollHeight-600);
});

test('mounted managed view: summary on top, team as closed drill-down, refresh/reopen show newest, input preserved',()=>{
  const storage=memoryStorage();
  let current=RUN_A;
  const doc=fakeDocument();
  const ui=mountManagedConversation(doc,{storage,getRunId:()=>current});
  const $=id=>doc.getElementById(id);
  const view=$('managed-view');
  // Layout: summary precedes decisions and the conversation; team panel folded into closed <details>.
  const order=view.children.map(c=>c.id||c.className);
  assert.ok(order.indexOf('managed-summary')>=0);
  assert.ok(order.indexOf('managed-summary')<order.indexOf('managed-decisions'));
  const team=$('managed-team-details');
  assert.equal(team.tagName,'DETAILS');assert.equal(team.open,false);
  assert.equal(team.children[0].tagName,'SUMMARY');assert.equal(team.children[0].textContent,'Team and native sessions');
  assert.ok($('managed-agents').closest('details')===team);
  assert.equal($('managed-jump').hidden,true);
  assert.equal($('managed-dialogue').getAttribute('role'),'log');

  const list=$('managed-dialogue'),input=$('managed-direction-text');
  const run=baseRun({status:'decision',decisions:[{id:'d',status:'pending',text:'Approve scope?'}]});
  ui.render(run,null);
  ui.render(run,{dialogue:dialogue(80),events:[]});
  assert.equal(list.scrollTop,80*60-600);
  const facts=$('managed-summary-facts');
  assert.deepEqual(facts.children.filter(c=>c.tagName==='DT').map(c=>c.textContent),['Underway','Latest outcome','Needs you','Latest lead message']);
  assert.match(facts.textContent,/Decision needed: “Approve scope\?”/);
  const show=facts.children.flatMap(c=>c.children).find(c=>c.tagName==='BUTTON');
  assert.equal(show.textContent,'Show');
  list.scrollTop=0;show.click();
  const latestTop=79*60; // seq:80 is the 80th entry
  assert.ok(list.scrollTop<=latestTop&&latestTop+60<=list.scrollTop+600,'latest lead message scrolled into view');
  assert.equal(list.children[79].focused,true);

  // The user types; polls with new messages while they read history never touch the input.
  list.scrollTop=list.scrollHeight;
  input.value='  Half-written direction\n- keep  spacing';input.dispatch('input');
  list.scrollTop=300;list.dispatch('scroll');
  for(let i=81;i<=90;i++)ui.render({...run,updatedAt:String(i)},{dialogue:dialogue(i),events:[]});
  assert.equal(input.value,'  Half-written direction\n- keep  spacing');
  assert.equal(list.scrollTop,300,'reader not yanked');
  assert.equal($('managed-jump').hidden,false);
  assert.equal($('managed-jump').textContent,'10 new messages ↓');

  // Switch to another run and back (reopen): each run keeps its own draft; reopening shows newest.
  current=RUN_B;
  ui.render({...run,id:RUN_B},{dialogue:dialogue(3),events:[]});
  assert.equal(input.value,'');
  input.value='other run';input.dispatch('input');
  current=RUN_A;ui.reopen();
  ui.render(run,{dialogue:dialogue(90),events:[]});
  assert.equal(input.value,'  Half-written direction\n- keep  spacing');
  assert.equal(list.scrollTop,list.scrollHeight-600);
  assert.equal($('managed-jump').hidden,true);

  // Page refresh: a fresh document restores the draft from sessionStorage and starts at the newest message.
  const doc2=fakeDocument();
  const ui2=mountManagedConversation(doc2,{storage,getRunId:()=>RUN_A});
  const list2=doc2.getElementById('managed-dialogue');
  ui2.render(run,null);
  ui2.render(run,{dialogue:dialogue(96),events:[]});
  assert.equal(doc2.getElementById('managed-direction-text').value,'  Half-written direction\n- keep  spacing');
  assert.equal(list2.scrollTop,96*60-600);
  assert.equal(list2.children.at(-1).dataset.latest,'false','last message (seq 96) is from the user');
  assert.equal(list2.children.find(c=>c.dataset.latest==='true').dataset.key,'seq:95');

  // After sending: unchanged draft clears; text typed during the request is kept.
  ui.sent(RUN_A,'Half-written direction\n- keep  spacing');
  assert.equal(input.value,'');
  assert.equal(storage.getItem('workstreams:managed-direction:'+RUN_A),null);
  input.value='new words';input.dispatch('input');
  ui.sent(RUN_A,'something else');
  assert.equal(input.value,'new words');
  ui.sent(RUN_B,'other run');
  assert.equal(storage.getItem('workstreams:managed-direction:'+RUN_B),null);
});

test('app wires the conversation module without new start choices',async()=>{
  const app=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');
  const source=await readFile(new URL('../public/conversation.js',import.meta.url),'utf8');
  assert.match(app,/from '\.\/conversation\.js'/);
  assert.match(app,/managedConversation\.render\(run,detail\)/);
  const choices=/<div id="start-choices"[^>]*>([\s\S]*?)<\/div>/.exec(html)[1];
  assert.equal((choices.match(/<button/g)??[]).length,2);
  const code=source.replace(/\/\*[\s\S]*?\*\//g,'').replace(/\/\/.*$/gm,'');
  assert.doesNotMatch(code,/\b(?:window|globalThis|fetch|localStorage|XMLHttpRequest)\b|^\s*import\s/m,'no globals, network or imports');
});

test('message formatting distinguishes prose, headings, lists and code without executing HTML',()=>{
  const raw='## Progress\n\n**Verified** in `npm test`.\n- first\n- second\n3. third\n\n```sh\n<script>alert(1)</script>\n```';
  const blocks=messageBlocks(raw);
  assert.deepEqual(blocks.map(x=>x.kind),['heading','paragraph','bullet','bullet','number','code']);
  assert.equal(blocks[4].number,3);
  assert.equal(blocks[5].text,'<script>alert(1)</script>');
  const run=baseRun({status:'review',reviewSummary:'Identical summary'}),detail={dialogue:[{seq:7,role:'lead',text:'Identical summary'}]};
  assert.equal(conversationMessages(run,detail).length,1,'do not repeat identical lead review summaries');
});


test('actual verification and acceptance are timestamped system notices after the lead promise',()=>{
  const run=baseRun({status:'done',evidence:{ok:true,head:'8545de9d',checks:[{passed:true},{passed:true}]}});
  const detail={dialogue:[{seq:7,role:'lead',text:"I'll message you when the result is in.",at:'2026-12-24T16:30:01.000Z'}],
    events:[{seq:8,type:'ready_for_review',data:{checks:2},at:'2026-12-24T16:30:02.000Z'},
      {seq:9,type:'review_accepted',data:{message:'Accepted locally. Nothing was merged or published.'},at:'2026-12-24T16:31:48.000Z'}]};
  const messages=conversationMessages(run,detail);
  assert.deepEqual(messages.map(m=>m.role),['lead','system','system']);
  assert.match(messages[1].text,/all 2 configured verification commands passed/);
  assert.match(messages[2].text,/does not complete the goal/);
  assert.equal(messages[1].at,detail.events[0].at);
  assert.equal(messages[2].label,'Workstreams');
  assert.equal(latestLeadMessage(messages).text,detail.dialogue[0].text);
  assert.deepEqual(messages,conversationMessages(run,detail),'polling does not duplicate notices');
  const verified=conversationMessages({...run,status:'review',reviewSummary:'Please re-run checks'},{...detail,events:detail.events.slice(0,1)});
  assert.equal(verified.length,2);
  assert.doesNotMatch(JSON.stringify(verified),/Please re-run checks/);
});
test('completion notices preserve chronological order and fall back to the current verified state when the event page is capped',()=>{
  const run=baseRun({status:'working'});
  const detail={dialogue:[{seq:3,role:'lead',text:'Requested review'},{seq:6,role:'user',text:'Change it'},{seq:7,role:'lead',text:'Reworking'}],
    events:[{seq:4,type:'ready_for_review',data:{checks:7}}]};
  const messages=conversationMessages(run,detail);
  assert.deepEqual(messages.map(m=>m.key),['seq:3','outcome:4','seq:6','seq:7']);
  const verified=conversationMessages({...run,status:'review',evidence:{ok:true,head:'new',checks:[{}]}},detail);
  assert.match(verified.at(-1).key,/current-review/);
  assert.equal(verified.at(-1).role,'system');
  assert.equal(conversationMessages({...run,status:'done',evidence:{ok:true,head:'new'}},detail).at(-1).key,'current-accepted:new');
  const done=conversationMessages({...run,status:'done',evidence:{ok:true,head:'new'},completion:{head:'new',summary:'Goal met.'}},detail);
  assert.equal(done.at(-1).key,'current-completed:new');assert.match(done.at(-1).text,/Goal completed/);
  const failed=conversationMessages({...run,status:'failed',evidence:{ok:false}},detail);
  assert.equal(failed.at(-1).text,'Reworking','no fabricated new success');
});
