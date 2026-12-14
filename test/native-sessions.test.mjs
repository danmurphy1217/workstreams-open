import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {claudeAdapter} from '../claude-session.mjs';
import {codexAdapter} from '../codex-session.mjs';
import {createCore} from '../core.mjs';
import {demoRuntime} from '../agents.mjs';
import {sessionRegistry} from '../sessions.mjs';

const id='c26c87db-9181-4ad8-81e5-51f2047f6901';
const other='68e1bb89-d37a-45d2-9df8-bb8771638593';
function fixture(t){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'workstreams-native-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const cwd=join(home,'project'), outside=join(home,'other'), command=join(home,'test-cli'), log=join(home,'calls');
  mkdirSync(cwd);mkdirSync(outside);
  return {home,cwd,outside,command,log,
    bin(src){writeFileSync(command,'#!/usr/bin/env node\n'+src,{mode:0o700});},
    calls(){try{return readFileSync(log,'utf8').trim().split('\n').map(JSON.parse);}catch{return [];}}
  };
}
test('Claude resume lists only the exact checkout and invokes native CLI with no tools or fallback',async t=>{
  const f=fixture(t);
  const good={sessionId:id,cwd:f.cwd,summary:'Previously discussed'};
  let current=good;
  let listOptions;
  const adapter=claudeAdapter({enabled:true,command:f.command,listSessions:async input=>{
    listOptions=input;return [good,{sessionId:other,cwd:f.outside},{sessionId:other,cwd:f.cwd,archived:true}];
  },getSessionInfo:async()=>current});
  f.bin(`
const fs=require('node:fs');
const args=process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(f.log)},JSON.stringify(args)+'\\n');
if(args[0]==='auth'){console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',subscriptionType:'max'}));process.exit(0);}
if(args.includes('--continue')||args[args.indexOf('--resume')+1]!==${JSON.stringify(id)}||args[args.indexOf('--tools')+1]!=='')process.exit(5);
const text=fs.readFileSync(0,'utf8');if(text!=='What was the plan?')process.exit(6);
console.log(JSON.stringify({type:'assistant',session_id:${JSON.stringify(id)},message:{content:[{type:'text',text:'Same plan'}]}}));
console.log(JSON.stringify({type:'result',subtype:'success',session_id:${JSON.stringify(id)},result:'Same plan'}));
`);
  assert.deepEqual((await adapter.list(f.cwd)).map(x=>x.id),[id]);
  assert.equal(listOptions.includeWorktrees,false);
  const seen=[];
  assert.equal((await adapter.send(goodWithId(),'What was the plan?',undefined,p=>seen.push(p))).reply,'Same plan');
  assert.deepEqual(seen,['Same plan']);
  current={...good,cwd:f.outside};
  await assert.rejects(adapter.send(goodWithId(),'No',undefined,()=>{}),/exact checkout/);
  assert.equal(f.calls().filter(args=>args[0]==='-p').length,1);
  function goodWithId(){return {id,cwd:f.cwd};}
});

function codexFixture(t,problem){
  const f=fixture(t);
  f.bin(`
const fs=require('node:fs'), lines=require('node:readline');
const id=${JSON.stringify(id)}, other=${JSON.stringify(other)}, problem=${JSON.stringify(problem)};
const answer=v=>console.log(JSON.stringify(v));
const row={id,cwd:process.cwd(),name:'Saved Codex work',status:{type:'notLoaded'},ephemeral:false,modelProvider:'openai'};
lines.createInterface({input:process.stdin}).on('line',l=>{
  const x=JSON.parse(l);
  fs.appendFileSync(${JSON.stringify(f.log)},JSON.stringify(x)+'\\n');
  const result=v=>answer({id:x.id,result:v});
  const note=(method,params)=>answer({method,params});
  switch(x.method){
    case 'initialize':return result({});
    case 'initialized':return;
    case 'thread/list':return result({data:[row,{...row,id:other,cwd:${JSON.stringify(f.outside)}}]});
    case 'account/read':return result({account:{type:problem==='api'?'apiKey':'chatgpt'}});
    case 'account/rateLimits/read':return result({rateLimits:{primary:{usedPercent:10},credits:{hasCredits:problem==='credits',unlimited:false}}});
    case 'mcpServerStatus/list':return result({data:problem==='externals'?[{name:'external'}]:[]});
    case 'thread/read':return result({thread:{...row,status:{type:problem==='busy'?'active':'notLoaded'}}});
    case 'thread/goal/get':return result({goal:problem==='goal'?{status:'active'}:null});
    case 'thread/resume':return result({thread:{...row,id:problem==='wrong-id'?other:id,status:{type:'idle'}}});
    case 'turn/start':
      if(x.params.sandboxPolicy?.type!=='readOnly'||x.params.approvalPolicy!=='never'||x.params.threadId!==id)process.exit(11);
      note('item/agentMessage/delta',{threadId:id,turnId:'t',itemId:'i',delta:'Old '});
      result({turn:{id:'t'}});
      note('item/agentMessage/delta',{threadId:other,turnId:'t',itemId:'x',delta:'Foreign reply'});
      if(problem==='approval')return answer({id:900,method:'item/commandExecution/requestApproval',params:{}});
      note('item/agentMessage/delta',{threadId:id,turnId:'t',itemId:'i',delta:'context'});
      return note('turn/completed',{threadId:id,turn:{id:'t',status:'completed'}});
    default:process.exit(4);
  }
});
`);
  return {...f,adapter:codexAdapter({enabled:true,command:f.command,timeout:1000})};
}

test('Codex resumes the exact saved thread and filters streamed messages by thread and turn',async t=>{
  const f=codexFixture(t);
  assert.deepEqual((await f.adapter.list(f.cwd)).map(x=>x.id),[id]);
  const seen=[];
  const answer=await f.adapter.send({id,cwd:f.cwd},'Old plan?',undefined,x=>seen.push(x));
  assert.equal(answer.reply,'Old context');
  assert.deepEqual(seen,['Old ','Old context']);
  const calls=f.calls();
  assert.equal(calls.filter(x=>x.method==='turn/start').length,1);
  assert.ok(!calls.some(x=>x.method==='thread/start'));
});
for(const [problem,error] of [
  ['api',/native ChatGPT/],['credits',/paid credits/],['externals',/external tools/],
  ['busy',/no longer available/],['goal',/Pause the existing/],['wrong-id',/selected idle session/],
  ['approval',/outside this read-only connection/]
]){
  test('Codex stops instead of falling back: '+problem,async t=>{
    const f=codexFixture(t,problem);
    await assert.rejects(f.adapter.send({id,cwd:f.cwd},'Old plan?',undefined,()=>{}),error);
    const calls=f.calls();
    assert.equal(calls.filter(x=>x.method==='turn/start').length,problem==='approval'?1:0);
    assert.ok(!calls.some(x=>x.id===900||x.method==='thread/start'));
  });
}
test('server requires a release acknowledgment even when an adapter cannot see other processes',async t=>{
  const f=codexFixture(t);
  const core=createCore(demoRuntime,join(f.home,'state.json'),{sessions:sessionRegistry({codex:{label:'Codex',adapter:f.adapter}})});
  const data={title:'Existing task',goal:'Continue',provider:'codex',sessionId:id,checkout:'folder',path:f.cwd};
  await assert.rejects(core.connect(data),/confirm it is released/);
  assert.equal(f.calls().length,0);
  const s=await core.connect({...data,released:true});
  assert.equal(s.session.id,id);
  assert.equal(s.checkout.cwd,f.cwd);
});
