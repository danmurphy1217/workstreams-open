import { quoteForTerminal } from './workflow.js';
let current;
const byId=id=>document.getElementById(id);
const menu=()=>byId('quote-menu');
let menuAction;
export function closeQuoteMenu(restore=false){
  const previous=menuAction;
  menuAction=null;
  menu().hidden=true;
  if(restore)previous?.restore();
}
export function showQuoteMenu(e,{text,reply,restore,onError,replyLabel='Reply to selection'}){
  if(!text.trim())return;
  e.preventDefault();
  e.stopPropagation();
  menuAction={text,reply,restore,onError};
  const popup=menu();
  byId('quote-menu-reply').textContent=replyLabel;
  popup.hidden=false;
  const anchor=e.target.getBoundingClientRect();
  const x=e.clientX||anchor.left, y=e.clientY||anchor.top;
  popup.style.left=Math.max(8,Math.min(x,window.innerWidth-popup.offsetWidth-8))+'px';
  popup.style.top=Math.max(8,Math.min(y,window.innerHeight-popup.offsetHeight-8))+'px';
  byId('quote-menu-reply').focus({preventScroll:true});
}
document.addEventListener('pointerdown',e=>{if(menuAction&&!menu().contains(e.target))closeQuoteMenu();},true);
document.addEventListener('scroll',()=>{if(menuAction)closeQuoteMenu();},true);
menu().onkeydown=e=>{
  if(e.key==='Escape'){e.preventDefault();closeQuoteMenu(true);}
  else if(e.key==='Tab')closeQuoteMenu();
  else if(['ArrowDown','ArrowUp'].includes(e.key)){
    e.preventDefault();
    byId(document.activeElement.id==='quote-menu-reply'?'quote-menu-copy':'quote-menu-reply').focus();
  }
};
byId('quote-menu-reply').onclick=()=>{
  const action=menuAction;
  if(!action)return;
  closeQuoteMenu();
  try{action.reply(action.text);}catch(e){action.onError(e.message);}
};
byId('quote-menu-copy').onclick=async()=>{
  const action=menuAction;
  if(!action)return;
  closeQuoteMenu(true);
  try{await navigator.clipboard.writeText(action.text);}
  catch{action.onError('Could not copy. Use Command+C on the selection.');}
};
export const nativeTerminalPhase=id=>current?.id===id?current.phase:null;
function setPhase(phase){
  current.phase=phase;
  if(phase!=='connected')closeQuoteMenu();
  document.dispatchEvent(new Event('native-terminal-state'));
}
byId('native-view').addEventListener('contextmenu',e=>{
  const target=current;
  if(target?.phase!=='connected'||!target.term.hasSelection())return;
  const message=byId('native-quote-error');
  showQuoteMenu(e,{
    text:target.term.getSelection(),
    restore:()=>{if(current===target)target.term.focus();},
    onError:text=>message.textContent=text,
    reply:selected=>{
      if(current!==target||target.phase!=='connected')return;
      target.term.paste(quoteForTerminal(selected,target.term.modes.bracketedPasteMode));
      target.term.clearSelection();
      target.term.focus();
      message.textContent='';
    }
  });
},true);
const note=()=>document.getElementById(current?.executor?'executor-note':'native-note');
export function closeTerminal(){
  const old=current;
  current=null;
  if(!old)return;
  old.observer.disconnect();
  old.socket.close();
  old.term.dispose();
  old.target.replaceChildren();
  old.target.hidden=true;
  closeQuoteMenu();
  byId('native-quote-error').textContent='';
}
export function showTerminal(id,{executor=false}={}){
  if(current?.id===id&&current.socket.readyState<2){current.term.focus();return;}
  closeTerminal();
  const target=byId(executor?'executor-view':'native-view');
  target.hidden=false;
  const term=new window.Terminal({fontFamily:'Menlo, monospace',fontSize:13,macOptionIsMeta:true,rightClickSelectsWord:false,scrollback:3000,cursorBlink:true,theme:{background:'#141d2b',foreground:'#e3eaf3',cursor:'#b5d3ff',selectionBackground:'#405372'}});
  term.open(target);
  const socket=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/api/streams/'+id+'/native-terminal');
  const send=msg=>{if(socket.readyState===WebSocket.OPEN)socket.send(JSON.stringify(msg));};
  const resize=()=>{
    // The Inbox hides the terminal but does not own or resize the CLI.
    if(!target.clientWidth||!target.clientHeight)return;
    const canvas=document.createElement('canvas'), ctx=canvas.getContext('2d');
    ctx.font='13px Menlo, monospace';
    const cols=Math.min(350,Math.max(20,Math.floor((target.clientWidth-20)/ctx.measureText('M').width)));
    const rows=Math.max(8,Math.min(100,Math.floor(target.clientHeight/16)-1));
    if(term.cols!==cols||term.rows!==rows)term.resize(cols,rows);
    send({type:'resize',cols,rows});
  };
  const observer=new ResizeObserver(resize);
  observer.observe(target);
  current={id,term,socket,observer,target,executor};
  setPhase('connecting');
  term.onData(text=>{
    // Forward terminal input unchanged, including newlines and CLI key sequences.
    const chars=Array.from(text);
    for(let i=0;i<chars.length;i+=4000)send({type:'input',text:chars.slice(i,i+4000).join('')});
  });
  let exit=false;
  socket.onopen=()=>{if(current?.socket!==socket)return;setPhase('connected');note().textContent=executor?'Native Codex executor session · read-only checkout.':'Native CLI · use its normal permission prompts. In Antigravity, Option+S opens the subagent board.';resize();term.focus();};
  socket.onmessage=e=>{
    if(current?.socket!==socket)return;
    const m=JSON.parse(e.data);
    if(m.type==='replay'){
      term.options.disableStdin=true;
      term.write(m.text,()=>{if(current?.socket===socket)term.options.disableStdin=false;});
    }
    if(m.type==='output')term.write(m.text);
    if(m.type==='exit'){exit=true;setPhase('ended');note().textContent='CLI exited (status '+m.code+'). Your saved conversation remains.';}
  };
  socket.onclose=e=>{
    if(current?.socket!==socket||exit)return;
    setPhase('disconnected');
    note().textContent=e.reason||'Terminal disconnected. Reopen it to reconnect; Workstreams won’t start a new process automatically.';
  };
}
