import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { createHash } from 'node:crypto';
import { makeManagedClaude, runManagedShell, verifyManagedShell, ROLE_SYSTEM_PROMPTS } from '../managed-claude.mjs';

const ID='460342ec-db86-4560-94f3-598b478b98f2';
const auth={loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty',subscriptionType:'max'};
const found={binary:'/bin/false',version:'2.1.170 (Claude Code)',auth};
const provider=(options={})=>makeManagedClaude({confirmed:true,inspect:async()=>found,shellProbe:()=>{},...options});
const fixture=t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'workstreams-managed-provider-test-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const cwd=join(root,'worktree');mkdirSync(cwd);
  return {root,cwd};
};
const answer=(session=ID,override={})=>({type:'result',subtype:'success',is_error:false,session_id:session,result:'worked',
  usage:{input_tokens:10,output_tokens:2,cache_read_input_tokens:4},num_turns:1,duration_ms:12,total_cost_usd:.002,...override});
const init=(opts,override={})=>({type:'system',subtype:'init',cwd:opts.cwd,apiKeySource:'none',permissionMode:'dontAsk',
  session_id:opts.resume??opts.sessionId,tools:opts.allowedTools,mcp_servers:[{name:'workstreams',status:'connected'}],...override});
function mockSdk(generator){
  return {
    tool:(name,description,schema,handler)=>({name,description,schema,handler}),
    createSdkMcpServer:config=>config,
    query:({prompt,options:opts})=>generator(prompt,opts,Object.fromEntries(opts.mcpServers.workstreams.tools.map(x=>[x.name,x.handler]))),
  };
}
const toolValue=result=>JSON.parse(result.content[0].text);
const lead={id:'lead-1',role:'lead'};
const worker={id:'worker-1',role:'implementor'};

test('preflight strips ambient credentials and requires explicit included-only confirmation and native subscription auth',async()=>{
  let checks=0;
  const inspect=(command,env)=>{
    checks++;
    assert.deepEqual(env,{HOME:'/fixture',PATH:'/bin'});
    return {...found,auth:{...auth,loggedIn:false}};
  };
  const driver=makeManagedClaude({confirmed:false,inspect,env:{HOME:'/fixture',PATH:'/bin',ANTHROPIC_API_KEY:'ignored',CLAUDE_CODE_OAUTH_TOKEN:'ignored',ANTHROPIC_BASE_URL:'ignored'}});
  await assert.rejects(driver.preflight(),err=>err.code==='claude_preflight'&&
    /not signed in/.test(err.message)&&/paid usage credits off/.test(err.message));
  assert.equal(checks,1);
  await assert.rejects(provider({inspect:()=>({...found,version:'2.1.120 (Claude Code)'})}).preflight(),/2\.1\.170 or newer/);
  await assert.rejects(provider({inspect:()=>({...found,auth:{...auth,apiProvider:'bedrock'}})}).preflight(),/first-party/);
  await assert.rejects(provider({shellProbe:()=>{throw Error('sandbox blocked');}}).preflight(),/sandbox blocked/);
});

