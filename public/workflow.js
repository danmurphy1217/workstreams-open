// Pure creation and navigation rules, kept independent of the DOM for regression tests.
const ID=/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
export const streamFromHash=hash=>{
  const value=hash.startsWith('#')?hash.slice(1):hash;
  return ID.test(value)?value:null;
};

export function buildCreation({fields, preview, provider, selectedSession, terminalId, skipPermissions=false}) {
  const data={...fields};
  const rawPath=(fields.path??'').trim();
  data.path=rawPath;
  if(data.checkout!=='demo'){
    if(!preview||preview.input!==rawPath) throw Error('Check the chosen folder before creating the workstream.');
    if(data.checkout==='worktree'){
      if(preview.value.kind!=='git') throw Error('Worktrees need a committed Git repository. Choose Use this folder instead.');
      data.baseHead=preview.value.head;
    }
    data.expectedRoot=preview.value.root;
    data.expectedBranch=preview.value.branch??null;
  }
  if(data.transport==='native'){
    if(!provider||!['folder','worktree'].includes(data.checkout))throw Error('Choose a CLI and a local checkout.');
    data.nativeProvider=provider;
    delete data.transport;
  }else if(data.checkout==='folder'&&data.transport==='saved'){
    if(!selectedSession||selectedSession.status!=='idle'||selectedSession.cwd!==preview?.value.cwd){
      throw Error('Select a released conversation in this folder.');
    }
    data.provider=provider;
    data.sessionId=selectedSession.id;
    data.title=data.title?.trim()||selectedSession.title||'Imported conversation';
    data.goal=data.goal?.trim()||'Continue the existing conversation in its original checkout.';
    delete data.transport;
  }else if(data.checkout==='folder'&&data.transport){
    if(!terminalId)throw Error('Choose the existing terminal or switch to None.');
    data.terminalId=terminalId;
  }else delete data.transport;
  if(skipPermissions===true&&(data.nativeProvider||data.sessionId))data.nativeSkipPermissions=true;
  return data;
}

const nativeInboxLabels=new Map([
  ['tool-confirmation',['Input needed','native-permission','Antigravity is waiting for input. Open its terminal to see the question or approval.']],
  ['terminal-input',['Input needed','native-input','Antigravity is waiting for input. Open its terminal to see what it needs.']],
  ['reply-ready',['Reply ready','native-reply','Antigravity is ready for your next message. Open its terminal to read the reply or continue.']]
]);

export function attentionItems(streams,{demoMode=false}={}){
  return streams.flatMap(s=>{
    const native=s.nativeTerminal&&nativeInboxLabels.get(s.nativeAttention?.kind);
    if(s.status==='connected'&&native)return [{
      id:s.id,title:s.title,reason:native[0],target:'native-view'
    }];
    if(!['decision','review'].includes(s.status))return [];
    const demo=demoMode&&!s.session&&!s.nativeProvider&&!s.terminal;
    return [{
      id:s.id,title:s.title,
      reason:(s.status==='decision'?'Decision needed':'Ready for review')+(demo?' · Demo':''),
      target:s.status==='review'?'actions':s.brief?.pending?'proposal-title':'decision'
    }];
  });
}

// Managed decisions can be answered inline. Native notifications only link
// to the original provider prompt, where the developer can inspect and answer.
export function inboxEntries(streams,options={}){
  return attentionItems(streams,options).flatMap(item=>{
    const s=streams.find(x=>x.id===item.id);
    if(item.target==='native-view'){
      const [,kind,ask]=nativeInboxLabels.get(s.nativeAttention.kind);
      return [{...item,key:JSON.stringify([s.id,s.nativeAttention.id]),kind,ask,
        location:[s.workspace?.name,s.checkout?.branch].filter(Boolean).join(' · ')}];
    }
    if(s.session||s.nativeProvider||s.terminal)return [];
    const proposal=s.brief?.pending;
    const lead=s.messages?.findLast(m=>m.from==='lead');
    const kind=s.status==='review'?'review':proposal?'proposal':'question';
    const evidence=kind==='review'?currentReview(s):null;
    const rounds=(s.evidenceHistory??[]).filter(e=>e.revision<s.revision).reverse();
    const prior=rounds[0];
    const progress=s.brief?.checkpoints?.findLast(c=>c.revision===s.revision)??null;
    const priorDecision=s.brief?.decisions?.at(-1)??null;
    const key=JSON.stringify([s.id,s.revision,kind,proposal?.id,lead?.at,lead?.text,evidence?.capturedAt]);
    return [{...item,key,kind,revision:s.revision,location:[s.workspace?.name,s.checkout?.branch].filter(Boolean).join(' · '),
      ask:kind==='proposal'?proposal.approach:lead?.text||(kind==='review'?'Review the completed work.':'The lead is waiting for direction.'),
      proposal:kind==='proposal'?proposal:null,evidence,prior,rounds,priorDecision,progress}];
  });
}

