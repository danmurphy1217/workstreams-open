// Lead-conversation helpers for a managed team run.
// Dependency-free with no globals: no `document`, `window` or imports, so node tests can load
// this file directly. DOM work only touches the document/elements the caller passes in.
//
// Everything shown here is derived from durable run state (run record, recorded events and
// dialogue). Summary text is fixed wording plus verbatim, clipped recorded fields; nothing is
// generated or inferred by a model.

const LIVE=new Set(['planning','working','waiting','verifying']);
const REVIEW=new Set(['review','ready_for_review']);

export function clip(value,max=140){
  const text=String(value??'').replace(/\s+/g,' ').trim();
  return text.length>max?text.slice(0,Math.max(1,max-1)).trimEnd()+'…':text;
}
const plural=(n,word)=>n+' '+word+(n===1?'':'s');
const short=sha=>typeof sha==='string'&&sha?sha.slice(0,8):'';
function hash(text){
  let h=5381;
  for(let i=0;i<text.length;i++)h=((h*33)^text.charCodeAt(i))>>>0;
  return h.toString(36)+':'+text.length;
}
export function runAgents(run){
  const agents=run?.agents;
  return (Array.isArray(agents)?agents:Object.values(agents??{})).filter(a=>a&&typeof a==='object');
}
function agentName(agents,id){
  const agent=agents.find(a=>a.id===id);
  if(!agent)return 'An implementor';
  if(agent.role==='lead')return 'Lead';
  if(agent.role==='checker')return 'Checker';
  const label=agent.title??agent.assignment??agent.name;
  return label?'Implementor “'+clip(label,60)+'”':'Implementor '+String(agent.id??'').slice(0,8);
}

/**
 * Ordered lead conversation for a run. Prefers the durable dialogue from the run detail
 * (human_direction / lead_message events); falls back to the run record while the detail
 * is loading. Each message has a stable `key` so the view can append instead of rebuild.
 */
export function conversationMessages(run,detail){
  const out=[];
  const dialogue=Array.isArray(detail?.dialogue)?detail.dialogue:[];
  if(dialogue.length){
    dialogue.forEach((m,i)=>{
      if(!m||typeof m.text!=='string'||!m.text)return;
      out.push({key:m.seq!=null?'seq:'+m.seq:'d:'+i+':'+hash(m.text),role:m.role==='user'?'user':'lead',text:m.text,at:m.at??null});
    });
  }else if(run){
    const direction=Array.isArray(run.direction)?run.direction:[];
    direction.slice(-6).forEach((d,i)=>{
      if(d&&typeof d.text==='string'&&d.text)out.push({key:'dir:'+(d.id??i+':'+hash(d.text)),role:'user',text:d.text,at:d.createdAt??null});
    });
    const lead=runAgents(run).find(a=>a.role==='lead');
    if(typeof lead?.lastText==='string'&&lead.lastText)out.push({key:'last:'+hash(lead.lastText),role:'lead',text:lead.lastText,at:null});
  }
  // Publish the two actual lifecycle outcomes into the conversation, not another
  // model turn and not the lead's pre-verification request masquerading as a result.
  // The journal and dialogue use the same sequence numbers. Keep the existing
  // conversation window, and never mislabel these runtime facts as lead prose.
  const events=Array.isArray(detail?.events)?detail.events:[];
  const earliest=dialogue[0]?.seq,latest=dialogue.at(-1)?.seq;
  const terminalNotices=events.filter(e=>['ready_for_review','review_accepted','goal_completed'].includes(e.type));
  const reviewText=count=>(Number.isSafeInteger(count)?'Independent verification: all '+plural(count,'configured verification command')+' passed':'Independent verification passed')+'. Ready for your review.';
  const acceptedText='Checkpoint reviewed locally. The review itself does not complete the goal.';
  const completeText=(data={})=>'Goal completed: '+(data.summary?data.summary+'\n\n':'')+'Independent verification passed'+(Number.isSafeInteger(data.checks)?' ('+plural(data.checks,'configured command')+')':'')+(data.head?' at '+short(data.head):'')+'. Nothing was merged or published.';
  for(const e of terminalNotices){
    if(Number.isSafeInteger(earliest)&&Number.isSafeInteger(e.seq)&&e.seq<earliest)continue;
    const notice={key:'outcome:'+(e.seq??e.type+':'+e.at),role:'system',label:'Workstreams',
      text:e.type==='ready_for_review'?reviewText(e.data?.checks):e.type==='goal_completed'?completeText(e.data):e.data?.continues?'Checkpoint reviewed locally. The orchestrator will continue towards the goal.':acceptedText,at:e.at??null};
    // Insert between real dialogue turns so an old review cannot look like the latest result.
    const next=Number.isSafeInteger(e.seq)?out.findIndex(m=>m.key.startsWith('seq:')&&Number(m.key.slice(4))>e.seq):-1;
    if(next<0)out.push(notice);else out.splice(next,0,notice);
  }
  // The event page can be capped. Use the current durable state as a fallback,
  // without claiming a new model message or manufacturing a historical timestamp.
  const hasCurrent=type=>terminalNotices.some(e=>e.type===type&&(!Number.isSafeInteger(latest)||!Number.isSafeInteger(e.seq)||e.seq>=latest));
  if(run&&REVIEW.has(run.status)&&run.evidence?.ok===true&&!hasCurrent('ready_for_review')){
    out.push({key:'current-review:'+String(run.evidence.head??run.updatedAt??''),role:'system',label:'Workstreams',
      text:reviewText(Array.isArray(run.evidence.checks)?run.evidence.checks.length:null),at:run.updatedAt??null});
  }else if(run&&REVIEW.has(run.status)&&run.evidence?.ok!==true&&!hasCurrent('ready_for_review')&&typeof run.reviewSummary==='string'&&run.reviewSummary&&!out.some(m=>m.role==='lead'&&m.text===run.reviewSummary)){
    out.push({key:'review:'+hash(run.reviewSummary),role:'lead',label:'Ready for review',text:run.reviewSummary,at:null});
  }
  if(run?.status==='done'&&run.completion&&run.evidence?.ok===true&&!hasCurrent('goal_completed')){
    out.push({key:'current-completed:'+String(run.completion.head??''),role:'system',label:'Workstreams',text:completeText(run.completion),at:run.completion.at??null});
  }else if(run?.status==='done'&&!run.completion&&run.evidence?.ok===true&&!hasCurrent('review_accepted')){
    out.push({key:'current-accepted:'+String(run.evidence.head??run.updatedAt??''),role:'system',label:'Workstreams',text:acceptedText,at:run.updatedAt??null});
  }
  return out;
}
export function latestLeadMessage(messages){
  for(let i=messages.length-1;i>=0;i--)if(messages[i].role==='lead')return messages[i];
  return null;
}