test('real SDK launch options restrict the lead, forward exact coordination input, and resume the same session',async t=>{
  const {cwd}=fixture(t);
  const calls=[], sessions=[], use=[];
  const sdk=mockSdk(async function* (prompt,opts,bound){
    assert.equal(prompt,'Test goal');
    assert.equal(opts.pathToClaudeCodeExecutable,'/bin/false');
    assert.equal(opts.resume,ID);
    assert.deepEqual(opts.settingSources,[]);
    assert.deepEqual(opts.tools,[]);
    assert.equal(opts.env.ANTHROPIC_API_KEY,undefined);
    assert.equal(opts.strictMcpConfig,true);
    assert.equal(opts.permissionMode,'dontAsk');
    assert.equal(opts.maxTurns,4);
    assert.equal(opts.maxBudgetUsd,.50);
    assert.equal(opts.settings.disableAllHooks,true);
    assert.equal(opts.settings.disableClaudeAiConnectors,true);
    assert.deepEqual(Object.keys(bound),['team','repo_list','repo_read']);
    assert.equal((await opts.canUseTool('Bash',{})).behavior,'deny');
    yield init(opts);
    assert.deepEqual(toolValue(await bound.team({action:'workspace_write',input:{collection:'tasks',key:'A'}})),{ok:true});
    yield answer(ID,{total_cost_usd:.006});
  });
  const driver=provider({sdk,env:{HOME:'/fixture',PATH:'/bin',ANTHROPIC_API_KEY:'ignored'}});
  const out=await driver.run({
    agent:{...lead,sessionId:ID,usage:{sessionEstimatedCostUsd:.002}},cwd,prompt:'Test goal',
    tools:{invoke(action,input){calls.push({action,input});return {ok:true};}},
    limits:{maxTurns:4,remainingCostUsd:.50},
    onSession:id=>sessions.push(id),onUsage:u=>use.push(u),
  });
  assert.deepEqual(calls,[{action:'workspace_write',input:{collection:'tasks',key:'A'}}]);
  assert.deepEqual(sessions,[ID]);
  assert.equal(out.sessionId,ID);
  assert.equal(out.usage.estimatedCostUsd,.004);
  assert.equal(out.usage.inputTokens,10);
  assert.equal(out.usage.cachedInputTokens,4);
  assert.deepEqual(use,[out.usage]);
});

test('unsafe model IDs, spent budget, unexpected tools and foreign session IDs fail closed',async t=>{
  const {cwd}=fixture(t),base={cwd,prompt:'Test',tools:{invoke(){throw Error('must not run');}}};
  const failOpen=provider({sdk:mockSdk(async function*(){assert.fail('should not launch');})});
  await assert.rejects(failOpen.run({...base,agent:{...lead,model:'fable'}}),/does not enable paid models/);
  await assert.rejects(failOpen.run({...base,agent:lead,limits:{remainingCostUsd:0}}),/budget has been reached/);
  for(const override of [{tools:['Bash']},{session_id:ID},{apiKeySource:'ANTHROPIC_API_KEY'},{mcp_servers:[{name:'other',status:'connected'}]}]){
    const driver=provider({sdk:mockSdk(async function* (_,opts){yield init(opts,override);assert.fail('must not continue');})});
    if(override.session_id){
      await assert.rejects(driver.run({...base,agent:{...lead,sessionId:'129bcf7a-493d-4121-b428-0bfa4aa113a6'}}),/restricted Workstreams toolset/);
    }else await assert.rejects(driver.run({...base,agent:lead}),/restricted Workstreams toolset/);
  }
});

test('quota and overage stop the turn without retry or automatic fallback',async t=>{
  const {cwd}=fixture(t);
  for(const rates of [{status:'rejected'},{status:'allowed',overageEnabled:true}]){
    let starts=0;
    const driver=provider({sdk:mockSdk(async function* (_,opts){
      starts++;yield init(opts);
      yield {type:'rate_limit_event',rate_limit_info:rates};
      assert.fail('quota response must stop iterator');
    })});
    await assert.rejects(driver.run({agent:lead,cwd,prompt:'Test',tools:{invoke(){}}}),err=>err.code==='claude_quota'&&err.quota===true);
    assert.equal(starts,1);
  }
});

