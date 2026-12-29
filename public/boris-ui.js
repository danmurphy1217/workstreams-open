// Review recommendation (steward) and artifacts inside the existing managed run view.
// Loaded as its own module next to app.js and follows the open #managed/<id> view, so
// a failure here can never break the main app. Plain DOM; every string is set with
// textContent / setAttribute, never innerHTML.
// Artifact previews: HTML in <iframe sandbox="allow-scripts"> (never allow-same-origin),
// SVG as <img>, video in <video controls>, Markdown as text in <pre>.
const make=(tag,text,cls)=>{const e=document.createElement(tag);if(text!=null)e.textContent=text;if(cls)e.className=cls;return e;};
const button=(label,handler,cls)=>{const b=make('button',label,cls);b.type='button';b.onclick=handler;return b;};
const short=sha=>typeof sha==='string'?sha.slice(0,12):'';
const verdictLabel={'approve-recommended':'Approval recommended','changes-requested':'Changes requested','blocked':'Waiting for evidence'};
let shownKey='',shownRun=null;

async function api(path,data){
  const r=await fetch(path,data?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}:{});
  const out=await r.json();if(!r.ok)throw Error(out?.error??'Request failed.');
  return out;
}

/** Project line: the coordinator (lead) stays the main contact for the project. */
export function projectLine(run){
  if(!run?.projectName)return '';
  return 'Project: '+run.projectName+' · the coordinator (lead) is your main contact';
}

export async function renderBorisPanels(run,{refresh}){
  const steward=document.getElementById('managed-steward'),artifacts=document.getElementById('managed-artifacts');
  if(!steward||!artifacts||!run?.id)return;
  const project=document.getElementById('managed-project');
  if(project){project.textContent=projectLine(run);project.hidden=!project.textContent;}
  const settings=document.getElementById('managed-project-settings'),objective=document.getElementById('managed-objective-section');
  if(settings)settings.hidden=!run.projectId||Boolean(run.intake||run.routine);
  if(objective)objective.hidden=!run.objective;
  const synthetic=Boolean(run.intake||run.routine);
  document.getElementById('managed-review-section').hidden=synthetic;
  document.getElementById('managed-artifacts-section').hidden=synthetic;
  if(synthetic)return;
  const key=JSON.stringify([run.id,run.updatedAt??null,run.status,run.evidence?.head??null,run.steward??null]);
  if(key===shownKey)return;
  shownKey=key;shownRun=run.id;
  const [status,list]=await Promise.all([
    api('/api/managed/runs/'+run.id+'/steward').catch(()=>null),
    api('/api/managed/runs/'+run.id+'/artifacts').catch(()=>null),
  ]);
  if(shownRun!==run.id)return;
  const redraw=async()=>{shownKey='';await refresh();};
  renderSteward(steward,run,status,redraw);
  renderArtifacts(artifacts,list);
  if(run.objective&&objective){const out=document.getElementById('managed-objective');
    const state=run.optimization??{};out.replaceChildren(make('p',run.objective.metric+': '+run.objective.direction+' to '+run.objective.target+(run.objective.unit?' '+run.objective.unit:'')),make('p','Measurement: '+(state.decision??'not yet measured'),'subtle'));
    const record=await api('/api/managed/runs/'+run.id+'/objective').catch(()=>null);
    if(shownRun===run.id)for(const e of record?.record?.history??[])out.append(make('p',e.phase+' · '+short(e.revision)+' · '+(e.value??e.median??e.status??'unmeasured'),'subtle'));
  }
  if(settings&&!settings.hidden&&settings.open)await renderProjectSettings(run);
}