// ---------- concurrent checkers (read-only reviewers attached to implementors) ----------
// A checker is an independent read-only collaborator for one implementor. It is NOT a
// security boundary, a veto or an approver; the UI only shows what the runtime recorded.
// Accepted runtime shapes (all optional, tolerant of missing fields):
//   run.checkers[] / detail.checkers[]: {id, agentId?, implementorId|checks, status, reason?,
//     model?, sessionId?, updatedAt?, observations:[{id|seq, at, severity, summary, feedback?,
//     evidence?:[string|{path?,line?,note?}], uncertainty?, delivered?|deliveredTo?, resolved?}]}
//   The managed runtime record (managed-checker.mjs): {id, subjectId, status, reason, model, sessionId,
//     feedback:[{id,seq,severity,summary,details,suggestion,uncertainty,evidence:[{path?,line?,quote?,check?}],
//     status:'open'|'delivered'|'resolved',createdAt,deliveredAt,leadNotifiedAt}],
//     observations:[{id,seq,verdict:'ok'|'concerns'|'blocker'|'uncertain',summary,uncertainty,at}]}
//   run.agents[] entries with role 'checker' and `checks` (or implementorId) naming the implementor.
export const CHECKER_OBSERVATION_LIMIT=5;
const CHECKER_LIVE=new Set(['queued','starting','running','waiting']);
const SEVERITIES=new Set(['info','concern','blocker']);
const SEVERITY_LABELS={info:'Note',concern:'Concern',blocker:'Blocker'};
const CHECKER_STATUS={queued:'Queued',starting:'Starting',running:'Checking',waiting:'Waiting for new work',
  paused:'Paused',quota:'Paused: provider limit reached',done:'Finished',completed:'Finished',idle:'Idle',
  failed:'Failed',cancelled:'Cancelled',stopped:'Stopped',interrupted:'Interrupted'};
const VERDICT_TEXT={ok:'no issues found',concerns:'concerns raised',blocker:'blocker raised',uncertain:'uncertain'};
const text=value=>typeof value==='string'?value:value==null?'':String(value);

function deliveredText(o){
  const d=o.delivered;
  const to=Array.isArray(o.deliveredTo)?o.deliveredTo:d&&typeof d==='object'?Object.keys(d).filter(k=>d[k]):[];
  const names=['implementor','lead'].filter(x=>to.includes(x));
  if(names.length)return 'Sent to the '+names.join(' and ')+'.';
  return d===false||o.pending===true?'Not delivered yet.':'';
}
function evidenceLine(e){
  if(typeof e==='string')return clip(e,200);
  if(!e||typeof e!=='object')return '';
  const where=e.path?text(e.path)+(Number.isFinite(e.line)?':'+e.line:''):'';
  return clip([where,text(e.note??e.text??e.quote??e.check)].filter(Boolean).join(' — '),200);
}
/**
 * Display items for one checker record. The managed runtime keeps feedback items and
 * per-checkpoint review verdicts separately; both are shown, feedback carrying the severity.
 * Other shapes pass their observations through unchanged.
 */
function checkerItems(c){
  if(!c||!Array.isArray(c.feedback))return c?.observations;
  const items=c.feedback.filter(f=>f&&typeof f==='object').map(f=>({id:f.id,seq:f.seq,at:f.createdAt,severity:f.severity,summary:f.summary,
    feedback:[f.details,f.suggestion].filter(x=>typeof x==='string'&&x).join(' '),evidence:Array.isArray(f.evidence)?f.evidence:[],
    uncertainty:f.uncertainty,deliveredTo:[f.status==='delivered'||f.deliveredAt?'implementor':null,f.leadNotifiedAt?'lead':null].filter(Boolean),
    pending:f.status==='open'&&!f.leadNotifiedAt,resolved:f.status==='resolved'||Boolean(f.resolvedAt)}));
  for(const o of Array.isArray(c.observations)?c.observations:[]){
    if(!o||typeof o!=='object'||!VERDICT_TEXT[o.verdict])continue;
    items.push({id:o.id,seq:o.seq,at:o.at,severity:'info',summary:'Review: '+VERDICT_TEXT[o.verdict]+(o.summary?' — '+o.summary:''),
      uncertainty:o.uncertainty});
  }
  return items;
}
function normalizeObservations(list){
  const out=[];
  (Array.isArray(list)?list:[]).forEach((o,index)=>{
    if(!o||typeof o!=='object')return;
    const summary=clip(o.summary??o.text,300);
    if(!summary)return;
    const seq=Number.isFinite(o.seq)?o.seq:null;
    out.push({key:o.id!=null?'id:'+o.id:seq!=null?'seq:'+seq:'i:'+index+':'+hash(summary),index,seq,
      at:typeof o.at==='string'?o.at:typeof o.createdAt==='string'?o.createdAt:null,
      severity:SEVERITIES.has(o.severity)?o.severity:'info',summary,
      feedback:o.feedback?clip(o.feedback,600):'',
      evidence:(Array.isArray(o.evidence)?o.evidence:o.evidence?[o.evidence]:[]).slice(0,5).map(evidenceLine).filter(Boolean),
      uncertainty:o.uncertainty?clip(o.uncertainty,300):'',
      delivered:deliveredText(o),resolved:Boolean(o.resolved||o.resolvedAt)});
  });
  // Newest first: recorded sequence, then timestamp, then recorded order.
  out.sort((a,b)=>a.seq!=null&&b.seq!=null&&a.seq!==b.seq?b.seq-a.seq:
    a.at&&b.at&&a.at!==b.at?b.at.localeCompare(a.at):b.index-a.index);
  return out.map(({index,...o})=>o);
}