test('worker can create files but not follow symlinks, open Git metadata or run a different command', {skip:process.platform!=='darwin'},async t=>{
  const {root,cwd}=fixture(t);
  writeFileSync(join(root,'secret.txt'),'no access');
  writeFileSync(join(cwd,'.git'),'gitdir: /do/not/read');
  symlinkSync(join(root,'secret.txt'),join(cwd,'linked.txt'));
  const checked=[];
  const commands=[{command:'node',args:['--test','smoke.test.mjs']}];
  const sdk=mockSdk(async function* (_,opts,bound){
    yield init(opts);
    assert.equal((await bound.repo_read({path:'../secret.txt'})).isError,true);
    assert.equal((await bound.repo_read({path:'.git'})).isError,true);
    assert.equal((await bound.repo_read({path:'linked.txt'})).isError,true);
    assert.equal((await bound.repo_mkdir({path:'src/nested'})).isError,undefined);
    assert.equal((await bound.repo_write({path:'src/nested/a.js',text:'long initial text'})).isError,undefined);
    assert.equal((await bound.repo_write({path:'src/nested/a.js',text:'short'})).isError,undefined);
    assert.equal(toolValue(await bound.repo_read({path:'src/nested/a.js'})).text,'short');
    assert.deepEqual(toolValue(await bound.repo_list({path:'src/nested'})).entries,[{name:'a.js',kind:'file'}]);
    const result=await bound.repo_run({command:'node',args:['--test','smoke.test.mjs']});
    assert.equal(toolValue(result).exitCode,0);
    const denied=await bound.repo_run({command:'node',args:['--test','bad.test.mjs']});
    assert.equal(denied.isError,true);
    yield answer(opts.sessionId);
  });
  const driver=provider({sdk,runShell:async args=>{
    checked.push(args);
    if(args.args.at(-1)!=='smoke.test.mjs') throw Object.assign(Error('Not approved'),{code:'command_not_approved'});
    return {exitCode:0};
  }});
  await driver.run({agent:worker,cwd,prompt:'Test',tools:{invoke(){}},limits:{commands}});
  assert.equal(readFileSync(join(cwd,'src/nested/a.js'),'utf8'),'short');
  assert.deepEqual(checked[0].authorizedCommands,commands);
  assert.equal(readFileSync(join(root,'secret.txt'),'utf8'),'no access');
});

test('real OS sandbox allows the exact check, blocks other file reads and loopback network', {skip:process.platform!=='darwin'},async t=>{
  verifyManagedShell();
  const {root,cwd}=fixture(t);
  const outside=join(root,'outside.txt');writeFileSync(outside,'sealed');
  const server=createServer(socket=>socket.end());
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const code=[
    "const fs=require('node:fs'), net=require('node:net');",
    "fs.writeFileSync('verified.txt','yes');",
    "try {fs.readFileSync("+JSON.stringify(outside)+");process.exit(91)} catch(e) {if(e.code!=='EPERM'&&e.code!=='EACCES')process.exit(92)}",
    "const s=net.connect("+server.address().port+",'127.0.0.1');s.on('connect',()=>process.exit(93));s.on('error',()=>process.exit(0));",
  ].join('');
  const approved={command:'node',args:['-e',code]};
  const response=await runManagedShell({cwd,...approved,authorizedCommands:[approved],timeoutMs:3500});
  assert.equal(response.exitCode,0,JSON.stringify(response));
  assert.equal(readFileSync(join(cwd,'verified.txt'),'utf8'),'yes');
  await assert.rejects(runManagedShell({cwd,command:'node',args:['-v'],authorizedCommands:[approved]}),/not on the user-approved run list/);
});


