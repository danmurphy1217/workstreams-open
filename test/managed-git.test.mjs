import assert from 'node:assert/strict';
import test from 'node:test';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,realpathSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {makeManagedGit,makeSrtCheck} from '../managed-git.mjs';

// Git fixtures need a git binary that actually works in *this* environment. On macOS /usr/bin/git is an
// xcrun shim that dlopens libxcrun from the active developer directory (for example
// /Applications/Xcode.app); inside a confined verifier that directory may be unreadable, so the shim
// fails before git runs. Probe fixed candidates with a real init+commit (test-only; production
// managed-git.mjs is unchanged) and use the first that works. Fixture git ignores system/global config
// (as the adapter itself does via GIT_CONFIG_NOSYSTEM / GIT_CONFIG_GLOBAL). Git-dependent cases skip with
// the probe reason only when no git works at all; the git-free fail-closed cases below always run.
const GIT_CANDIDATES=['/usr/bin/git','/opt/homebrew/bin/git','/usr/local/bin/git','/Library/Developer/CommandLineTools/usr/bin/git'];
const GIT_ENV={...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0'};
const firstLine=e=>String(e?.stderr||e?.message||e).trim().split('\n')[0].slice(0,160);
function findGit(){
  const failures=[];
  for(const bin of GIT_CANDIDATES){
    if(!existsSync(bin))continue;
    let dir;
    try{
      dir=realpathSync(mkdtempSync(join(tmpdir(),'managed-git-probe-')));
      const run=(...args)=>execFileSync(bin,args,{cwd:dir,env:GIT_ENV,stdio:['ignore','pipe','pipe'],encoding:'utf8',timeout:5000});
      run('init','-q');writeFileSync(join(dir,'probe.txt'),'probe\n');run('add','probe.txt');
      run('-c','user.name=Probe','-c','user.email=probe@example.test','-c','commit.gpgsign=false','commit','-qm','probe');
      if(/^[0-9a-f]{40,64}$/.test(run('rev-parse','HEAD').trim()))return {bin};
      failures.push(bin+': unexpected rev-parse output');
    }catch(e){failures.push(bin+': '+firstLine(e));}
    finally{if(dir)rmSync(dir,{recursive:true,force:true});}
  }
  return {bin:null,reason:'no usable git binary in this environment ('+(failures.join('; ')||'none found')+')'};
}
const GIT=findGit();
// The adapter resolves "git" through PATH; put the working binary's directory first for this test process only.
if(GIT.bin)process.env.PATH=dirname(GIT.bin)+':'+(process.env.PATH??'/usr/bin:/bin');
const needGit=GIT.bin?{}:{skip:GIT.reason};

const git=(cwd,...args)=>execFileSync(GIT.bin,args,{cwd,env:GIT_ENV,stdio:['ignore','pipe','pipe'],encoding:'utf8'}).trimEnd();
function fixture(t,opts={}) {
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'managed-evidence-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const root=join(dir,'user');mkdirSync(root);
  git(root,'init','-q');git(root,'config','user.name','Fixture');git(root,'config','user.email','fixture@example.test');
  git(root,'config','commit.gpgsign','false');
  writeFileSync(join(root,'one.txt'),'one\n');
  writeFileSync(join(root,'two.txt'),'two\n');
  git(root,'add','.');git(root,'commit','-qm','base');
  const base=git(root,'rev-parse','HEAD'), original=git(root,'branch','--show-current');
  const adapter=makeManagedGit({directory:join(dir,'managed'),...opts});
  const run={id:'run-01',root,base};Object.assign(run,adapter.prepare(run));
  const create=id=>{
    const worker={id};Object.assign(worker,adapter.checkout(run,worker));return worker;
  };
  return {root,base,original,adapter,run,create};
}

test('parallel edits get separate checkouts and land without touching the original repo',needGit,t=>{
  const {root,base,original,adapter,run,create}=fixture(t);
  const a=create('a'),b=create('b');
  assert.notEqual(a.cwd,b.cwd);
  assert.notEqual(a.branch,b.branch);
  assert.equal(a.base,b.base);
  writeFileSync(join(a.cwd,'one.txt'),'agent A\n');
  writeFileSync(join(a.cwd,'created.txt'),'untracked until landing\n');
  writeFileSync(join(b.cwd,'two.txt'),'agent B\n');
  const ea=adapter.integrate(run,a),eb=adapter.integrate(run,b);
  assert.equal(ea.status,'landed');assert.equal(eb.status,'landed');
  assert.deepEqual(ea.untracked,['created.txt']);assert.equal(eb.agentId,'b');
  const current=adapter.inspect(run);
  assert.deepEqual(current.changedFiles,['created.txt','one.txt','two.txt']);
  assert.match(current.diff,/agent A/);assert.match(current.diff,/agent B/);
  assert.equal(git(root,'rev-parse','HEAD'),base);
  assert.equal(git(root,'branch','--list'),'* '+original);
  assert.equal(git(root,'status','--porcelain'),'');
  assert.equal(git(run.cwd,'remote'),'');
  assert.equal(readFileSync(join(root,'one.txt'),'utf8'),'one\n');
});

test('landing and checkpoint commits use selected repository identity, ignoring managed config and inherited identity',needGit,t=>{
  const {root,adapter,run,create}=fixture(t);
  const worker=create('identity');
  git(run.cwd,'config','user.name','Agent override');git(run.cwd,'config','user.email','agent@localhost');
  writeFileSync(join(worker.cwd,'one.txt'),'new\n');
  const vars=['GIT_AUTHOR_NAME','GIT_AUTHOR_EMAIL','GIT_COMMITTER_NAME','GIT_COMMITTER_EMAIL'];
  const saved=vars.map(key=>[key,process.env[key]]);
  try{
    for(const key of vars)process.env[key]='untrusted';
    const landed=adapter.integrate(run,worker);
    assert.equal(landed.status,'landed');
    for(const cwd of [worker.cwd,run.cwd]){
      assert.equal(git(cwd,'show','-s','--format=%an <%ae>|%cn <%ce>'),'Fixture <fixture@example.test>|Fixture <fixture@example.test>');
    }
  }finally{for(const [key,value] of saved){if(value===undefined)delete process.env[key];else process.env[key]=value;}}
  assert.equal(git(root,'config','user.email'),'fixture@example.test');
});

test('global configured identity is honoured; missing identity fails closed before staging',needGit,t=>{
  const {root,adapter,run,create}=fixture(t);
  const worker=create('identity');
  git(root,'config','--unset','user.name');git(root,'config','--unset','user.email');
  const fakeHome=join(dirname(root),'home');mkdirSync(fakeHome);
  const savedHome=process.env.HOME,savedXdg=process.env.XDG_CONFIG_HOME;
  try{
    process.env.HOME=fakeHome;process.env.XDG_CONFIG_HOME=join(fakeHome,'xdg');
    writeFileSync(join(worker.cwd,'one.txt'),'new\n');
    const before=git(run.cwd,'rev-parse','HEAD');
    assert.throws(()=>adapter.prepare({id:'missing-identity',root}),/Configure a valid Git user.name and user.email/);
    assert.throws(()=>adapter.integrate(run,worker),/Configure a valid Git user.name and user.email/);
    assert.equal(git(run.cwd,'rev-parse','HEAD'),before);
    assert.equal(git(worker.cwd,'status','--porcelain'),' M one.txt');
    writeFileSync(join(fakeHome,'.gitconfig'),'[user]\n  name = Global User\n  email = global@example.test\n');
    assert.equal(adapter.integrate(run,worker).status,'landed');
    assert.equal(git(run.cwd,'show','-s','--format=%an <%ae>|%cn <%ce>'),'Global User <global@example.test>|Global User <global@example.test>');
  }finally{
    if(savedHome===undefined)delete process.env.HOME;else process.env.HOME=savedHome;
    if(savedXdg===undefined)delete process.env.XDG_CONFIG_HOME;else process.env.XDG_CONFIG_HOME=savedXdg;
  }
});

test('overlaps are surfaced with the competing commits preserved',needGit,t=>{
  const {adapter,run,create}=fixture(t);
  const a=create('lead-red'),b=create('lead-blue');
  writeFileSync(join(a.cwd,'one.txt'),'red\n');
  writeFileSync(join(b.cwd,'one.txt'),'blue\n');
  const before=adapter.integrate(run,a);
  const conflict=adapter.integrate(run,b);
  assert.equal(conflict.status,'conflict');
  assert.deepEqual(conflict.conflicts,['one.txt']);
  assert.equal(conflict.head,before.head);
  assert.match(conflict.diff,/\+blue/);
  assert.equal(readFileSync(join(run.cwd,'one.txt'),'utf8'),'red\n');
  assert.equal(readFileSync(join(b.cwd,'one.txt'),'utf8'),'blue\n');
  const c=create('review');
  assert.equal(c.base,before.head);
  assert.equal(readFileSync(join(c.cwd,'one.txt'),'utf8'),'red\n');
});

test('check evidence comes from the isolated verifier and nonzero exit stops it',needGit,async t=>{
  let calls=0;
  const {adapter,run,create}=fixture(t,{
    runCheck:async(cwd,_scratch,check)=>{
      calls++;
      assert.notEqual(cwd,run.cwd);
      assert.equal(readFileSync(join(cwd,'one.txt'),'utf8'),'changed\n');
      assert.deepEqual(check,{command:'node',args:['--test']});
      return {exitCode:4,passed:false,output:'independent failure'};
    }
  });
  const a=create('writer');
  writeFileSync(join(a.cwd,'one.txt'),'changed\n');adapter.integrate(run,a);
  const check={command:'node',args:['--test']};
  const result=await adapter.verify(run,[check,check]);
  assert.equal(result.ok,false);assert.equal(calls,1);assert.equal(result.checks[0].exitCode,4);
  assert.equal(result.checks[0].independent,true);
  assert.equal(git(run.cwd,'worktree','list').split('\n').length,2);
  await assert.rejects(adapter.verify(run,[{command:'sh',args:['-c','echo nope']}]),/allowed test command/);
  assert.equal((await adapter.verify(run,[])).ok,false);
});

test('managed Git refuses a moved checkout or mismatched worker identity',needGit,t=>{
  const {adapter,run,root,create}=fixture(t);
  const a=create('worker');
  assert.throws(()=>adapter.integrate(run,{...a,cwd:root}),/identity/);
  assert.throws(()=>adapter.checkout(run,{id:'../../outside'}),/Invalid/);
  git(a.cwd,'switch','--detach');
  assert.throws(()=>adapter.integrate(run,a),/identity/);
});


test('native independent verification runs under a write and network sandbox', {skip:process.platform!=='darwin' || process.env.WORKSTREAMS_VERIFY_LOCAL_SANDBOX!=='1' ? true : needGit.skip}, async t=>{
  const {adapter,run,create,root}=fixture(t);
  const a=create('writer');
  writeFileSync(join(a.cwd,'verify.mjs'),`
    import {writeFileSync} from 'node:fs';
    import {createServer} from 'node:net';
    import assert from 'node:assert/strict';
    writeFileSync('private-test-output.txt','ok');
    assert.throws(()=>writeFileSync(${JSON.stringify(join(root,'one.txt'))},'unexpected'),/permitted|denied/);
    const server=createServer();
    const denied=await new Promise(resolve=>{
      server.on('error',()=>resolve(true));
      server.listen(0,'127.0.0.1',()=>{server.close();resolve(false);});
    });
    assert.equal(denied,true);
    console.log('independent check executed');
  `);
  const result=adapter.integrate(run,a);
  assert.equal(result.status,'landed');
  const verified=await adapter.verify(run,[{command:'node',args:['verify.mjs']}]);
  assert.equal(verified.ok,true,JSON.stringify(verified.checks));
  assert.match(verified.checks[0].output,/independent check executed/);
  assert.equal(git(run.cwd,'status','--porcelain'),'');
  assert.equal(readFileSync(join(root,'one.txt'),'utf8'),'one\n');
});

// ---------- git-free fail-closed cases: these never skip ----------

test('sandbox backend for independent checks is explicit: unknown values are refused before any work',t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'managed-backend-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  for(const backend of ['none','unsandboxed','SRT'])assert.throws(()=>makeManagedGit({directory:join(dir,backend),backend}),/Unknown sandbox backend/);
  // Explicit native and srt are accepted; selecting srt never silently swaps in the native verifier.
  assert.equal(typeof makeManagedGit({directory:join(dir,'native'),backend:'native'}).verify,'function');
  assert.equal(typeof makeManagedGit({directory:join(dir,'srt'),backend:'srt',srt:{packageRoot:join(dir,'absent')}}).verify,'function');
});