/** Checkers recorded for a run, normalized; observations newest first and bounded for display. */
export function runCheckers(run,detail){
  const agents=runAgents(run);
  const records=new Map();
  for(const list of [detail?.checkers,run?.checkers])for(const c of Array.isArray(list)?list:[]){
    if(!c||typeof c!=='object')continue;
    const id=text(c.id??c.agentId);
    if(id&&!records.has(id))records.set(id,c);
  }
  const used=new Set();
  const out=[];
  const build=(c,agent)=>{
    const status=text(c?.status??agent?.status)||'queued';
    const observations=normalizeObservations(c?checkerItems(c):agent?.observations);
    return {
      id:text(c?.id??agent?.id),agentId:text(c?.agentId??agent?.id??c?.id),
      implementorId:text(c?.implementorId??c?.checks??c?.subjectId??agent?.checks??agent?.implementorId)||null,
      status,statusText:CHECKER_STATUS[status]??status.replaceAll('_',' '),live:CHECKER_LIVE.has(status),
      reason:clip(c?.reason??c?.error??agent?.reason??agent?.error??'',220),
      model:text(c?.model??agent?.model),sessionId:text(c?.sessionId??agent?.sessionId),
      observations:observations.slice(0,CHECKER_OBSERVATION_LIMIT),total:observations.length,
      open:observations.filter(o=>!o.resolved&&o.severity!=='info').length,
      blockers:observations.filter(o=>!o.resolved&&o.severity==='blocker')
    };
  };
  for(const [id,c] of records){
    const agent=agents.find(a=>a.role==='checker'&&(a.id===c.agentId||a.id===id));
    if(agent)used.add(agent.id);
    out.push(build(c,agent));
  }
  for(const agent of agents)if(agent.role==='checker'&&!used.has(agent.id)&&agent.id!=null)out.push(build(null,agent));
  // A checker never checks itself; drop records that point at their own agent.
  return out.filter(c=>c.id&&c.implementorId!==c.id&&c.implementorId!==c.agentId);
}
export function checkersFor(checkers,implementorId){
  return checkers.filter(c=>c.implementorId!=null&&c.implementorId===implementorId);
}

// A factual delegation tree, not a guessed execution graph. The runtime records
// assignments, checker subjects and optional repair-of links; it does not record
// general task dependencies. Every other implementor is attached to the lead.
const TEAM_STATUS={queued:'Queued',starting:'Starting',running:'Working',working:'Working',
  waiting:'Waiting',idle:'Idle',landed:'Integrated',integrating:'Integrating',completed:'Completed',
  done:'Done',paused:'Paused',blocked:'Blocked',conflict:'Conflict',failed:'Failed',
  interrupted:'Interrupted',stopped:'Stopped',cancelled:'Cancelled',quota:'Provider limit reached'};
const agentStatus=status=>TEAM_STATUS[status]??String(status??'Unknown').replaceAll('_',' ');
export function buildTeamTree(run,detail){
  const agents=runAgents(run),lead=agents.find(a=>a.role==='lead');
  const workers=agents.filter(a=>a.role==='implementor'&&a.id!=null);
  const checks=runCheckers(run,detail);
  const key=id=>'agent:'+String(id);
  const root={key:lead?key(lead.id):'orchestrator',role:'lead',label:'Orchestrator',
    status:lead?.status??'not_started',statusText:lead?agentStatus(lead.status):'Not started',
    relation:'root',parentKey:null,agent:lead??null,children:[]};
  const nodes=[root],byId=new Map(workers.map(a=>[String(a.id),a]));
  for(const [index,a] of workers.entries()){
    const parentId=a.repairOf??a.parentAgentId;
    const target=parentId!=null?byId.get(String(parentId)):null;
    // Corrupt/cyclic links must not create an invisible subtree. Keep the node
    // attached to the orchestrator and say the repair link is unavailable.
    let cursor=target,seen=new Set([String(a.id)]),cyclic=false;
    while(cursor){
      if(seen.has(String(cursor.id))){cyclic=true;break;}
      seen.add(String(cursor.id));const next=cursor.repairOf??cursor.parentAgentId;cursor=next!=null?byId.get(String(next)):null;
    }
    const linked=Boolean(target&&!cyclic);
    const title=clip(a.name??a.title??a.assignment??a.task,100)||'Implementor '+(index+1);
    nodes.push({key:key(a.id),role:'implementor',label:title,status:a.status??'unknown',statusText:agentStatus(a.status),
      relation:linked?(a.repairOf?'repair':'subagent'):a.repairOf?'unlinked-repair':a.parentAgentId?'unlinked-subagent':'delegated',parentKey:linked?key(target.id):root.key,
      agent:a,children:[]});
  }
  for(const c of checks){
    const linked=byId.has(String(c.implementorId));
    nodes.push({key:'checker:'+c.id,role:'checker',label:'Read-only checker',status:c.status,statusText:c.statusText,
      relation:linked?'checks':'unlinked-checker',parentKey:linked?key(c.implementorId):root.key,
      checker:c,children:[]});
  }
  const byKey=new Map(nodes.map(n=>[n.key,n]));
  for(const node of nodes.slice(1))(byKey.get(node.parentKey)??root).children.push(node);
  return {root,nodes,implementors:workers.length,checkers:checks.length};
}
const RELATION={root:'Team lead',delegated:'Implementor',subagent:'Subagent','unlinked-subagent':'Parent unavailable',repair:'Repair of this assignment',checks:'Checks this assignment',
  'unlinked-repair':'Repair (original unavailable)','unlinked-checker':'Checker (assignment unavailable)'};