test('native inspection reads only the exact owned session and never starts an inference',async t=>{
  const {root,cwd}=fixture(t);
  let reads=0,infoCwd=cwd,replyId=ID;
  const sdk={
    getSessionInfo:async(id,options)=>{assert.equal(id,ID);assert.deepEqual(options,{dir:cwd});return {sessionId:id,cwd:infoCwd};},
    getSessionMessages:async(id,options)=>{
      reads++;assert.equal(id,ID);assert.deepEqual(options,{dir:cwd,offset:0,limit:40});
      return [{session_id:replyId,type:'assistant',message:{content:[
        {type:'text',text:'Actual native agent response'},
        {type:'thinking',thinking:'hidden reasoning'},
        {type:'tool_use',name:'mcp__workstreams__repo_read',input:{path:'file.txt'}}
      ]}}];
    },
    query(){assert.fail('Inspection must never invoke Claude');}
  };
  const driver=makeManagedClaude({sdk,confirmed:false,inspect(){assert.fail('Inspection does not need billing preflight');}});
  const args={agent:{...worker,sessionId:ID},cwd};
  const page=await driver.readSession(args);
  assert.equal(page.messages[0].text,'Actual native agent response\nTool: mcp__workstreams__repo_read');
  assert.deepEqual(page.messages[0].blocks.map(b=>b.kind),['text','tool_use']);
  assert.equal(page.nextOffset,null);assert.equal(reads,1);
  infoCwd=root;await assert.rejects(driver.readSession(args),/no longer matches/);assert.equal(reads,1);
  infoCwd=cwd;replyId='129bcf7a-493d-4121-b428-0bfa4aa113a6';await assert.rejects(driver.readSession(args),/unexpected session/);
});


test('per-run included-only confirmation must be literal true and never overrides native auth',async()=>{
  const driver=makeManagedClaude({confirmed:false,inspect:async()=>found,shellProbe:()=>{}});
  await assert.rejects(driver.preflight(),/paid usage credits off/);
  await assert.rejects(driver.preflight({includedOnlyConfirmed:'true'}),/paid usage credits off/);
  assert.equal((await driver.preflight({includedOnlyConfirmed:true})).billing,'claude_subscription_included_only');
  const bad=makeManagedClaude({confirmed:false,inspect:async()=>({...found,auth:{...auth,loggedIn:false}})});
  await assert.rejects(bad.preflight({includedOnlyConfirmed:true}),/not signed in/);
});

test('normal included-only model invocation has no implicit SDK turn or tool ceiling',async t=>{
  const {cwd}=fixture(t);let called=0;
  const sdk=mockSdk(async function*(_,opts,bound){
    assert.equal(Object.hasOwn(opts,'maxTurns'),false);
    assert.equal(Object.hasOwn(opts,'maxBudgetUsd'),false);
    yield init(opts);
    for(let i=0;i<55;i++){
      const result=await bound.team({action:'team_status',input:{}});
      assert.equal(result.isError,undefined);
      assert.deepEqual(toolValue(result),{ok:true});
    }
    yield answer(opts.sessionId,{num_turns:55,usage:{input_tokens:10,output_tokens:100,cache_read_input_tokens:6_000_000}});
  });
  const out=await provider({sdk}).run({agent:lead,cwd,prompt:'Finish a long task',limits:{maxTurns:null,remainingMs:null,remainingTokens:null},
    tools:{invoke(){called++;return {ok:true};}}});
  assert.equal(called,55);assert.equal(out.usage.turns,55);assert.equal(out.usage.cachedInputTokens,6_000_000);
});

test('a large explicit SDK allocation is not silently clamped to forty turns',async t=>{
  const {cwd}=fixture(t);
  const sdk=mockSdk(async function*(_,opts){assert.equal(opts.maxTurns,87);yield init(opts);yield answer(opts.sessionId,{num_turns:60});});
  await provider({sdk}).run({agent:lead,cwd,prompt:'Finish',limits:{maxTurns:87},tools:{invoke(){return {ok:true};}}});
});

