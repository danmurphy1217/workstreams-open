import { closeTerminal, showTerminal, nativeTerminalPhase, showQuoteMenu, closeQuoteMenu } from './native-ui.js';
import { attentionItems,inboxEntries,inboxHistory,compareReviewPatches,reviewFeedbackMessage,buildCreation,buildManagedCreation,managedFromHash,managedInboxEntries,streamFromHash,currentReview,currentReportedChecks,nativeTerminalControl,quoteSelection,accountProfileOption,accountProfileName,accountProfileStatus,runAccountFact,wrongAccountGuidance } from './workflow.js';
import { mountManagedConversation,buildTeamTree,renderTeamTree,checkerSection } from './conversation.js';
import { renderMessage } from './conversation.js';
const $=(id)=>document.getElementById(id);
// A phone has one primary surface: navigation or the selected workstream.
const mobileViewport=matchMedia('(max-width: 760px)');
const mobileNav=$('mobile-nav-toggle'),mobileRail=$('workstream-navigation'),mainSurface=document.querySelector('main');
function setMobileNavigation(open,{focus=false}={}){
  open=Boolean(open&&mobileViewport.matches);
  document.body.dataset.mobileNav=String(open);
  mobileNav.setAttribute('aria-expanded',String(open));
  mobileNav.setAttribute('aria-label',open?'Close workstream navigation':'Open workstream navigation');
  mobileNav.textContent=open?'×':'☰';
  mainSurface.inert=open;
  if(focus)(open?$('new'):mobileNav).focus({preventScroll:true});
}
mobileNav.onclick=()=>setMobileNavigation(mobileNav.getAttribute('aria-expanded')!=='true',{focus:true});
const mobileDecisionDialog=$('mobile-decisions-dialog');
const decisionPanel=$('managed-decisions');
$('managed-mobile-decisions').onclick=()=>{
  if(!mobileViewport.matches||!decisionPanel.children.length)return;
  $('mobile-decisions-error').textContent='';
  $('mobile-decisions-slot').append(decisionPanel);
  mobileDecisionDialog.showModal();
};
$('mobile-decisions-close').onclick=()=>mobileDecisionDialog.close();
mobileDecisionDialog.addEventListener('close',()=>{
  $('managed-decisions-anchor').append(decisionPanel);
  if(mobileViewport.matches&&!$('managed-mobile-decisions').hidden)$('managed-mobile-decisions').focus({preventScroll:true});
});
function closeMobileDecisions(){
  if(mobileDecisionDialog.open)mobileDecisionDialog.close();
}
mobileViewport.addEventListener('change',()=>{setMobileNavigation(false);closeMobileDecisions();updateMobileHeight();});
function updateMobileHeight(){
  const viewport=window.visualViewport;
  if(mobileViewport.matches&&(!viewport||viewport.scale===1)){
    document.documentElement.style.setProperty('--mobile-height',Math.round(viewport?.height??innerHeight)+'px');
  }else if(!mobileViewport.matches)document.documentElement.style.removeProperty('--mobile-height');
}
window.visualViewport?.addEventListener('resize',updateMobileHeight);
window.addEventListener('resize',updateMobileHeight);
window.addEventListener('keydown',e=>{if(e.key==='Escape'&&mobileNav.getAttribute('aria-expanded')==='true')setMobileNavigation(false,{focus:true});});
updateMobileHeight();

const names={draft:'Ready to start',running:'Working',decision:'Needs your decision',review:'Ready for review',paused:'Paused',quota:'Claude limit reached',done:'Done',connected:'Connected conversation',completed:'Reported',failed:'Failed',blocked:'Needs a decision',interrupted:'Interrupted'};
const labels={opus:'Opus 5.5',sonnet:'Sonnet 5.5',fable:'Fable 5.2'};
let selected=streamFromHash(location.hash), payload, last='', navKey='', attentionKey='', viewKey='', busy=false, refreshing=false;
let preview=null, inspected=0, creating=false, sessionRows=[], sessionQuery=0, returningTo=null, revision=0, setupStage=1;
let inboxOpen=location.hash==='#inbox';
let managedSelected=managedFromHash(location.hash),managedDetail=null,managedInboxKey='',managedViewKey='';
const managedNames={draft:'Draft',planning:'Planning',working:'Working',waiting:'Waiting on implementors',
  blocked:'Blocked',decision:'Decision needed',verifying:'Verifying',review:'Ready for review',
  paused:'Paused',failed:'Failed',done:'Done',stopped:'Stopped',interrupted:'Interrupted',running:'Working',
  completed:'Completed',idle:'Idle',quota:'Provider limit reached',ready_for_review:'Ready for review'};