// The layout is a real graph, not a nested list. Each subtree owns a vertical
// lane; arbitrary depth and siblings cannot overlap. Edges use recorded parents.
export function layoutTeamGraph(graph){
  const w=220,h=88,xGap=86,yGap=18,pad=24,positions=new Map();
  let maxDepth=0,leaf=0;
  function place(node,depth){
    maxDepth=Math.max(maxDepth,depth);
    let y;
    if(!node.children.length)y=pad+(leaf++)*(h+yGap);
    else{
      const children=node.children.map(child=>place(child,depth+1));
      y=(children[0].y+children.at(-1).y)/2;
    }
    const pos={x:pad+depth*(w+xGap),y,w,h};positions.set(node.key,pos);return pos;
  }
  place(graph.root,0);
  return {positions,width:2*pad+(maxDepth+1)*w+maxDepth*xGap,
    height:2*pad+Math.max(1,leaf)*h+Math.max(0,leaf-1)*yGap};
}
export function renderTeamTree(doc,graph,{onSelect=()=>{}}={}){
  const el=(tag,text,cls)=>{const n=doc.createElement(tag);if(text!=null)n.textContent=text;if(cls)n.className=cls;return n;};
  const {positions,width,height}=layoutTeamGraph(graph);
  const surface=el('div',null,'team-tree');surface.dataset.width=String(width);surface.dataset.height=String(height);
  surface.setAttribute('aria-label','Orchestrator delegation graph');
  if(surface.style)Object.assign(surface.style,{width:width+'px',height:height+'px'});
  if(doc.createElementNS){
    const svg=doc.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('class','team-edges');svg.setAttribute('viewBox',`0 0 ${width} ${height}`);svg.setAttribute('aria-hidden','true');
    for(const node of graph.nodes){
      if(!node.parentKey)continue;
      const a=positions.get(node.parentKey),b=positions.get(node.key);if(!a||!b)continue;
      const x=a.x+a.w,y=a.y+a.h/2,X=b.x,Y=b.y+b.h/2,mid=(x+X)/2;
      const edge=doc.createElementNS('http://www.w3.org/2000/svg','path');
      edge.setAttribute('d',`M${x},${y} C${mid},${y} ${mid},${Y} ${X},${Y}`);
      edge.setAttribute('data-relation',node.relation);edge.setAttribute('data-from',node.parentKey);edge.setAttribute('data-to',node.key);svg.append(edge);
    }
    surface.append(svg);
  }
  for(const node of graph.nodes){
    const pos=positions.get(node.key);
    const item=el('div',null,'team-branch');item.dataset.node=node.key;item.dataset.relation=node.relation;item.dataset.parentKey=node.parentKey??'';
    if(item.style)Object.assign(item.style,{left:pos.x+'px',top:pos.y+'px',width:pos.w+'px',height:pos.h+'px'});
    const control=el('button',null,'team-node');control.type='button';control.dataset.nodeKey=node.key;
    control.dataset.status=node.status;control.dataset.role=node.role;control.setAttribute('aria-pressed','false');
    control.setAttribute('title',node.label+' | '+node.statusText);
    const name=el('span',null,'team-node-name');
    name.append(el('strong',node.label));
    if(RELATION[node.relation])name.append(el('small',RELATION[node.relation]));
    const status=el('span',node.statusText,'team-node-status');
    if(node.role==='checker'&&node.checker.open)status.append(el('span',' · '+node.checker.open+' open','node-finding'));
    control.append(name,status);control.addEventListener('click',()=>onSelect(node.key));
    item.append(control);surface.append(item);
  }
  return surface;
}
/**
 * Checker block shown inside an implementor card in the Team drill-down. Read-only:
 * the only control is the optional native-session inspector (no approvals or actions).
 */
export function checkerSection(doc,checker,{onInspect=null,compact=false}={}){
  const el=(tag,value,cls)=>{const e=doc.createElement(tag);if(value!=null)e.textContent=value;if(cls)e.className=cls;return e;};
  const section=el('section',null,'checker');
  section.dataset.checkerId=checker.id;section.dataset.status=checker.status;
  section.append(el('h4','Checker · '+checker.statusText));
  const meta=[checker.model,checker.sessionId&&'Native session: '+checker.sessionId].filter(Boolean).join(' · ');
  if(meta)section.append(el('p',meta,'subtle'));
  if(checker.reason)section.append(el('p',checker.reason));
  if(!checker.observations.length)section.append(el('p','No observations yet.','subtle'));
  else{
    const list=el('ol',null,'checker-observations');
    list.setAttribute('aria-label','Checker observations, newest first');
    for(const o of checker.observations){
      const item=el('li');item.dataset.severity=o.severity;item.dataset.key=o.key;
      const head=el('p');
      head.append(el('strong',SEVERITY_LABELS[o.severity]+(o.resolved?' (resolved)':'')+': '),o.summary);
      item.append(head);
      if(o.feedback)item.append(el('p','Suggested: '+o.feedback));
      if(o.evidence.length){const ev=el('ul',null,'checker-evidence');ev.append(...o.evidence.map(line=>el('li',line)));item.append(ev);}
      if(o.uncertainty)item.append(el('p','Uncertain: '+o.uncertainty,'subtle'));
      const foot=[o.delivered,o.at&&o.at.slice(0,19).replace('T',' ')].filter(Boolean).join(' · ');
      if(foot)item.append(el('p',foot,'subtle'));
      list.append(item);
    }
    if(compact){const notes=el('details');notes.append(el('summary','Review notes ('+checker.total+')'+(checker.open?' · '+checker.open+' open':'')),list);section.append(notes);}
    else section.append(list);
    if(checker.total>checker.observations.length&&!compact)
      section.append(el('p','Showing the '+checker.observations.length+' newest of '+checker.total+' observations.','subtle'));
  }
  if(checker.sessionId&&onInspect){
    const b=el('button','Inspect checker session');b.type='button';
    b.addEventListener('click',()=>onInspect(checker));
    section.append(b);
  }
  section.append(el('p','Advisory only: the checker reads and comments; it cannot edit, land or approve work and is not a security review.','subtle checker-note'));
  return section;
}