test('human-approved bounded family resolves to one exact sandboxed command, not a wildcard; denied commands never execute',async t=>{
  const {cwd}=fixture(t),checked=[];
  const sdk=mockSdk(async function*(_prompt,opts,bound){
    yield init(opts);
    const accepted=await bound.repo_run({command:'node',args:['--test','test/a.test.mjs']});
    assert.equal(accepted.isError,undefined);
    assert.equal(toolValue(accepted).stdout,'xxxx');
    const denied=await bound.repo_run({command:'node',args:['--test','other.mjs']});
    assert.equal(denied.isError,true);
    yield answer(opts.sessionId);
  });
  const driver=provider({sdk,runShell:async options=>{
    const {command,args,authorizedCommands}=options;
    if(!authorizedCommands.some(c=>c.command===command&&JSON.stringify(c.args)===JSON.stringify(args)))throw Error('not approved');
    checked.push(options);return {stdout:'xxxxxxxxxx',stderr:'',exitCode:0};
  }});
  await driver.run({agent:worker,cwd,prompt:'Run approved test',tools:{invoke:async()=>({})},limits:{commands:[],authorizeCommand:(command,args)=>
    command==='node'&&args[0]==='--test'&&args[1]==='test/a.test.mjs'?{decision:'allow',sandboxRequired:true,timeoutMs:1200,maxOutputBytes:8}:{decision:'needs-approval'}}});
  assert.equal(checked.length,1);assert.deepEqual(checked[0].authorizedCommands,[{command:'node',args:['--test','test/a.test.mjs']}]);assert.equal(checked[0].timeoutMs,1200);
});


test('latest native history opens at the recent end with previous page and structured tool results',async t=>{
  const {cwd}=fixture(t);
  const rows=Array.from({length:125},(_,i)=>({session_id:ID,type:i%2?'assistant':'user',message:{content:[{type:'text',text:'Record '+i},{type:'tool_result',content:'result '+i},{type:'thinking',thinking:'never display'}]}}));
  const sdk={getSessionInfo:async()=>({sessionId:ID,cwd}),getSessionMessages:async(id,opts)=>opts.limit?rows.slice(opts.offset,opts.offset+opts.limit):rows,query(){assert.fail('No inference');}};
  const driver=makeManagedClaude({sdk});
  const args={agent:{...worker,sessionId:ID},cwd};
  const latest=await driver.readSession({...args,offset:-1});
  assert.equal(latest.offset,80);assert.equal(latest.previousOffset,40);assert.equal(latest.nextOffset,null);
  assert.match(latest.messages.at(-1).text,/Record 124/);
  assert.deepEqual(latest.messages[0].blocks.map(b=>b.kind),['text','tool_result']);
  assert.doesNotMatch(JSON.stringify(latest),/never display/);
  const older=await driver.readSession({...args,offset:latest.previousOffset});
  assert.equal(older.offset,40);assert.equal(older.nextOffset,80);assert.equal(older.previousOffset,0);
});

// Team workspaces are subscription accounts, not API-key or pay-as-you-go sessions.
test('Team login requires a per-run credits-off confirmation and pins workspace; Fable requires included-seat confirmation',async t=>{
  const {cwd}=fixture(t);let current={...auth,subscriptionType:'team',orgId:'synthetic-team-a'};let launches=0;
  const sdk=mockSdk(async function* (_,opts){launches++;assert.equal(opts.model,'fable');yield init(opts);yield answer(opts.sessionId);});
  const driver=provider({sdk,inspect:()=>({...found,auth:current})});
  await assert.rejects(driver.preflight(),/included-only usage has not been confirmed/);
  await assert.rejects(driver.preflight({includedOnlyConfirmed:true,legacyPersonalOnly:true}),/older workstream/);
  await assert.rejects(driver.preflight({includedOnlyConfirmed:true,models:['fable']}),/Fable is not confirmed/);
  const {account}=await driver.preflight({includedOnlyConfirmed:true,models:['fable'],fableIncludedConfirmed:true});
  assert.equal(account.plan,'team');assert.notEqual(account.workspace,current.orgId);
  const opts={agent:{...lead,model:'fable'},cwd,prompt:'fixture',tools:{invoke:()=>({})},includedOnlyConfirmed:true,account,fableIncludedConfirmed:true};
  current={...current,orgId:'synthetic-team-b'};
  await assert.rejects(driver.run(opts),/different account or workspace/);
  current={...current,orgId:'synthetic-team-a',subscriptionType:'pro'};
  await assert.rejects(driver.run({...opts,account:null}),/Fable is not confirmed/);
  assert.equal(launches,0);
  current={...current,subscriptionType:'team'};
  await driver.run(opts);assert.equal(launches,1);
});

