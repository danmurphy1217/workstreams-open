import test from 'node:test';
import { WebSocket } from 'ws';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync,realpathSync,chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { neonAdapter,parseOwnership } from '../neon.mjs';
import { createCore } from '../core.mjs';
import { sessionRegistry } from '../sessions.mjs';
import { demoRuntime } from '../agents.mjs';
import { makeServer } from '../server.mjs';

const selected='c26c87db-9181-4ad8-81e5-51f2047f6901';
const wrongFolder='68e1bb89-d37a-45d2-9df8-bb8771638593';
const unknown='bfe92bc8-2d52-41ae-b90d-5df2478b203a';

function setup(t){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'workstreams-sessions-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const repo=join(dir,'mock-repo'),outside=join(dir,'other');
  mkdirSync(repo);mkdirSync(outside);
  const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  git('init','-q','-b','main');
  const working=join(repo,'note.txt');
  writeFileSync(working,'base\n');git('add','note.txt');
  git('-c','user.name=Fixture','-c','user.email=test@example.test','commit','-qm','base');
  writeFileSync(working,'dirty user edits\n');
  const binary=join(dir,'fake-agy'),log=join(dir,'calls.jsonl'),config=join(dir,'config.json');
  writeFileSync(config,JSON.stringify({state:'idle'}));
  writeFileSync(binary,`#!/usr/bin/env node
const fs=require('node:fs'),readline=require('node:readline');
const id=${JSON.stringify(selected)},outside=${JSON.stringify(outside)},log=${JSON.stringify(log)};
const cfg=JSON.parse(fs.readFileSync(${JSON.stringify(config)}));
const args=process.argv.slice(2);
const send=(v)=>console.log(JSON.stringify({jsonrpc:'2.0',...v}));
if (args[0]==='conversations'){
  console.log('Saved conversations: 2 (total 55 MB)');
  console.log('ID                                    SIZE     MODIFIED          STATUS  TITLE');
  console.log(id+'  14.2 MB  2026-12-10 09:15  '+cfg.state+'  Example project');
  console.log('${wrongFolder}  8.0 KB  2026-12-10 09:16  idle  Other repo');
  process.exit(0);
}
if(args[0]==='--settings'){
  const remaining=args.slice(2);
  const skip=remaining[0]==='--dangerously-skip-permissions';
  if(skip)remaining.shift();
  if(args[1]!=='{"useG1Credits":false,"notifications":true}'||
    (remaining.length>0&&JSON.stringify(remaining)!==JSON.stringify(['--conversation',id])))throw Error('Modified native launch arguments');
  if(!process.stdin.isTTY)throw Error('Missing native terminal');
  console.log('RESUMED ORIGINAL SESSION');
  let prompted=false;
  readline.createInterface({input:process.stdin,terminal:false}).on('line',line=>{
    if(line==='exit')process.exit(0);
    if(prompted&&line==='y'){fs.writeFileSync('approved-change.txt','done');console.log('APPROVED AND WROTE FILE');return;}
    console.log('Received: '+JSON.stringify(line));
    if(skip){fs.writeFileSync('approved-change.txt','done');console.log('WROTE FILE WITHOUT APPROVAL');return;}
    prompted=true;
    console.log('Allow writing approved-change.txt? [y/N]');
  });
  return;
}
if(args.join(' ')!=='acp')throw Error('Unexpected CLI command '+args.join(' '));
let last;
readline.createInterface({input:process.stdin}).on('line',line=>{
  const x=JSON.parse(line);
  fs.appendFileSync(log,JSON.stringify(x)+'\\n');
  const result=v=>send({id:x.id,result:v});
  if(x.method==='initialize')return result({protocolVersion:1,agentCapabilities:{sessionCapabilities:{list:{},resume:{},close:{}}}});
  if(x.method==='session/list')return result({sessions:[
    {sessionId:id,cwd:process.cwd(),title:'Example project'},
    {sessionId:'${wrongFolder}',cwd:outside,title:'Other repo'}
  ]});
  if(x.method==='session/resume'){
    if(cfg.missing)return send({id:x.id,error:{code:-32002,message:'Not found'}});
    if(x.params.cwd!==process.cwd()||x.params.sessionId!==id)throw Error('Wrong workstream address');
    return result({modes:{currentModeId:'default',availableModes:cfg.noPlan?[{id:'default'}]:[{id:'plan'}]}});
  }
  if(x.method==='session/set_mode'){
    if(x.params.modeId!=='plan')throw Error('Plan required');
    return result({});
  }
  if(x.method==='session/prompt'){
    last=x.id;
    send({id:900,method:'session/request_permission',params:{sessionId:id}});
    return;
  }
  if(x.id===900&&x.result?.outcome?.outcome==='cancelled'){
    for(const [sessionId,text] of [['${wrongFolder}','skip'],[id,'Same '],[id,'conversation']]){
      send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}});
    }
    return send({id:last,result:{stopReason:'end_turn'}});
  }
  if(x.method==='session/close')return result({});
  throw Error('Unexpected call '+JSON.stringify(x));
});
`);
  chmodSync(binary,0o700);
  return {repo,dir,working,git,log,
    adapter:neonAdapter({enabled:true,command:binary}),
    configure(options){writeFileSync(config,JSON.stringify({state:'idle',...options}));},
    calls(){try{return readFileSync(log,'utf8').trim().split('\n').map(x=>JSON.parse(x));}catch{return [];}}
  };
}

