import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCore } from '../core.mjs';
import { demoRuntime, makeRuntime, safeClaudeEnv } from '../agents.mjs';
import { makeServer } from '../server.mjs';
import { setTimeout as wait } from 'node:timers/promises';

function setup(t,runtime=demoRuntime){
  const folder=mkdtempSync(join(tmpdir(),'workstreams-')),file=join(folder,'state.json');
  t.after(()=>rmSync(folder,{force:true,recursive:true}));
  return {folder,file,core:createCore(runtime,file)};
}
async function until(predicate){
  for(let i=0;i<140;i++){if(predicate())return;await wait(25);}
  assert.fail('Expected state was not reached');
}
test('two simultaneous streams stay separate through decision, redirect, and review',async t=>{
  const {core}=setup(t);
  const a=core.create({title:'Runner',goal:'Harden the runner'});
  const b=core.create({title:'UI',goal:'Create the offline interface'});
  const c=core.create({title:'Third',goal:'Wait while two are active'});
  core.act(a.id,'start',{});core.act(b.id,'start',{});
  assert.equal(a.status,'running');assert.equal(b.status,'running');
  assert.throws(()=>core.act(c.id,'start',{}),/Two workstreams/);
  await until(()=>a.status==='decision'&&b.status==='decision');
  assert.equal(a.workers.length,2);
  core.act(a.id,'models',{lead:'sonnet',executor:'fable'});
  core.act(a.id,'message',{text:'Keep it scoped'});
  await until(()=>a.status==='review');
  assert.equal(b.status,'decision');assert.equal(b.messages.some(x=>x.from==='you'),false);
  assert.equal(a.lead,'sonnet');
  core.act(a.id,'accept',{});
  assert.equal(a.status,'done');
  assert.equal(a.evidence.diff,'');
});
test('interrupting a running stream persists a paused state',async t=>{
  const {core,file}=setup(t);
  const a=core.create({title:'Interrupt me',goal:'Test pause'});
  core.act(a.id,'start',{});
  await until(()=>a.workers.length===1);
  core.act(a.id,'stop',{});
  await until(()=>a.status==='paused');
  assert.equal(a.workers[0].status,'interrupted');
  assert.equal(JSON.parse(readFileSync(file,'utf8'))[0].status,'paused');
});
test('after restart, interrupted live work is not dispatched again',t=>{
  const {core,file}=setup(t);
  const a=core.create({title:'Restore',goal:'Persist state'});
  a.status='running';
  a.workers.push({status:'running'});
  writeFileSync(file,JSON.stringify([a]));
  const restarted=createCore(demoRuntime,file);
  assert.equal(restarted.list()[0].status,'paused');
  assert.equal(restarted.list()[0].workers[0].status,'interrupted');
});
test('invalid lead output never starts an executor; quota stops without retry',async t=>{
  const bad={...demoRuntime, lead:async()=>({action:'delegate',text:'bad',tasks:[]})};
  const {core}=setup(t,bad);
  const a=core.create({title:'Bad',goal:'Reject'});
  core.act(a.id,'start',{});
  await until(()=>a.status==='paused');
  assert.equal(a.workers.length,0);
  let calls=0;
  const quota={...demoRuntime,lead:async()=>{calls++;throw Object.assign(Error('usage limit'),{quota:true});}};
  const b=setup(t,quota).core;
  const s=b.create({title:'Limit',goal:'Pause at quota'});
  b.act(s.id,'start',{});
  await until(()=>s.status==='quota');
  assert.equal(calls,1);
});
test('HTTP serves the app and rejects mutations without exact loopback origin',async t=>{
  const {core}=setup(t);
  const server=makeServer(core,demoRuntime);
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>server.close(r)));
  const base='http://127.0.0.1:'+server.address().port;
  assert.match(await (await fetch(base)).text(),/Lead conversation/);
  const headers={'content-type':'application/json','origin':'https://not-the-app.example'};
  const body=JSON.stringify({title:'Sample',goal:'Test'});
  assert.equal((await fetch(base+'/api/streams',{method:'POST',headers,body})).status,403);
  headers.origin=base;
  assert.equal((await fetch(base+'/api/streams',{method:'POST',headers,body})).status,201);
  assert.equal((await(await fetch(base+'/api/state')).json()).streams.length,1);
});
test('demo is the default, no ambient credential is passed to the live CLI',()=>{
  assert.equal(makeRuntime(),demoRuntime);
  assert.deepEqual(safeClaudeEnv({PATH:'/bin',HOME:'/temp',ANTHROPIC_API_KEY:'test',CLAUDE_CODE_OAUTH_TOKEN:'test',AWS_PROFILE:'paid',ANTHROPIC_BASE_URL:'test'}),{PATH:'/bin',HOME:'/temp'});
  assert.throws(()=>makeRuntime({repo:'/path-not-needed'}),/requires confirming/);
});