function outcomeFromEvent(event,agents){
  const d=event?.data&&typeof event.data==='object'?event.data:{};
  const reason=d.reason?': '+clip(d.reason,160):'.';
  switch(event?.type){
    case 'ready_for_review':return 'Independent verification passed'+(Number.isFinite(d.checks)?' ('+plural(d.checks,'check')+')':'')+'; ready for review.';
    case 'verification_failed':return 'Independent verification failed'+(d.head?' at '+short(d.head):'')+reason;
    case 'integration_landed':return agentName(agents,d.agentId)+' was integrated'+(d.head?' at '+short(d.head):'')+'.';
    case 'integration_conflict':return agentName(agents,d.agentId)+' hit an integration conflict; the candidate was preserved.';
    case 'integration_failed':return 'Integration failed for '+agentName(agents,d.agentId).replace(/^An i/,'an i')+reason;
    case 'report_blocked':return agentName(agents,d.agentId)+' reported a blocker'+reason;
    case 'report_landed':return agentName(agents,d.agentId)+' reported work ready to integrate.';
    case 'agent_finished':return d.status==='failed'?agentName(agents,d.agentId)+' failed'+reason:null;
    case 'human_decision':return d.status==='approved'?'You approved a decision.':d.status==='declined'?'You declined a decision.':null;
    case 'review_accepted':return 'Checkpoint reviewed locally; this is not goal completion.';
    case 'goal_completed':return 'Goal completed on an independently verified revision'+(d.head?' ('+short(d.head)+')':'')+'.';
    case 'review_invalidated':return 'Review was invalidated because the revision or working tree changed'+(d.head?' (now '+short(d.head)+')':'')+'.';
    case 'run_started':return 'Run started or resumed.';
    case 'run_failed':return 'Run failed'+reason;
    case 'run_paused':return 'Run paused'+reason;
    case 'run_stopped':return 'Run stopped'+reason;
    case 'restart_interrupted':return d.message?clip(d.message,200):'The previous process stopped.';
    case 'lease_expired':return agentName(agents,d.agentId)+' stopped responding (lease expired).';
    default:return null;
  }
}

/**
 * Concise current state of a run from durable data only.
 * Returns {items:[{id,label,text,tone,at?,key?}]} with ids underway|outcome|attention|latest.
 */
export function summarizeRun(run,detail={}){
  if(!run||typeof run!=='object')return {items:[]};
  const status=String(run.status??'');
  const agents=runAgents(run);
  const lead=agents.find(a=>a.role==='lead');
  const workers=agents.filter(a=>a.role!=='lead'&&a.role!=='checker');
  const checkers=runCheckers(run,detail);
  const events=Array.isArray(detail?.events)?detail.events:[];
  const items=[];

  const parts=[];
  if(status==='verifying'){
    let started=null;
    for(let i=events.length-1;i>=0&&!started;i--)if(events[i]?.type==='verification_started')started=events[i];
    const n=Number.isFinite(started?.data?.checks)?started.data.checks:Array.isArray(run.checks)?run.checks.length:null;
    parts.push('Workstreams is running '+(n==null?'independent checks':plural(n,'independent check'))+' on the integrated candidate');
  }
  if(lead?.status==='running')parts.push('Lead is working');
  const running=workers.filter(a=>a.status==='running');
  if(running.length)parts.push(plural(running.length,'implementor')+' running: '+
    running.slice(0,3).map(a=>'“'+clip(a.title??a.assignment??a.id,60)+'”').join(', ')+(running.length>3?' and '+(running.length-3)+' more':''));
  const integrating=workers.filter(a=>a.status==='integrating').length;
  if(integrating)parts.push(plural(integrating,'candidate')+' being integrated');
  const queued=workers.filter(a=>a.status==='queued').length;
  if(queued)parts.push(plural(queued,'implementor')+' queued');
  const checking=checkers.filter(c=>c.status==='running').length;
  if(checking)parts.push(plural(checking,'read-only checker')+' reviewing');
  const quiet={decision:'Nothing is running; work is waiting on your decision.',review:'Nothing is running; work is waiting for your review.',
    ready_for_review:'Nothing is running; work is waiting for your review.',paused:'Nothing is running; the run is paused.',
    stopped:'Nothing is running; the run was stopped.',done:run.completion?'Nothing is running; the goal was completed.':'Review accepted under the previous completion rule; no explicit goal completion was recorded.',failed:'Nothing is running; the run failed.',
    blocked:'Nothing is running; the run is blocked.',interrupted:'Nothing is running; the run was interrupted.',draft:'The run has not started yet.'};
  items.push({id:'underway',label:'Underway',tone:'neutral',
    text:parts.length?parts.join('; ')+'.':quiet[status]??(LIVE.has(status)?'No agent is running at this moment.':'Nothing is running.')});

  let outcome=null;
  for(let i=events.length-1;i>=0&&!outcome;i--){
    const text=outcomeFromEvent(events[i],agents);
    if(text)outcome={text,at:events[i].at??null};
  }
  if(!outcome&&run.evidence&&typeof run.evidence==='object'){
    const e=run.evidence;
    if(e.ok===true)outcome={text:'Independent verification passed'+(e.head?' at '+short(e.head):'')+'.'};
    else if(e.ok===false)outcome={text:'Independent verification did not pass'+(e.reason?': '+clip(e.reason,160):'.')};
  }
  if(!outcome){
    const landed=workers.filter(a=>a.landed?.head);
    const last=landed[landed.length-1];
    if(last)outcome={text:agentName(agents,last.id)+' was integrated at '+short(last.landed.head)+'.'};
  }
  items.push({id:'outcome',label:'Latest outcome',tone:'neutral',...(outcome??{text:'No outcome recorded yet.'})});

  const pending=(Array.isArray(run.decisions)?run.decisions:[]).filter(d=>d&&d.status==='pending');
  const reason=typeof run.reason==='string'?run.reason.trim():'';
  if(pending.length){
    items.push({id:'attention',label:'Needs you',tone:'attention',
      text:'Decision needed: “'+clip(pending[0].text,180)+'”'+(pending.length>1?' (+'+(pending.length-1)+' more)':'')});
  }else if(['blocked','failed','interrupted','quota'].includes(status)){
    items.push({id:'attention',label:status==='failed'?'Failed':'Blocked',tone:'attention',text:reason?clip(reason,220):'No reason was recorded.'});
  }else if(status==='paused'){
    items.push({id:'attention',label:'Paused',tone:'attention',text:(reason?clip(reason,220)+' ':'')+'Resume to continue.'});
  }else if(REVIEW.has(status)){
    items.push({id:'attention',label:'Needs you',tone:'attention',text:run.evidence?.ok===true?'Verified work is ready for your review.':'Work is ready for your review.'});
  }else{
    const blocked=workers.filter(a=>a.status==='blocked'||a.status==='conflict');
    const last=blocked[blocked.length-1];
    const flagged=checkers.filter(c=>c.blockers.length);
    if(last&&LIVE.has(status))items.push({id:'attention',label:'Agent blocker',tone:'neutral',
      text:agentName(agents,last.id)+(last.reason?': '+clip(last.reason,160):' is blocked.')+(blocked.length>1?' (+'+(blocked.length-1)+' more)':'')+' The lead has been notified.'});
    else if(flagged.length&&LIVE.has(status)){
      // Advisory: the lead and implementor handle checker blockers; only lead decisions reach the Inbox.
      const c=flagged[0],o=c.blockers[0];
      items.push({id:'attention',label:'Checker blocker',tone:'neutral',
        text:'Checker for '+agentName(agents,c.implementorId).replace(/^An i/,'an i')+' flagged: '+clip(o.summary,160)+
          (flagged.length>1?' (+'+(flagged.length-1)+' more)':'')+(o.delivered?' '+o.delivered:'')});
    }
    else items.push({id:'attention',label:'Needs you',tone:'calm',text:'Nothing is waiting on you.'});
  }

  const latest=latestLeadMessage(conversationMessages(run,detail));
  items.push(latest?{id:'latest',label:'Latest lead message',tone:'neutral',text:clip(latest.text,160),at:latest.at,key:latest.key}
    :{id:'latest',label:'Latest lead message',tone:'neutral',text:'No message from the lead yet.'});
  return {items};
}