// ---- Named account profiles (native CLAUDE_CONFIG_DIR) ----
const PA='p_aaaaaaaaaaaaaaaa', PB='p_bbbbbbbbbbbbbbbb';
const EMAIL='person@example.invalid';
const identityOf=email=>createHash('sha256').update('workstreams-account:'+email.trim().toLowerCase()).digest('hex');
function fakeProfiles(){
  const calls=[];
  return {calls,env(id){
    calls.push(id);
    if(id!==PA&&id!==PB)throw Error('Account profile not found.');
    return {HOME:'/fixture',PATH:'/bin',CLAUDE_CONFIG_DIR:'/registry/'+id};
  }};
}

test('named profile passes its CLAUDE_CONFIG_DIR to inspect and sdk.query env; default never does',async t=>{
  const {cwd}=fixture(t);
  const inspected=[],launched=[];
  const profiles=fakeProfiles();
  const sdk=mockSdk(async function*(_,opts){launched.push(opts.env);yield init(opts);yield answer(opts.sessionId);});
  // Named profiles must report an identity (email), so this signed-in fixture includes one.
  const signedIn={...found,auth:{...auth,email:EMAIL}};
  const driver=provider({sdk,profiles,env:{HOME:'/fixture',PATH:'/bin',CLAUDE_CONFIG_DIR:'/inherited/should-be-stripped',ANTHROPIC_API_KEY:'x'},
    inspect:async(command,env)=>{inspected.push(env);return signedIn;}});
  await driver.preflight({profileId:PA});
  await driver.preflight();
  await driver.preflight({profileId:'default'});
  assert.equal(inspected[0].CLAUDE_CONFIG_DIR,'/registry/'+PA);
  assert.equal(inspected[1].CLAUDE_CONFIG_DIR,undefined,'inherited CLAUDE_CONFIG_DIR is stripped for the default login');
  assert.equal(inspected[2].CLAUDE_CONFIG_DIR,undefined);
  // Concurrent turns with different profiles never leak env into each other.
  await Promise.all([
    driver.run({agent:lead,cwd,prompt:'a',tools:{invoke:()=>({})},profileId:PA}),
    driver.run({agent:worker,cwd,prompt:'b',tools:{invoke:()=>({})},profileId:PB}),
    driver.run({agent:lead,cwd,prompt:'c',tools:{invoke:()=>({})}}),
  ]);
  const dirs=launched.map(e=>e.CLAUDE_CONFIG_DIR).sort();
  assert.deepEqual(dirs,['/registry/'+PA,'/registry/'+PB,undefined].sort());
  for(const e of launched){
    assert.equal(e.ANTHROPIC_API_KEY,undefined);
    assert.equal(e.CLAUDE_AGENT_SDK_CLIENT_APP,'workstreams/managed-team');
  }
  assert.notEqual(launched[0],launched[1]);
  assert.equal(process.env.CLAUDE_CONFIG_DIR===('/registry/'+PA)||process.env.CLAUDE_CONFIG_DIR===('/registry/'+PB),false);
});

test('unknown profile or a missing registry fails before any inspect, query or session read',async t=>{
  const {cwd}=fixture(t);
  let inspects=0,launches=0,reads=0;
  const sdk={...mockSdk(async function*(){launches++;}),getSessionInfo:async()=>{reads++;},getSessionMessages:async()=>{reads++;return [];}};
  const inspect=async()=>{inspects++;return found;};
  const withRegistry=provider({sdk,inspect,profiles:fakeProfiles(),sessionReader:async()=>{reads++;}});
  const without=provider({sdk,inspect,sessionReader:async()=>{reads++;}});
  for(const driver of [withRegistry,without]){
    for(const profileId of ['p_cccccccccccccccc',null,'',42]){
      await assert.rejects(driver.preflight({profileId}),e=>e.code==='claude_profile_unknown'&&/No prompt was sent/.test(e.message));
      await assert.rejects(driver.run({agent:lead,cwd,prompt:'x',tools:{invoke:()=>({})},profileId}),e=>e.code==='claude_profile_unknown');
      await assert.rejects(driver.readSession({agent:{...worker,sessionId:ID},cwd,profileId}),e=>e.code==='claude_profile_unknown');
    }
  }
  assert.equal(without.preflight===undefined,false);
  await assert.rejects(without.preflight({profileId:PA}),e=>e.code==='claude_profile_unknown');
  assert.deepEqual([inspects,launches,reads],[0,0,0]);
});