test('verification refuses shell commands and oversized check lists before touching Git or running anything',async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'managed-allowlist-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let ran=0;
  const adapter=makeManagedGit({directory:join(dir,'managed'),runCheck:async()=>{ran++;return {exitCode:0,passed:true,output:''};}});
  // The run has no checkout at all: refusal must come from the allowlist, before any Git or check work.
  const run={id:'run-01',base:'0'.repeat(40)};
  await assert.rejects(adapter.verify(run,[{command:'sh',args:['-c','echo nope']}]),/allowed test command/);
  await assert.rejects(adapter.verify(run,[{command:'node',args:['--test','a\nb']}]),/allowed test command/);
  await assert.rejects(adapter.verify(run,'node --test'),/Choose up to/);
  await assert.rejects(adapter.verify(run,Array.from({length:13},()=>({command:'node',args:[]}))),/Choose up to/);
  assert.equal(ran,0);
});

test('an unverifiable SRT package is a failed independent check, never an unsandboxed run',async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'managed-srt-absent-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const cwd=join(dir,'checkout'),scratch=join(dir,'scratch');mkdirSync(cwd);mkdirSync(scratch);
  const marker=join(cwd,'ran.txt');
  const check=makeSrtCheck({srt:{packageRoot:join(dir,'absent')}});
  const result=await check(cwd,scratch,{command:'node',args:['-e','require("node:fs").writeFileSync('+JSON.stringify(marker)+',"x")']},undefined,5000);
  assert.equal(result.passed,false);
  assert.equal(result.exitCode,null);
  assert.equal(result.backend,'srt');
  assert.equal(existsSync(marker),false,'the check must not have run');
});

