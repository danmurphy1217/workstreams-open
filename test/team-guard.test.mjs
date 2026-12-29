import test from 'node:test';
import assert from 'node:assert/strict';
import {requireIncludedCodex} from '../codex-session.mjs';
const disabled={name:'configured',runtimeStatus:null,serverInfo:null,authStatus:'unsupported',tools:{},resources:[],resourceTemplates:[]};
function server({rows=[],credits=true}={}) {
  return {ask(method) {
    if(method==='account/read')return {account:{type:'chatgpt'}};
    if(method==='account/rateLimits/read')return {rateLimits:{primary:{usedPercent:1},credits:{hasCredits:credits,unlimited:false}}};
    if(method==='mcpServerStatus/list')return {data:rows};
    throw Error('unexpected RPC');
  }};
}
test('credits require explicit team opt-in and external tools remain unavailable',async()=>{
  await assert.rejects(requireIncludedCodex(server()),/without paid credits/);
  await requireIncludedCodex(server(),{allowCredits:true});
  await assert.rejects(requireIncludedCodex(server({rows:[disabled]}),{allowCredits:true}),/external tools/);
  await requireIncludedCodex(server({rows:[disabled]}),{allowCredits:true,disabledTools:new Set(['configured'])});
  await assert.rejects(requireIncludedCodex(server({rows:[{...disabled,tools:{run:{}}}]}),{allowCredits:true,disabledTools:new Set(['configured'])}),/external tools/);
});

