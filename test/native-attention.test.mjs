import {test} from 'node:test';
import assert from 'node:assert/strict';
import {nativeTerminals} from '../native-terminal.mjs';
import {attentionItems,inboxEntries} from '../public/workflow.js';

const esc='\x1b';
const request='9;Antigravity CLI needs tool confirmation';
const ready='9;Antigravity CLI is ready for input';
function ptyFixture(){
  const children=[];
  const terminal=nativeTerminals(()=>{
    const child={onData(fn){this.data=fn;},onExit(fn){this.ended=fn;},write(){assert.fail('No terminal input should be sent');}};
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
