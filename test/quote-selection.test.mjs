import test from 'node:test';
import assert from 'node:assert/strict';
import { quoteSelection, quoteForTerminal } from '../public/workflow.js';

test('reply quoting preserves lines and never strips or passes terminal controls',()=>{
  assert.equal(quoteSelection('selected text\n second line'),'> selected text\n>  second line\n\n');
  assert.equal(quoteSelection('  a\r\nb  '),'>   a\n> b  \n\n');
  assert.throws(()=>quoteSelection(' '),/Highlight text/);
  assert.throws(()=>quoteSelection('long',3),/shorter passage/);
  assert.throws(()=>quoteSelection('bad\x1b[201~'),/terminal controls/);
});

test('one click stages the quote, leaving Enter to the user',()=>{
  assert.equal(quoteForTerminal('line one\nline two',true),'> line one\n> line two\n\n');
  assert.equal(quoteForTerminal('exact quote',false),'> exact quote ');
  assert.throws(()=>quoteForTerminal('one\ntwo',false),/Select one line/);
  assert.throws(()=>quoteForTerminal('tabs are not keys\x1b',true),/terminal controls/);
});