const teamChoices=()=>Boolean(payload?.teamEnabled||payload?.managedEnabled);
let inboxKey='', receiptsKey='';
const inboxDrafts=new Map();
let mirrorVersion=0, mirrorReading=false, briefKey='';
const nativeLaunching=new Set();
const drafts=new Map(), editors=['message-text','delegate-text','stage-text','session-text'];
const formInput=form=>form?.querySelector('[name="text"]');
function select(id){
  inboxOpen=false;managedSelected=null;managedDetail=null;selected=id;
  if(id&&streamFromHash(location.hash)!==id)history.replaceState(null,'','#'+id);
}
const el=(tag,text,cls)=>{const e=document.createElement(tag);if(text!=null)e.textContent=text;if(cls)e.className=cls;return e;};
function error(msg){$('error').textContent=msg;$('error').hidden=!msg;}
// Managed run view: lead conversation first, current-state summary, drill-down panels (public/conversation.js).
const managedConversation=mountManagedConversation(document,{
  storage:(()=>{try{return sessionStorage;}catch{return null;}})(),getRunId:()=>managedSelected
});
async function api(path,data){
  const r=await fetch(path,data?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}:{});
  const out=await r.json(); if(!r.ok) throw Error(out.error);
  return out;
}
// ---- Claude account profiles. Workstreams lists, adds and re-checks profiles; the user always signs in
// from their own terminal. Shown only when the server reports accountProfiles; otherwise default-only.
let accountProfiles=null,accountsRequest=0,accountsLoading=false,accountGuidanceKey='';
const accountsAvailable=()=>Boolean(payload?.managedEnabled&&payload?.accountProfiles);
function copyButton(text){
  const b=el('button','Copy');b.type='button';
  b.onclick=async()=>{
    try{await navigator.clipboard.writeText(text);b.textContent='Copied';}
    catch{b.textContent='Select the command and copy it';}
    setTimeout(()=>{b.textContent='Copy';},2500);
  };
  return b;
}
function commandRow(text){
  const row=el('div',null,'account-command');
  row.append(el('pre',text),copyButton(text));
  return row;
}
function currentManagedRun(){
  if(!managedSelected||!payload)return null;
  return managedDetail?.run?.id===managedSelected?managedDetail.run:(payload.managedRuns??[]).find(r=>r.id===managedSelected)??null;
}
function renderAccountProfiles(){
  const available=accountsAvailable();
  const choice=$('account-profile'),previous=choice.value;
  $('account-profile-label').hidden=!available;
  $('managed-accounts').hidden=!available;
  if(!available){
    const option=el('option','Default (native login)');option.value='';
    choice.replaceChildren(option);choice.value='';
    $('managed-accounts-list').replaceChildren();
    return;
  }
  const list=(accountProfiles??[]).filter(p=>p&&typeof p.id==='string');
  const profiles=list.some(p=>p.id==='default')?list:[{id:'default',kind:'default',label:'Default'},...list];
  choice.replaceChildren(...profiles.map(p=>{const option=el('option',accountProfileOption(p));option.value=p.id;return option;}));
  choice.value=profiles.some(p=>p.id===previous)?previous:'default';
  $('managed-accounts-list').replaceChildren(...profiles.map(p=>{
    const row=el('article',null,'account-profile');row.dataset.profile=p.id;
    const head=el('p');head.append(el('strong',accountProfileName(p)),' · ',el('span',accountProfileStatus(p)));
    row.append(head);
    if(p.error)row.append(el('p',p.error,'subtle'));
    if(p.kind==='default'||p.id==='default'){
      row.append(el('p','Your normal Claude Code login. To change it, run claude auth login in your own terminal.','subtle'));
    }else if(p.loginCommand){
      row.append(el('p','To sign in, run this command in your own terminal (or run claude with the same CLAUDE_CONFIG_DIR and use /login), then press Refresh. Workstreams never runs it for you, and it does not touch your default login.','subtle'),
        commandRow(p.loginCommand));
    }
    const recheck=el('button','Refresh');recheck.type='button';
    recheck.onclick=()=>void refreshAccountProfile(p.id,recheck);
    row.append(recheck);
    return row;
  }));
}
function storeAccountProfile(status){
  if(!status||typeof status.id!=='string')return;
  const list=accountProfiles??[];
  accountProfiles=list.some(p=>p.id===status.id)?list.map(p=>p.id===status.id?status:p):[...list,status];
}
async function loadAccountProfiles(refresh=false){
  if(!accountsAvailable()){accountProfiles=null;renderAccountProfiles();return;}
  const request=++accountsRequest;accountsLoading=true;
  if(refresh)$('managed-accounts-status').textContent='Checking Claude accounts…';
  try{
    const out=await api('/api/managed/accounts'+(refresh?'?refresh=1':''));
    if(request!==accountsRequest)return;
    accountProfiles=Array.isArray(out?.profiles)?out.profiles:[];
    $('managed-accounts-status').textContent='';
  }catch(e){
    if(request!==accountsRequest)return;
    accountProfiles??=[];
    $('managed-accounts-status').textContent=e.message;
  }finally{if(request===accountsRequest)accountsLoading=false;}
  renderAccountProfiles();
  accountGuidanceKey='';renderCurrentAccountGuidance();
}
async function refreshAccountProfile(id,button){
  if(button)button.disabled=true;
  try{
    const status=await api('/api/managed/accounts/'+encodeURIComponent(id)+'/refresh',{});
    storeAccountProfile(status);
    $('managed-accounts-status').textContent=accountProfileName(status)+': '+accountProfileStatus(status)+'.';
  }catch(e){$('managed-accounts-status').textContent=e.message;}
  finally{if(button)button.disabled=false;}
  renderAccountProfiles();
  accountGuidanceKey='';renderCurrentAccountGuidance();
}
async function addAccountProfile(){
  const input=$('managed-account-label'),label=input.value.trim(),button=$('managed-account-add');
  if(!label){$('managed-accounts-status').textContent='Enter a name for the new profile.';input.focus();return;}
  button.disabled=true;
  try{
    const status=await api('/api/managed/accounts',{label});
    storeAccountProfile(status);input.value='';
    $('managed-accounts-status').textContent='Added '+accountProfileName(status)+'. Sign it in from your own terminal with its command below, then press Refresh.';
  }catch(e){$('managed-accounts-status').textContent=e.message;}
  finally{button.disabled=false;}
  renderAccountProfiles();
}
$('managed-account-add').onclick=()=>void addAccountProfile();
$('managed-account-label').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();void addAccountProfile();}});
$('managed-accounts-refresh').onclick=()=>void loadAccountProfiles(true);
// Wrong-account guidance for a failed/paused run. Uses run.profileId/profileLabel only; no emails or fingerprints.
function renderAccountGuidance(run){
  const box=$('managed-account-guidance');
  const guidance=run?wrongAccountGuidance(run,payload?.managedRuns??[]):null;
  const profile=guidance?.kind==='named'?(accountProfiles??[]).find(p=>p.id===guidance.profileId)??null:null;
  const key=JSON.stringify([run?.id,guidance,profile,accountsAvailable()]);
  if(key===accountGuidanceKey)return;
  accountGuidanceKey=key;
  box.classList.add('managed-now');box.dataset.tone='attention';
  box.hidden=!guidance;box.replaceChildren();
  if(!guidance)return;
  box.append(el('p',guidance.text));
  if(guidance.note)box.append(el('p',guidance.note,'subtle'));
  if(guidance.kind==='named'&&accountsAvailable()){
    if(profile){
      box.append(el('p',accountProfileName(profile)+': '+accountProfileStatus(profile),'subtle'));
      if(profile.loginCommand)box.append(el('p','Run this in your own terminal. Workstreams never signs in for you.','subtle'),commandRow(profile.loginCommand));
      const recheck=el('button','Refresh sign-in status');recheck.type='button';
      recheck.onclick=()=>void refreshAccountProfile(profile.id,recheck);
      box.append(recheck);
    }else if(accountProfiles==null&&!accountsLoading)void loadAccountProfiles(false);
  }
}
function renderCurrentAccountGuidance(){const run=currentManagedRun();if(run)renderAccountGuidance(run);}
// One "Account" line in the current-state summary, derived from the run's pinned profile and plan.
function renderAccountFact(run){
  const facts=$('managed-summary-facts');
  if(!facts)return;
  for(const node of facts.querySelectorAll('[data-account-fact]'))node.remove();
  const fact=runAccountFact(run);
  if(!fact)return;
  const dt=el('dt',fact.label),dd=el('dd',fact.text);
  for(const node of [dt,dd]){node.dataset.accountFact='true';node.dataset.tone='neutral';}
  dd.dataset.id='account';
  facts.append(dt,dd);
}
function actionButton(label,action,cls){
  const b=el('button',label,cls);b.addEventListener('click',()=>mutate(action));return b;
}
$('feed').addEventListener('contextmenu',e=>{
  const selection=document.getSelection(), node=selection?.anchorNode;
  const entry=(node?.nodeType===Node.ELEMENT_NODE?node:node?.parentElement)?.closest('#feed .entry');
  const form=[$('message'),$('session-message')].find(f=>!f.hidden&&!f.parentElement.hidden);
  if(!entry||!['lead','agent'].includes(entry.dataset.from)||!entry.contains(selection.focusNode)||
    selection.isCollapsed||!entry.contains(e.target)||!form)return;
  const id=selected, input=formInput(form);
  showQuoteMenu(e,{
    text:selection.toString(),
    restore:()=>{},
    onError:error,
    reply:quote=>{
      if(selected!==id)return;
      input.value=quoteSelection(quote,form.id==='message'?900:1500)+input.value;
      input.focus();
      input.setSelectionRange(input.value.length,input.value.length);
    }
  });
});
function renderNativeControl(){
  const s=payload?.streams.find(x=>x.id===selected);
  if(!s)return;
  const {status,action}=nativeTerminalControl(s,nativeTerminalPhase(s.id),nativeLaunching.has(s.id));
  $('native-status').textContent=status;
  $('native-status').hidden=!status;
  $('native-open').hidden=!action;
  $('native-open').textContent=action??'';
  $('native-open').disabled=s.status==='running'||!action;
}
document.addEventListener('native-terminal-state',renderNativeControl);
function openInbox(id){
  if(!payload)return;
  setMobileNavigation(false);closeMobileDecisions();
  closeQuoteMenu();
  inboxOpen=true;managedSelected=null;managedDetail=null;
  if(location.hash!=='#inbox')history.replaceState(null,'','#inbox');
  render();
  const heading=id?document.getElementById('inbox-'+id):$('inbox-title');
  (heading??$('inbox-title')).focus();
}
$('open-inbox').onclick=()=>openInbox();
function openWorkstream(id){
  setMobileNavigation(false);closeMobileDecisions();
  select(id);error('');render();
  $('title').tabIndex=-1;
  $('title').focus();
}
function renderAttention(streams,demoMode){
  const items=[...managedInboxEntries(payload.managedRuns??[]).map(({run,kind})=>({
    id:run.id,title:run.title,reason:kind==='decision'?'Needs your decision':managedNames[run.status]
  })),...attentionItems(streams,{demoMode})];
  const key=JSON.stringify([items,selected,inboxOpen]);
  if(key===attentionKey)return;
  attentionKey=key;
  $('open-inbox').setAttribute('aria-current',String(inboxOpen));
  $('inbox-count').textContent=String(items.length);
  $('inbox-count').hidden=!items.length;
  $('attention').hidden=true; // Inbox is the only place that repeats attention items.
  $('attention-list').replaceChildren(...items.map(item=>{
    const row=el('li'),button=el('button',null,'attention-item');
    button.type='button';
    if(!inboxOpen&&item.id===selected)button.setAttribute('aria-current','true');
    button.append(el('strong',item.title),el('small',item.reason));
    button.onclick=()=>openInbox(item.id);
    row.append(button);
    return row;
  }));
}
function inboxButton(label,handler,cls){
  const button=el('button',label,cls);
  button.type='button';button.onclick=handler;
  return button;
}
async function actFromInbox(entry,action,data,button){
  if(busy)return;
  busy=true;revision++;
  button.disabled=true;
  const status=$('inbox-status');
  status.textContent='';
  try{
    const live=await api('/api/state');
    if(!inboxEntries(live.streams).some(x=>x.id===entry.id&&x.key===entry.key)){
      throw Error('This item changed. Review the latest version before responding.');
    }
    await api('/api/streams/'+entry.id+'/'+action,data);
    inboxDrafts.delete(entry.key);
    if(action==='message'&&entry.kind==='review')writeReviewDraft(entry,null);
    status.textContent=entry.title+': '+(action==='accept'?'marked done.':action==='message'?(entry.kind==='review'?'feedback sent.':'reply sent.'):'decision recorded.');
    status.tabIndex=-1;
    if(inboxOpen)status.focus();
  }catch(e){
    status.textContent=entry.title+': '+e.message;
    status.tabIndex=-1;
    if(inboxOpen)status.focus();
  }finally{
    busy=false;button.disabled=false;
    await refresh();
  }
}
function inboxDetails(label,content,open=false){
  const d=el('details');d.open=open;d.append(el('summary',label),content);return d;
}
function inboxEvidence(snapshot){
  const body=el('div');
  body.append(el('pre',[snapshot?.check,snapshot?.files].filter(Boolean).join('\n\n')||'No file or check details recorded.'));
  if(snapshot?.diff)body.append(inboxDetails('Show diff',el('pre',snapshot.diff)));
  return body;
}
const reviewDrafts=new Map();
const draftId=entry=>'workstreams:review:'+entry.id+':'+entry.revision;
function readReviewDraft(entry){
  const id=draftId(entry);
  if(reviewDrafts.has(id))return reviewDrafts.get(id);
  try{
    const draft=JSON.parse(localStorage.getItem(id)??'null');
    if(draft?.key===entry.key&&Array.isArray(draft.comments))return draft.comments;
  }catch{}
  return [];
}
function writeReviewDraft(entry,comments){
  const id=draftId(entry);
  reviewDrafts.set(id,comments??[]);
  try{
    if(!comments?.length)localStorage.removeItem(id);
    else localStorage.setItem(id,JSON.stringify({key:entry.key,comments}));
  }catch{}
}
function reviewPanel(entry,ask){
  const section=el('section',null,'review-round');
  const draft=readReviewDraft(entry);
  let comments=draft.slice(), selectedAnchor=null;
  const failure=el('p',null,'review-feedback-error');failure.setAttribute('role','alert');
  const form=el('form',null,'review-feedback');form.hidden=!comments.length;
  const fields=el('div'), controls=el('div',null,'inbox-actions');
  const send=el('button','Send feedback to lead','primary');send.type='submit';
  const cancel=inboxButton('Close',()=>{form.hidden=true;});
  function showComments(){
    fields.replaceChildren(...comments.map((item,index)=>{
      const row=el('div',null,'review-comment');
      const id='review-note-'+entry.id+'-'+index;
      const label=el('label',item.part);label.htmlFor=id;
      if(item.quote)row.append(el('blockquote',item.quote));
      const input=el('textarea');input.id=id;input.required=true;input.rows=2;input.maxLength=900;input.value=item.note;
      input.oninput=()=>{item.note=input.value;writeReviewDraft(entry,comments);};
      const remove=inboxButton('Remove comment',()=>{
        comments.splice(index,1);writeReviewDraft(entry,comments);showComments();
        if(!comments.length)form.hidden=true;
      });
      row.append(label,input,remove);
      return row;
    }));
  }
  function add(part,quote=''){
    if(comments.length>=12){failure.textContent='Send or remove a comment before adding another.';return;}
    if(quote.length>500){failure.textContent='Select up to 500 characters to anchor a comment.';return;}
    comments.push({part,quote,note:''});
    writeReviewDraft(entry,comments);
    showComments();
    form.hidden=false;
    fields.querySelector('div:last-child textarea')?.focus();
    failure.textContent='';
  }
  function annotate(node,part){
    node.classList.add('review-annotatable');
    const capture=()=>{
      const selection=document.getSelection();
      if(!selection||selection.isCollapsed||!node.contains(selection.anchorNode)||!node.contains(selection.focusNode))return null;
      const quote=selection.toString();
      if(!quote.trim())return null;
      return {part,quote};
    };
    node.addEventListener('pointerup',()=>{selectedAnchor=capture();});
    node.addEventListener('keyup',()=>{selectedAnchor=capture();});
    node.addEventListener('contextmenu',e=>{
      const anchor=capture();
      if(!anchor)return;
      showQuoteMenu(e,{text:anchor.quote,replyLabel:'Comment on selection',reply:quote=>add(part,quote),
        restore:()=>{},onError:msg=>failure.textContent=msg});
    });
    return node;
  }
  annotate(ask,'Change summary');
  if(entry.evidence){
    const proof=el('div');
    proof.append(annotate(el('pre',[entry.evidence.check,entry.evidence.files].filter(Boolean).join('\n\n')||'No file or check details recorded.'),'Recorded checks'));
    if(entry.evidence.diff)proof.append(inboxDetails('Show diff',annotate(el('pre',entry.evidence.diff),'Patch')));
    section.append(inboxDetails('Review evidence · revision '+entry.evidence.revision,proof,true));
  }else section.append(el('p','No verification was recorded for this revision.','subtle'));
  if(entry.rounds.length){
    const past=el('div'), choice=el('select'), label=el('label','Compare current review with');
    choice.id='review-compare-'+entry.id;label.htmlFor=choice.id;
    const blank=el('option','Choose an earlier review');blank.value='';choice.append(blank);
    entry.rounds.forEach((round,index)=>{const opt=el('option','Revision '+round.revision);opt.value=String(index);choice.append(opt);});
    const comparison=el('div');
    choice.onchange=()=>{
      comparison.replaceChildren();
      if(choice.value==='')return;
      const old=entry.rounds[Number(choice.value)];
      const {lines,limited}=compareReviewPatches(old.diff,entry.evidence?.diff);
      comparison.append(el('p','Comparing recorded patches, not the live checkout.','subtle'));
      if(!entry.evidence)comparison.append(el('p','No current patch was recorded.'));
      else if(limited)comparison.append(el('p','These patches are too long to compare here. Open each recorded snapshot.'));
      else if(!lines.length)comparison.append(el('p','No change between the recorded patches.'));
      else {
        const diff=el('pre',null,'review-patch-delta');
        diff.append(...lines.map(([operation,line])=>el('span',(operation==='added'?'+ ':operation==='removed'?'− ':'  ')+line+'\n',operation)));
        comparison.append(diff);
      }
      comparison.append(inboxDetails('Open revision '+old.revision,inboxEvidence(old)));
    };
    past.append(label,choice,comparison);
    section.append(inboxDetails('Earlier rounds ('+entry.rounds.length+')',past));
  }
  form.onsubmit=e=>{
    e.preventDefault();failure.textContent='';
    try{void actFromInbox(entry,'message',{text:reviewFeedbackMessage(entry.revision,comments)},send);}
    catch(e){failure.textContent=e.message;}
  };
  controls.append(send,cancel);
  form.append(fields,controls);
  showComments();
  section.append(el('p','Highlight text and right-click to leave a comment, or request a change to the whole review.','subtle'),
    inboxButton('Request changes',()=>{if(comments.length){form.hidden=false;fields.querySelector('textarea')?.focus();}else add('General');}),
    inboxButton('Comment on selection',()=>{
      if(selectedAnchor)add(selectedAnchor.part,selectedAnchor.quote);
      else failure.textContent='Highlight text in the summary, checks, or patch first.';
    },'review-selection-button'),failure,form);
  return section;
}
function inboxCard(entry){
  const card=el('article',null,'inbox-card');
  card.dataset.key=entry.key;
  const top=el('header',null,'inbox-card-head');
  const identity=el('div');
  const heading=el('h2',entry.title);
  heading.id='inbox-'+entry.id;heading.tabIndex=-1;
  identity.append(heading);
  if(entry.location)identity.append(el('p',entry.location,'subtle'));
  top.append(identity,el('span',entry.reason,'inbox-label'));
  const ask=el('p',entry.ask,'inbox-ask');
  card.append(top,ask);
  const facts=el('dl',null,'brief-facts');
  if(entry.proposal)facts.append(...rows([['Why',entry.proposal.reason],['Impact',entry.proposal.impact],['Previous direction',entry.proposal.before]]));
  if(entry.priorDecision)facts.append(...rows([['Last decision',entry.priorDecision.decision==='approve'?'Approved: '+entry.priorDecision.approach:'Kept the original direction']]));
  if(entry.progress)facts.append(...rows([['What changed',entry.progress.built],['Checks reported by executors',entry.progress.reportedChecks],['What we learned',entry.progress.learning]]));
  if(facts.childElementCount)card.append(facts);
  if(entry.target==='native-view'){
    const actions=el('div',null,'inbox-actions');
    const label=entry.kind==='native-reply'?'Open reply in terminal':'Open prompt in terminal';
    actions.append(inboxButton(label,()=>{
      openWorkstream(entry.id);
      if(payload?.streams.find(s=>s.id===entry.id)?.nativeTerminal){
        showTerminal(entry.id);$('native-view').scrollIntoView({block:'nearest'});
      }
    },'primary'));
    card.append(actions);
    return card;
  }
  if(entry.kind==='review')card.append(reviewPanel(entry,ask));
  else if(entry.prior)card.append(inboxDetails('Previous review · revision '+entry.prior.revision,inboxEvidence(entry.prior)));
  const actions=el('div',null,'inbox-actions');
  const apply=(label,action,data,style)=>{
    const button=inboxButton(label,()=>void actFromInbox(entry,action,data,button),style);actions.append(button);
  };
  if(entry.kind==='proposal'){
    apply('Approve change','resolve-change',{proposalId:entry.proposal.id,decision:'approve'},'primary');
    apply('Keep original direction','resolve-change',{proposalId:entry.proposal.id,decision:'decline'});
  }else if(entry.kind==='review')apply('Mark done','accept',{},'primary');
  else {
    const form=el('form'), label=el('label','Reply to the lead'), input=el('textarea');
    input.name='text';input.required=true;input.maxLength=2000;input.rows=2;
    input.id='inbox-reply-'+entry.id;label.htmlFor=input.id;
    input.value=inboxDrafts.get(entry.key)??'';
    input.oninput=()=>inboxDrafts.set(entry.key,input.value);
    const button=el('button','Send reply','primary');button.type='submit';
    form.onsubmit=e=>{e.preventDefault();void actFromInbox(entry,'message',{text:input.value},button);};
    form.append(label,input,button);card.append(form);
  }
  actions.append(inboxButton('Open workstream',()=>openWorkstream(entry.id)));
  card.append(actions);
  return card;
}
function renderInbox(streams,demoMode){
  const items=inboxEntries(streams,{demoMode});
  const nextKey=JSON.stringify(items);
  if(nextKey!==inboxKey){
    inboxKey=nextKey;
    const list=$('inbox-list');
    // Reuse unchanged cards to preserve focus, draft text and expanded evidence during polling.
    const existing=new Map([...list.children].map(card=>[card.dataset.key,card]));
    const keep=new Set(items.map(x=>x.key));
    for(const [key,card] of existing)if(!keep.has(key)){card.remove();inboxDrafts.delete(key);}
    items.forEach((entry,index)=>{
      const prior=existing.get(entry.key);
      const fingerprint=JSON.stringify(entry);
      let card=prior;
      if(!prior||prior.inboxFingerprint!==fingerprint){
        card=inboxCard(entry);card.inboxFingerprint=fingerprint;
        if(prior?.isConnected)prior.replaceWith(card);
      }
      if(list.children[index]!==card)list.insertBefore(card,list.children[index]??null);
    });
  }
  const managed=managedInboxEntries(payload.managedRuns??[]);
  const nextManagedKey=JSON.stringify(managed.map(({run,decision,kind})=>[run.id,run.title,run.status,decision,kind]));
  if(nextManagedKey!==managedInboxKey){
    managedInboxKey=nextManagedKey;
    $('managed-inbox').replaceChildren(...managed.map(({run,decision,kind})=>{
      const card=el('article',null,'inbox-card');
      const heading=el('h2',run.title);heading.id='inbox-'+run.id;heading.tabIndex=-1;
      const controls=el('div',null,'inbox-actions');
      controls.append(inboxButton('Open workstream',()=>openManaged(run.id)));
      if(decision) for(const choice of ['approve','decline']){
        controls.append(inboxButton(choice==='approve'?'Approve':'Decline',
          e=>void managedAct(run.id,'decision',{id:decision.id,choice},e.currentTarget)));
      }
      const kindLabel=el('p',decision?'Decision needed':kind==='review'?'Ready for review':'Blocked','inbox-kind');
      card.append(kindLabel,heading,el('p',decision?.text??(kind==='review'?'The work is ready to review.':run.reason||'The team needs attention.')),controls);
      return card;
    }));
  }
  $('inbox-clear').hidden=Boolean(items.length||managed.length);
  const historyEntries=inboxHistory(streams,{demoMode}).slice(0,30);
  const nextReceipts=JSON.stringify(historyEntries);
  if(nextReceipts!==receiptsKey){
    receiptsKey=nextReceipts;
    $('inbox-history').hidden=!historyEntries.length;
    $('inbox-receipts').replaceChildren(...historyEntries.map(entry=>{
      const line=el('article',null,'inbox-receipt');
      line.append(el('strong',entry.title+' · '+entry.outcome+(entry.demo?' · Demo':'')),
        el('time',new Date(entry.at).toLocaleString(),'subtle'));
      if(entry.text)line.append(el('p',entry.text));
      if(entry.changed)line.append(el('p','A newer revision exists.','subtle'));
      line.append(inboxButton('Open workstream',()=>openWorkstream(entry.id)));
      return line;
    }));
  }
}
const drawer=$('managed-details');
let detailTab='overview';
function selectDetail(tab){
  detailTab=tab;
  for(const button of drawer.querySelectorAll('[data-detail]')){
    const selected=button.dataset.detail===tab;
    button.setAttribute('aria-pressed',String(selected));
    $('managed-detail-'+button.dataset.detail).hidden=!selected;
  }
  if(tab==='team')$('managed-team-details').open=true;
  drawer.dataset.tab=tab;
  $('managed-details-close').textContent=tab==='team'?'Back to chat':'Close';
  if(tab==='team')requestAnimationFrame(()=>fitTeamGraph(mobileViewport.matches));
}
function openDetails(tab='overview'){
  selectDetail(tab);
  if(!drawer.open)drawer.showModal();
}
$('managed-details-open').onclick=()=>openDetails();
$('managed-team-open').onclick=()=>openDetails('team');
$('managed-review-open').onclick=()=>openDetails('changes');
$('managed-details-close').onclick=()=>drawer.close();
for(const b of drawer.querySelectorAll('[data-detail]'))b.onclick=()=>selectDetail(b.dataset.detail);
drawer.addEventListener('close',()=>{
  $('managed-team-details').open=false;
  closeTeamNode(false);
  if(!$('managed-view').hidden)$('managed-details-open').focus();
});
function openManaged(id){
  setMobileNavigation(false);closeMobileDecisions();
  inboxOpen=false;selected=null;managedSelected=id;managedDetail=null;managedViewKey='';
  closeQuoteMenu();closeTerminal();
  if(drawer.open)drawer.close();
  managedConversation.reopen();$('managed-error').textContent='';
  history.replaceState(null,'','#managed/'+id);
  error('');render();$('managed-title').focus();void refresh();
}
function prettyStatus(value){return managedNames[value]??String(value??'Unknown').replaceAll('_',' ');}
function prettyRunStatus(run){return run.status==='done'&&!run.completion?'Reviewed (legacy)':prettyStatus(run.status);}
function plain(value){
  if(value==null)return '';
  return typeof value==='string'?value:JSON.stringify(value,null,2);
}
function textList(parent,items){
  for(const item of items)parent.append(el('p',plain(item)));
}
let teamGraph=null,teamOwner=null,teamNode=null,treeKey='',inspectorKey='',teamZoom=1;
function setTeamZoom(value,center=false){
  const viewport=$('managed-agents'),surface=viewport.querySelector('.team-tree');if(!surface)return;
  const old=teamZoom;teamZoom=Math.max(.35,Math.min(1.8,value));
  const x=(viewport.scrollLeft+viewport.clientWidth/2)/old,y=(viewport.scrollTop+viewport.clientHeight/2)/old;
  const extent=surface.parentElement;
  extent.style.width=(Number(surface.dataset.width)*teamZoom)+'px';
  extent.style.height=(Number(surface.dataset.height)*teamZoom)+'px';
  surface.style.transform='scale('+teamZoom+')';
  if(center){viewport.scrollLeft=Math.max(0,x*teamZoom-viewport.clientWidth/2);viewport.scrollTop=Math.max(0,y*teamZoom-viewport.clientHeight/2);}
}
function fitTeamGraph(readable=false){
  const viewport=$('managed-agents'),surface=viewport.querySelector('.team-tree');if(!surface||!viewport.clientWidth)return;
  const fit=Math.min(1,(viewport.clientWidth-16)/Number(surface.dataset.width),(viewport.clientHeight-16)/Number(surface.dataset.height));
  setTeamZoom(readable?Math.max(.65,fit):fit);
  viewport.scrollLeft=0;viewport.scrollTop=0;
}
$('team-zoom-out').onclick=()=>setTeamZoom(teamZoom/1.2,true);
$('team-zoom-in').onclick=()=>setTeamZoom(teamZoom*1.2,true);
$('team-fit').onclick=()=>fitTeamGraph();
const graphViewport=$('managed-agents');
let graphDrag=null;
graphViewport.addEventListener('pointerdown',e=>{
  if(e.pointerType==='touch'||e.button!==0||e.target.closest('button'))return;
  graphDrag={id:e.pointerId,x:e.clientX,y:e.clientY,left:graphViewport.scrollLeft,top:graphViewport.scrollTop};
  graphViewport.setPointerCapture(e.pointerId);graphViewport.dataset.dragging='true';
});
graphViewport.addEventListener('pointermove',e=>{
  if(graphDrag?.id!==e.pointerId)return;
  graphViewport.scrollLeft=graphDrag.left-(e.clientX-graphDrag.x);
  graphViewport.scrollTop=graphDrag.top-(e.clientY-graphDrag.y);
});
for(const event of ['pointerup','pointercancel','lostpointercapture'])graphViewport.addEventListener(event,()=>{graphDrag=null;delete graphViewport.dataset.dragging;});