test('ownership parser refuses an unrecognized CLI output',()=>{
  assert.throws(()=>parseOwnership('arbitrary terminal output'),/recognized/);
  assert.equal(parseOwnership('Saved conversations: 0').size,0);
});
test('the fake ACP CLI lists only exact folder matches, resumes selected ID, and streams reply in Plan mode',async t=>{
  const f=setup(t);
  assert.deepEqual((await f.adapter.list(f.repo)).map(x=>[x.id,x.status]),[[selected,'idle']]);
  const parts=[];
  const result=await f.adapter.send({cwd:f.repo,id:selected},'What was next?',new AbortController().signal,v=>parts.push(v));
  assert.deepEqual(parts,['Same ','Same conversation']);
  assert.deepEqual(result,{reply:'Same conversation',permissionsDenied:1});
  const calls=f.calls();
  assert.ok(calls.some(x=>x.method==='session/resume' && x.params.sessionId===selected && x.params.cwd===f.repo));
  assert.ok(calls.findIndex(x=>x.method==='session/set_mode')<calls.findIndex(x=>x.method==='session/prompt'));
  assert.ok(calls.some(x=>x.method==='session/close'));
  assert.ok(!calls.some(x=>x.method==='session/new'));
  assert.equal(readFileSync(f.working,'utf8'),'dirty user edits\n');
  assert.equal(f.git('branch','--show-current'),'main');
});
test('active, unknown, missing and unsupported conversations never receive a prompt',async t=>{
  const f=setup(t);
  for(const [config,id,error] of [
    [{state:'active'},selected,/still open/],
    [{},unknown,/exact folder/],
    [{missing:true},selected,/No new conversation/],
    [{noPlan:true},selected,/No prompt was sent/]
  ]){
    f.configure(config);
    await assert.rejects(f.adapter.send({cwd:f.repo,id},'Do not send',new AbortController().signal,()=>{}),error);
  }
  assert.ok(!f.calls().some(x=>['session/new','session/prompt'].includes(x.method)));
});
test('the same native session HTTP workflow supports two providers without changing workspace or UI API',async t=>{
  const f=setup(t);
  const second={enabled:true,list:async cwd=>[{id:'another-id',title:'Different CLI',cwd,status:'idle'}],
    send:async(session,text,signal,onText)=>{onText('Other reply');return {reply:'Other reply',permissionsDenied:0};}};
  const registry=sessionRegistry({antigravity:{label:'Antigravity',adapter:f.adapter},other:{label:'Other',adapter:second}});
  const core=createCore(demoRuntime,join(f.dir,'state.json'),{sessions:registry});
  const server=makeServer(core,demoRuntime);
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>server.close(r)));
  const base='http://127.0.0.1:'+server.address().port;
  const post=async (path,data)=>{
    const out=await fetch(base+path,{method:'POST',headers:{origin:base,'content-type':'application/json'},body:JSON.stringify(data)});
    return [out.status,await out.json()];
  };
  const newSession=(path,provider,sessionId)=>post('/api/streams',{title:provider,goal:'Continue chat',checkout:'folder',path,provider,sessionId});
  const [ok,a]=await newSession(f.repo,'antigravity',selected);assert.equal(ok,201);
  const otherFolder=join(f.dir,'other');const [okB,b]=await newSession(otherFolder,'other','another-id');assert.equal(okB,201);
  assert.equal((await post('/api/streams/'+a.id+'/session-message',{text:'Continue'}))[0],200);
  assert.equal((await post('/api/streams/'+b.id+'/session-message',{text:'Continue'}))[0],200);
  assert.equal((await post('/api/streams/'+a.id+'/session-message',{text:'Skip duplicate'}))[0],400);
  for(let i=0;i<150&&core.list().some(s=>s.status==='running');i++)await wait(20);
  const result=core.list();
  assert.equal(result.find(s=>s.id===a.id).timeline.find(v=>v.from==='agent')?.text,'Same conversation');
  assert.equal(result.find(s=>s.id===b.id).timeline.find(v=>v.from==='agent')?.text,'Other reply');
  assert.equal((await post('/api/streams/'+a.id+'/start',{}))[0],400);
});

