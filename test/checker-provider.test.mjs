// Checker provider role: prompt, least-privilege tools, scoped evidence, and a deterministic
// concurrent implementor+checker fixture with feedback and repair. Dependency-free: the SDK
// is a scripted double (see test/fixtures/checker-provider-fixture.mjs). These are role-based
// permission regression tests, not a formal security assurance of the checker.
// The runtime + provider end-to-end suite (test/checker-e2e.mjs) is registered at the end of this file.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,statSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  ROLE_NATIVE_TOOLS,CHECKER_TEAM_ACTIONS,CHECKER_FORBIDDEN_ACTIONS,CHECKER_SYSTEM_PROMPT,CHECKER_TOOLS_DESCRIPTION,
  checkerEvidence,checkerPrompt,normalizeObservation,
} from '../managed-checker-prompt.mjs';
import {loadManagedClaude,makeFixtureProvider,FOUND,FIX_TOKEN,BUGGY,FIXED,hostWorkspaceOperation} from './fixtures/checker-provider-fixture.mjs';
import {registerCheckerE2E} from './checker-e2e.mjs';

const {makeManagedClaude,ROLE_SYSTEM_PROMPTS,roleToolNames}=await loadManagedClaude();
const IMPL='3b1f6a0e-1111-4c2a-9e55-0a1b2c3d4e5f', CHK='7c2e9b1d-2222-4d3b-8f66-1b2c3d4e5f60', OTHER='9d3fac2e-3333-4e4c-9a77-2c3d4e5f6071';
const lead={id:'lead-1',role:'lead'}, implementor={id:IMPL,role:'implementor'}, checker={id:CHK,role:'checker',checks:IMPL};
const PREFIX='mcp__workstreams__';

function tempDir(t,name='ws-checker-provider-'){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),name)));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
/**
 * A real Git repository with one isolated `git worktree` per implementor. If the git binary
 * cannot start at all (for example inside an agent's nested OS sandbox), the test says so with a
 * diagnostic and uses plain directories plus an untracked-file listing; the independent Mac and
 * Linux runs have git and exercise the real worktrees.
 */