test('verification relative cwd stays within the detached checkout and host receipts bind to exact clean head',needGit,async t=>{
  let calls=0;
  const {adapter,run,create}=fixture(t,{runCheck:async(cwd,_scratch,check)=>{
    calls++;assert.match(cwd,/verify-[^/]+\/checkout\/dire$/);assert.deepEqual(check,{command:'ruby',args:['-v']});
    return {exitCode:0,passed:true,output:'synthetic sandbox'};
  }});
  const a=create('writer');mkdirSync(join(a.cwd,'dire'));writeFileSync(join(a.cwd,'dire','Gemfile'),'fixture\n');adapter.integrate(run,a);
  const sandbox={command:'ruby',args:['-v'],cwd:'dire'};
  const host={...sandbox,execution:'host'};
  assert.equal((await adapter.verify(run,[sandbox])).ok,true);
  assert.equal(calls,1);
  await assert.rejects(adapter.verify(run,[{...sandbox,cwd:'../outside'}]),/repository-relative/);
  const missing=await adapter.verify(run,[host]);assert.equal(missing.ok,false);assert.deepEqual(missing.missingHostChecks,[1]);
  const head=adapter.inspect(run).head;
  run.hostVerificationReceipts=[{...host,head,check:1,source:'owner-host-receipt',runtimeExecuted:false,environment:'fixture isolation',output:'ruby fixture',at:'2026-01-01',exitCode:0}];
  const verified=await adapter.verify(run,[host]);assert.equal(verified.ok,true);assert.equal(verified.checks[0].runtimeExecuted,false);assert.equal(calls,1);
  const b=create('new-head');writeFileSync(join(b.cwd,'one.txt'),'another revision\n');adapter.integrate(run,b);
  const stale=await adapter.verify(run,[host]);assert.equal(stale.ok,false);assert.deepEqual(stale.missingHostChecks,[1]);assert.equal(calls,1);
});