function updateTeamSelection(){
  const root=$('managed-agents');
  for(const b of root.querySelectorAll('[data-node-key]'))b.setAttribute('aria-pressed',String(b.dataset.nodeKey===teamNode));
  $('managed-agent-inspector').hidden=!teamNode;
  drawer.dataset.nodeSelected=String(Boolean(teamNode));
}
function closeTeamNode(focus=true){
  const old=teamNode;teamNode=null;inspectorKey='';updateTeamSelection();
  if(focus&&old)Array.from($('managed-agents').querySelectorAll('[data-node-key]')).find(b=>b.dataset.nodeKey===old)?.focus();
}
$('managed-agent-close').onclick=()=>closeTeamNode();
function selectTeamNode(key){
  teamNode=key;updateTeamSelection();drawTeamInspector();
  const heading=$('managed-agent-inspector-title');heading.focus({preventScroll:true});
  if(matchMedia('(max-width: 800px)').matches)heading.scrollIntoView({block:'start'});
}
function drawTeamInspector(){
  const node=teamGraph?.nodes.find(n=>n.key===teamNode);
  if(!node){if(teamNode)closeTeamNode(false);return;}
  const key=JSON.stringify([teamOwner,node.key,node.agent,node.checker]);
  if(key===inspectorKey)return;inspectorKey=key;
  $('managed-agent-inspector-title').textContent=node.label;
  const out=$('managed-agent-content'),open=new Set([...out.querySelectorAll('details[open]')].map(d=>d.dataset.disclosure));
  out.replaceChildren(el('p',node.statusText,'node-inspector-status'));
  if(node.role==='checker'){
    out.append(checkerSection(document,node.checker,{onInspect:c=>void showManagedSession(teamOwner,{id:c.agentId,sessionId:c.sessionId,title:node.label},-1)}));
    return;
  }
  const agent=node.agent;
  if(!agent){out.append(el('p','The orchestrator has not started yet.','subtle'));return;}
  if(agent.sessionId)out.append(inboxButton('Inspect native session',()=>void showManagedSession(teamOwner,{...agent,title:node.label},-1)));
  // Lead with what the agent last reported, not a long, stale assignment.
  // Full underlying text is always available; the preview is a literal excerpt.
  const excerpt=(label,value,limit,id)=>{
    if(!value)return;
    const text=plain(value);
    out.append(el('h4',label));
    const shortened=text.length>limit;
    if(!shortened){out.append(renderMessage(document,text));return;}
    const d=el('details');d.dataset.disclosure=id;d.open=open.has(id);
    const summary=el('summary','Read full '+label.toLowerCase());
    d.append(summary,renderMessage(document,text));
    const preview=renderMessage(document,text.slice(0,limit).trimEnd()+'…');preview.classList.add('node-excerpt');preview.hidden=d.open;
    d.addEventListener('toggle',()=>{preview.hidden=d.open;});
    out.append(preview,d);
  };
  const assignment=agent.assignment??agent.task;
  const reason=agent.reason??agent.blocker??agent.error;
  const blocked=['blocked','failed','conflict','interrupted','quota','paused'].includes(agent.status);
  if(reason&&blocked)excerpt('Current blocker or reason',reason,300,'reason');
  const report=agent.lastText??(typeof reason==='string'&&!blocked?reason:null);
  if(report&&(!blocked||report!==reason))excerpt('Latest report',report,320,'report');
  if(assignment)excerpt('Assignment',assignment,280,'assignment');
  const metadata=el('details');metadata.dataset.disclosure='checkout';metadata.open=open.has('checkout');metadata.append(el('summary','Checkout and session'));
  for(const value of [agent.model&&'Model: '+agent.model,agent.cwd&&'Checkout: '+agent.cwd,agent.sessionId&&'Native session: '+agent.sessionId,agent.landed?.head&&'Integration commit: '+agent.landed.head,agent.landed?.conflicts?.length&&'Conflicts: '+agent.landed.conflicts.join(', ')].filter(Boolean))metadata.append(el('p',value,'subtle'));
  out.append(metadata);
}
function updateTeamTree(run,detail){
  if(teamOwner!==run.id){teamOwner=run.id;teamNode=null;treeKey='';inspectorKey='';}
  teamGraph=buildTeamTree(run,detail);
  const count=(n,word)=>n+' '+word+(n===1?'':'s');
  $('managed-team-count').textContent=[count(teamGraph.implementors,'implementor'),...(teamGraph.checkers?[count(teamGraph.checkers,'checker')]:[])].join(' · ');
  const outstanding=teamGraph.nodes.filter(n=>['blocked','failed','conflict','quota','interrupted'].includes(n.status)).length;
  $('managed-team-state').textContent=prettyRunStatus(run)+(outstanding?' · '+count(outstanding,'agent')+' blocked or failed':'');
  const key=JSON.stringify(teamGraph.nodes.map(n=>[n.key,n.role,n.label,n.status,n.statusText,n.parentKey,n.relation,n.checker?.open]));
  if(key!==treeKey){
    treeKey=key;
    const focused=document.activeElement?.dataset?.nodeKey;
    const viewport=$('managed-agents'),x=viewport.scrollLeft,y=viewport.scrollTop;
    const extent=el('div',null,'team-graph-extent');
    extent.append(renderTeamTree(document,teamGraph,{onSelect:selectTeamNode}));viewport.replaceChildren(extent);
    setTeamZoom(teamZoom);viewport.scrollLeft=x;viewport.scrollTop=y;
    if(focused)Array.from($('managed-agents').querySelectorAll('[data-node-key]')).find(b=>b.dataset.nodeKey===focused)?.focus({preventScroll:true});
  }
  if(teamNode&&!teamGraph.nodes.some(n=>n.key===teamNode))teamNode=null;
  updateTeamSelection();drawTeamInspector();
}
function renderManagedUsage(run){
  const u=run.usage??{};
  const elapsed=Date.parse(run.finishedAt??(['done','stopped','review'].includes(run.status)?run.updatedAt:new Date().toISOString()))-Date.parse(run.createdAt);
  const cost=typeof u.costUsd==='number'?'$'+u.costUsd.toFixed(3)+' API-equivalent estimate (not a bill)':'cost unavailable';
  $('managed-usage').textContent=[
    typeof u.turns==='number'?u.turns+' turns':null,typeof u.tokens==='number'?u.tokens.toLocaleString()+' tokens':null,
    cost,Number.isFinite(elapsed)?Math.max(0,Math.round(elapsed/1000))+' s elapsed':null
  ].filter(Boolean).join(' · ');
}
let renderedAccessKey='';
function renderScopedAccess(run){
  const a=run.access??{};const key=JSON.stringify([run.id,a]);
  if(key!==renderedAccessKey){renderedAccessKey=key;
    $('managed-access-urls').value=(a.docsUrls??[]).join('\n');$('managed-access-repo').value=a.draftRepo??'';
    $('managed-access-branches').value=(a.draftBranches??[]).join('\n');$('managed-access-local').checked=a.localTest===true;
    $('managed-access-checks').value=(a.localChecks??[]).map(c=>JSON.stringify([c.command,...c.args])).join('\n');
  }
  const list=$('managed-host-requests');list.replaceChildren();
  for(const request of run.hostRequests??[]){const row=el('p',request.kind.replaceAll('_',' ')+' · '+request.status+' · '+request.head.slice(0,12)+(request.summary?' · '+request.summary:''),'subtle');list.append(row);}
}
$('managed-access-form').onsubmit=async e=>{
  e.preventDefault();const runId=managedSelected,button=e.currentTarget.querySelector('button');if(!runId||busy)return;
  button.disabled=true;try{
    const lines=id=>$(id).value.split('\n').map(x=>x.trim()).filter(Boolean);
    const checks=lines('managed-access-checks').map(line=>{const a=JSON.parse(line);if(!Array.isArray(a)||!a.length||a.some(x=>typeof x!=='string'))throw Error('Use one JSON array of strings per command.');return {command:a[0],args:a.slice(1)};});
    await api('/api/managed/runs/'+runId+'/access',{docsUrls:lines('managed-access-urls'),draftRepo:$('managed-access-repo').value.trim()||null,draftBranches:lines('managed-access-branches'),localTest:$('managed-access-local').checked,localChecks:checks});
    $('managed-access-status').textContent='Scoped access saved. Agent tools remain restricted.';await refresh();
  }catch(err){$('managed-access-status').textContent=err.message;}finally{button.disabled=false;}
};
let verificationDraft=null;
function resetVerificationDraft(){
  verificationDraft=null;
  $('managed-verification-forms').hidden=true;
  $('managed-verification-status').textContent='';
}
async function loadVerificationDraft(){
  const id=managedSelected;if(!id)return;
  resetVerificationDraft();
  const result=await api('/api/managed/runs/'+id+'/verification');
  if(managedSelected!==id)return;
  if(!result.editable||!result.clean){
    $('managed-verification-status').textContent='Wait for an idle team with a clean integrated checkout.';return;
  }
  verificationDraft={id,head:result.head,checks:result.checks};
  $('managed-verification-forms').hidden=false;
  $('managed-verification-status').textContent='Exact integrated revision: '+result.head+'. Previous checks and pending decisions are preserved in history.';
  $('managed-verification-checks').value=JSON.stringify(result.checks,null,2);
  $('managed-verification-results').value=JSON.stringify(result.checks.flatMap((c,i)=>c.execution==='host'?[{check:i+1,command:c.command,args:c.args,cwd:c.cwd??'.',exitCode:0,output:''}]:[]),null,2);
  for(const field of ['managed-verification-reason','managed-verification-environment'])$(field).value='';
  for(const field of ['managed-verification-check-confirm','managed-verification-receipt-confirm'])$(field).checked=false;
}
$('managed-verification-load').onclick=()=>void loadVerificationDraft().catch(err=>{$('managed-verification-status').textContent=err.message;});
for(const [form,action] of [['managed-verification-check-form','checks'],['managed-verification-receipt-form','verification-result']]){
  $(form).onsubmit=async e=>{
    e.preventDefault();const draft=verificationDraft;if(!draft||draft.id!==managedSelected)return;
    const button=e.currentTarget.querySelector('button');button.disabled=true;
    try{
      const body=action==='checks'?{head:draft.head,previousChecks:draft.checks,checks:JSON.parse($('managed-verification-checks').value),reason:$('managed-verification-reason').value,confirmed:$('managed-verification-check-confirm').checked}:
        {head:draft.head,results:JSON.parse($('managed-verification-results').value),environment:$('managed-verification-environment').value,confirmed:$('managed-verification-receipt-confirm').checked};
      await api('/api/managed/runs/'+draft.id+'/'+action,body);
      await refresh();await loadVerificationDraft();
      $('managed-verification-status').textContent='Saved. Continue using the normal pending decision or Resume action; no workstream was resumed.';
    }catch(err){$('managed-verification-status').textContent=err.message;}
    finally{button.disabled=false;}
  };
}
let managedDecisionKey='';
function renderManaged(run,detail){
  if(verificationDraft&&verificationDraft.id!==run.id)resetVerificationDraft();
  $('managed-verification-settings').hidden=!['paused','failed','blocked','decision'].includes(run.status);
  renderScopedAccess(run);
  // Depends on other runs (live default-login teams), so it is checked on every render.
  renderAccountGuidance(run);
  const key=JSON.stringify([run,detail]);
  if(key===managedViewKey)return;
  managedViewKey=key;
  $('managed-title').textContent=run.title;
  $('managed-details-name').textContent=run.title;
  $('managed-short-repo').textContent=run.projectName||String(run.root??run.cwd??'').split('/').filter(Boolean).at(-1)||'';
  $('managed-status').dataset.status=run.status;
  $('managed-review-open').hidden=!['review','ready_for_review','done'].includes(run.status);
  $('managed-review-open').textContent=run.status==='done'?'View changes':'Review changes';
  $('managed-status').textContent=prettyRunStatus(run);
  $('managed-goal').textContent=run.goal??'';
  $('managed-repo').textContent=run.root??run.cwd??'';
  const legacyReview=run.status==='done'&&!run.completion;
  const ended=['done','stopped','review','ready_for_review'].includes(run.status);
  $('managed-pause').hidden=ended||!['planning','working','waiting','verifying'].includes(run.status);
  $('managed-resume').hidden=!legacyReview&&(ended||!['draft','paused','blocked','failed','interrupted'].includes(run.status));
  const clearWorkLimits=run.status==='paused'&&!Number.isFinite(run.limits?.maxCostUsd)&&
    /(?:Measured model usage reached the run limit|Token limit reached|Model invocation limit reached|Elapsed time limit reached)/.test(run.reason??'')&&
    ['maxTokens','maxTurns','elapsedMs'].some(k=>Number.isFinite(run.limits?.[k]));
  $('managed-resume').textContent=legacyReview?'Continue':clearWorkLimits?'Resume without work limits':'Resume';
  $('managed-resume').dataset.clearWorkLimits=String(clearWorkLimits);
  $('managed-stop').hidden=ended;
  $('managed-accept').hidden=!['review','ready_for_review'].includes(run.status);
  $('managed-direction').hidden=['done','stopped'].includes(run.status);
  const decisions=(run.decisions??[]).filter(x=>x && x.status!=='approved'&&x.status!=='declined');
  const decisionKey=JSON.stringify([run.id,decisions]);
  const mobileDecisionButton=$('managed-mobile-decisions');
  mobileDecisionButton.hidden=!decisions.length;
  mobileDecisionButton.textContent=(decisions.length===1?'1 decision needed':decisions.length+' decisions needed')+' · Review';
  if(!decisions.length)closeMobileDecisions();
  if(decisionKey!==managedDecisionKey){
    managedDecisionKey=decisionKey;
    $('managed-decisions').replaceChildren(...decisions.map(d=>{
      const card=el('article',null,'inbox-card');
      const controls=el('div',null,'inbox-actions');
      for(const choice of ['approve','decline'])controls.append(inboxButton(choice==='approve'?'Approve':'Decline',
        e=>void managedAct(run.id,'decision',{id:d.id,choice},e.currentTarget)));
      card.append(el('h2','Decision needed'),el('p',d.text),controls);return card;
    }));
  }
  // Lay out status and decision controls before anchoring the conversation.
  managedConversation.render(run,detail);
  renderAccountFact(run);
  updateTeamTree(run,detail);
  const collectionList=detail?.workspace?.collections??[];
  $('managed-workspace').replaceChildren(...collectionList.map(collection=>{
    const pane=el('section');pane.append(el('h3',collection.name));
    for(const row of collection.records??[]){
      const entry=el('article',null,'brief-entry');
      entry.append(el('strong',row.key),el('p',plain(row.value)),el('p',
        [row.author,row.claimedBy&&'Claimed by '+row.claimedBy].filter(Boolean).join(' · '),'subtle'));
      pane.append(entry);
    }
    return pane;
  }));
  if(!collectionList.length)$('managed-workspace').append(el('p','No coordination records.','subtle'));
  $('managed-events').replaceChildren(...(detail?.events??[]).slice(-80).reverse().map(event=>{
    const line=el('li');line.append(el('strong',String(event.type??'Event').replaceAll('_',' ')));
    const at=new Date(event.at);
    if(Number.isFinite(at.getTime()))line.append(el('span',' · '+at.toLocaleString(),'subtle'));
    if(event.data!=null)line.append(el('p',plain(event.data)));
    return line;
  }));
  const evidence=run.evidence;
  const out=$('managed-evidence');
  out.replaceChildren();
  if(evidence){
    const verdict=evidence.ok===false?'Verification failed':evidence.ok===true?'Verification passed':'Review evidence';
    const checks=evidence.checks??[],passed=checks.filter(c=>c.passed).length;
    const headline=el('div',null,'verification-head');headline.dataset.ok=String(evidence.ok);
    headline.append(el('strong',verdict),el('span',checks.length?passed+' of '+checks.length+' checks passed':'No check outputs recorded','subtle'));
    out.append(headline);
    textList(out,[evidence.error,evidence.warning,evidence.reason].filter(Boolean));
    if(checks.length)for(const check of checks){
      const result=el('details',null,'check-result');
      const label=el('summary',[check.passed?'Passed':'Failed',check.runtimeExecuted===false?'(owner-host receipt)':null,check.cwd?'cwd: '+check.cwd:null,check.command,...(check.args??[])].filter(Boolean).join(' '));
      label.dataset.passed=String(check.passed);result.append(label,el('pre',plain(check)));out.append(result);
    }
    for(const [label,value] of [['Changed files',evidence.changedFiles],['Untracked files',evidence.untracked],['Diff',evidence.diff],['Merge conflicts',evidence.conflicts]]){
      if(value&&(typeof value!=='object'||!Array.isArray(value)||value.length)){
        const section=el('details',null,'change-record');
        section.append(el('summary',label+(Array.isArray(value)?' ('+value.length+')':'')),el('pre',plain(value)));
        out.append(section);
      }
    }
    if(evidence.base||evidence.head){
      const refs=el('details',null,'change-record');
      refs.append(el('summary','Revision identifiers'));
      textList(refs,[evidence.base&&'Base: '+evidence.base,evidence.head&&'Head: '+evidence.head].filter(Boolean));out.append(refs);
    }
  }else out.append(el('p','No independent verification yet.','subtle'));
}
let managedSessionRequest=0,managedSessionPage=null;
function renderSessionMessages(messages){
  const out=$('managed-session-messages');out.replaceChildren();
  let tools=null,count=0;
  function toolActivity(){
    if(tools)return tools;
    tools=el('details',null,'session-tools');tools.append(el('summary','Tool activity'));
    out.append(tools);return tools;
  }
  for(const message of messages){
    const blocks=Array.isArray(message.blocks)?message.blocks:[{kind:'text',text:message.text}];
    for(const part of blocks){
      if(part.kind==='text'){
        tools=null;count=0;if(!part.text)continue;
        const row=el('article',null,'session-message');
        row.dataset.role=message.role;row.append(el('header',message.role==='assistant'?'Agent':message.role==='system'?'System':'Instruction'));
        row.append(renderMessage(document,part.text));out.append(row);
      }else if(part.kind==='tool_use'||part.kind==='tool_result'){
        const group=toolActivity();
        group.querySelector('summary').textContent='Tool activity ('+(++count)+')';
        if(part.kind==='tool_use')group.append(el('p',String(part.text).replace(/^Tool: /,'').replace(/^mcp__workstreams__/,'Workstreams: '),'session-tool-name'));
        else group.append(el('pre',String(part.text).replace(/^Tool result: /,'')));
      }
    }
  }
}
async function showManagedSession(runId,agent,offset){
  const request=++managedSessionRequest;
  const dialog=$('managed-session-dialog'),out=$('managed-session-messages');
  managedSessionPage={runId,agent,previous:null,next:null};
  if(!dialog.open)dialog.showModal();
  $('managed-session-title').textContent=agent.title||'Agent session';
  $('managed-session-meta').textContent='Native session · Read-only';
  out.replaceChildren();
  $('managed-session-error').textContent='Loading session…';
  $('managed-session-page').textContent='';
  $('managed-session-next').hidden=true;$('managed-session-prev').hidden=true;$('managed-session-latest').disabled=true;
  try{
    const page=await api('/api/managed/runs/'+runId+'/agents/'+agent.id+'/session?offset='+offset);
    if(request!==managedSessionRequest||!dialog.open)return;
    renderSessionMessages(page.messages??[]);
    $('managed-session-error').textContent=page.messages?.length?'':'No recorded messages on this page.';
    managedSessionPage={runId,agent,previous:page.previousOffset??null,next:page.nextOffset??null};
    $('managed-session-page').textContent=page.nextOffset==null?'Latest messages':'Earlier messages';
    $('managed-session-next').hidden=page.nextOffset==null;
    $('managed-session-prev').hidden=page.previousOffset==null;
    if(offset===-1){const latest=out.querySelector('.session-message:last-of-type');if(latest)out.scrollTop=latest.offsetTop-out.offsetTop;else out.scrollTop=out.scrollHeight;}
    else out.scrollTop=0;
  }catch(err){if(request===managedSessionRequest&&dialog.open)$('managed-session-error').textContent=err.message;}
  finally{if(request===managedSessionRequest&&dialog.open)$('managed-session-latest').disabled=false;}
}
$('managed-session-close').onclick=()=>{$('managed-session-dialog').close();};
$('managed-session-dialog').addEventListener('close',()=>{managedSessionRequest++;managedSessionPage=null;});
$('managed-session-prev').onclick=()=>{const page=managedSessionPage;if(page?.previous!=null)void showManagedSession(page.runId,page.agent,page.previous);};
$('managed-session-next').onclick=()=>{const page=managedSessionPage;if(page?.next!=null)void showManagedSession(page.runId,page.agent,page.next);};
$('managed-session-latest').onclick=()=>{const page=managedSessionPage;if(page)void showManagedSession(page.runId,page.agent,-1);};
async function managedAct(id,action,data={},button){
  if(busy)return;
  busy=true;revision++;
  if(button)button.disabled=true;
  $('managed-error').textContent='';$('inbox-status').textContent='';$('mobile-decisions-error').textContent='';
  try{
    await api('/api/managed/runs/'+id+'/'+action,data);
    // Clear the composer only if it still holds the sent text; keep anything typed meanwhile.
    if(action==='direction')managedConversation.sent(id,data.text);
    if(['accept','stop'].includes(action)&&drawer.open)drawer.close();
  }catch(e){
    if(drawer.open)drawer.close();
    $(mobileDecisionDialog.open&&action==='decision'?'mobile-decisions-error':inboxOpen?'inbox-status':'managed-error').textContent=e.message;
  }finally{
    if(button)button.disabled=false;
    busy=false;await refresh();
  }
}
for(const action of ['pause','resume','stop','accept'])$('managed-'+action).onclick=e=>void managedAct(managedSelected,action,action==='resume'&&e.currentTarget.dataset.clearWorkLimits==='true'?{clearWorkLimits:true}:{},e.currentTarget);
$('managed-direction').onsubmit=e=>{
  e.preventDefault();
  const text=$('managed-direction-text').value;
  if(text.trim())void managedAct(managedSelected,'direction',{text},e.currentTarget.querySelector('button'));
};
function render() {
  const streams=payload.streams;
  const managedRuns=payload.managedRuns??[];
  if(!inboxOpen&&!managedSelected&&!streams.some(s=>s.id===selected)){
    if(managedRuns.length&&!selected){
      managedSelected=managedRuns[0].id;
      history.replaceState(null,'','#managed/'+managedSelected);
    } else select(streams[0]?.id);
  }
  const managed=managedRuns.find(s=>s.id===managedSelected);
  const s=streams.find(s=>s.id===selected);
  const key=JSON.stringify([payload,selected,inboxOpen,managedSelected,managedDetail]);
  if(managed&&!inboxOpen)renderManagedUsage(managedDetail?.run?.id===managed.id?managedDetail.run:managed);
  if(last===key)return;last=key;
  const demo=payload.mode.startsWith('Demo');
  $('mode').textContent=managed?'Claude team':s?.team?'Codex team':demo&&!s?.session&&!s?.nativeProvider?(payload.providers?.some(p=>p.fresh)?'Local CLI available':'Lead runs in demo mode'):s?.session||s?.nativeProvider?'Connected CLI':payload.mode;
  renderAttention(streams,demo);
  const nextNav=JSON.stringify([inboxOpen,selected,managedSelected,managedRuns.map(v=>[v.id,v.title,v.status,Boolean(v.completion)]),streams.map(v=>[v.id,v.title,v.status,v.workspace?.root,v.terminal?.id,v.session?.id])]);
  if(nextNav!==navKey){
    navKey=nextNav;
  const nav=$('streams'),oldFinished=nav.querySelector('#finished-workstreams')?.open??false;
  const rows=[...managedRuns.map(run=>({run,managed:true})),...streams.map(run=>({run,managed:false}))];
  const closed=new Set(['done','stopped','completed']);
  const isClosed=({run,managed})=>closed.has(run.status)&&!(managed&&run.status==='done'&&!run.completion);
  const active=rows.filter(row=>!isClosed(row)),finished=rows.filter(isClosed);
  const row=({run,managed})=>{
    const b=el('button',null,'stream');
    const selectedHere=!inboxOpen&&(managed?run.id===managedSelected:run.id===selected);
    b.setAttribute('aria-current',String(selectedHere));
    const title=el('strong',run.title);title.title=run.title;
    const label=managed?prettyRunStatus(run):(run.terminal?'Connected terminal':names[run.status]??run.status);
    const state=el('small',label);state.dataset.status=run.status;
    b.append(title,state);b.onclick=()=>managed?openManaged(run.id):openWorkstream(run.id);return b;
  };
  const group=el('section',null,'workspace-group');group.append(el('h3','Workstreams'));
  group.append(...active.map(row));
  if(!active.length)group.append(el('p','No open workstreams','subtle'));
  const archive=el('details',null,'workspace-group');archive.id='finished-workstreams';
  archive.open=oldFinished||finished.some(({run,managed})=>!inboxOpen&&(managed?run.id===managedSelected:run.id===selected));
  archive.append(el('summary','Finished ('+finished.length+')'),...finished.map(row));
  nav.replaceChildren(group,...(finished.length?[archive]:[]));
  }
  $('inbox').hidden=!inboxOpen;
  $('view').hidden=inboxOpen||!s||!!managed;$('empty').hidden=inboxOpen||!!s||!!managed;
  $('managed-view').hidden=inboxOpen||!managed;
  if(inboxOpen){renderInbox(streams,demo);return;}
  if(managed){
    const detail=managedDetail?.run?.id===managed.id?managedDetail:null;
    renderManaged(detail?.run??managed,detail);return;
  }
  if(!s)return;
  const changed=viewKey!==s.id;
  if(changed){
    closeQuoteMenu();
    closeTerminal();
    $('native-review').open=false;
    $('native-review-files').textContent='';
    $('native-review-diff').textContent='';
    $('native-note').textContent='Uses your installed CLI in this folder with its normal permission prompts and billing. No message is sent until you type.';
    if(viewKey)drafts.set(viewKey,Object.fromEntries(editors.map(id=>[id,$(id).value])));
    for(const id of ['brief-panel','crew','settings'])$(id).open=false;
    mirrorVersion++;$('mirror').open=false;$('screen').textContent='';$('stage').reset();$('session-message').reset();
    viewKey=s.id;$('message').reset();$('delegate').reset();
    for(const id of editors)$(id).value=drafts.get(viewKey)?.[id]??'';
    for(const select of $('models').querySelectorAll('select')) {
      select.replaceChildren(...payload.models.map(v=>{const o=el('option',labels[v]??v);o.value=v;return o;}));
      select.value=s[select.name];
    }
  }
  const cli=Boolean(s.session||s.nativeProvider);
  $('checkout').textContent=s.checkout?[s.checkout.branch,s.checkout.cwd].filter(Boolean).join(' · '):'No folder connected';
  $('terminal').hidden=!s.terminal;
  $('crew').hidden=Boolean(cli||s.terminal);
  $('brief-heading').textContent=cli?'CLI conversation':s.terminal?'Terminal connection':'Lead conversation';
  $('crew-summary').textContent=s.workers.length?'Executors ('+s.workers.length+')':'Executors';
  $('view').classList.toggle('single-column',Boolean(cli||s.terminal));
  $('terminal-label').textContent=s.terminal?[s.terminal.transport,s.terminal.id,s.terminal.command].filter(Boolean).join(' · '):'';
  $('stage').hidden=!s.terminal;
  $('confirm-cmux').hidden=s.terminal?.transport!=='cmux';
    $('saved-conversation').hidden=!cli;
  const sourceProvider=(payload.providers??[]).find(p=>p.id===(s.session?.provider??s.nativeProvider));
  const native=Boolean((sourceProvider?.native||sourceProvider?.fresh)&&s.status!=='done');
  $('native-panel').hidden=!native;
  $('native-review').hidden=!native||s.checkout?.kind!=='git';
  renderNativeControl();
  $('saved-session-label').textContent=(s.session?s.session.title+(s.status==='done'?' · Disconnected':native?' · Native CLI':sourceProvider?.simulated?' · Simulated session':sourceProvider?.description?' · '+sourceProvider.description:' · Plan mode preview'):s.nativeProvider?(sourceProvider?.label??'Native CLI')+' · subscription only':'')+(native&&s.nativeSkipPermissions?' · Dangerous mode':'');
  $('partial-reply').hidden=!s.partial;
  $('partial-reply').textContent=s.partial??'';
  $('session-message').hidden=native||s.status==='done';
  $('session-message').querySelector('button').disabled=s.status==='running';
  $('message').hidden=Boolean(s.terminal||cli)||s.status==='draft';
  $('settings').hidden=demo||s.team||Boolean(cli||s.terminal);
  $('delegate').hidden=Boolean(s.team||s.terminal||cli);
  $('crew-help').textContent=s.team?'The lead assigns work. Open a finished executor’s native session to inspect it.':'Inspect activity or assign a task directly.';
  $('models').hidden=Boolean(s.terminal||cli);
  renderBrief(s);
  $('title').textContent=s.title;$('goal').textContent=s.goal;$('goal').hidden=Boolean(s.session);
  $('state').textContent=demo&&!s.team&&!cli&&!s.terminal?'Demo / '+names[s.status]:names[s.status];
  const actions=[];
  if(s.status==='running')actions.push(actionButton('Interrupt','stop'));
  if(cli&&s.status==='connected'&&!s.nativeTerminal)actions.push(actionButton(s.nativeProvider?'End workstream':'Disconnect','disconnect'));
  if(s.status==='draft'&&!s.terminal&&!cli)actions.push(actionButton(s.team?'Give goal to lead':demo?'Run demo':'Start work','start','primary'));
  if(['paused','quota'].includes(s.status)&&!s.brief?.pending)actions.push(actionButton('Resume','start','primary'));
  if(s.status==='review')actions.push(actionButton('Mark done','accept','primary'));
  const actionKey=s.id+':'+s.status+':'+Boolean(s.nativeTerminal);
  if($('actions').dataset.state!==actionKey){$('actions').dataset.state=actionKey;$('actions').replaceChildren(...actions);}
  const decision=$('decision');decision.hidden=s.status!=='decision'||Boolean(s.brief?.pending);
  decision.textContent=s.status==='decision'?(s.messages.filter(m=>m.from==='lead').at(-1)?.text??'Waiting for direction.'):'';
  const feed=$('feed'),stick=changed||feed.scrollHeight-feed.scrollTop-feed.clientHeight<32;
  const shown=s.timeline.filter(v=>v.from!=='system'||!v.text.startsWith('Tool: '));
  feed.replaceChildren(...(shown.length?shown.map(v=>{
    const a=el('article',null,'entry');a.dataset.from=v.from;
    const h=el('header');h.append(el('span',({lead:'Lead',you:'You',agent:'Connected agent',system:'Workstream'})[v.from]),el('time',new Date(v.at).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'}),'when'));
    a.append(h,el('p',v.text));return a;
  }):[el('p',cli?(native?'':'Send a message to continue where you left off.'):s.terminal?'Read the original terminal or stage a message.':demo&&!s.team?'Try a simulated run. It won’t call a model or change your project files.':'Start work to hand this outcome to your lead.','subtle')]));
  if(stick)feed.scrollTop=feed.scrollHeight;
  const open=new Set([...$('workers').querySelectorAll('details[open]')].map(v=>v.dataset.id));
  $('workers').replaceChildren(...(s.workers.length?s.workers.map(w=>{
    const d=el('details');d.dataset.id=w.id;d.open=open.has(w.id);
    d.append(el('summary',w.task),el('p',names[w.status]+' / '+(labels[w.model]??w.model),'subtle'),
      el('div',w.activity.map(a=>a.text).join('\n\n'),'worker-content'),el('p',w.report,'worker-content'));
    if(s.team&&w.nativeSession&&w.status!=='running'){
      const button=inboxButton('Open native executor session',async()=>{
        try{const result=await api('/api/streams/'+s.id+'/executors/'+w.id+'/native-terminal',{});
          if(selected===s.id)showTerminal(result.id,{executor:true});
        }catch(e){if(selected===s.id)$('executor-note').textContent=e.message;}
      });
      d.append(button);
    }
    return d;
  }):[el('p','No tasks assigned yet.','subtle')]));
  $('delegate').querySelector('button').disabled=s.status==='running'||Boolean(s.brief?.pending);
  const evidence=currentReview(s),older=s.evidenceHistory??[];
  $('evidence').hidden=!evidence;
  $('evidence-time').textContent=evidence?.capturedAt?'Captured at review · '+new Date(evidence.capturedAt).toLocaleString():'Captured in an earlier version of Workstreams.';
  $('files').textContent=[evidence?.check,evidence?.files||'No tracked changes.'].filter(Boolean).join('\n\n');
  $('diff').textContent=evidence?.diff||'No tracked diff.';
  $('review-history').hidden=!older.length;
  const historyKey=JSON.stringify([s.id,older]);
  if($('review-history').dataset.key!==historyKey){
    $('review-history').dataset.key=historyKey;
    $('review-history-items').replaceChildren(...older.slice().reverse().map(snapshot=>{
      const item=el('details');
      item.append(el('summary','Previous revision '+(snapshot.revision||'(legacy)')+
        (snapshot.capturedAt?' · '+new Date(snapshot.capturedAt).toLocaleString():'')),
        el('p','Historical snapshot. This does not verify the current checkout.','subtle'),
        el('pre',[snapshot.check,snapshot.files,snapshot.diff].filter(Boolean).join('\n\n')||'No tracked changes recorded.'));
      return item;
    }));
  }
}
function rows(items){
  return items.filter(([,value])=>value).flatMap(([name,value])=>[el('dt',name),el('dd',value)]);
}
function renderBrief(s){
  const container=$('running-brief'), b=s.brief;
  container.hidden=Boolean(s.session||s.nativeProvider||s.terminal)||!b||s.status==='draft';
  if(container.hidden)return;
  const review=currentReview(s);
  const nextKey=JSON.stringify([s.id,b,review?.check,s.revision]);
  if(nextKey===briefKey)return;
  briefKey=nextKey;
  const lastProgress=b.checkpoints.findLast(x=>x.built)?.built;
  const lastLearning=b.checkpoints.findLast(x=>x.learning)?.learning;
  const lastChecks=currentReportedChecks(s);
  $('brief-facts').replaceChildren(...rows([
    ['Original approach',b.baseline||'The lead will record its starting approach here.'],
    ['Agreed direction',b.approach!==b.baseline?b.approach:''],
    ['How it’s being built',b.implementation!==b.approach?b.implementation:''],
    ['Latest progress',lastProgress],
    ['Things worth knowing',lastLearning],
    ['Checks reported by executors',lastChecks],
    ['Checks recorded by the app',review?.check],
    ['Verification',!review&&s.revision?'No app check recorded for this revision yet.':''],
    ['Next',b.next]
  ]));
  const proposal=b.pending;
  $('proposal').hidden=!proposal;
  $('proposal-details').replaceChildren(...(proposal?rows([
    ['Before',proposal.before],['Proposed direction',proposal.approach],['Why',proposal.reason],['Impact',proposal.impact]
  ]):[]));
  const buttons=proposal?['approve','decline'].map(decision=>{
    const button=el('button',decision==='approve'?'Approve this change':'Keep the original direction',decision==='approve'?'primary':null);
    button.onclick=()=>void mutate('resolve-change',{proposalId:proposal.id,decision});
    return button;
  }):[];
  $('proposal-actions').replaceChildren(...buttons);
  const entries=[
    ...b.checkpoints.filter((c,i)=>i!==b.checkpoints.length-1||c.revision!==s.revision).map(c=>({at:c.at,body:rows([['Revision',c.revision?String(c.revision):'Earlier run'],['Progress',c.built],['Learning',c.learning],['Reported checks',c.reportedChecks]])})),
    ...b.decisions.map(d=>({at:d.resolvedAt,body:rows([['Decision',d.decision==='approve'?'Approved':'Declined'],['Proposed direction',d.approach],['Why',d.reason],['Impact',d.impact]])}))
  ].sort((a,b)=>b.at.localeCompare(a.at));
  $('brief-history').hidden=!entries.length;
  $('brief-entries').replaceChildren(...entries.map(e=>{
    const item=el('article',null,'brief-entry'),data=el('dl',null,'brief-facts');
    data.append(...e.body);item.append(el('time',new Date(e.at).toLocaleString(),'when'),data);return item;
  }));
}
async function refresh(){
  if(busy||refreshing)return;
  refreshing=true;
  const issuedAt=revision;
  try{
    const next=await api('/api/state');
    let detail=null;
    if(next.managedEnabled){
      next.managedRuns=await api('/api/managed/runs');
      if(managedSelected&&next.managedRuns.some(run=>run.id===managedSelected))
        detail=await api('/api/managed/runs/'+managedSelected);
    }
    if(issuedAt===revision){payload=next;managedDetail=detail;render();}
  }catch(e){if(issuedAt===revision)error(e.message);}
  finally{
    refreshing=false;
    if(issuedAt!==revision&&!busy)void refresh();
  }
}
async function mutate(action,data={},form){
  if(busy)return;
  const id=selected,input=formInput(form),initial=input?.value;
  busy=true;revision++;
  try{
    await api('/api/streams/'+id+'/'+action,data);
    if(input&&id===selected&&input.value===initial)form.reset();
    else if(input&&id!==selected&&drafts.get(id)?.[input.id]===initial)delete drafts.get(id)[input.id];
    if(id===selected)error('');
  }catch(e){
    if(id===selected)error(e.message);
    else error('Message failed in another workstream: '+e.message);
  }finally{busy=false;await refresh();}
}
window.addEventListener('hashchange',()=>{
  if(location.hash==='#inbox'){openInbox();return;}
  const managed=managedFromHash(location.hash);
  if(managed&&payload?.managedRuns?.some(s=>s.id===managed)){openManaged(managed);return;}
  const id=streamFromHash(location.hash);
  if(payload?.streams.some(s=>s.id===id)){setMobileNavigation(false);closeMobileDecisions();select(id);render();}
});
for(const [id,action] of [['message','message'],['delegate','delegate'],['models','models'],['stage','stage'],['session-message','session-message']]){
  $(id).onsubmit=e=>{e.preventDefault();const form=e.currentTarget;const data=Object.fromEntries(new FormData(form));if(action==='stage')data.confirmed=$('cmux-confirmed').checked;void mutate(action,data,id==='models'?null:form);};
}
function syncResumeLabel(){
  const importing=$('checkout-kind').value==='folder'&&$('transport').value==='saved';
  const kind=$('checkout-kind').value, flow=$('transport').value, demo=payload.mode.startsWith('Demo');
  const managed=flow==='team'&&payload.managedEnabled;
  $('create-submit').textContent=flow==='team'?(managed&&setupStage===1?'Continue':'Start workstream'):flow==='native'?'Open native CLI':importing?'Connect conversation':kind==='worktree'?'Create worktree':((!flow&&demo)||kind==='demo')?'Create demo':'Create workstream';
  $('create-intro').textContent=flow==='team'?'Choose a repository and give the team a goal.':importing?'Use the exact folder the CLI was in when you started the conversation.':flow==='native'?'Start a real coding session. Enter the task in the terminal after it opens.':!flow&&demo?'Live coding is off. The lead and executors are simulated. A separate worktree still creates a real Git checkout.':kind==='demo'?'Try the lead conversation without calling models or opening a folder.':'';
  $('create-intro').hidden=!$('create-intro').textContent;
  $('title-label').hidden=importing;
  $('create-optional').hidden=importing||(managed&&setupStage===2);
  if(!importing&&flow!=='team')$('create-optional').open=true;
  if(flow==='team'&&setupStage===1&&$('create-optional').dataset.flow!=='team')$('create-optional').open=false;
  $('create-optional').dataset.flow=flow;
  if(managed&&setupStage===2){$('goal-label').hidden=true;$('folder-setup').hidden=true;}
  $('goal-label').hidden=importing||flow==='native'||(managed&&setupStage===2);
  $('guidance-label').hidden=importing||flow==='native';
  $('workstream-goal').required=!importing&&flow!=='native';
  $('workstream-name').required=!importing&&flow!=='team';
  $('workstream-name').disabled=importing;
  $('workstream-goal').disabled=importing||flow==='native';
}
function openCreate(button){
  if(!payload)return;
  returningTo=mobileViewport.matches&&mobileRail.contains(button)?mobileNav:button;setMobileNavigation(false);setupStage=1;$('create-optional').open=false;
  $('sample-folder').hidden=!payload.sampleFolder;
  const demo=payload.mode.startsWith('Demo');
  $('transport').querySelector('[value=demo]').hidden=!demo;
  $('transport').querySelector('[value=""]').textContent=demo?'Start fresh (simulated)':'Start fresh';
  $('create-error').textContent='';
  $('native-skip-permissions').checked=false;
  $('team-allow-credits').checked=false;
  $('managed-included-only').checked=false;
  $('fable-included-confirmed').checked=false;
  $('managed-setup').open=false;
  $('managed-accounts').open=false;
  $('managed-accounts-status').textContent='';
  renderAccountProfiles();
  $('fresh-checkout').value='folder';
  const fresh=(payload?.providers??[]).filter(p=>p.fresh);
  $('native-provider').replaceChildren(...fresh.map(p=>{const option=el('option',p.label);option.value=p.id;return option;}));
  $('transport').querySelector('[value=native]').hidden=!fresh.length;
  $('transport').querySelector('[value=""]').hidden=Boolean(fresh.length&&demo);
  $('transport').querySelector('[value=team]').hidden=!teamChoices();
  if(teamChoices())$('transport').selectedIndex=-1;
  else $('transport').value=fresh.length?'native':'';
  const choices=(payload?.providers??[]).map(p=>{
    const option=el('option',p.label+(p.enabled?'':' (not enabled)'));option.value=p.id;option.disabled=!p.enabled;return option;
  });
  $('provider').replaceChildren(...choices);
  if(!$('provider').value)$('provider').value=(payload?.providers??[]).find(p=>p.enabled)?.id??'';
  $('find-saved').textContent='Find saved conversations';
  configureSavedProvider();
  const workspaces=Array.from(new Set([...(payload?.managedRuns??[]).map(s=>s.root),...(payload?.streams??[]).map(s=>s.workspace?.cwd)].filter(Boolean)));
  $('recent-folders').replaceChildren(...workspaces.map(path=>{const x=el('option');x.value=path;return x;}));
  if(!$('workspace-path').value)$('workspace-path').value=payload?.streams.find(s=>s.id===selected)?.workspace?.cwd??'';
  clearPreview();
  configureFolder();
  $('create').showModal();
  if(teamChoices())$('create-heading').focus();
  else {
    $('workspace-path').focus();
    if($('workspace-path').value)void inspectFolder();
  }
}
$('new').onclick=e=>openCreate(e.currentTarget);
$('empty-new').onclick=e=>openCreate(e.currentTarget);
$('create-back').onclick=()=>{setupStage=1;configureFolder();$('workstream-goal').focus();};
function useSample(){
  if(!payload?.sampleFolder)return;
  $('workspace-path').value=payload.sampleFolder;
  $('transport').value='saved';
  configureFolder();
  clearPreview();
  void inspectFolder();
}
$('sample-folder').onclick=useSample;
function clearPreview(){
  preview=null;inspected++;sessionQuery++;
  sessionRows=[];
  $('workspace-info').textContent='';
  $('tmux-target').replaceChildren();
  $('saved-target').replaceChildren();
  $('released').checked=false;
}
function configureSavedProvider(){
  const provider=(payload?.providers??[]).find(p=>p.id===$('provider').value);
  $('release-confirmation').hidden=!provider?.requiresRelease;
  $('released').checked=false;
  $('find-saved').disabled=!provider?.enabled;
  $('saved-help').textContent=!provider?.enabled?'No saved-session provider is enabled. See the README for setup.':provider.simulated?'Try a sample conversation without calling a model.':['Close the original conversation before connecting.',provider.description].filter(Boolean).join(' ');
}
function configureNativePermissions(){
  const flow=$('transport').value;
  const id=flow==='native'?$('native-provider').value:flow==='saved'?$('provider').value:null;
  const provider=(payload?.providers??[]).find(p=>p.id===id);
  const enabled=Boolean(provider?.nativePermissionBypass&&(flow==='native'?provider.fresh:provider.native));
  const checkbox=$('native-skip-permissions');
  $('native-permissions').hidden=!enabled;
  checkbox.disabled=!enabled;
  checkbox.checked=false;
}
$('native-provider').onchange=configureNativePermissions;
function configureFolder(){
  const flow=$('transport').value;
  const choices=teamChoices();
  const waiting=choices&&!['team','saved'].includes(flow);
  $('start-choices').hidden=!choices||(flow==='team'&&payload?.managedEnabled&&setupStage===2);
  $('legacy-start').hidden=choices;
  $('start-team').setAttribute('aria-pressed',String(choices&&flow==='team'));
  $('resume-session').setAttribute('aria-pressed',String(choices&&flow==='saved'));
  $('start-fields').hidden=waiting;
  $('create-submit').hidden=waiting;
  $('create-submit').disabled=waiting;
  $('create-back').hidden=!(flow==='team'&&payload?.managedEnabled&&setupStage===2);
  if(waiting){
    $('managed-create-settings').hidden=true;
    for(const field of $('managed-create-settings').querySelectorAll('input,textarea,select'))field.disabled=true;
    $('workspace-path').required=false;
    $('workstream-goal').required=false;
    $('workstream-name').required=false;
    $('create-intro').hidden=true;
    return;
  }
  const kind=flow==='team'?'worktree':flow==='demo'?'demo':flow&&flow!=='native'?'folder':$('fresh-checkout').value;
  $('checkout-kind').value=kind;
  $('fresh-setup').hidden=Boolean(flow&&flow!=='native');
  $('native-picker').hidden=flow!=='native';
  const managed=Boolean(payload?.managedEnabled&&flow==='team');
  const reviewStep=managed&&setupStage===2;
  $('managed-create-settings').hidden=!reviewStep;
  for(const field of $('managed-create-settings').querySelectorAll('input,textarea,select'))field.disabled=!reviewStep;
  const confirmManagedBilling=reviewStep;
  updateFableConfirmation(reviewStep);
  $('managed-billing').hidden=!confirmManagedBilling;
  $('managed-included-only').disabled=!confirmManagedBilling;
  $('managed-included-only').required=confirmManagedBilling;
  if(!confirmManagedBilling)$('managed-included-only').checked=false;
  $('team-billing').hidden=flow!=='team'||managed;
  if(flow!=='team'||managed)$('team-allow-credits').checked=false;
  $('worktree-help').hidden=kind!=='worktree';
  $('folder-setup').hidden=kind==='demo';
  $('workspace-path').required=kind!=='demo';
  $('terminal-setup').hidden=!['saved','tmux','cmux'].includes(flow);
  $('saved-picker').hidden=$('transport').value!=='saved';
  $('tmux-picker').hidden=$('transport').value!=='tmux';
  $('cmux-picker').hidden=$('transport').value!=='cmux';
  configureNativePermissions();
  syncResumeLabel();
}
for(const [id,flow] of [['start-team','team'],['resume-session','saved']]){
  $(id).onclick=()=>{
    if(!teamChoices())return;
    $('transport').value=flow;setupStage=1;
    clearPreview();
    configureFolder();
    $('workspace-path').focus();
    if($('workspace-path').value.trim())void inspectFolder();
  };
}
$('fresh-checkout').onchange=configureFolder;
$('transport').onchange=()=>{
  configureFolder();
  if($('transport').value==='saved'&&preview&&$('provider').value)void findSaved();
};
$('workspace-path').oninput=clearPreview;
$('workspace-path').onblur=()=>{
  if($('workspace-path').value.trim()&&!preview)void inspectFolder();
};
$('browse-folder').onclick=async()=>{
  const button=$('browse-folder');button.disabled=true;
  try{const r=await api('/api/browse-folder',{});if(r.path&&$('create').open){$('workspace-path').value=r.path;clearPreview();await inspectFolder();}}
  catch(e){$('create-error').textContent=e.message;}
  finally{button.disabled=false;}
};
async function inspectFolder(){
  const input=$('workspace-path').value.trim(),request=++inspected;
  if(!input||$('checkout-kind').value==='demo')return;
  $('workspace-info').textContent='Checking folder…';
  try{
    const v=await api('/api/inspect-folder',{path:input});
    if(request!==inspected||$('workspace-path').value.trim()!==input)return;
    preview={input,value:v};
    $('workspace-info').textContent=v.kind==='git'?
      [v.branch??'Detached HEAD',v.dirty?'Uncommitted changes stay in the original checkout.':null].filter(Boolean).join(' · '):
      'Local folder (not a Git repository)';
    if($('checkout-kind').value==='folder'&&$('transport').value==='saved'&&$('provider').value)void findSaved();
  }catch(e){if(request===inspected){preview=null;$('workspace-info').textContent=e.message;}}
}
$('provider').onchange=()=>{configureSavedProvider();configureNativePermissions();sessionRows=[];$('saved-target').replaceChildren();if(preview)void findSaved();};
async function findSaved(){
  const provider=$('provider').value,path=$('workspace-path').value.trim(),request=++sessionQuery;
  if(!provider||!path)return;
  const b=$('find-saved');b.textContent='Refresh conversations';
  try{
    const rows=await api('/api/saved-sessions',{path,provider});
    if(request!==sessionQuery||$('workspace-path').value.trim()!==path||$('provider').value!==provider)return;
    const value=$('saved-target').value;sessionRows=rows;
    const first=el('option',rows.length?'Choose a conversation':'No sessions in this folder');first.value='';
    $('saved-target').replaceChildren(first,...rows.map(v=>{
      const state=v.status==='idle'?'':v.status==='active'?' · still open in original CLI':' · ownership not verified';
      const o=el('option',v.title+state);o.value=v.id;o.disabled=v.status!=='idle';return o;
    }));
    const idle=rows.filter(v=>v.status==='idle');
    if(idle.some(v=>v.id===value))$('saved-target').value=value;
    else if(idle.length===1)$('saved-target').value=idle[0].id;
    $('create-error').textContent='';
  }catch(e){if(request===sessionQuery)$('create-error').textContent=e.message;}
}
$('find-saved').onclick=findSaved;
$('saved-target').onchange=()=>{$('released').checked=false;};
$('find-terminals').onclick=async()=>{
  const path=$('workspace-path').value;
  try{const panes=await api('/api/find-terminals',{path});
    if(path!==$('workspace-path').value)return;
    const zero=el('option',panes.length?'Choose a pane':'No matching tmux CLI panes');zero.value='';
    $('tmux-target').replaceChildren(zero,...panes.map(p=>{const o=el('option',p.id+' · '+p.command);o.value=p.id;return o;}));
  }catch(e){$('create-error').textContent=e.message;}
};
async function pollMirror(){
  if(!$('mirror').open||$('terminal').hidden||document.hidden||mirrorReading)return;
  const id=selected,version=mirrorVersion;
  mirrorReading=true;
  const current=()=>id===selected&&version===mirrorVersion&&$('mirror').open;
  try{
    const v=await api('/api/streams/'+id+'/screen',{});
    if(!current())return;
    const screen=$('screen'), stick=screen.scrollHeight-screen.scrollTop-screen.clientHeight<34;
    const output=v.screen||'No visible output.';
    if(screen.textContent!==output){screen.textContent=output;if(stick)screen.scrollTop=screen.scrollHeight;}
    $('mirror-status').textContent='Read-only view · updated '+new Date().toLocaleTimeString();
  }catch(e){
    if(current()){
      $('screen').textContent='';
      $('mirror-status').textContent=e.message+' Close and reopen to try again.';
      mirrorVersion++;
      $('mirror').dataset.stopped='1';
    }
  }finally{mirrorReading=false;}
}
$('mirror').addEventListener('toggle',()=>{
  mirrorVersion++;
  $('mirror').dataset.stopped='';
  if($('mirror').open)void pollMirror();
});
setInterval(()=>{if(!$('mirror').dataset.stopped)void pollMirror();},1700);
$('cancel').onclick=()=>$('create').close();
$('create').addEventListener('close',()=>{sessionQuery++;inspected++;returningTo?.focus();});
function updateFableConfirmation(reviewStep=!$('managed-create-settings').hidden){
  const chosen=reviewStep&&['leadModel','implementorModel'].some(name=>$('create-form').querySelector('[name='+name+']').value==='fable');
  $('fable-confirm-label').hidden=!chosen;const input=$('fable-included-confirmed');input.disabled=!chosen;input.required=chosen;if(!chosen)input.checked=false;
}
for(const name of ['leadModel','implementorModel'])$('create-form').querySelector('[name='+name+']').addEventListener('change',()=>updateFableConfirmation());
$('create-form').onsubmit=async e=>{
  e.preventDefault();
  if(teamChoices()&&!['team','saved'].includes($('transport').value))return;
  if(busy||creating)return;
  if(payload?.managedEnabled&&$('transport').value==='team'&&setupStage===1){
    creating=true;$('create-submit').disabled=true;
    try{
      if(!preview)await inspectFolder();
      if(!preview||!$('create').open)return;
      if(preview.value.kind!=='git')throw Error('Choose a committed Git repository.');
      setupStage=2;configureFolder();$('create-intro').hidden=true;
      $('verify-context').textContent=preview.value.root.split('/').filter(Boolean).at(-1)+' · '+$('workstream-goal').value.trim().replace(/\s+/g,' ').slice(0,100);
      $('managed-create-settings').querySelector('textarea').focus();
      void loadAccountProfiles(true);
    }catch(err){$('create-error').textContent=err.message;}
    finally{creating=false;$('create-submit').disabled=false;}
    return;
  }
  const form=e.currentTarget;
  creating=true;
  $('create-submit').disabled=true;
  try{
    if($('checkout-kind').value!=='demo'&&!preview){
      await inspectFolder();
      if(!preview||!$('create').open)return;
    }
    busy=true;revision++;
    const fields=Object.fromEntries(new FormData(form));
    if(fields.transport==='team'&&!fields.title?.trim())fields.title=fields.goal.trim().replace(/\s+/g,' ').slice(0,100);
    if(payload?.managedEnabled&&fields.transport==='team'){
      const created=await api('/api/managed/runs',buildManagedCreation({fields,preview}));
      const run=created.run??created;
      payload.managedRuns=[run,...(payload.managedRuns??[]).filter(r=>r.id!==run.id)];
      $('create').close();form.reset();clearPreview();openManaged(run.id);return;
    }
    const data=buildCreation({
      fields,preview,provider:fields.transport==='native'?$('native-provider').value:$('provider').value,
      selectedSession:sessionRows.find(s=>s.id===$('saved-target').value),
      terminalId:fields.transport==='tmux'?$('tmux-target').value:$('cmux-target').value.trim(),
      skipPermissions:!$('native-skip-permissions').disabled&&$('native-skip-permissions').checked,
      allowTeamCredits:fields.transport==='team'&&$('team-allow-credits').checked
    });
    if(data.sessionId){
      const provider=(payload?.providers??[]).find(x=>x.id===data.provider);
      data.released=$('released').checked;
      if(provider?.requiresRelease&&!data.released)throw Error('Confirm you closed the original session before connecting.');
    }
    const s=await api('/api/streams',data);
    select(s.id);$('create').close();
    if(data.team){
      try{await api('/api/streams/'+s.id+'/start',{});}
      catch(e){error(e.message);return;}
    }
    if(data.nativeProvider){
      try{await api('/api/streams/'+s.id+'/native-terminal',{});}
      catch(e){error(e.message);return;}
    }
    form.reset();clearPreview();error('');
  }catch(err){
    $('create-error').textContent=err.message;
    if(/changed since/i.test(err.message))void inspectFolder();
  }finally{creating=false;$('create-submit').disabled=false;busy=false;await refresh();
    const stream=payload?.streams.find(x=>x.id===selected);
    if(stream?.nativeProvider&&stream.nativeTerminal&&!$('create').open)showTerminal(stream.id);
  }
};
async function refreshNativeReview(){
  const id=selected;
  try{
    const result=await api('/api/streams/'+id+'/native-review',{});
    if(id!==selected)return;
    $('native-review-files').textContent=result.files||'No working-tree changes.';
    $('native-review-diff').textContent=result.diff||'No tracked diff. Untracked files are listed above.';
  }catch(e){if(selected===id)$('native-review-files').textContent=e.message;}
}
$('native-review-refresh').onclick=refreshNativeReview;
$('native-review').ontoggle=()=>{if($('native-review').open)void refreshNativeReview();};
$('native-open').onclick=async()=>{
  const s=payload.streams.find(x=>x.id===selected);
  if(!s||$('native-open').disabled)return;
  nativeLaunching.add(s.id);
  renderNativeControl();
  try{
    if(!s.nativeTerminal)await api('/api/streams/'+s.id+'/native-terminal',{});
    if(selected===s.id)showTerminal(s.id);
  }catch(e){if(selected===s.id)$('native-note').textContent=e.message;}
  finally{nativeLaunching.delete(s.id);renderNativeControl();await refresh();}
};
await refresh();
setInterval(refresh,850);