test('Claude adapter uses a detached worktree and parses a fake CLI without model spend',async t=>{
  const {execFileSync}=await import('node:child_process');
  const {mkdirSync,chmodSync}=await import('node:fs');
  const folder=mkdtempSync(join(tmpdir(),'workstreams-cli-'));
  t.after(()=>rmSync(folder,{force:true,recursive:true}));
  const repo=join(folder,'repo'), bin=join(folder,'claude');
  mkdirSync(repo);
  const git=(...args)=>execFileSync('git',args,{cwd:repo,stdio:'pipe',encoding:'utf8'}).trim();
  git('init','-q');
  writeFileSync(join(repo,'hello.txt'),'original\n');
  git('add','hello.txt');
  git('-c','user.name=Test','-c','user.email=test@example.test','commit','-qm','initial');
  writeFileSync(bin,`#!/usr/bin/env node
const fs=require('node:fs');
const args=process.argv.slice(2);
const out=x=>console.log(JSON.stringify(x));
if(args[0]==='auth')return out({loggedIn:true,authMethod:'claude.ai'});
const prompt=fs.readFileSync(0,'utf8');
const lead=args[args.indexOf('--tools')+1]==='';
const success={type:'result',subtype:'success',is_error:false};
if(process.env.ANTHROPIC_API_KEY) throw Error('Leaked key');
if(lead){
  if(args[args.indexOf('--tools')+1]!=='')throw Error('Lead has tools');
  const report=prompt.includes('updated file');
  return out({...success,structured_output:report?{action:'finish',text:'Review the patch',tasks:[]}:{action:'delegate',text:'I will assign a change',tasks:['Edit hello.txt']}});
}
if(args[args.indexOf('--model')+1]!=='claude-opus-5-5') throw Error('Wrong executor model');
fs.writeFileSync('hello.txt','updated\\n');
out({type:'assistant',message:{content:[{type:'tool_use',name:'Edit'}]}});
out({...success,result:'updated file',structured_output:{summary:'updated file',learning:'',reportedChecks:'',proposal:null}});
`);
  chmodSync(bin,0o700);
  process.env.WORKSTREAMS_SUBSCRIPTION_CONFIRMED='1';
  process.env.ANTHROPIC_API_KEY='must-not-be-passed';
  let runtime;
  try{runtime=makeRuntime({repo,directory:folder,command:bin});}
  finally{delete process.env.WORKSTREAMS_SUBSCRIPTION_CONFIRMED;delete process.env.ANTHROPIC_API_KEY;}
  const core=createCore(runtime,join(folder,'state.json'));
  const s=core.create({title:'Adapter',goal:'Change the isolated file'});
  core.act(s.id,'start',{});
  await until(()=>s.status==='review');
  assert.equal(readFileSync(join(repo,'hello.txt'),'utf8'),'original\n');
  assert.equal(readFileSync(join(s.cwd,'hello.txt'),'utf8'),'updated\n');
  assert.match(s.evidence.diff,/\+updated/);
  assert.match(s.evidence.check,/passed/);
  assert.equal(git('status','--short'),'');
});

for (const phase of ['lead','inspection','executor']) {
  test('direction received during '+phase+' is included before dispatching more work or review',async t=>{
    let release; const gate=new Promise(r=>{release=r;});
    let waiting=false, inspections=0;
    const seen=[], tasks=[];
    const runtime={...demoRuntime,
      async lead(s){
        seen.push(s.messages.filter(x=>x.from==='you').map(x=>x.text));
        if(seen.length===1&&phase==='lead'){waiting=true;await gate;}
        if(seen.length===1&&phase==='executor')return {action:'delegate',text:'Starting',tasks:['First','Stale second']};
        return {action:'finish',text:'Ready',tasks:[]};
      },
      async inspect(){
        if(++inspections===1&&phase==='inspection'){waiting=true;await gate;}
        return {check:'fixture'};
      },
      async worker(s,w){
        tasks.push(w.task);waiting=true;await gate;
        return {text:'done',denials:[]};
      }
    };
    const {core}=setup(t,runtime),s=core.create({title:'Late',goal:'Check direction'});
    core.act(s.id,'start',{});
    await until(()=>waiting);
    core.act(s.id,'message',{text:'Preserve the original filenames.'});
    assert.match(s.timeline.at(-1).text,/Direction queued/);
    assert.equal(s.status,'running');
    release();
    await until(()=>s.status==='review');
    assert.deepEqual(seen,[[],['Preserve the original filenames.']]);
    assert.deepEqual(tasks,phase==='executor'?['First']:[]);
  });
}
test('lead and direct assignment preserve accepted text and reject oversize before dispatch',async t=>{
  const seen=[],tasks=[];
  const runtime={...demoRuntime,
    async lead(s){seen.push(s.messages);return {action:'finish',text:'Ready',tasks:[]};},
    async worker(s,w){tasks.push(w.task);return {text:'Done',denials:[]};}
  };
  const {core,file}=setup(t,runtime);
  const s=core.create({title:'Length',goal:'Check boundaries'});
  const text='  '+'A'.repeat(1994)+'END ';
  assert.equal(text.length,2000);
  const longText='  '+'L'.repeat(22000)+'END ';
  assert.throws(()=>core.act(s.id,'message',{text:'x'.repeat(100001)}),/100,000 characters/);
  assert.throws(()=>core.act(s.id,'delegate',{text:text+'!'}),/2,000 characters/);
  assert.equal(s.status,'draft');
  core.act(s.id,'message',{text:longText});
  await until(()=>s.status==='review');
  assert.equal(seen[0][0].text,longText);
  assert.equal(createCore(runtime,file).list()[0].timeline[0].text,longText);
  core.act(s.id,'delegate',{text});
  await until(()=>s.status==='review');
  assert.deepEqual(tasks,[text]);
});
