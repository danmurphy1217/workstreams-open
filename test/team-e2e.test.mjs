import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,chmodSync,realpathSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {makeServer} from '../server.mjs';
import {createCore} from '../core.mjs';
import {demoRuntime} from '../agents.mjs';
import {makeCodexTeam} from '../team-codex.mjs';
import {buildCreation,inboxEntries} from '../public/workflow.js';

test('a team from the app API delegates, handles blockers, takes human direction and reopens the exact executor',async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'ws-team-e2e-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const repo=join(dir,'repo');mkdirSync(repo);
  const git=(...a)=>execFileSync('git',a,{cwd:repo,stdio:'ignore'});
  git('init','-q');writeFileSync(join(repo,'hello.txt'),'old\n');
  git('add','hello.txt');git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','fixture');
  const fake=join(dir,'codex');const invocations=join(dir,'rpc.jsonl');
  writeFileSync(fake,`#!/usr/bin/env node
const {createInterface}=require('node:readline');
if(process.argv[2]==='mcp'){console.log('[]');process.exit(0);}
const {randomUUID}=require('node:crypto');
const {appendFileSync,writeFileSync,readFileSync}=require('node:fs');
const {join}=require('node:path');
let meta;
const emit=x=>console.log(JSON.stringify(x));
const answer=(id,result)=>emit({id,result});
createInterface({input:process.stdin}).on('line',line=>{
  const {method,id,params}=JSON.parse(line);
  if(id==null)return;
  const cwd=process.cwd();
  if(method==='initialize')return answer(id,{});
  if(method==='account/read')return answer(id,{account:{type:'chatgpt'}});
  if(method==='account/rateLimits/read')return answer(id,{ordinaryUsageAllowed:true,rateLimits:{primary:{usedPercent:1},credits:{hasCredits:false,unlimited:false}}});
  if(method==='mcpServerStatus/list')return answer(id,{data:[]});
  if(method==='model/list')return answer(id,{data:[{model:'fixture-codex',isDefault:true}]});
  if(method==='thread/read')return answer(id,{thread:{id:params.threadId,cwd,modelProvider:'openai',status:{type:'idle'}}});
  if(method==='thread/start'){
    meta={id:randomUUID(),cwd,modelProvider:'openai',ephemeral:params.ephemeral};
    return answer(id,{thread:meta,approvalPolicy:params.approvalPolicy,sandbox:{type:params.ephemeral?'readOnly':'workspaceWrite',networkAccess:false}});
  }
  if(method==='turn/start'){
    appendFileSync(${JSON.stringify(invocations)},JSON.stringify({cwd,ephemeral:meta.ephemeral,policy:params.sandboxPolicy,approval:params.approvalPolicy})+'\\n');
    const p=JSON.parse(params.input[0].text);
    const turnId=randomUUID(),threadId=meta.id;
    answer(id,{turn:{id:turnId}});
    if(!meta.ephemeral&&p.task==='Find a missing fixture'){
      return emit({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'failed'}}});
    }
    let out;
    if(meta.ephemeral){
      const acted=p.messages.some(m=>m.text==='Use blue.');
      const failed=p.reports.some(w=>w.status==='failed');
      const wrote=p.reports.some(w=>w.status==='completed');
      out=acted&&wrote?{action:'finish',text:'Ready',tasks:[]}:
        acted?{action:'delegate',text:'I will assign two tasks.',tasks:['Write the file','Verify the file']}:
        failed?{action:'ask',text:'The fixture is missing. What color?',tasks:[]}:
        {action:'delegate',text:'I will check the fixture.',tasks:['Find a missing fixture','Do not run this task']};
      out.checkpoint={approach:'Narrow change',built:'',learning:failed?'Fixture was unavailable':'',reportedChecks:'',next:''};
      out.proposal=null;
    }else{
      if(p.task==='Write the file')writeFileSync(join(cwd,'hello.txt'),'blue\\n');
      if(p.task==='Verify the file'&&readFileSync(join(cwd,'hello.txt'),'utf8')!=='blue\\n')process.exit(5);
      if(!['Write the file','Verify the file'].includes(p.task))process.exit(6);
      out={outcome:'completed',summary:p.task,learning:'',reportedChecks:p.task==='Verify the file'?'readback matched':'',proposal:null};
    }
    emit({method:'item/completed',params:{threadId,turnId,item:{id:'message',type:'agentMessage',text:JSON.stringify(out)}}});
    emit({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed'}}});
    return;
  }
  process.exit(8);
});
`);
  chmodSync(fake,0o700);
  const runtime={...demoRuntime,team:makeCodexTeam({command:fake})};
  const file=join(dir,'state.json'),opens=new Map();
  const native={has:id=>opens.has(id),start:async(id,launch)=>opens.set(id,await launch())};
  const core=createCore(runtime,file,{native});
  const server=makeServer(core,runtime);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const root='http://127.0.0.1:'+server.address().port;
  async function call(path,data){
    const response=await fetch(root+path,data===undefined?{}:{method:'POST',headers:{origin:root,'content-type':'application/json'},body:JSON.stringify(data)});
    return {status:response.status,body:await response.json()};
  }
  const state=async()=>(await call('/api/state')).body;
  const wait=async status=>{
    for(let n=0;n<150;n++){
      const p=await state(),s=p.streams.find(x=>x.team);
      if(s?.status===status)return s;
      if(s?.status==='paused')throw Error(JSON.stringify(s.timeline.at(-1)));
      await new Promise(r=>setTimeout(r,30));
    }
    assert.fail('Did not reach '+status);
  };
  assert.equal((await state()).teamEnabled,true);
  const preview={input:repo,value:(await call('/api/inspect-folder',{path:repo})).body};
  const data=buildCreation({fields:{title:'Tiny team',goal:'Change greeting',checkout:'worktree',path:repo,transport:'team'},preview});
  let page,created;
  if(process.env.WORKSTREAMS_BROWSER_MODULE){
    const {chromium}=await import(process.env.WORKSTREAMS_BROWSER_MODULE);
    const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,args:['--no-sandbox']});
    t.after(()=>browser.close());
    page=await browser.newPage();
    await page.goto(root);
    await page.locator('#new').click();
    assert.equal(await page.locator('#transport').inputValue(),'');
    assert.equal(await page.locator('#transport').isVisible(),false);
    assert.equal(await page.locator('#workspace-path').isVisible(),false);
    assert.equal(await page.locator('#create-submit').isVisible(),false);
    const team=page.getByRole('button',{name:'Start a team',exact:true});
    const resume=page.getByRole('button',{name:'Resume a session',exact:true});
    assert.deepEqual(await page.locator('#start-choices button').allTextContents(),['Start a team','Resume a session']);
    assert.equal(await team.getAttribute('aria-pressed'),'false');
    assert.equal(await resume.getAttribute('aria-pressed'),'false');
    assert.equal((await state()).streams.length,0);
    await resume.click();
    assert.equal(await page.locator('#transport').inputValue(),'saved');
    assert.equal(await page.locator('#saved-picker').isVisible(),true);
    assert.equal(await page.locator('#workstream-goal').isVisible(),false);
    await team.click();
    assert.equal(await page.locator('#transport').inputValue(),'team');
    assert.equal(await page.locator('#saved-picker').isVisible(),false);
    assert.equal(await page.locator('#workstream-goal').isVisible(),true);
    assert.equal(await page.locator('#create-submit').textContent(),'Start workstream');
    await page.locator('#workspace-path').fill(repo);
    await page.locator('#workspace-path').press('Tab');
    await page.waitForFunction(()=>document.querySelector('#workspace-info').textContent&&!document.querySelector('#workspace-info').textContent.includes('Checking'));
    await page.locator('#create-optional summary').click();
    await page.locator('#workstream-name').fill(data.title);
    await page.locator('#workstream-goal').fill(data.goal);
    await page.locator('#create-submit').click();
    await page.locator('#view').waitFor({state:'visible'});
    assert.equal(await page.locator('#brief-heading').textContent(),'Lead conversation');
    created=(await state()).streams.find(s=>s.team);
  }else{
    const result=await call('/api/streams',data);
    assert.equal(result.status,201);created=result.body;
    assert.equal((await call('/api/streams/'+created.id+'/start',{})).status,200);
  }
  const base='/api/streams/'+created.id;
  assert.equal((await call(base+'/delegate',{text:'Skip the lead'})).status,400);
  const decision=await wait('decision');
  assert.deepEqual(decision.workers.map(w=>w.status),['failed']);
  const [card]=inboxEntries((await state()).streams,{demoMode:true});
  assert.equal(card.kind,'question');assert.doesNotMatch(card.reason,/Demo/);assert.match(card.ask,/What color/);
  if(page){
    await page.locator('#open-inbox').click();
    await page.locator('#inbox-list textarea').fill('Use blue.');
    await page.locator('#inbox-list').getByRole('button',{name:'Send reply'}).click();
  }else assert.equal((await call(base+'/message',{text:'Use blue.'})).status,200);
  const done=await wait('review');
  assert.deepEqual(done.workers.map(w=>w.status),['failed','completed','completed']);
  assert.equal(done.messages.find(m=>m.from==='you').text,'Use blue.');
  assert.match(done.evidence.diff,/\+blue/);
  assert.equal(readFileSync(join(repo,'hello.txt'),'utf8'),'old\n');
  const log=readFileSync(invocations,'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(log.filter(e=>!e.ephemeral).length,3);
  for(const i of log){
    assert.equal(i.approval,'never');assert.equal(i.policy.networkAccess,false);
    assert.equal(i.policy.type,i.ephemeral?'readOnly':'workspaceWrite');
    if(!i.ephemeral)assert.deepEqual(i.policy.writableRoots,[done.checkout.cwd]);
  }
  const worker=done.workers.at(-1);
  if(page){
    await page.locator('#inbox-list').getByRole('button',{name:'Open workstream'}).click();
    await page.locator('#crew summary').first().click();
    await page.locator('#workers details').last().locator('summary').click();
    const result=page.waitForResponse(r=>r.url().includes('/executors/'+worker.id+'/native-terminal'));
    await page.locator('#workers details').last().getByRole('button',{name:'Open native executor session'}).click();
    assert.equal((await result).status(),200);
  }else{
    const open=await call(base+'/executors/'+worker.id+'/native-terminal',{});
    assert.deepEqual(open,{status:200,body:{id:worker.id}});
  }
  assert.equal(opens.get(worker.id).args.at(-1),worker.nativeSession);
  assert.equal(opens.get(worker.id).cwd,done.checkout.cwd);
  assert.equal(createCore(runtime,file).list()[0].workers.at(-1).nativeSession,worker.nativeSession);
});