/** True when the reader is at (or within `threshold` px of) the newest message. */
export function shouldStickToBottom(metrics,threshold=48){
  if(!metrics)return true;
  const {scrollHeight=0,scrollTop=0,clientHeight=0}=metrics;
  return scrollHeight-scrollTop-clientHeight<=threshold;
}

/**
 * Plan how to move from the rendered message keys to the next keys.
 * `patch` drops `drop` leading entries (window slid) and appends `append` keys; `reset` rebuilds.
 */
export function planDialogueUpdate(previous,next){
  if(!previous.length)return next.length?{mode:'reset',drop:0,append:next.slice()}:{mode:'none',drop:0,append:[]};
  for(let drop=0;drop<previous.length;drop++){
    const kept=previous.length-drop;
    if(kept>next.length)continue;
    let ok=true;
    for(let i=0;i<kept&&ok;i++)ok=previous[drop+i]===next[i];
    if(ok){
      const append=next.slice(kept);
      return drop||append.length?{mode:'patch',drop,append}:{mode:'none',drop:0,append:[]};
    }
  }
  return {mode:'reset',drop:previous.length,append:next.slice()};
}

/** What the view should do with scroll position after an update. */
export function scrollDecision({entering=false,nearBottom=true,added=0}={}){
  if(entering)return 'bottom';
  if(added>0)return nearBottom?'bottom':'notify';
  return 'keep';
}

/**
 * Incremental conversation view over caller-supplied elements.
 * list: scroll container (scrollTop/scrollHeight/clientHeight, children, append, replaceChildren)
 * jump: optional button-like element (hidden, textContent)
 * createEntry(message) -> element with dataset; createEmpty() -> placeholder element.
 */
export function createConversationView({list,jump=null,createEntry,createEmpty=null,threshold=48}){
  let keys=[],entering=true,unseen=0,placeholder=false;
  const metrics=()=>({scrollHeight:list.scrollHeight,scrollTop:list.scrollTop,clientHeight:list.clientHeight});
  const near=()=>shouldStickToBottom(metrics(),threshold);
  function toBottom(){list.scrollTop=Math.max(0,list.scrollHeight-list.clientHeight);}
  function syncJump(){
    if(near())unseen=0;
    if(!jump)return;
    const last=list.children[list.children.length-1];
    const lastRect=last?.getBoundingClientRect?.(),listRect=list.getBoundingClientRect?.();
    const readingNewest=!unseen&&last?.dataset?.latest==='true'&&lastRect&&listRect&&lastRect.top<=listRect.top+24&&lastRect.bottom>listRect.top;
    jump.hidden=near()||Boolean(readingNewest);
    jump.textContent=unseen?(unseen===1?'1 new message':unseen+' new messages')+' ↓':'Jump to latest ↓';
  }
  function markLatest(latestKey){
    for(const child of Array.from(list.children)){
      if(!child.dataset||child.dataset.key==null)continue;
      child.dataset.latest=String(child.dataset.key===latestKey);
    }
  }
  function update(messages,{settled=true}={}){
    const wasNear=near();
    const nextKeys=messages.map(m=>m.key);
    let added=0;
    if(!messages.length){
      if(!placeholder||keys.length){list.replaceChildren(...(createEmpty?[createEmpty()]:[]));placeholder=true;}
    }else{
      const plan=placeholder?{mode:'reset',drop:keys.length,append:nextKeys}:planDialogueUpdate(keys,nextKeys);
      if(plan.mode==='reset'){
        const top=list.scrollTop,old=new Set(keys);
        list.replaceChildren(...messages.map(createEntry));
        added=placeholder?nextKeys.length:nextKeys.filter(k=>!old.has(k)).length;
        if(!wasNear)list.scrollTop=top;
      }else if(plan.mode==='patch'){
        if(plan.drop){
          const before=list.scrollHeight;
          for(let i=0;i<plan.drop;i++)list.children[0]?.remove();
          // Keep the message being read in place when older ones leave the window.
          if(!wasNear)list.scrollTop=Math.max(0,list.scrollTop-(before-list.scrollHeight));
        }
        const byKey=new Map(messages.map(m=>[m.key,m]));
        list.append(...plan.append.map(k=>createEntry(byKey.get(k))));
        added=plan.append.length;
      }
      placeholder=false;
    }
    keys=nextKeys;
    markLatest(messages.slice().reverse().find(m=>m.role==='lead'||m.role==='system')?.key);
    const action=scrollDecision({entering,nearBottom:wasNear,added});
    if(action==='bottom'){
      toBottom();unseen=0;
      // A long newest response may fill the viewport. When opening a run, show its
      // author and beginning rather than dropping the reader into the middle.
      if(entering){
        const last=list.children[list.children.length-1];
        if(last?.dataset?.latest==='true'&&last.getBoundingClientRect&&list.getBoundingClientRect){
          const rect=last.getBoundingClientRect(),container=list.getBoundingClientRect();
          if(rect.top<container.top)list.scrollTop=Math.max(0,list.scrollTop+rect.top-container.top-18);
        }
      }
    }
    else if(action==='notify')unseen+=added;
    if(entering&&settled)entering=false;
    syncJump();
    return {action,added,unseen};
  }
  return {
    update,
    /** Start a fresh view (new run opened): next update shows the newest message. */
    reset(){keys=[];unseen=0;placeholder=false;entering=true;list.replaceChildren();syncJump();},
    /** Show the newest message on the next update (e.g. after the user sends a message). */
    revealNext(){entering=true;},
    /** Call from the list's scroll listener. */
    onScroll(){if(!near())entering=false;syncJump();},
    jumpToLatest(){toBottom();unseen=0;syncJump();},
    get keys(){return keys.slice();},
    get unseen(){return unseen;},
    get entering(){return entering;}
  };
}