export function inboxHistory(streams,{demoMode=false}={}){
  return streams.flatMap(s=>{
    if(s.session||s.nativeProvider||s.terminal)return [];
    const base={id:s.id,title:s.title,revision:s.revision,demo:demoMode};
    const decisions=(s.brief?.decisions??[]).map(d=>({...base,at:d.resolvedAt,outcome:d.decision==='approve'?'Approved':'Kept original direction',text:d.approach}));
    const reviews=(s.timeline??[]).filter(e=>e.from==='you'&&e.text==='Marked done.');
    const evidence=[...(s.evidenceHistory??[]),...(s.evidence?[s.evidence]:[])];
    return [...decisions,...reviews.map(e=>{
      const round=evidence.findLast(r=>r.capturedAt&&r.capturedAt<=e.at);
      return {...base,at:e.at,outcome:'Marked done',text:round?.revision!=null?'Revision '+round.revision:'',changed:round?.revision!=null&&s.revision>round.revision};
    })];
  }).sort((a,b)=>b.at.localeCompare(a.at));
}

// A patch-to-patch comparison, not a comparison of live worktrees. Limit
// quadratic work in the browser and always leave the full snapshots available.
export function compareReviewPatches(before='',after=''){
  if(before===after)return {lines:[],limited:false};
  const left=before?before.split('\n'):[],right=after?after.split('\n'):[];
  if(left.length>650||right.length>650)return {lines:[],limited:true};
  const grid=Array.from({length:left.length+1},()=>new Uint16Array(right.length+1));
  for(let i=left.length-1;i>=0;i--)for(let j=right.length-1;j>=0;j--){
    grid[i][j]=left[i]===right[j]?1+grid[i+1][j+1]:Math.max(grid[i+1][j],grid[i][j+1]);
  }
  const lines=[];
  let i=0,j=0;
  while(i<left.length||j<right.length){
    if(i<left.length&&j<right.length&&left[i]===right[j]){lines.push(['same',left[i]]);i++;j++;}
    else if(i<left.length&&(j===right.length||grid[i+1][j]>=grid[i][j+1]))lines.push(['removed',left[i++]]);
    else lines.push(['added',right[j++]]);
  }
  return {lines,limited:false};
}
export function reviewFeedbackMessage(round,comments){
  if(!Number.isSafeInteger(round)||round<0||!Array.isArray(comments)||!comments.length||comments.length>12)throw Error('Add one to twelve comments before sending.');
  const sections=comments.map(({part,quote,note})=>{
    if(!['Change summary','Patch','Recorded checks','General'].includes(part)||typeof quote!=='string'||quote.length>500||
      typeof note!=='string'||!note.trim()||note.length>900||(!quote.trim()&&part!=='General'))throw Error('A review comment is missing its note or exceeds the length limit.');
    const anchor=quote?quote.replace(/\r\n|\r/g,'\n').split('\n').map(line=>'> '+line).join('\n')+'\n':'';
    return '['+part+']\n'+anchor+note.trim();
  });
  const message='Review feedback on revision '+round+': please address these comments and return the updated work for review.\n\n'+sections.join('\n\n');
  if(message.length>2000)throw Error('This batch exceeds 2,000 characters. Shorten the comments before sending.');
  return message;
}

// A review snapshot is evidence for its recorded execution, not for a later run.
export function currentReview(s){
  return ['review','done'].includes(s.status)&&s.evidence&&s.evidence.revision===s.revision?s.evidence:null;
}
export function currentReportedChecks(s){
  return s.brief?.checkpoints?.findLast(c=>c.revision===s.revision&&c.reportedChecks)?.reportedChecks;
}


export function nativeTerminalControl(stream,phase,launching=false){
  if(phase==='connected')return {status:'Connected',action:null};
  if(launching||phase==='connecting')return {status:'Connecting…',action:null};
  if(phase==='ended'||(!stream.nativeTerminal&&stream.nativeStarted))return {status:'Session ended',action:null};
  if(stream.nativeTerminal)return {status:'',action:'Reconnect terminal'};
  return {status:'',action:'Open native CLI'};
}

// A selection is quoted as text, never turned into a terminal key sequence.
export function quoteSelection(text,limit=1500){
  if(typeof text!=='string'||!text.trim())throw Error('Highlight text to reply to it.');
  if(text.length>limit)throw Error('Select a shorter passage (up to '+limit+' characters).');
  // Allow normal whitespace in a quote, but reject escape/control characters.
  if(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text))throw Error('This selection includes terminal controls.');
  return text.replace(/\r\n|\r/g,'\n').split('\n').map(line=>'> '+line).join('\n')+'\n\n';
}

export function quoteForTerminal(text,bracketedPaste){
  const quoted=quoteSelection(text);
  if(bracketedPaste)return quoted;
  // A plain paste must not write a newline, which could act like pressing Enter.
  if(/[\r\n]/.test(text))throw Error('Select one line while the CLI is not accepting multiline pastes.');
  return quoted.slice(0,-2)+' ';
}
