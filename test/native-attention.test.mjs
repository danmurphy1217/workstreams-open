import {test} from 'node:test';
import {EventEmitter} from 'node:events';

import assert from 'node:assert/strict';
import {nativeTerminals} from '../native-terminal.mjs';
import {attentionItems,inboxEntries} from '../public/workflow.js';

const esc='\x1b';
const request='9;Antigravity CLI needs tool confirmation';
const ready='9;Antigravity CLI is ready for input';
function ptyFixture(){
  const children=[];
  const terminal=nativeTerminals(()=>{
    const child={onData(fn){this.data=fn;},onExit(fn){this.ended=fn;},writes:[],write(text){this.writes.push(text);}};
    children.push(child);
    return child;
  });
  return {terminal,children};
}
test('live tool-confirmation notifications are per terminal without a browser attachment',async()=>{
  const {terminal,children}=ptyFixture();
  const agy=()=>({command:'agy',args:[],cwd:'/',attentionProtocol:'agy-osc9'});
  await terminal.start('a',agy); await terminal.start('b',agy);
  await terminal.start('c',()=>({command:'other',cwd:'/',args:[]}));
  const [a,b,c]=children;
  a.data(request+'\x07'); a.data(esc+']9;Task done\x07'); a.data(esc+']0;'+request+'\x07');
  assert.equal(terminal.attention('a'),null);
  a.data(esc);a.data(']'+request.slice(0,12));a.data(request.slice(12)+'\x07');
  const first=terminal.attention('a');
  assert.equal(first.kind,'tool-confirmation');
  a.data(esc+']'+request+'\x07');assert.equal(terminal.attention('a').id,first.id);
  b.data(esc+']'+request+esc);b.data('\\');
  c.data(esc+']'+request+'\x07');
  assert.equal(terminal.attention('c'),null);
  const stream=id=>({id,title:id,status:'connected',nativeTerminal:true,nativeAttention:terminal.attention(id)});
  let items=inboxEntries(['a','b','c'].map(stream),{demoMode:true});
  assert.deepEqual(items.map(x=>[x.id,x.kind]),[['a','native-permission'],['b','native-permission']]);
  assert.deepEqual(attentionItems(['a','b','c'].map(stream)).map(x=>x.id),['a','b']);
  a.data(esc+']'+ready+'\x07');
  assert.deepEqual(inboxEntries(['a','b','c'].map(stream)).map(x=>x.id),['b']);
  a.data(esc+']'+'x'.repeat(130)+request+'\x07');
  assert.equal(terminal.attention('a'),null);
  a.data(esc+']'+request+'\x07');
  assert.notEqual(terminal.attention('a').id,first.id);
  a.ended({exitCode:0}); b.ended({exitCode:0});
  assert.equal(inboxEntries(['a','b','c'].map(stream)).length,0);
});

test('reply cards follow submitted turns, survive reconnects, and clear independently',async()=>{
  const {terminal,children}=ptyFixture();
  const agy=()=>({command:'agy',args:[],cwd:'/',attentionProtocol:'agy-osc9'});
  await terminal.start('a',agy);await terminal.start('b',agy);
  const [a,b]=children;
  const notify=(child,message)=>child.data(esc+']'+message+'\x07');
  const connect=id=>{
    const socket=new EventEmitter();
    Object.assign(socket,{readyState:1,bufferedAmount:0,send(){},close(){this.readyState=3;this.emit('close');}});
    terminal.attach(id,socket);
    return socket;
  };
  const send=(socket,text)=>socket.emit('message',Buffer.from(JSON.stringify({type:'input',text})),false);
  const list=()=>inboxEntries(['a','b'].map(id=>({
    id,title:id,status:'connected',nativeTerminal:true,nativeAttention:terminal.attention(id)
  })));
  let aSocket=connect('a');
  const bSocket=connect('b');
  notify(a,ready);
  send(aSocket,'pasted text\rnot submitted');
  notify(a,ready);
  assert.deepEqual(list(),[]);
  send(aSocket,'\r');send(bSocket,'\r');
  aSocket.close();
  notify(a,ready);notify(b,ready);
  assert.deepEqual(list().map(({id,kind,reason})=>[id,kind,reason]),[
    ['a','native-reply','Reply ready'],['b','native-reply','Reply ready']
  ]);
  const first=terminal.attention('a');
  notify(a,ready);
  assert.equal(terminal.attention('a').id,first.id);
  aSocket=connect('a');
  send(aSocket,'next step');
  assert.equal(terminal.attention('a').id,first.id);
  send(aSocket,'\r');
  assert.deepEqual(list().map(x=>x.id),['b']);
  assert.deepEqual(a.writes,['pasted text\rnot submitted','\r','next step','\r']);
  notify(a,request);
  assert.equal(list()[0].kind,'native-permission');
  send(aSocket,'\r');
  assert.equal(list()[0].kind,'native-permission');
  notify(a,ready);
  assert.equal(list()[0].kind,'native-reply');
  assert.notEqual(terminal.attention('a').id,first.id);
  b.ended({exitCode:0});
  assert.deepEqual(list().map(x=>x.id),['a']);
});

test('native input prompts and approvals clear on the observed provider transition, not an unrelated redraw',async()=>{
  const {terminal,children}=ptyFixture();
  const agy=()=>({command:'agy',args:[],cwd:'/',attentionProtocol:'agy-osc9'});
  await terminal.start('a',agy);await terminal.start('b',agy);
  const [a,b]=children;
  const notify=(child,message)=>child.data(esc+']'+message+'\x07');
  notify(a,'9;4;0;0');
  assert.equal(terminal.attention('a'),null);
  notify(a,'9;4;4;100');
  const generic=terminal.attention('a');
  assert.equal(generic.kind,'terminal-input');
  notify(a,'9;4;4;100');
  assert.equal(terminal.attention('a').id,generic.id);
  notify(a,request);
  notify(b,'9;4;4;100');
  assert.equal(terminal.attention('a').kind,'tool-confirmation');
  const other=terminal.attention('b');
  notify(a,'9;4;0;0');
  assert.equal(terminal.attention('a'),null);
  assert.equal(terminal.attention('b').id,other.id);
  notify(b,'9;4;0');
  assert.equal(terminal.attention('b'),null);
});