test('account fingerprint carries a hashed identity; a different identity fails before query, legacy pins still pass',async t=>{
  const {cwd}=fixture(t);
  let current={...auth,email:EMAIL};let launches=0;
  const sdk=mockSdk(async function*(_,opts){launches++;yield init(opts);yield answer(opts.sessionId);});
  const driver=provider({sdk,profiles:fakeProfiles(),inspect:()=>({...found,auth:current})});
  const {account}=await driver.preflight({profileId:PA});
  assert.deepEqual(account,{plan:'max',workspace:null,identity:identityOf(EMAIL)});
  assert.doesNotMatch(JSON.stringify(account),/example\.invalid/);
  const base={agent:lead,cwd,prompt:'x',tools:{invoke:()=>({})},profileId:PA};
  current={...auth,email:'other@example.invalid'};
  await assert.rejects(driver.run({...base,account}),e=>e.code==='claude_preflight'&&/different account/.test(e.message));
  current={...auth};
  await assert.rejects(driver.run({...base,account}),/different account/,'missing identity cannot satisfy a pinned identity');
  assert.equal(launches,0);
  assert.equal((await driver.preflight()).account.identity,null);
  // Legacy pins without identity still compare plan/workspace only.
  current={...auth,email:'Person@Example.invalid '};
  await driver.run({...base,account:{plan:'max',workspace:null}});
  await driver.run({...base,account});
  assert.equal(launches,2);
});

test('named profiles must report a verifiable identity before any model call; default logins keep legacy compatibility',async t=>{
  const {cwd}=fixture(t);
  let current={...auth};let launches=0;
  const sdk=mockSdk(async function*(_,opts){launches++;yield init(opts);yield answer(opts.sessionId);});
  const driver=provider({sdk,profiles:fakeProfiles(),inspect:()=>({...found,auth:current})});
  const IDENTITY=/did not report a verifiable account identity/;
  const noIdentity=e=>e.code==='claude_preflight'&&IDENTITY.test(e.message)&&/claude auth login/.test(e.message)&&/No prompt was sent/.test(e.message);
  // Named personal profile signed in without an email: no identity, no launch.
  await assert.rejects(driver.preflight({profileId:PA}),noIdentity);
  await assert.rejects(driver.run({agent:lead,cwd,prompt:'x',tools:{invoke:()=>({})},profileId:PA}),noIdentity);
  // Named Team profile without an email also fails, even with a verified workspace and credits-off confirmation.
  current={...auth,subscriptionType:'team',orgId:'synthetic-team'};
  await assert.rejects(driver.preflight({profileId:PB,includedOnlyConfirmed:true}),noIdentity);
  await assert.rejects(driver.run({agent:worker,cwd,prompt:'x',tools:{invoke:()=>({})},includedOnlyConfirmed:true,profileId:PB}),noIdentity);
  // A blank email is not an identity either.
  current={...auth,email:'   '};
  await assert.rejects(driver.preflight({profileId:PA}),noIdentity);
  assert.equal(launches,0,'no sdk.query call for a named profile without identity');
  // Default (undefined or 'default') Team and personal logins without an email still pass.
  current={...auth,subscriptionType:'team',orgId:'synthetic-team'};
  assert.equal((await driver.preflight({includedOnlyConfirmed:true})).account.identity,null);
  assert.equal((await driver.preflight({includedOnlyConfirmed:true,profileId:'default'})).account.identity,null);
  current={...auth};
  await driver.run({agent:lead,cwd,prompt:'x',tools:{invoke:()=>({})}});
  await driver.run({agent:lead,cwd,prompt:'x',tools:{invoke:()=>({})},profileId:'default'});
  assert.equal(launches,2);
  // Once the named profile reports an email, it passes and pins that identity.
  current={...auth,email:EMAIL};
  assert.equal((await driver.preflight({profileId:PA})).account.identity,identityOf(EMAIL));
});