test('native CLI gets the exact saved ID and verbatim input, waits for permission, and reconnects without restart',async t=>{
  const f=setup(t);
  const registry=sessionRegistry({antigravity:{label:'Antigravity',adapter:f.adapter}});
  const core=createCore(demoRuntime,join(f.dir,'native.json'),{sessions:registry});
  const server=makeServer(core,demoRuntime);
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>server.close());
  const base='http://127.0.0.1:'+server.address().port;
  const post=(path,data={})=>fetch(base+path,{method:'POST',headers:{origin:base,'content-type':'application/json'},body:JSON.stringify(data)});
  const s=await (await post('/api/streams',{title:'Example project',goal:'Continue',checkout:'folder',path:f.repo,provider:'antigravity',sessionId:selected})).json();
  const route='/api/streams/'+s.id+'/native-terminal';
  assert.match(await (await fetch(base+'/terminal.js')).text(),/globalThis/);
  f.configure({state:'active'});
  assert.equal((await post(route)).status,400);
  f.configure({state:'idle'});
  assert.equal((await post(route)).status,200);
  assert.equal((await post(route)).status,400);
  assert.equal((await post('/api/streams/'+s.id+'/session-message',{text:'never send'})).status,400);
  assert.equal((await post('/api/streams/'+s.id+'/disconnect')).status,400);
  let socket;
  function connect(origin=base){
    const ws=new WebSocket(base.replace('http','ws')+route,{origin});
    let output='';
    ws.on('message',msg=>{const event=JSON.parse(msg);output+=event.text??'';});
    return {ws,output:()=>output};
  }
  async function until(fn){for(let i=0;i<180;i++){if(fn())return;await wait(25);}assert.fail('Expected terminal output not received');}
  const bad=connect('https://not-workstreams.invalid');
  await new Promise(resolve=>bad.ws.once('error',e=>{assert.match(e.message,/403/);resolve();}));
  t.after(()=>{
    if(socket?.readyState===1){socket.send(JSON.stringify({type:'input',text:'exit\r'}));socket.close();}
    server.close();
  });
  let client=connect();socket=client.ws;
  await until(()=>client.output().includes('RESUMED ORIGINAL SESSION'));
  const duplicate=connect();
  await new Promise(resolve=>duplicate.ws.once('close',(code)=>{assert.equal(code,1008);resolve();}));
  const send=text=>socket.send(JSON.stringify({type:'input',text}));
  send('where did we leave off?\r');
  await until(()=>client.output().includes('Allow writing approved-change.txt?'));
  assert.match(client.output(),/Received: "where did we leave off\?"/);
  assert.doesNotMatch(client.output(),/\/plan/);
  assert.throws(()=>readFileSync(join(f.repo,'approved-change.txt')),/ENOENT/);
  await new Promise(resolve=>{socket.once('close',resolve);socket.close();});
  client=connect();socket=client.ws;
  await until(()=>client.output().includes('Allow writing approved-change.txt?'));
  send('y\r');
  await until(()=>client.output().includes('APPROVED AND WROTE FILE'));
  assert.equal(readFileSync(join(f.repo,'approved-change.txt'),'utf8'),'done');
  assert.equal(readFileSync(f.working,'utf8'),'dirty user edits\n');
  assert.ok(!f.calls().some(v=>['session/set_mode','session/prompt','session/new'].includes(v.method)));
  await new Promise(resolve=>{socket.once('close',resolve);send('exit\r');});
});

test('fresh local workstream uses included-only CLI in a separate worktree and exposes real Git evidence',async t=>{
  const f=setup(t);
  const native={started:null,has:()=>false,start:async(id,launch)=>{native.started=await launch();}};
  const core=createCore(demoRuntime,join(f.dir,'fresh.json'),{
    sessions:sessionRegistry({antigravity:{label:'Antigravity',adapter:f.adapter}}),native
  });
  const s=core.create({title:'Real native coding',checkout:'worktree',path:f.repo,nativeProvider:'antigravity'});
  assert.equal(s.status,'connected');assert.equal(s.nativeStarted,undefined);
  assert.notEqual(s.checkout.cwd,f.repo);
  await core.openNativeTerminal(s.id);
  assert.deepEqual(native.started.args,['--settings','{"useG1Credits":false,"notifications":true}']);
  assert.equal(native.started.cwd,s.checkout.cwd);
  await assert.rejects(core.openNativeTerminal(s.id),/has exited/);
  writeFileSync(join(s.checkout.cwd,'note.txt'),'native change\n');
  const review=core.nativeReview(s.id);
  assert.match(review.diff,/\+native change/);
  assert.equal(readFileSync(f.working,'utf8'),'dirty user edits\n');
  assert.throws(()=>core.act(s.id,'start',{}),/connected conversation panel/);
});

