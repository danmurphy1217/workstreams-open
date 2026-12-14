import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeTerminalControl } from '../public/workflow.js';

test('reconnect is an action only when a running terminal is not attached',()=>{
  assert.deepEqual(nativeTerminalControl({nativeTerminal:true},'connected'),{status:'Connected',action:null});
  assert.deepEqual(nativeTerminalControl({nativeTerminal:true},'connecting'),{status:'Connecting…',action:null});
  assert.deepEqual(nativeTerminalControl({nativeTerminal:true},'disconnected'),{status:'',action:'Reconnect terminal'});
  assert.deepEqual(nativeTerminalControl({nativeTerminal:true},'ended'),{status:'Session ended',action:null});
  assert.deepEqual(nativeTerminalControl({nativeStarted:true},null),{status:'Session ended',action:null});
  assert.deepEqual(nativeTerminalControl({},null),{status:'',action:'Open native CLI'});
});