test('legacy personal-only runs explain to sign the default login back in; named profiles cannot resume them',async()=>{
  const driver=provider({inspect:()=>({...found,auth:{...auth,subscriptionType:'team',orgId:'synthetic-team'}})});
  await assert.rejects(driver.preflight({includedOnlyConfirmed:true,legacyPersonalOnly:true}),e=>e.code==='claude_preflight'&&
    /older workstream/.test(e.message)&&/default Claude Code login back into that original personal account/.test(e.message)&&
    /named account profile cannot resume/.test(e.message)&&/confirm included-only usage/.test(e.message));
});

test('named-profile session reads go through the helper with the profile env; the in-process SDK is not used',async t=>{
  const {cwd}=fixture(t);
  const requests=[];
  const rows=[{session_id:ID,type:'assistant',message:{content:[{type:'text',text:'From named profile'},{type:'thinking',thinking:'hidden'}]}}];
  const sdk={getSessionInfo:async()=>assert.fail('in-process reader must not be used'),getSessionMessages:async()=>assert.fail('no'),query(){assert.fail('No inference');}};
  let reply=()=>({ok:true,info:{sessionId:ID,cwd},start:0,rows});
  const driver=makeManagedClaude({sdk,profiles:fakeProfiles(),inspect(){assert.fail('no preflight');},
    sessionReader:async(request,env)=>{requests.push({request,env});return reply();}});
  const args={agent:{...worker,sessionId:ID},cwd,profileId:PA};
  const page=await driver.readSession(args);
  assert.deepEqual(requests[0],{request:{sessionId:ID,dir:cwd,offset:0},env:{HOME:'/fixture',PATH:'/bin',CLAUDE_CONFIG_DIR:'/registry/'+PA}});
  assert.equal(page.messages[0].text,'From named profile');
  assert.equal(page.sessionId,ID);assert.equal(page.offset,0);assert.equal(page.nextOffset,null);
  reply=()=>({ok:true,info:{sessionId:ID,cwd:tmpdir()},start:0,rows});
  await assert.rejects(driver.readSession(args),/no longer matches/);
  reply=()=>({ok:true,info:{sessionId:ID,cwd},start:0,rows:[{...rows[0],session_id:'other'}]});
  await assert.rejects(driver.readSession(args),/unexpected session/);
  reply=()=>({ok:true,info:{sessionId:ID,cwd},start:40,rows});
  await assert.rejects(driver.readSession(args),/unexpected page/);
  reply=()=>({ok:false,error:'The session transcript was not found in this account profile.'});
  await assert.rejects(driver.readSession(args),/transcript was not found/);
  reply=()=>{throw Error('/private/path leaked');};
  await assert.rejects(driver.readSession(args),e=>!/private/.test(e.message)&&/session reader failed/.test(e.message));
});

test('lead prompt carries the shift-left build-vs-buy and dependency security sentence',()=>{
  const p=ROLE_SYSTEM_PROMPTS.lead;
  assert.match(p,/never implement code yourself/);
  assert.match(p,/existing repo abstractions, the standard library and relevant maintained purpose-built packages/);
  assert.match(p,/known direct and transitive vulnerabilities/);
  assert.match(p,/a clean audit is evidence, not proof/);
  assert.match(p,/bounded host verification rather than building from scratch/);
});