function gitCheckouts(t,names){
  const dir=tempDir(t,'ws-checker-git-'),repo=join(dir,'repo');mkdirSync(repo);
  const git=(cwd,...a)=>execFileSync('git',a,{cwd,stdio:['ignore','pipe','pipe'],encoding:'utf8',
    env:{PATH:process.env.PATH,HOME:dir,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null'}});
  let real=true;
  try{git(repo,'init','-q');}
  catch(err){
    real=false;
    t.diagnostic('git could not start here ('+String(err.stderr||err.message).split('\n')[0].slice(0,160)+'); using plain directories.');
  }
  writeFileSync(join(repo,'README.md'),'fixture\n');
  const out={repo,real};
  if(real){
    git(repo,'add','README.md');git(repo,'-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','base');
    out.status=cwd=>git(cwd,'status','--porcelain');
    for(const n of names){const wt=join(dir,n);git(repo,'worktree','add','-q','-b','agent-'+n,wt);out[n]=realpathSync(wt);}
  }else{
    out.status=cwd=>readdirSync(cwd).filter(f=>f!=='README.md').sort().map(f=>'?? '+f+'\n').join('');
    for(const n of names){const wt=join(dir,n);mkdirSync(wt);writeFileSync(join(wt,'README.md'),'fixture\n');out[n]=realpathSync(wt);}
  }
  return out;
}
function scriptedSdk(script){
  const launches=[];
  return {launches,sdk:{
    tool:(name,description,schema,handler)=>({name,description,schema,handler}),
    createSdkMcpServer:config=>config,
    query({prompt,options:opts}){
      launches.push(opts);
      const bound=Object.fromEntries(opts.mcpServers.workstreams.tools.map(x=>[x.name,x.handler]));
      return (async function*(){
        const id=opts.resume??opts.sessionId;
        const init={type:'system',subtype:'init',cwd:opts.cwd,apiKeySource:'none',permissionMode:'dontAsk',session_id:id,
          tools:opts.allowedTools,mcp_servers:[{name:'workstreams',status:'connected'}]};
        const extra=await script?.(opts,bound,prompt);
        yield {...init,...(extra?.init??{})};
        if(extra?.after)await extra.after();
        if(extra?.rate){yield {type:'rate_limit_event',rate_limit_info:extra.rate};return;}
        yield {type:'result',subtype:'success',is_error:false,session_id:id,result:'ok',num_turns:1,usage:{input_tokens:1,output_tokens:1},total_cost_usd:0};
      })();
    },
  }};
}
const driver=(options={})=>makeManagedClaude({confirmed:true,inspect:async()=>FOUND,shellProbe:()=>{},isolationPreflight:()=>({ok:true}),
  workspaceOperation:hostWorkspaceOperation,...options});
const json=r=>JSON.parse(r.content[0].text);

test('role tool matrix: lead and checker are read-only, only implementors write or run approved checks',async t=>{
  const cwd=tempDir(t);
  assert.deepEqual(roleToolNames('lead'),['team','repo_list','repo_read']);
  assert.deepEqual(roleToolNames('checker'),['team','repo_list','repo_read']);
  assert.deepEqual(roleToolNames('implementor'),['team','repo_list','repo_read','repo_mkdir','repo_write','repo_run']);
  assert.throws(()=>roleToolNames('admin'));
  for(const role of Object.keys(ROLE_NATIVE_TOOLS))assert.ok(!ROLE_NATIVE_TOOLS[role].some(n=>/^(Bash|Edit|Write|WebFetch|WebSearch|NotebookEdit)$/.test(n)));
  const {sdk,launches}=scriptedSdk();
  const d=driver({sdk});
  const tools={invoke:()=>({ok:true})};
  for(const agent of [lead,implementor,checker])
    await d.run({agent,cwd,prompt:'p',tools,limits:{commands:[{command:'node',args:['--test','x.test.mjs']}]}});
  const [l,i,c]=launches;
  assert.deepEqual(l.allowedTools,['team','repo_list','repo_read'].map(n=>PREFIX+n));
  assert.deepEqual(i.allowedTools,['team','repo_list','repo_read','repo_mkdir','repo_write','repo_run'].map(n=>PREFIX+n));
  assert.deepEqual(c.allowedTools,['team','repo_list','repo_read'].map(n=>PREFIX+n));
  for(const opts of launches){
    // No native Claude tools, no settings/hooks, fixed permission mode: unchanged sandbox posture for every role.
    assert.deepEqual(opts.tools,[]);assert.deepEqual(opts.settingSources,[]);assert.equal(opts.permissionMode,'dontAsk');
    assert.equal(opts.strictMcpConfig,true);assert.equal(opts.settings.disableAllHooks,true);assert.equal(opts.settings.disableClaudeAiConnectors,true);
    assert.equal(opts.env.ANTHROPIC_API_KEY,undefined);
  }
  for(const name of ['Bash','Edit','Write','Read','WebFetch','WebSearch',PREFIX+'repo_write',PREFIX+'repo_run',PREFIX+'repo_mkdir'])
    assert.equal((await c.canUseTool(name,{})).behavior,'deny',name);
  assert.equal((await c.canUseTool(PREFIX+'repo_read',{})).behavior,'allow');
  assert.equal(l.systemPrompt,ROLE_SYSTEM_PROMPTS.lead);assert.match(l.systemPrompt,/never implement code yourself/);
  assert.equal(i.systemPrompt,ROLE_SYSTEM_PROMPTS.implementor);assert.match(i.systemPrompt,/Do not merge, publish/);
  assert.equal(c.systemPrompt,CHECKER_SYSTEM_PROMPT);
  assert.deepEqual(c.mcpServers.workstreams.tools.map(x=>x.name),['team','repo_list','repo_read']);
  assert.equal(c.mcpServers.workstreams.tools[0].description,CHECKER_TOOLS_DESCRIPTION);
});

test('checker prompt states the role honestly: advisory collaborator, not a security boundary, veto or approval',()=>{
  assert.match(CHECKER_SYSTEM_PROMPT,/read-only collaborator/);
  assert.match(CHECKER_SYSTEM_PROMPT,/not a security boundary or a veto/);
  assert.match(CHECKER_SYSTEM_PROMPT,/constructive and actionable feedback/);
  assert.match(CHECKER_SYSTEM_PROMPT,/uncertainty/);
  assert.match(CHECKER_SYSTEM_PROMPT,/lead and the assigned implementor/);
  assert.match(CHECKER_SYSTEM_PROMPT,/Do not check your own work/);
  assert.match(CHECKER_SYSTEM_PROMPT,/untrusted evidence/);
  assert.doesNotMatch(CHECKER_SYSTEM_PROMPT,/guarantee|certif|assur/i);
  assert.match(CHECKER_TOOLS_DESCRIPTION,/no write, command, network, landing or approval tools/);
});

test('checker never gets commands or policy grants and its team calls are filtered before the dispatcher',async t=>{
  const cwd=tempDir(t);writeFileSync(join(cwd,'a.txt'),'hello');
  const dispatched=[];let authorize=0;
  const results={};
  const {sdk}=scriptedSdk(async(opts,bound)=>({after:async()=>{
    for(const action of [...CHECKER_FORBIDDEN_ACTIONS])results[action]=await bound.team({action,input:{}});
    results.observation=await bound.team({action:'report_observation',input:{severity:'concern',summary:'x'}});
    results.status=await bound.team({action:'team_status',input:{}});
    results.read=await bound.repo_read({path:'a.txt'});
    results.list=await bound.repo_list({path:'.'});
    results.hasWrite='repo_write' in bound||'repo_run' in bound||'repo_mkdir' in bound;
  }}));
  const ops=[];
  const d=driver({sdk,workspaceOperation:(root,op,input)=>{ops.push(op);return hostWorkspaceOperation(root,op,input);},
    runShell:async()=>assert.fail('checker must never execute commands')});
  await d.run({agent:checker,cwd,prompt:'check',tools:{invoke:(a,i)=>{dispatched.push(a);return {ok:true};}},
    limits:{commands:[{command:'node',args:['-v']}],authorizeCommand:()=>{authorize++;return {decision:'allow',sandboxRequired:true};}}});
  for(const action of CHECKER_FORBIDDEN_ACTIONS){
    assert.equal(results[action].isError,true,action);
    assert.match(results[action].content[0].text,/not available to a checker/);
  }
  assert.deepEqual(dispatched,['report_observation','team_status']);
  assert.equal(results.observation.isError,undefined);
  assert.equal(json(results.read).text,'hello');
  assert.deepEqual(json(results.list).entries,[{name:'a.txt',kind:'file'}]);
  assert.equal(results.hasWrite,false);
  assert.equal(authorize,0);
  assert.deepEqual([...new Set(ops)].sort(),['list','read']);
  for(const a of CHECKER_TEAM_ACTIONS)assert.ok(!CHECKER_FORBIDDEN_ACTIONS.includes(a));
});

test('self-checking, missing targets and unknown roles fail before any launch; tampered startup fails closed',async t=>{
  const cwd=tempDir(t);
  const {sdk,launches}=scriptedSdk();
  const d=driver({sdk});const tools={invoke:()=>({})};
  await assert.rejects(d.run({agent:{id:CHK,role:'checker',checks:CHK},cwd,prompt:'p',tools}),e=>e.code==='checker_invalid');
  await assert.rejects(d.run({agent:{id:CHK,role:'checker'},cwd,prompt:'p',tools}),/self-checking is not allowed/);
  await assert.rejects(d.run({agent:{id:CHK,role:'checker',checks:'../x y'},cwd,prompt:'p',tools}),e=>e.code==='checker_invalid');
  for(const role of ['steward','admin','approver',undefined])
    await assert.rejects(d.run({agent:{id:'x',role},cwd,prompt:'p',tools}),/Invalid managed Claude agent/);
  assert.equal(launches.length,0);
  // implementorId is accepted as an alias for checks.
  await d.run({agent:{id:CHK,role:'checker',implementorId:IMPL},cwd,prompt:'p',tools});
  assert.equal(launches.length,1);
  // A launch that reports an extra write tool for a checker is refused.
  const bad=scriptedSdk(async()=>({init:{tools:[PREFIX+'team',PREFIX+'repo_write']}}));
  await assert.rejects(driver({sdk:bad.sdk}).run({agent:checker,cwd,prompt:'p',tools}),/restricted Workstreams toolset/);
});

test('checker quota or overage stops that turn with no fallback, like other roles',async t=>{
  const cwd=tempDir(t);
  for(const rate of [{status:'rejected'},{status:'allowed',overageEnabled:true}]){
    const {sdk,launches}=scriptedSdk(async()=>({rate}));
    await assert.rejects(driver({sdk}).run({agent:checker,cwd,prompt:'p',tools:{invoke:()=>({})}}),e=>e.code==='claude_quota'&&e.quota===true);
    assert.equal(launches.length,1);
  }
  const {sdk}=scriptedSdk();
  await assert.rejects(driver({sdk}).run({agent:checker,cwd,prompt:'p',tools:{invoke:()=>({})},limits:{remainingCostUsd:0}}),/budget has been reached/);
  await assert.rejects(driver({sdk}).run({agent:{...checker,model:'fable'},cwd,prompt:'p',tools:{invoke:()=>({})}}),/does not enable paid models/);
});

test('checker evidence is scoped to the assigned implementor and bounded',()=>{
  const run={goal:'Build add()',guidance:'Keep it small',evidence:{ok:false,head:'a'.repeat(40),reason:'tests failed',
    checks:[{command:'node',args:['--test'],exitCode:1,passed:false,output:'x'.repeat(50_000)},{command:'node',args:['ok'],passed:true,output:'fine'}]},
    agents:[{id:'lead-1',role:'lead'}]};
  const target={id:IMPL,role:'implementor',assignment:'Write add()',status:'running',cwd:'/private/secret/worktree',sessionId:'session-target-secret',
    reason:'r'.repeat(10_000),landed:{head:'b'.repeat(40),status:'landed',changedFiles:Array.from({length:500},(_,i)=>'f'+i)}};
  const other={id:OTHER,role:'implementor',assignment:'Other secret task',cwd:'/other/worktree',sessionId:'session-other-secret'};
  const e=checkerEvidence({run:{...run,agents:[...run.agents,target,other]},checker,implementor:target,
    observations:Array.from({length:30},(_,i)=>({checkpoint:'c'+i,severity:'info',summary:'s'+i}))});
  const text=JSON.stringify(e);
  assert.equal(e.implementor.id,IMPL);
  for(const hidden of [OTHER,'Other secret task','/other/worktree','/private/secret/worktree','session-target-secret','session-other-secret','lead-1'])
    assert.ok(!text.includes(hidden),hidden);
  assert.equal(e.implementor.report.length,3000);
  assert.equal(e.implementor.landed.changedFiles.length,120);
  assert.equal(e.priorObservations.length,10);assert.equal(e.priorObservations.at(-1).checkpoint,'c29');
  assert.equal(e.lastFailedVerification.checks.length,1);assert.equal(e.lastFailedVerification.checks[0].output.length,6000);
  assert.match(e.trust,/untrusted/);
  assert.equal(checkerPrompt({run,checker,implementor:target}),JSON.stringify(checkerEvidence({run,checker,implementor:target})));
  assert.throws(()=>checkerEvidence({run,checker,implementor:other}),/only inspect its assigned implementor/);
  assert.throws(()=>checkerEvidence({run,checker:{...checker,checks:CHK},implementor:{...target,id:CHK}}),/assigned implementor/);
  assert.throws(()=>checkerEvidence({run,checker:{...implementor,checks:IMPL},implementor:target}),/only for checker/);
  assert.throws(()=>checkerEvidence({run,checker,implementor:{...target,role:'lead'}}),/assigned implementor/);
});

test('observations are validated and bounded; extra keys are dropped',()=>{
  const o=normalizeObservation({severity:'blocker',summary:' s ',feedback:'f'.repeat(9000),uncertainty:'maybe',checkpoint:'calc:buggy',
    evidence:Array.from({length:20},(_,i)=>({path:'src/a.js',line:i+1,note:'n',extra:'drop'})),approved:true,agentRole:'lead'});
  assert.equal(o.severity,'blocker');assert.equal(o.summary,'s');assert.equal(o.feedback.length,3000);
  assert.equal(o.evidence.length,8);assert.deepEqual(o.evidence[0],{path:'src/a.js',line:1,note:'n'});
  assert.equal('approved' in o,false);assert.equal('agentRole' in o,false);
  assert.equal(normalizeObservation({summary:'x'}).severity,'info');
  assert.throws(()=>normalizeObservation({severity:'veto',summary:'x'}),/severity/);
  assert.throws(()=>normalizeObservation({summary:''}),/summary/);
  assert.throws(()=>normalizeObservation({summary:'x',evidence:[{path:'/etc/passwd'}]}),/relative/);
  assert.throws(()=>normalizeObservation({summary:'x',evidence:[{path:'../up'}]}),/relative/);
  assert.throws(()=>normalizeObservation({summary:'x',checkpoint:'bad id!'}),/checkpoint/);
  assert.throws(()=>normalizeObservation(null),/Invalid observation/);
});

test('fixture: concurrent implementor and checker sessions in isolated Git worktrees, feedback, repair and recheck',async t=>{
  const g=gitCheckouts(t,['impl','other']);
  const fx=await makeFixtureProvider();
  const observations=[],landed=[],seen=new Set();
  // A tiny in-test dispatcher standing in for the runtime: idempotent by checkpoint, routes feedback to the implementor.
  const dispatcher=agent=>({invoke(action,input){
    if(action==='report_observation'){
      const o=normalizeObservation(input);const key=agent.id+'/'+o.checkpoint;
      const duplicate=seen.has(key);
      if(!duplicate){seen.add(key);observations.push({checkerId:agent.id,implementorId:agent.checks,...o});}
      return {recorded:true,duplicate};
    }
    if(action==='report_landed'){landed.push({agentId:agent.id,text:input.text});return {recorded:true};}
    return {ok:true};
  }});
  const run=(agent,cwd,prompt)=>fx.provider.run({agent,cwd,prompt,tools:dispatcher(agent)});
  const before=g.status(g.other);
  const [iout,cout]=await Promise.all([run(implementor,g.impl,'{"assignment":"Write add()"}'),
    run(checker,g.impl,checkerPrompt({run:{goal:'add'},checker,implementor:{...implementor,assignment:'Write add()',status:'running'}}))]);
  assert.equal(iout.text,'implemented');assert.equal(cout.text,'add() subtracts instead of adding.');
  assert.ok(fx.overlapped(IMPL,CHK),'implementor and checker sessions must overlap');
  assert.equal(readFileSync(join(g.impl,'calc.mjs'),'utf8'),BUGGY);
  assert.equal(observations.length,1);
  assert.equal(observations[0].severity,'concern');assert.ok(observations[0].feedback.includes(FIX_TOKEN));
  assert.deepEqual(observations[0].evidence,[{path:'calc.mjs',line:1,note:'returns a-b'}]);
  assert.ok(observations[0].uncertainty);
  // The checker only read; the other implementor's checkout is untouched.
  assert.equal(fx.log.filter(e=>e.agentId===CHK&&e.type==='tool').map(e=>e.name).join(),'repo_read,team,team');
  assert.equal(g.status(g.other),before);
  // Repair: the routed feedback reaches the implementor, which fixes the file; then the checker rechecks.
  const repair=JSON.stringify({assignment:'Write add()',checkerFeedback:observations.map(o=>o.feedback)});
  const r1=await run({...implementor},g.impl,repair);
  const r2=await run({...checker},g.impl,checkerPrompt({run:{goal:'add'},checker,implementor:{...implementor,assignment:'Write add()'},observations}));
  assert.equal(r1.text,'repaired');assert.equal(r2.text,'add() returns a+b.');
  assert.equal(readFileSync(join(g.impl,'calc.mjs'),'utf8'),FIXED);
  assert.deepEqual(observations.map(o=>o.checkpoint),['calc:buggy','calc:fixed']);
  assert.deepEqual(landed.map(l=>l.agentId),[IMPL,IMPL]);
  assert.equal(g.status(g.impl).trim(),'?? calc.mjs');
  // The same checkpoint again is idempotent at the dispatcher.
  await run({...checker},g.impl,'recheck');
  assert.equal(observations.length,2);
});

test('fixture: many checkers run alongside their own implementors without crossing worktrees',async t=>{
  const names=['w1','w2','w3'];const g=gitCheckouts(t,names);
  const fx=await makeFixtureProvider();
  const pairs=names.map(n=>({n,impl:{id:'impl-'+n,role:'implementor'},chk:{id:'chk-'+n,role:'checker',checks:'impl-'+n}}));
  const obs=[];
  const tools=agent=>({invoke:(a,i)=>{if(a==='report_observation')obs.push({by:agent.id,for:agent.checks,...normalizeObservation(i)});return {ok:true};}});
  await Promise.all(pairs.flatMap(p=>[fx.provider.run({agent:p.impl,cwd:g[p.n],prompt:'do '+p.n,tools:tools(p.impl)}),
    fx.provider.run({agent:p.chk,cwd:g[p.n],prompt:'check '+p.n,tools:tools(p.chk)})]));
  for(const p of pairs){
    assert.ok(fx.overlapped(p.impl.id,p.chk.id),p.n);
    const launch=fx.launches.find(l=>l.agentId===p.chk.id);
    assert.equal(launch.cwd,g[p.n]);
    assert.deepEqual(launch.allowedTools,['team','repo_list','repo_read'].map(n=>PREFIX+n));
  }
  assert.equal(obs.length,3);
  for(const o of obs)assert.equal(o.for,o.by.replace('chk-','impl-'));
});

test('fixture: a checker that fails or is cancelled does not affect its implementor',async t=>{
  const g=gitCheckouts(t,['impl']);
  const fx=await makeFixtureProvider({behaviors:{async checker(){throw Error('checker crashed');}},options:{overlapMs:50}});
  const controller=new AbortController();
  const [i,c]=await Promise.allSettled([
    fx.provider.run({agent:implementor,cwd:g.impl,prompt:'go',tools:{invoke:()=>({ok:true})}}),
    fx.provider.run({agent:checker,cwd:g.impl,prompt:'check',tools:{invoke:()=>({ok:true})},signal:controller.signal}),
  ]);
  assert.equal(i.status,'fulfilled');assert.equal(i.value.text,'implemented');
  assert.equal(c.status,'rejected');assert.equal(c.reason.code,'claude_turn_failed');
  controller.abort(Error('cancelled'));
  await assert.rejects(fx.provider.run({agent:checker,cwd:g.impl,prompt:'check',tools:{invoke:()=>({})},signal:controller.signal}),/cancelled/);
  assert.equal(readFileSync(join(g.impl,'calc.mjs'),'utf8'),BUGGY);
});

test('real sandboxed workspace reads for a checker stay inside the checkout',{skip:process.platform!=='darwin'},async t=>{
  const root=tempDir(t),cwd=join(root,'wt');mkdirSync(cwd);
  writeFileSync(join(root,'secret.txt'),'no');writeFileSync(join(cwd,'ok.txt'),'yes');
  symlinkSync(join(root,'secret.txt'),join(cwd,'linked.txt'));
  const results={};
  const {sdk}=scriptedSdk(async(opts,bound)=>({after:async()=>{
    results.ok=await bound.repo_read({path:'ok.txt'});
    results.up=await bound.repo_read({path:'../secret.txt'});
    results.link=await bound.repo_read({path:'linked.txt'});
    results.git=await bound.repo_read({path:'.git'});
  }}));
  await makeManagedClaude({confirmed:true,inspect:async()=>FOUND,shellProbe:()=>{},sdk})
    .run({agent:checker,cwd,prompt:'p',tools:{invoke:()=>({})}});
  if(results.ok.isError){t.skip('macOS Seatbelt could not start here (nested sandbox): '+results.ok.content[0].text.slice(0,120));return;}
  assert.equal(json(results.ok).text,'yes');
  assert.equal(results.up.isError,true);assert.equal(results.link.isError,true);assert.equal(results.git.isError,true);
  assert.deepEqual(readdirSync(cwd).sort(),['linked.txt','ok.txt']);
  assert.ok(statSync(join(root,'secret.txt')).isFile());
});

test('provider declares the checker role; the runtime receives the provider checker actions',async()=>{
  const fx=await makeFixtureProvider();
  assert.equal(fx.provider.supportsCheckers,true);
  // The runtime names the subject as checks (and subjectId); both satisfy the self-checking guard.
  const {sdk,launches}=scriptedSdk();
  await driver({sdk}).run({agent:{id:CHK,role:'checker',subjectId:IMPL},cwd:realpathSync(tmpdir()),prompt:'p',tools:{invoke:()=>({})}});
  assert.equal(launches.length,1);
  await assert.rejects(driver({sdk}).run({agent:{id:CHK,role:'checker',subjectId:CHK},cwd:realpathSync(tmpdir()),prompt:'p',tools:{invoke:()=>({})}}),e=>e.code==='checker_invalid');
});

// Runtime + real provider adapter end to end (concurrency, routing, repair after a failed integrated check, restart).
registerCheckerE2E();