function renderSteward(out,run,view,redraw){
  out.replaceChildren();
  const failure=make('p',null,'subtle');failure.setAttribute('role','alert');
  const act=async(path,data)=>{
    failure.textContent='';
    try{await api('/api/managed/runs/'+run.id+path,data);await redraw();}
    catch(e){failure.textContent=e.message;}
  };
  const candidate=view?.status?.candidate??null,verdict=candidate?.verdict??null;
  if(!verdict){
    out.append(make('p',run.steward?.error?'Steward: '+run.steward.error:'No integrated revision has been reviewed yet. A recommendation appears after Workstreams verifies the exact integrated revision.','subtle'));
    return;
  }
  out.append(make('h3',(verdictLabel[verdict.verdict]??verdict.verdict)+' · revision '+short(candidate.sha)));
  const reasons=make('ul');
  for(const r of verdict.reasons??[])reasons.append(make('li',r));
  out.append(reasons);
  const evidence=Object.values(candidate.evidence??{});
  if(evidence.length){
    const facts=make('ul');
    for(const e of evidence)facts.append(make('li','['+e.status+'] '+e.name+(e.exitCode!=null?' (exit '+e.exitCode+')':'')));
    out.append(make('p','Integrated check results on this revision:','subtle'),facts);
  }
  const repairs=Array.isArray(view.repairs)?view.repairs:[];
  if(repairs.length){
    out.append(make('h3','Open repair items'));
    const list=make('ul');
    for(const r of repairs)list.append(make('li',r.title));
    out.append(list,button('Send repair items to the coordinator',()=>void act('/direction',{
      text:('Address these repair items, then request review again:\n'+repairs.map(r=>'- '+r.title+(r.detail?'\n  '+String(r.detail).slice(0,400):'')).join('\n')).slice(0,7900)})));
  }
  // Remote actions: off by default, mock connector only, human enablement + per-action approval.
  const policy=view.status?.policy??{remoteEnabled:false,actions:[]};
  const connector=view.connector;
  const remote=make('section');
  remote.append(make('h3','Remote review actions'));
  remote.append(make('p',(policy.remoteEnabled?'Enabled for: '+policy.actions.join(', ')+'.':'Disabled (default). Nothing is sent anywhere.')+
    (connector?' Connector: '+connector.name+' ('+(connector.kind==='mock'?'in-memory mock, no network, no credentials':'configured')+').':' No connector.'),'subtle'));
  if(!policy.remoteEnabled){
    remote.append(button('Enable mock review actions',()=>void act('/steward/remote',{enabled:true,actions:['comment','request-changes','approve']})));
  }else{
    remote.append(button('Disable remote actions',()=>void act('/steward/remote',{enabled:false})));
    const action=verdict.verdict==='approve-recommended'?'approve':verdict.verdict==='changes-requested'?'request-changes':null;
    if(action&&policy.actions.includes(action)){
      const approved=(view.status?.approvals??[]).some(a=>a.action===action&&a.sha===candidate.sha&&!a.consumedAt&&!a.revokedAt);
      if(!approved)remote.append(button('Approve "'+action+'" for '+short(candidate.sha),()=>void act('/steward/approve',{action,sha:candidate.sha})));
      else remote.append(button('Send "'+action+'" to the mock connector',()=>void act('/steward/submit',{action}),'primary'));
    }
  }
  const sent=(view.status?.submissions??[]).filter(s=>s.status==='sent');
  if(sent.length)remote.append(make('p','Sent to mock connector: '+sent.map(s=>s.action+' @ '+short(s.sha)).join(', '),'subtle'));
  out.append(remote);
  // Feedback intake (mock): what a reviewer, CI or chat would deliver; idempotent on the steward side.
  const form=make('form'),label=make('label','Simulate feedback from the mock connector'),text=make('textarea'),source=make('select');
  text.id='steward-feedback-'+run.id;label.htmlFor=text.id;text.rows=2;text.maxLength=4000;text.required=true;
  for(const [value,name] of [['review','Review comment'],['chat','Chat message'],['ci','CI failure']]){const o=make('option',name);o.value=value;source.append(o);}
  const send=make('button','Deliver feedback');send.type='submit';
  form.onsubmit=e=>{e.preventDefault();void act('/steward/feedback',{source:source.value,text:text.value,check:'mock-ci',status:'failure'});};
  form.append(label,text,source,send,button('Check for feedback',()=>void act('/steward/poll',{})));
  out.append(form,failure);
}

function renderArtifacts(out,list){
  out.replaceChildren();
  const items=Array.isArray(list?.artifacts)?list.artifacts:[];
  if(!items.length){
    out.append(make('p',list?.enabled===false?'Artifacts are not enabled.':'No artifacts yet. Reports, diagrams, HTML or videos landed under an artifacts/ folder are kept here, linked to their revision.','subtle'));
    return;
  }
  for(const item of items){
    const card=make('article',null,'brief-entry');
    card.append(make('strong',item.title),make('p',[item.kind,item.type,item.sizeLabel,'revision '+item.shortRevision,item.path].join(' · '),'subtle'));
    const holder=make('div');
    const download=make('a','Download');download.setAttribute('href',item.downloadUrl);download.setAttribute('download','');download.setAttribute('rel','noreferrer');
    card.append(button('Preview',()=>{holder.replaceChildren(preview(item));}),download,holder);
    out.append(card);
  }
}

/** Preview element for one artifact list item (exported for tests). */
export function preview(item){
  const p=item.preview??{};
  if(p.element==='iframe'){
    const frame=document.createElement('iframe');
    // Opaque origin: scripts may run, but never with this app's origin, storage or network.
    frame.setAttribute('sandbox','allow-scripts');
    frame.setAttribute('referrerpolicy','no-referrer');
    frame.setAttribute('title',item.title);
    frame.setAttribute('src',item.previewUrl);
    frame.className='artifact-frame';
    return frame;
  }
  if(p.element==='img'){
    const img=document.createElement('img');
    img.setAttribute('src',item.previewUrl);img.setAttribute('alt',item.title);img.setAttribute('referrerpolicy','no-referrer');
    img.className='artifact-image';
    return img;
  }
  if(p.element==='video'){
    const video=document.createElement('video');
    video.setAttribute('src',item.previewUrl);video.controls=true;video.preload='metadata';video.setAttribute('playsinline','');
    video.className='artifact-video';
    return video;
  }
  const pre=make('pre','Loading…');
  fetch(item.previewUrl).then(r=>r.ok?r.text():Promise.reject(Error('Preview unavailable.')))
    .then(text=>{pre.textContent=text.slice(0,200_000);}).catch(e=>{pre.textContent=e.message;});
  return pre;
}