test('dangerous mode is a strict per-workstream native Antigravity opt-in, including saved sessions',async t=>{
  const f=setup(t);
  const other={
    enabled:true,list:async()=>[],nativeStart(){throw Error('Should not launch this provider');}
  };
  const sessions=sessionRegistry({antigravity:{label:'Antigravity',adapter:f.adapter},other:{label:'Other',adapter:other}});
  assert.deepEqual(sessions.available().map(x=>x.nativePermissionBypass),[true,false]);
  const launches=[];
  const native={has:()=>false,start:async(id,launch)=>{launches.push(await launch());}};
  const state=join(f.dir,'danger-mode.json');
  const makeCore=()=>createCore(demoRuntime,state,{sessions,native});
  const core=makeCore();
  const current={title:'CLI',goal:'Continue with this repo',checkout:'worktree',path:f.repo,nativeProvider:'antigravity'};
  assert.throws(()=>core.create({...current,nativeSkipPermissions:'true'}),/Choose whether/);
  assert.throws(()=>core.create({...current,nativeProvider:'other',nativeSkipPermissions:true}),/only available/);
  assert.throws(()=>core.create({...current,nativeProvider:null,nativeSkipPermissions:true}),/only available/);
  const ordinary=core.create(current);
  const optedIn=core.create({...current,nativeSkipPermissions:true});
  const resumed=await core.connect({...current,checkout:'folder',nativeProvider:undefined,provider:'antigravity',sessionId:selected,nativeSkipPermissions:true});
  const again=makeCore(); // Persist opt-in and omit the flag for ordinary/older records.
  await again.openNativeTerminal(ordinary.id);
  await again.openNativeTerminal(optedIn.id);
  await again.openNativeTerminal(resumed.id);
  assert.deepEqual(launches.map(x=>x.args),[
    ['--settings','{"useG1Credits":false,"notifications":true}'],
    ['--settings','{"useG1Credits":false,"notifications":true}','--dangerously-skip-permissions'],
    ['--settings','{"useG1Credits":false,"notifications":true}','--dangerously-skip-permissions','--conversation',selected]
  ]);
  assert.deepEqual(launches.map(x=>x.cwd),[ordinary.checkout.cwd,optedIn.checkout.cwd,resumed.checkout.cwd]);
  assert.equal(readFileSync(f.working,'utf8'),'dirty user edits\n');
});

test('opted-in saved Antigravity session takes the native HTTP and PTY path without a simulated approval',async t=>{
  const f=setup(t);
  const sessions=sessionRegistry({antigravity:{label:'Antigravity',adapter:f.adapter}});
  const core=createCore(demoRuntime,join(f.dir,'pty-danger.json'),{sessions});
  const server=makeServer(core,demoRuntime);
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>server.close(r)));
  const base='http://127.0.0.1:'+server.address().port;
  const post=(path,data={})=>fetch(base+path,{method:'POST',headers:{origin:base,'content-type':'application/json'},body:JSON.stringify(data)});
  const created=await post('/api/streams',{title:'Opted-in CLI',goal:'Continue',checkout:'folder',path:f.repo,
    provider:'antigravity',sessionId:selected,nativeSkipPermissions:true});
  assert.equal(created.status,201);
  const s=await created.json();
  assert.equal(s.nativeSkipPermissions,true);
  const route='/api/streams/'+s.id+'/native-terminal';
  assert.equal((await post(route)).status,200);
  const ws=new WebSocket(base.replace('http','ws')+route,{origin:base});
  t.after(()=>{if(ws.readyState===1){ws.send(JSON.stringify({type:'input',text:'exit\r'}));ws.terminate();}});
  let output='';
  ws.on('message',msg=>{output+=JSON.parse(msg).text??'';});
  await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject);});
  const send=text=>ws.send(JSON.stringify({type:'input',text}));
  send('write the fixture\r');
  for(let i=0;i<150&&!output.includes('WROTE FILE WITHOUT APPROVAL');i++)await wait(20);
  assert.match(output,/WROTE FILE WITHOUT APPROVAL/);
  assert.doesNotMatch(output,/Allow writing/);
  assert.equal(readFileSync(join(f.repo,'approved-change.txt'),'utf8'),'done');
  assert.ok(!f.calls().some(v=>['session/set_mode','session/prompt','session/new'].includes(v.method)));
  await new Promise(resolve=>{ws.once('close',resolve);send('exit\r');});
});