/** Per-run composer drafts kept in memory and (optionally) sessionStorage, so polls, run switches and reloads keep exact input. */
export function createDraftStore(storage=null,prefix='workstreams:managed-direction:'){
  const memory=new Map();
  return {
    get(id){
      if(!id)return '';
      if(memory.has(id))return memory.get(id);
      try{const value=storage?.getItem(prefix+id);if(typeof value==='string')return value;}catch{}
      return '';
    },
    set(id,value){
      if(!id)return;
      const text=typeof value==='string'?value:'';
      memory.set(id,text);
      try{if(text)storage?.setItem(prefix+id,text);else storage?.removeItem(prefix+id);}catch{}
    }
  };
}
/** After a successful send, clear the composer only if it still holds what was sent. */
export function draftAfterSend(current,sent){
  return typeof current==='string'&&current.trim()===String(sent??'').trim()?'':current;
}

// Present agent messages as readable prose, not raw Markdown or untrusted HTML.
export function messageBlocks(text){
  const lines=String(text??'').split('\n'),blocks=[];let code=null,paragraph=[];
  const flush=()=>{if(paragraph.length){blocks.push({kind:'paragraph',text:paragraph.join('\n')});paragraph=[];}};
  for(const line of lines){
    if(/^\s*```/.test(line)){if(code!==null){blocks.push({kind:'code',text:code.join('\n')});code=null;}else{flush();code=[];}continue;}
    if(code!==null){code.push(line);continue;}
    const heading=/^#{1,6}\s+(.+)$/.exec(line);
    const bullet=/^\s*[-*+]\s+(.+)$/.exec(line);
    const ordered=/^\s*(\d+)\.\s+(.+)$/.exec(line);
    if(heading||bullet||ordered){flush();const kind=heading?'heading':bullet?'bullet':'number';const value=(heading||bullet||ordered)[1];blocks.push({kind,text:ordered?ordered[2]:value,...(ordered?{number:Number(value)}:{})});}
    else if(!line.trim())flush();else paragraph.push(line);
  }
  if(code!==null)blocks.push({kind:'code',text:code.join('\n')});flush();return blocks;
}
function appendInline(doc,node,text){
  const re=/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g;
  let index=0;for(const match of text.matchAll(re)){
    node.append(text.slice(index,match.index));
    const value=match[0],tag=value.startsWith('**')?'strong':'code',part=doc.createElement(tag);
    part.textContent=tag==='strong'?value.slice(2,-2):value.slice(1,-1);node.append(part);index=match.index+value.length;
  }node.append(text.slice(index));
}
export function renderMessage(doc,text){
  const body=doc.createElement('div');body.className='message-body';
  let list=null,lastKind='';
  for(const b of messageBlocks(text)){
    if(b.kind==='bullet'||b.kind==='number'){
      if(b.kind!==lastKind){list=doc.createElement(b.kind==='bullet'?'ul':'ol');if(b.kind==='number')list.start=b.number;body.append(list);}
      const item=doc.createElement('li');appendInline(doc,item,b.text);list.append(item);
    }else{
      const node=doc.createElement(b.kind==='code'?'pre':b.kind==='heading'?'h3':'p');
      if(b.kind==='code')node.textContent=b.text;else appendInline(doc,node,b.text);body.append(node);
    }lastKind=b.kind;
  }return body;
}

function timeText(iso,options){
  if(!iso)return '';
  const at=new Date(iso);
  return Number.isFinite(at.getTime())?at.toLocaleString([],options):'';
}

/**
 * Mount the lead-conversation-first layout on the managed run view.
 * `doc` is the page document (passed in, never read from globals). Expects the existing
 * #managed-view markup: #managed-dialogue, #managed-decisions, #managed-direction-text and
 * the #managed-team-title section. Adds a current-state summary above the conversation,
 * a jump-to-latest control, and folds the team / native-session panel into a closed
 * <details> drill-down. Returns {render(run,detail), reopen(), sent(runId,text), view, drafts}.
 */
export function mountManagedConversation(doc,{storage=null,getRunId=()=>null}={}){
  const $=id=>doc.getElementById(id);
  const el=(tag,text,cls)=>{const e=doc.createElement(tag);if(text!=null)e.textContent=text;if(cls)e.className=cls;return e;};
  const dialogue=$('managed-dialogue'),input=$('managed-direction-text');

  const summary=el('section',null,'managed-summary');summary.id='managed-summary';
  summary.setAttribute('aria-labelledby','managed-summary-title');
  const heading=el('h2','Current state');heading.id='managed-summary-title';
  const facts=el('dl',null,'brief-facts');facts.id='managed-summary-facts';
  summary.append(heading,facts);
  const summarySlot=$('managed-summary-slot');
  if(summarySlot)summarySlot.append(summary);else $('managed-decisions').before(summary);

  dialogue.parentElement?.classList.add('managed-conversation');
  dialogue.tabIndex=0;
  dialogue.setAttribute('role','log');
  dialogue.setAttribute('aria-label','Lead conversation, newest last');
  const jump=el('button','Jump to latest ↓','managed-jump');
  jump.type='button';jump.id='managed-jump';jump.hidden=true;
  dialogue.after(jump);

  const createEntry=message=>{
    const line=el('article',null,'entry');
    line.dataset.from=message.role==='user'?'you':message.role==='system'?'system':'lead';
    line.dataset.key=message.key;
    const head=el('header');
    head.append(el('span',message.label??(message.role==='user'?'You':'Orchestrator')));
    const when=timeText(message.at,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});
    if(when){const t=el('time',when,'when');t.dateTime=message.at;head.append(t);}
    line.append(head,message.role==='lead'&&typeof doc.createTextNode==='function'?renderMessage(doc,message.text):el('p',message.text));
    return line;
  };
  const view=createConversationView({list:dialogue,jump,createEntry,createEmpty:()=>el('p','No updates yet. The orchestrator will post here.','subtle')});
  dialogue.addEventListener('scroll',()=>view.onScroll(),{passive:true});
  jump.addEventListener('click',()=>view.jumpToLatest());

  // Team roster and native-session inspection are drill-down, closed by default.
  const teamTitle=$('managed-team-title'),team=teamTitle?.closest?.('section');
  if(team&&!$('managed-team-details')){
    const details=el('details',null,'managed-panel');details.id='managed-team-details';
    const label=el('summary','Team and native sessions');label.id='managed-team-summary';
    team.classList.remove('managed-panel');
    team.setAttribute('aria-labelledby','managed-team-summary');
    teamTitle.hidden=true;
    team.before(details);details.append(label,team);
  }

  const drafts=createDraftStore(storage);
  input.addEventListener('input',()=>drafts.set(getRunId(),input.value));
  let shown=null,summaryKey='';

  function renderSummary(run,detail){
    const {items}=summarizeRun(run,detail??{});
    const key=JSON.stringify(items);
    const now=$('managed-now');
    if(now){
      const status=run.status;
      const attention=items.find(i=>i.id==='attention');
      const active=runAgents(run);
      const workers=active.filter(a=>a.role!=='lead'&&a.role!=='checker'&&['running','integrating'].includes(a.status)).length;
      const checkerRecords=runCheckers(run,detail);
      const checkers=checkerRecords.filter(c=>c.live).length;
      const blocked=active.filter(a=>a.role==='implementor'&&['blocked','conflict'].includes(a.status)).length;
      const working=active.some(a=>a.role==='lead'&&a.status==='running');
      const pending=(run.decisions??[]).some(d=>d?.status==='pending');
      let line='',tone='neutral';
      if(!pending&&['paused','failed','blocked','interrupted','quota'].includes(status)){
        line=clip(run.reason,320)||attention?.text||'';tone='attention';
      }else if(REVIEW.has(status))line=run.evidence?.ok===true?'Independent checks passed. Ready for your review.':'Ready for your review.';
      else if(status==='done'&&run.completion&&run.evidence?.ok===true)line='Goal completed. Final integrated revision verified.';
      else if(status==='done'&&!run.completion)line='Review accepted under the previous completion rule. Continue to verify goal completion.';
      else if(LIVE.has(status)){
        const parts=[status==='verifying'?'Checking the integrated changes':working?'Orchestrator coordinating':null,workers?plural(workers,'implementor')+' working':null,checkers?plural(checkers,'checker')+' reviewing':null,blocked?plural(blocked,'implementor')+' blocked':null].filter(Boolean);
        line=parts.join(' · ')||'Team is preparing the next step.';
      }
      now.textContent=line;now.hidden=!line;now.dataset.tone=tone;
    }
    if(key===summaryKey)return;
    summaryKey=key;
    facts.replaceChildren(...items.flatMap(item=>{
      const dt=el('dt',item.label),dd=el('dd',item.text);
      dt.dataset.tone=item.tone;dd.dataset.tone=item.tone;dd.dataset.id=item.id;
      const when=timeText(item.at,{hour:'numeric',minute:'2-digit'});
      if(when)dd.append(' ',el('time',when,'when'));
      if(item.id==='latest'&&item.key){
        const show=el('button','Show','link-button');show.type='button';
        show.addEventListener('click',()=>{
          const entry=Array.from(dialogue.children).find(c=>c.dataset?.key===item.key);
          if(!entry)return;
          if($('managed-details')?.open)$('managed-details').close();
          entry.scrollIntoView?.({block:'nearest'});
          entry.tabIndex=-1;entry.focus?.({preventScroll:true});
        });
        dd.append(' ',show);
      }
      return [dt,dd];
    }));
  }
  return {
    render(run,detail){
      if(!run)return;
      if(shown!==run.id){
        // Entering or reopening a run: start from the newest message and restore that run's draft.
        shown=run.id;summaryKey='';view.reset();
        input.value=drafts.get(run.id);
      }
      renderSummary(run,detail);
      view.update(conversationMessages(run,detail),{settled:Boolean(detail)});
    },
    reopen(){shown=null;},
    sent(runId,text){
      const current=runId===shown?input.value:drafts.get(runId);
      const next=draftAfterSend(current,text);
      drafts.set(runId,next);
      if(runId===shown){input.value=next;view.revealNext();}
    },
    view,drafts
  };
}