let settingsRun=null,settingsKey='';
async function renderProjectSettings(run){
  const out=document.getElementById('managed-project-policy');
  if(!out||!run?.projectId)return;
  const base='/api/projects/'+run.projectId;
  const [policy,tools]=await Promise.all([api(base+'/policy'),api(base+'/tools')]).catch(()=>[null,null]);
  if(runFromHash()!==run.id||!policy||!tools)return;
  const key=JSON.stringify([run.projectId,policy,tools]);
  if(settingsKey===key&&settingsRun===run.id)return;
  settingsKey=key;settingsRun=run.id;
  const draft=out.querySelector('textarea')?.value??'';
  const failure=make('p',null,'subtle');failure.setAttribute('role','alert');
  const act=async(path,data)=>{
    failure.textContent='';
    try{await api(base+path,data);settingsKey='';await renderProjectSettings(run);}
    catch(e){failure.textContent=e.message;}
  };
  out.replaceChildren(make('h3','Approved checks and command families'),make('p','Approve only commands you trust. Agents cannot approve changes or bypass the sandbox.','subtle'));
  const approved=make('ul');
  for(const c of policy.policy?.checks??[])approved.append(make('li',c.name+': '+[c.command,...c.args].join(' ')));
  for(const f of policy.policy?.families??[])approved.append(make('li',f.id+': '+f.program+' '+JSON.stringify(f.patterns)));
  if(!approved.children.length)approved.append(make('li','None approved for this project yet.'));
  out.append(approved);
  for(const p of policy.proposals??[]){
    if(p.status!=='pending')continue;
    const proposal=make('section');proposal.append(make('h3','Proposed policy change'),make('pre',JSON.stringify(p.change,null,2)),
      button('Approve policy change',()=>void act('/policy/proposals/'+p.id+'/approve',{})),
      button('Reject',()=>void act('/policy/proposals/'+p.id+'/reject',{})));
    out.append(proposal);
  }
  const form=make('form'),label=make('label','Propose a project check or family'),input=make('textarea'),submit=make('button','Propose change');
  input.id='project-policy-change';input.rows=2;input.required=true;input.maxLength=8000;input.placeholder='{"addChecks":[{"name":"unit","command":"npm","args":["test"]}]}';input.value=draft;label.htmlFor=input.id;submit.type='submit';
  form.onsubmit=e=>{e.preventDefault();try{const change=JSON.parse(input.value);void act('/policy/propose',{change});}catch{failure.textContent='Enter a valid policy change in JSON.';}};
  form.append(label,input,submit);out.append(form,make('h3','Read-only project tools'));
  const enabled=new Set((tools.enabled??[]).map(x=>x.id));
  for(const adapter of tools.available??[]){
    const item=make('p',adapter.name+' ('+adapter.kind+') ');
    item.append(button(enabled.has(adapter.id)?'Disable':'Enable',()=>void act('/tools/'+adapter.id+'/'+(enabled.has(adapter.id)?'disable':'enable'),{})));
    out.append(item);
  }
  out.append(failure);
}

// ---------- bootstrap: follow the open managed run view ----------
const runFromHash=()=>/^#managed\/([a-f0-9-]{36})$/.exec(location.hash)?.[1]??null;
let pending=false;
async function follow(){
  const view=document.getElementById('managed-view');
  const id=runFromHash();
  if(pending||!view||view.hidden||!id)return;
  pending=true;
  try{
    const detail=await api('/api/managed/runs/'+id);
    if(runFromHash()===id&&detail?.run)await renderBorisPanels(detail.run,{refresh:follow});
  }catch{/* the main view reports run errors */}
  finally{pending=false;}
}
if(typeof window!=='undefined'&&typeof document!=='undefined'){
  window.addEventListener('hashchange',()=>{shownKey='';settingsKey='';void follow();});
  document.getElementById('managed-project-settings')?.addEventListener('toggle',async e=>{
    if(!e.currentTarget.open)return;const id=runFromHash();if(!id)return;const detail=await api('/api/managed/runs/'+id).catch(()=>null);if(detail?.run)await renderProjectSettings(detail.run);
  });
  const status=document.getElementById('managed-status');
  if(status)new MutationObserver(()=>void follow()).observe(status,{childList:true,characterData:true,subtree:true});
  setInterval(()=>void follow(),5000);
  void follow();
}
