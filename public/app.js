import { closeTerminal, showTerminal, nativeTerminalPhase, showQuoteMenu, closeQuoteMenu } from './native-ui.js';
import { attentionItems,inboxEntries,inboxHistory,compareReviewPatches,reviewFeedbackMessage,buildCreation,streamFromHash,currentReview,currentReportedChecks,nativeTerminalControl,quoteSelection } from './workflow.js';
const $=(id)=>document.getElementById(id);
const names={draft:'Ready to start',running:'Working',decision:'Needs your decision',review:'Ready for review',paused:'Paused',quota:'Claude limit reached',done:'Done',connected:'Connected conversation',completed:'Reported',failed:'Failed',blocked:'Needs a decision',interrupted:'Interrupted'};
const labels={opus:'Opus 5.5',sonnet:'Sonnet 5.5',fable:'Fable 5.2'};
let selected=streamFromHash(location.hash), payload, last='', navKey='', attentionKey='', viewKey='', busy=false, refreshing=false;
let preview=null, inspected=0, creating=false, sessionRows=[], sessionQuery=0, returningTo=null, revision=0;
let inboxOpen=location.hash==='#inbox';
let inboxKey='', receiptsKey='';
const inboxDrafts=new Map();
let mirrorVersion=0, mirrorReading=false, briefKey='';
const nativeLaunching=new Set();
const drafts=new Map(), editors=['message-text','delegate-text','stage-text','session-text'];
const formInput=form=>form?.querySelector('[name="text"]');
function select(id){
  inboxOpen=false;selected=id;
  if(id&&streamFromHash(location.hash)!==id)history.replaceState(null,'','#'+id);
}
const el=(tag,text,cls)=>{const e=document.createElement(tag);if(text!=null)e.textContent=text;if(cls)e.className=cls;return e;};
function error(msg){$('error').textContent=msg;$('error').hidden=!msg;}
async function api(path,data){
  const r=await fetch(path,data?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}:{});
  const out=await r.json(); if(!r.ok) throw Error(out.error);
  return out;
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
  closeQuoteMenu();
  inboxOpen=true;
  if(location.hash!=='#inbox')history.replaceState(null,'','#inbox');
  render();
  const heading=id?document.getElementById('inbox-'+id):$('inbox-title');
  (heading??$('inbox-title')).focus();
}
$('open-inbox').onclick=()=>openInbox();
function openWorkstream(id){
  select(id);error('');render();
  $('title').tabIndex=-1;
  $('title').focus();
}
function renderAttention(streams,demoMode){
  const items=attentionItems(streams,{demoMode}), key=JSON.stringify([items,selected,inboxOpen]);
  if(key===attentionKey)return;
  attentionKey=key;
  $('open-inbox').setAttribute('aria-current',String(inboxOpen));
  $('inbox-count').textContent=String(items.length);
  $('inbox-count').hidden=!items.length;
  $('attention').hidden=!items.length;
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
    $('inbox-clear').hidden=!!items.length;
  }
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
function render() {
  const streams=payload.streams;
  if(!inboxOpen&&!streams.some(s=>s.id===selected))select(streams[0]?.id);
  const s=streams.find(s=>s.id===selected);
  const key=JSON.stringify(payload)+selected+inboxOpen;
  if(last===key)return;last=key;
  const demo=payload.mode.startsWith('Demo');
  $('mode').textContent=demo&&!s?.session&&!s?.nativeProvider?(payload.providers?.some(p=>p.fresh)?'Local CLI available':'Lead runs in demo mode'):s?.session||s?.nativeProvider?'Connected CLI':payload.mode;
  renderAttention(streams,demo);
  const nextNav=JSON.stringify([inboxOpen,selected,streams.map(v=>[v.id,v.title,v.status,v.workspace?.root,v.terminal?.id,v.session?.id])]);
  if(nextNav!==navKey){
    navKey=nextNav;
  const groups=new Map();
  for(const v of streams){
    const w=v.workspace;
    const key=w?.repository??w?.root??'demo';
    if(!groups.has(key))groups.set(key,{name:w?.name??'Demo',root:w?.root,items:[]});
    groups.get(key).items.push(v);
  }
  $('streams').replaceChildren(...Array.from(groups.values(),g=>{
    const group=el('section',null,'workspace-group');
    const h=el('h3',g.name);if(g.root)h.title=g.root;group.append(h);
    for(const v of g.items){
      const b=el('button',null,'stream');b.setAttribute('aria-current',String(!inboxOpen&&v.id===selected));
      b.append(el('strong',v.title),el('small',v.terminal?'Connected terminal':names[v.status]));
      b.onclick=()=>{select(v.id);error('');render();};group.append(b);
    }
    return group;
  }));
  }
  $('inbox').hidden=!inboxOpen;
  $('view').hidden=inboxOpen||!s;$('empty').hidden=inboxOpen||!!s;
  if(inboxOpen){renderInbox(streams,demo);return;}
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
  $('settings').hidden=demo||Boolean(cli||s.terminal);
  $('delegate').hidden=Boolean(s.terminal||cli);
  $('models').hidden=Boolean(s.terminal||cli);
  renderBrief(s);
  $('title').textContent=s.title;$('goal').textContent=s.goal;$('goal').hidden=Boolean(s.session);
  $('state').textContent=demo&&!cli&&!s.terminal?'Demo / '+names[s.status]:names[s.status];
  const actions=[];
  if(s.status==='running')actions.push(actionButton('Interrupt','stop'));
  if(cli&&s.status==='connected'&&!s.nativeTerminal)actions.push(actionButton(s.nativeProvider?'End workstream':'Disconnect','disconnect'));
  if(s.status==='draft'&&!s.terminal&&!cli)actions.push(actionButton(demo?'Run demo':'Start work','start','primary'));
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
  }):[el('p',cli?(native?'':'Send a message to continue where you left off.'):s.terminal?'Read the original terminal or stage a message.':demo?'Try a simulated run. It won’t call a model or change your project files.':'Start work to hand this outcome to your lead.','subtle')]));
  if(stick)feed.scrollTop=feed.scrollHeight;
  const open=new Set([...$('workers').querySelectorAll('details[open]')].map(v=>v.dataset.id));
  $('workers').replaceChildren(...(s.workers.length?s.workers.map(w=>{
    const d=el('details');d.dataset.id=w.id;d.open=open.has(w.id);
    d.append(el('summary',w.task),el('p',names[w.status]+' / '+(labels[w.model]??w.model),'subtle'),
      el('div',w.activity.map(a=>a.text).join('\n\n'),'worker-content'),el('p',w.report,'worker-content'));return d;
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
    if(issuedAt===revision){payload=next;render();}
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
window.addEventListener('hashchange',()=>{if(location.hash==='#inbox'){openInbox();return;}const id=streamFromHash(location.hash);if(payload?.streams.some(s=>s.id===id)){select(id);render();}});
for(const [id,action] of [['message','message'],['delegate','delegate'],['models','models'],['stage','stage'],['session-message','session-message']]){
  $(id).onsubmit=e=>{e.preventDefault();const form=e.currentTarget;const data=Object.fromEntries(new FormData(form));if(action==='stage')data.confirmed=$('cmux-confirmed').checked;void mutate(action,data,id==='models'?null:form);};
}
function syncResumeLabel(){
  const importing=$('checkout-kind').value==='folder'&&$('transport').value==='saved';
  const kind=$('checkout-kind').value, flow=$('transport').value, demo=payload.mode.startsWith('Demo');
  $('create-submit').textContent=flow==='native'?'Open native CLI':importing?'Connect conversation':kind==='worktree'?'Create worktree':((!flow&&demo)||kind==='demo')?'Create demo':'Create workstream';
  $('create-intro').textContent=importing?'Use the exact folder the CLI was in when you started the conversation.':flow==='native'?'Start a real coding session. Enter the task in the terminal after it opens.':!flow&&demo?'Live coding is off. The lead and executors are simulated. A separate worktree still creates a real Git checkout.':kind==='demo'?'Try the lead conversation without calling models or opening a folder.':'';
  $('create-intro').hidden=!$('create-intro').textContent;
  $('title-label').hidden=importing;
  $('goal-label').hidden=importing||flow==='native';
  $('guidance-label').hidden=importing||flow==='native';
  $('workstream-goal').required=!importing&&flow!=='native';
  $('workstream-name').required=!importing;
  $('workstream-name').disabled=importing;
  $('workstream-goal').disabled=importing||flow==='native';
}
function openCreate(button){
  if(!payload)return;
  returningTo=button;
  $('sample-folder').hidden=!payload.sampleFolder;
  const demo=payload.mode.startsWith('Demo');
  $('transport').querySelector('[value=demo]').hidden=!demo;
  $('transport').querySelector('[value=""]').textContent=demo?'Start fresh (simulated)':'Start fresh';
  $('create-error').textContent='';
  $('native-skip-permissions').checked=false;
  $('fresh-checkout').value='folder';
  const fresh=(payload?.providers??[]).filter(p=>p.fresh);
  $('native-provider').replaceChildren(...fresh.map(p=>{const option=el('option',p.label);option.value=p.id;return option;}));
  $('transport').querySelector('[value=native]').hidden=!fresh.length;
  $('transport').querySelector('[value=""]').hidden=Boolean(fresh.length&&demo);
  $('transport').value=fresh.length?'native':'';
  const choices=(payload?.providers??[]).map(p=>{
    const option=el('option',p.label+(p.enabled?'':' (not enabled)'));option.value=p.id;option.disabled=!p.enabled;return option;
  });
  $('provider').replaceChildren(...choices);
  if(!$('provider').value)$('provider').value=(payload?.providers??[]).find(p=>p.enabled)?.id??'';
  $('find-saved').textContent='Find saved conversations';
  configureSavedProvider();
  const workspaces=Array.from(new Set(payload?.streams.map(s=>s.workspace?.cwd).filter(Boolean)??[]));
  $('recent-folders').replaceChildren(...workspaces.map(path=>{const x=el('option');x.value=path;return x;}));
  if(!$('workspace-path').value)$('workspace-path').value=payload?.streams.find(s=>s.id===selected)?.workspace?.cwd??'';
  clearPreview();
  configureFolder();
  $('create').showModal();
  $('workspace-path').focus();
  if($('workspace-path').value)void inspectFolder();
}
$('new').onclick=e=>openCreate(e.currentTarget);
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
  const kind=flow==='demo'?'demo':flow&&flow!=='native'?'folder':$('fresh-checkout').value;
  $('checkout-kind').value=kind;
  $('fresh-setup').hidden=Boolean(flow&&flow!=='native');
  $('native-picker').hidden=flow!=='native';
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
      [v.root,v.branch??'detached HEAD',v.head.slice(0,8),v.dirty?'uncommitted changes stay here':null].filter(Boolean).join(' · '):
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
$('create-form').onsubmit=async e=>{
  e.preventDefault();
  if(busy||creating)return;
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
    const data=buildCreation({
      fields,preview,provider:fields.transport==='native'?$('native-provider').value:$('provider').value,
      selectedSession:sessionRows.find(s=>s.id===$('saved-target').value),
      terminalId:fields.transport==='tmux'?$('tmux-target').value:$('cmux-target').value.trim(),
      skipPermissions:!$('native-skip-permissions').disabled&&$('native-skip-permissions').checked
    });
    if(data.sessionId){
      const provider=(payload?.providers??[]).find(x=>x.id===data.provider);
      data.released=$('released').checked;
      if(provider?.requiresRelease&&!data.released)throw Error('Confirm you closed the original session before connecting.');
    }
    const s=await api('/api/streams',data);
    select(s.id);$('create').close();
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
