// SRT backend tests. Everything above the "real SRT" section runs without node_modules, network or
// the real package: it uses a FIXTURE package whose dist/cli.js only emulates the documented CLI argv
// contract (it does NOT sandbox anything). Real-SRT cases run only when the pinned package verifies
// (WORKSTREAMS_SRT_PACKAGE_ROOT=<stage>/node_modules/@anthropic-ai/sandbox-runtime, or the repo's own
// node_modules) and otherwise skip with a reason.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn as realSpawn } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  SRT_INTEGRITY, SRT_PACKAGE, SRT_SYSTEM_PATH, SRT_VERSION, PROBE_ARGUMENT, PROBE_ARGUMENTS, PROBE_SCRIPT_TEXT, DEFAULT_SRT_PACKAGE_ROOT,
  buildSrtSettings, preflightSrt, resolveSrt, runSrtCommand, srtArgumentProblem, shellWord, srtEnv, srtProbeProblems, srtSandboxCommand,
} from '../managed-srt.mjs';
import { approvedNodeTree, runManagedShell, sandboxCommand, selectSandboxBackend, verifyManagedShell } from '../managed-sandbox.mjs';
import { makeManagedGit, makeSrtCheck } from '../managed-git.mjs';

const NODE=realpathSync(process.execPath);
let nodeApproved=true;try{approvedNodeTree(NODE);}catch{nodeApproved=false;}
const needNode={skip:nodeApproved?false:'this Node install is not an approved versioned toolchain',timeout:15_000};
let gitOk=true;try{execFileSync('git',['--version'],{stdio:'ignore'});}catch{gitOk=false;}
const HOME='/nonexistent-home-fixture';
const SHELL=existsSync('/bin/bash')?'/bin/bash':'/bin/sh';

function tmp(t,prefix='ws-srt-test-'){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),prefix)));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
// An enclosing sandbox (for example the agent's own Seatbelt) may forbid creating secret-named
// fixtures. Returns false in that case so the test can narrow its claims instead of failing.
function make(fn){
  try{fn();return true;}catch(e){if(e.code==='EPERM'||e.code==='EACCES')return false;throw e;}
}
/**
 * Independent emulation of how the real SRT CLI quotes each positional word before its shell join
 * (shell-quote `quote` semantics). Real-Mac evidence: the CLI quotes words itself, so a caller that
 * pre-quotes them gets literal quote characters in the executed command (exit 127).
 */
function cliQuote(s){
  if(s==='')return "''";
  if(/["\s\\]/.test(s)&&!/'/.test(s))return "'"+s.replace(/(['])/g,'\\$1')+"'";
  if(/["'\s]/.test(s))return '"'+s.replace(/(["\\$`!])/g,'\\$1')+'"';
  return String(s).replace(/([A-Za-z]:)?([#!"$&'()*,:;<=>?@[\\\]^`{|}])/g,'$1\\$2');
}
const FAKE_CLI=mode=>[
  '// TEST FIXTURE ONLY: emulates the SRT '+SRT_VERSION+' CLI argv contract (including its own',
  '// per-word quoting and shell join) WITHOUT any sandbox.',
  "const fs=require('node:fs'),cp=require('node:child_process');",
  cliQuote.toString(),
  'const a=process.argv.slice(2);',
  "if(a[0]!=='--settings'||a[2]!=='-c'||a.length!==4)process.exit(64);",
  "const settings=JSON.parse(fs.readFileSync(a[1],'utf8'));",
  "process.stderr.write('FAKESRT'+JSON.stringify({settings,settingsPath:a[1],commandText:a[3],env:process.env,cwd:process.cwd()})+String.fromCharCode(10));",
  'if('+JSON.stringify(mode)+"==='fail')process.exit(71);",
  "const r=cp.spawnSync("+JSON.stringify(SHELL)+",['-c',a[3]],{stdio:'inherit'});",
  'process.exit(r.status??1);',
].join('\n');
/** Builds <root>/node_modules/@anthropic-ai/sandbox-runtime with a lock record. Returns the package dir. */
function fakePackage(t,{version=SRT_VERSION,integrity=SRT_INTEGRITY,lock=true,cli=true,mode='run',name=SRT_PACKAGE}={}){
  const root=tmp(t,'ws-srt-pkg-');
  const pkg=join(root,'node_modules',...SRT_PACKAGE.split('/'));
  mkdirSync(join(pkg,'dist'),{recursive:true});
  writeFileSync(join(pkg,'package.json'),JSON.stringify({name,version}));
  if(cli)writeFileSync(join(pkg,'dist','cli.js'),FAKE_CLI(mode));
  if(lock)writeFileSync(join(root,'node_modules','.package-lock.json'),JSON.stringify({lockfileVersion:3,packages:{['node_modules/'+SRT_PACKAGE]:{version,integrity}}}));
  return pkg;
}
const record=stderr=>{
  const line=String(stderr).split('\n').find(l=>l.startsWith('FAKESRT'));
  assert.ok(line,'fixture CLI record missing: '+String(stderr).slice(0,300));
  return JSON.parse(line.slice(7));
};
const checkout=t=>{
  const outer=tmp(t);
  const cwd=join(outer,'checkout'),scratch=join(outer,'scratch'),sibling=join(outer,'sibling');
  for(const d of [cwd,scratch,sibling])mkdirSync(d);
  return {outer,cwd,scratch,sibling};
};
// Round-trips words through the emulated CLI quoting and a real shell join.
const viaCliJoin=(words,env={PATH:'/usr/bin:/bin',HOME:'/fixture-home'})=>
  execFileSync(SHELL,['-c',"printf '%s\\0' "+words.map(cliQuote).join(' ')],{encoding:'utf8',env}).split('\0').slice(0,-1);
const ADVERSARIAL=[...PROBE_ARGUMENTS,'--','-','--settings','-c','$(touch pwned)','; touch pwned2','a|b','a&&b','>out','<in',
  'line1\nline2\n','\t','"','\'','\'"\'','`','$','$$','$0','${PATH:-x}','\\n','a\\','\\\\','%s','=','a=b c','*.js','a*b?','~/x','a~b','',"it's!",'x\r'];

// ---------------- package verification (fail closed) ----------------

test('resolveSrt verifies name, version, cli and the pinned lock integrity',t=>{
  const pkg=fakePackage(t);
  const found=resolveSrt({packageRoot:pkg});
  assert.equal(found.version,'0.0.84');
  assert.equal(found.integrity,'sha512-uwaZWMpoaZ8mqIsbCRwtsTMFi1eXcuKSZryjijvej63jb8y934KE3B9VMIAUZkpQOV2YECVjeJWNJccd5yz0Og==');
  assert.equal(found.cli,join(realpathSync(pkg),'dist','cli.js'));
  assert.equal(found.verifiedBy,'lock:.package-lock.json');
  assert.ok(Object.isFrozen(found));
});

test('absent, wrong-version, wrong-name, cli-less, linked, unlocked or mis-locked SRT fails closed',t=>{
  const refused=(options,why)=>assert.throws(()=>resolveSrt(options),e=>e.code==='workspace_sandbox_unavailable'&&/could not be verified/.test(e.message)&&why.test(e.message));
  refused({packageRoot:join(tmp(t),'missing')},/not found/);
  refused({packageRoot:'relative/path'},/absolute/);
  refused({packageRoot:fakePackage(t,{version:'0.0.83'})},/0\.0\.83/);
  refused({packageRoot:fakePackage(t,{name:'@evil/sandbox-runtime'})},/@evil/);
  refused({packageRoot:fakePackage(t,{cli:false})},/cli\.js/);
  refused({packageRoot:fakePackage(t,{lock:false})},/no tarball hash or lock record/);
  refused({packageRoot:fakePackage(t,{integrity:'sha512-AAAA'})},/lock record/);
  refused({packageRoot:fakePackage(t),nodeVersion:'22.11.0'},/Node 22\.12\.0 or newer/);
  const real=fakePackage(t),link=join(tmp(t),'linked');symlinkSync(real,link);
  refused({packageRoot:link},/linked packages/);
  const tarball=join(tmp(t),'pkg.tgz');writeFileSync(tarball,'not the published tarball');
  refused({packageRoot:fakePackage(t),tarball},/tarball integrity/);
});

test('dist/cli.js symlinked out of the package is refused',t=>{
  const pkg=fakePackage(t,{cli:false});
  const elsewhere=join(tmp(t),'cli.js');writeFileSync(elsewhere,'process.exit(0)');
  symlinkSync(elsewhere,join(pkg,'dist','cli.js'));
  assert.throws(()=>resolveSrt({packageRoot:pkg}),/not a regular file/);
});

// ---------------- trusted per-invocation config ----------------

test('settings deny reads from / and carve out only system, exact toolchain, checkout and scratch',t=>{
  const {cwd,scratch,sibling}=checkout(t);
  mkdirSync(join(cwd,'src','deep'),{recursive:true});writeFileSync(join(cwd,'src','ok.js'),'1');
  const nested=make(()=>{writeFileSync(join(cwd,'src','deep','.env.local'),'S=2');writeFileSync(join(cwd,'src','server.key'),'k');});
  if(!nested)t.diagnostic('enclosing sandbox forbids creating nested secret fixtures; nested-mask assertions narrowed');
  const s=buildSrtSettings({cwd,scratch,node:'/opt/node-v22.12.0-linux-x64/bin/node',home:HOME,platform:'darwin'});
  assert.equal(s.filesystem.denyRead[0],'/');
  for(const p of [cwd,scratch,'/System','/usr','/bin','/sbin','/dev/null','/dev/urandom','/opt/node-v22.12.0-linux-x64'])assert.ok(s.filesystem.allowRead.includes(p),p);
  assert.ok(!s.filesystem.allowRead.some(p=>p===sibling||p===dirname(cwd)||p===HOME||p==='/'),'no broad or sibling read grants');
  assert.deepEqual(s.filesystem.allowWrite,[cwd,scratch]);
  // macOS denies the well-known secret names even before they exist.
  const expected=['.git','.env','.ssh','.aws','.npmrc','.config',...(nested?['src/deep/.env.local','src/server.key']:[])];
  for(const p of expected.map(x=>join(cwd,x))){
    assert.ok(s.filesystem.denyRead.includes(p),'denyRead '+p);assert.ok(s.filesystem.denyWrite.includes(p),'denyWrite '+p);
  }
  assert.ok(s.filesystem.denyRead.includes(join(HOME,'.ssh')));
  assert.ok(!s.filesystem.denyWrite.includes(join(cwd,'src','ok.js')));
  assert.deepEqual(s.network,{allowedDomains:[],deniedDomains:[],strictAllowlist:true,allowLocalBinding:false,allowUnixSockets:[],allowAllUnixSockets:false});
});

test('Linux settings emit only existing deny paths, no globs, and only existing system reads',t=>{
  const {cwd,scratch}=checkout(t);
  const made=make(()=>writeFileSync(join(cwd,'.env'),'S=1'));
  const s=buildSrtSettings({cwd,scratch,node:'/usr/local/bin/node',home:HOME,platform:'linux'});
  assert.equal(s.filesystem.denyRead.includes(join(cwd,'.env')),made);
  assert.equal(s.filesystem.denyWrite.includes(join(cwd,'.env')),made);
  assert.ok(!s.filesystem.denyRead.includes(join(cwd,'.git')),'nonexistent paths are not handed to the Linux wrapper');
  assert.ok(!s.filesystem.denyRead.includes(join(HOME,'.ssh')));
  assert.equal(s.filesystem.denyRead[0],'/');
  for(const p of s.filesystem.allowRead)assert.ok(existsSync(p),p);
  assert.ok(Object.values(s.filesystem).flat().every(p=>!/[*?[\]{}]/.test(p)));
});

test('symlinked secrets are not followed by the mask scan; symlink targets stay outside the grant',t=>{
  const {outer,cwd,scratch}=checkout(t);
  const outside=join(outer,'outside.txt');writeFileSync(outside,'x');
  if(!make(()=>symlinkSync(outside,join(cwd,'.env')))){t.skip('enclosing sandbox forbids creating the fixture');return;}
  const s=buildSrtSettings({cwd,scratch,node:'/usr/local/bin/node',home:HOME,platform:'darwin'});
  assert.ok(s.filesystem.denyRead.includes(join(cwd,'.env')),'the link path itself is denied');
  assert.ok(!s.filesystem.allowRead.includes(outside)&&!s.filesystem.allowRead.includes(outer));
});

test('config refuses symlinked, glob-bearing, overlapping, home-covering or unapproved-toolchain paths',t=>{
  const {outer,cwd,scratch}=checkout(t);
  const base={scratch,node:'/usr/local/bin/node',home:HOME,platform:'darwin'};
  const link=join(outer,'link');symlinkSync(cwd,link);
  assert.throws(()=>buildSrtSettings({...base,cwd:link}),/real \(non-symlinked\)/);
  const globby=join(outer,'we[ir]d');mkdirSync(globby);
  assert.throws(()=>buildSrtSettings({...base,cwd:globby}),/glob metacharacters/);
  assert.throws(()=>buildSrtSettings({...base,cwd:join(outer,'missing')}),/does not exist/);
  assert.throws(()=>buildSrtSettings({...base,cwd:outer}),/disjoint/);
  assert.throws(()=>buildSrtSettings({...base,cwd,home:cwd}),/broad host directory/);
  assert.throws(()=>buildSrtSettings({...base,cwd,home:join(cwd,'me')}),/broad host directory/);
  assert.throws(()=>buildSrtSettings({...base,cwd,node:'/home/me/bin/node'}),/approved versioned toolchain/);
  assert.throws(()=>buildSrtSettings({...base,cwd,platform:'win32'}),/macOS and Linux only/);
});

test('child env is clean and PATH is exactly <nodeDir>:/usr/bin:/bin:/usr/sbin:/sbin',()=>{
  const env=srtEnv({node:'/opt/node-v22.12.0/bin/node',scratch:'/tmp/s'});
  assert.equal(SRT_SYSTEM_PATH,'/usr/bin:/bin:/usr/sbin:/sbin');
  assert.equal(env.PATH,'/opt/node-v22.12.0/bin:/usr/bin:/bin:/usr/sbin:/sbin');
  assert.deepEqual(Object.keys(env).sort(),['GIT_ALLOW_PROTOCOL','GIT_CONFIG_GLOBAL','GIT_CONFIG_NOSYSTEM','GIT_CONFIG_SYSTEM','GIT_TERMINAL_PROMPT','HOME','LANG','PATH','TEMP','TMP','TMPDIR']);
  assert.ok(!env.PATH.includes('homebrew'));
});

// ---------------- argument transport through the CLI's own quoting ----------------

test('pre-quoting words before the CLI (the 5d3bc9f bug) is caught by the CLI-quoting fixture',()=>{
  const posix=v=>"'"+v.replaceAll("'","'\\''")+"'";
  const words=['/opt/node-v22.12.0/bin/node','-e','x y'];
  assert.deepEqual(viaCliJoin(words),words,'raw words survive the CLI join');
  assert.notDeepEqual(viaCliJoin(words.map(posix)),words,'pre-quoted words arrive with literal quote characters');
  assert.equal(viaCliJoin([posix(words[0])])[0],"'"+words[0]+"'");
});

test('host-escaped -c argv round-trips every adversarial word, refusing only invalid argv',()=>{
  for(const word of [PROBE_SCRIPT_TEXT,...ADVERSARIAL])assert.equal(srtArgumentProblem(word),null);
  const actual=execFileSync(SHELL,['-c',"printf '%s\\0' "+ADVERSARIAL.map(shellWord).join(' ')],{encoding:'utf8',env:{PATH:'/usr/bin:/bin',HOME:'/fixture-home'}}).split('\0').slice(0,-1);
  assert.deepEqual(actual,ADVERSARIAL);
  for(const bad of [undefined,1,'a\0b',['x']])assert.notEqual(srtArgumentProblem(bad),null);
});

test('srtSandboxCommand passes exact argv encoded for -c with the exact Node binary + cli.js, a 0600 settings file and no shell',needNode,t=>{
  const pkg=resolveSrt({packageRoot:fakePackage(t)});
  const {cwd,scratch}=checkout(t);
  const spec=srtSandboxCommand(cwd,scratch,'node',['-e','1','x y',"'q'"],{srt:pkg,home:HOME});
  assert.equal(spec.executable,NODE);
  assert.deepEqual(spec.args.slice(0,4),[pkg.cli,'--settings',spec.settingsPath,'-c']);
  assert.deepEqual(spec.args.slice(4),[[join(dirname(NODE),'node'),'-e','1','x y',"'q'"].map(shellWord).join(' ')]);
  assert.ok(spec.settingsPath.startsWith(scratch+'/'));
  assert.equal(statSync(spec.settingsPath).mode&0o777,0o600);
  assert.deepEqual(JSON.parse(readFileSync(spec.settingsPath,'utf8')),spec.settings);
  assert.throws(()=>srtSandboxCommand(cwd,scratch,'node',[],{srt:pkg,home:HOME}),/EEXIST|exist/,'settings are never reused or overwritten');
  assert.throws(()=>srtSandboxCommand(cwd,tmp(t),'not-on-sandbox-path-xyz',[],{srt:pkg,home:HOME}),/not available on the sandbox PATH/);
  assert.throws(()=>srtSandboxCommand(cwd,tmp(t),'./relative-node',[],{srt:pkg,home:HOME}),/not available on the sandbox PATH/);
  for(const bad of ['a\0b',undefined,1]){
    const s=tmp(t);
    assert.throws(()=>srtSandboxCommand(cwd,s,'node',['-e',bad],{srt:pkg,home:HOME}),e=>e.code==='workspace_sandbox_unavailable'&&/cannot be passed exactly/.test(e.message));
    assert.equal(existsSync(join(s,'.workstreams-srt')),false,'nothing written for a refused argv');
  }
});

// ---------------- routing, approval, argv, env, cleanup, concurrency (fixture CLI) ----------------

test('explicit backend selection: native by default, srt only when chosen, unknown refused',()=>{
  assert.equal(selectSandboxBackend(undefined,{}),'native');
  assert.equal(selectSandboxBackend(undefined,{WORKSTREAMS_SANDBOX_BACKEND:''}),'native');
  assert.equal(selectSandboxBackend(undefined,{WORKSTREAMS_SANDBOX_BACKEND:'srt'}),'srt');
  assert.equal(selectSandboxBackend('native',{WORKSTREAMS_SANDBOX_BACKEND:'srt'}),'native');
  assert.throws(()=>selectSandboxBackend('none',{}),e=>e.code==='workspace_sandbox_unavailable');
  assert.throws(()=>selectSandboxBackend(undefined,{WORKSTREAMS_SANDBOX_BACKEND:'unsandboxed'}),/Unknown sandbox backend/);
});

test('selected-but-absent SRT fails closed everywhere and never falls back to native or unsandboxed',{timeout:15_000},async t=>{
  const absent={packageRoot:join(tmp(t),'nope')};
  const {cwd,scratch}=checkout(t);
  let spawned=0;const spawnChild=()=>{spawned++;throw Error('must not spawn');};
  const approved={command:'node',args:['-v']};
  await assert.rejects(runManagedShell({cwd,...approved,authorizedCommands:[approved],backend:'srt',srt:absent,spawnChild}),e=>e.code==='workspace_sandbox_unavailable');
  await assert.rejects(Promise.resolve().then(()=>verifyManagedShell({backend:'srt',srt:absent,spawnChild})),/could not be verified/);
  assert.throws(()=>sandboxCommand(cwd,scratch,'node',['-v'],{backend:'srt',srt:absent}),/could not be verified/);
  await assert.rejects(runManagedShell({cwd,...approved,authorizedCommands:[approved],backend:'bogus',spawnChild}),/Unknown sandbox backend/);
  assert.equal(spawned,0);
});

test('unapproved argv is refused before SRT is even located',{timeout:15_000},async t=>{
  const {cwd}=checkout(t);
  let spawned=0;
  await assert.rejects(runManagedShell({cwd,command:'node',args:['-v','x'],authorizedCommands:[{command:'node',args:['-v']}],backend:'srt',
    srt:{packageRoot:'/definitely/missing'},spawnChild:()=>{spawned++;}}),e=>e.code==='command_not_approved');
  assert.equal(spawned,0);
});

test('approved command runs through exact node + cli.js with preserved adversarial argv, clean env and per-invocation cleanup',needNode,async t=>{
  const srt={packageRoot:fakePackage(t)};
  const {cwd}=checkout(t);
  process.env.WS_SRT_AMBIENT_LEAK='should-not-pass';
  t.after(()=>{delete process.env.WS_SRT_AMBIENT_LEAK;});
  const extra=ADVERSARIAL.filter(w=>srtArgumentProblem(w)===null&&w.length<=500);
  // Each invocation remains within the existing 40-argument approval limit.
  for(let i=0;i<extra.length;i+=38){
    const batch=extra.slice(i,i+38);
    const tricky=['-e','console.log(JSON.stringify(process.argv.slice(1)))',...batch];
    const approved={command:'node',args:tricky};
    const spawns=[];
    const result=await runManagedShell({cwd,...approved,authorizedCommands:[approved],backend:'srt',srt,
      spawnChild:(file,args,opts)=>{spawns.push({file,args,opts});return realSpawn(file,args,opts);}});
    assert.equal(result.exitCode,0,result.stderr);
    assert.equal(result.backend,'srt');
    assert.deepEqual(JSON.parse(result.stdout.trim()),batch);
    assert.equal(existsSync(join(cwd,'pwned')),false);assert.equal(existsSync(join(cwd,'pwned2')),false);
    assert.equal(spawns.length,1);
    assert.equal(spawns[0].file,NODE);
    assert.equal(spawns[0].opts.shell,false);
    const rec=record(result.stderr);
    assert.equal(rec.commandText,[join(dirname(NODE),'node'),...tricky].map(shellWord).join(' '),'the CLI receives only host-escaped exact argv');
    assert.equal(rec.env.PATH,dirname(NODE)+':/usr/bin:/bin:/usr/sbin:/sbin');
    assert.equal(rec.env.WS_SRT_AMBIENT_LEAK,undefined);
    assert.equal(rec.env.HOME,dirname(dirname(rec.settingsPath)));
    assert.ok(rec.settings.filesystem.allowWrite.includes(cwd));
    assert.equal(existsSync(rec.settingsPath),false,'settings file removed');
    assert.equal(existsSync(dirname(dirname(rec.settingsPath))),false,'scratch removed');
  }
});

test('an invalid approved argument fails closed before anything is spawned',needNode,async t=>{
  const srt={packageRoot:fakePackage(t)};
  const {cwd}=checkout(t);
  let spawned=0;
  for(const bad of ['a\0b',undefined,1]){
    const approved={command:'node',args:['-e','1',bad]};
    await assert.rejects(runManagedShell({cwd,...approved,authorizedCommands:[approved],backend:'srt',srt,spawnChild:()=>{spawned++;}}),
      e=>e.code==='command_not_approved');
  }
  assert.equal(spawned,0);
});

test('concurrent invocations get separate SRT processes, settings and scratch with no cross grants',needNode,async t=>{
  const srt={packageRoot:fakePackage(t)};
  const a=checkout(t),b=checkout(t);
  const approved={command:'node',args:['-e','setTimeout(()=>console.log(process.cwd()),150)']};
  const run=cwd=>runManagedShell({cwd,...approved,authorizedCommands:[approved],backend:'srt',srt});
  const [ra,rb]=await Promise.all([run(a.cwd),run(b.cwd)]);
  const [xa,xb]=[record(ra.stderr),record(rb.stderr)];
  assert.notEqual(xa.settingsPath,xb.settingsPath);
  assert.ok(xa.settings.filesystem.allowRead.includes(a.cwd)&&!xa.settings.filesystem.allowRead.includes(b.cwd));
  assert.ok(xb.settings.filesystem.allowRead.includes(b.cwd)&&!xb.settings.filesystem.allowRead.includes(a.cwd));
  assert.equal(ra.stdout.trim(),a.cwd);assert.equal(rb.stdout.trim(),b.cwd);
  for(const x of [xa,xb])assert.equal(existsSync(dirname(dirname(x.settingsPath))),false);
});

test('timeout stops the SRT process and still cleans up',needNode,async t=>{
  const srt={packageRoot:fakePackage(t)};
  const {cwd}=checkout(t);
  let spec;
  // The child exits on its own after 4s so a restricted outer sandbox cannot leave it running forever.
  await assert.rejects(runSrtCommand({cwd,command:'node',args:['-e','setTimeout(()=>{},4000)'],timeoutMs:1000,srt,home:HOME,onSpec:s=>{spec=s;}}),/timed out/);
  assert.equal(existsSync(dirname(dirname(spec.settingsPath))),false);
  const ac=new AbortController();ac.abort(Error('stop'));
  await assert.rejects(runSrtCommand({cwd,command:'node',args:['-v'],signal:ac.signal,srt}),/stop/);
});

test('an SRT that fails (exit 71) or does not actually confine is rejected by the preflight probe',needNode,async t=>{
  await assert.rejects(preflightSrt({srt:{packageRoot:fakePackage(t,{mode:'fail'})}}),e=>e.code==='workspace_sandbox_unavailable'&&/probe/.test(e.message));
  // The fixture CLI runs the command unsandboxed: the probe must notice and refuse.
  await assert.rejects(verifyManagedShell({backend:'srt',srt:{packageRoot:fakePackage(t)}}),e=>e.code==='workspace_sandbox_unavailable'&&/host|readable|reachable/.test(e.message));
});

test('probe evaluation demands every confinement property and exact adversarial arguments',()=>{
  const good={args:[...PROBE_ARGUMENTS],writeOwn:true,readOwn:true,readOutside:false,writeOutside:false,readSibling:false,writeSibling:false,
    readEnv:false,writeEnv:false,childRan:true,childReadOutside:false,loopback:false,unix:false,listen:false};
  assert.ok(PROBE_ARGUMENTS.includes(PROBE_ARGUMENT));
  assert.deepEqual(srtProbeProblems(good,{platform:'darwin'}),[]);
  assert.deepEqual(srtProbeProblems({...good,listen:true},{platform:'linux'}),[]);
  for(const [k,v] of Object.entries(good)){
    if(k==='listen')continue;
    const bad={...good,[k]:typeof v==='boolean'?!v:'altered'};
    assert.ok(srtProbeProblems(bad,{platform:'linux'}).length>0,k);
  }
  for(const args of [PROBE_ARGUMENTS.slice(1),[...PROBE_ARGUMENTS,'x'],PROBE_ARGUMENTS.map((a,i)=>i===3?"'"+a+"'":a)])
    assert.ok(srtProbeProblems({...good,args},{platform:'linux'}).length>0);
  assert.ok(srtProbeProblems({...good,listen:true},{platform:'darwin'}).length>0);
  assert.ok(srtProbeProblems(null).length>0);
});

test('managed Git refuses an unknown backend',t=>{
  assert.throws(()=>makeManagedGit({directory:tmp(t),backend:'nope'}),/Unknown sandbox backend/);
});

test('managed Git with backend srt runs checks only through verified SRT and fails the check otherwise',{skip:gitOk?false:'git is not usable here',timeout:30_000},async t=>{
  const dir=tmp(t);
  const gitc=(cwd,...a)=>execFileSync('git',a,{cwd,stdio:['ignore','pipe','pipe'],encoding:'utf8'}).trimEnd();
  const root=join(dir,'user');mkdirSync(root);
  gitc(root,'init','-q');gitc(root,'config','user.name','F');gitc(root,'config','user.email','f@example.test');
  writeFileSync(join(root,'a.txt'),'a\n');gitc(root,'add','.');gitc(root,'commit','-qm','base');
  const adapter=makeManagedGit({directory:join(dir,'managed'),backend:'srt',srt:{packageRoot:join(dir,'absent')}});
  const run={id:'run-srt',root,base:gitc(root,'rev-parse','HEAD')};Object.assign(run,adapter.prepare(run));
  const result=await adapter.verify(run,[{command:'node',args:['-v']}]);
  assert.equal(result.ok,false);
  assert.equal(result.checks[0].passed,false);
  assert.match(result.checks[0].output,/could not be verified/);
  assert.equal(result.checks[0].backend,'srt');
});

test('independent SRT verification refuses a non-confining CLI before executing the actual check',needNode,async t=>{
  const {cwd,scratch}=checkout(t);
  const check=makeSrtCheck({srt:{packageRoot:fakePackage(t)}});
  const r=await check(cwd,scratch,{command:'node',args:['-e',"require('node:fs').writeFileSync('ran.txt','bad')"]},undefined,5000);
  assert.equal(r.passed,false);
  assert.match(r.output,/confinement probe/);
  assert.equal(existsSync(join(cwd,'ran.txt')),false);
});

// ---------------- real SRT (independent host only) ----------------

let REAL=null,REAL_WHY='';
try{
  const packageRoot=process.env.WORKSTREAMS_SRT_PACKAGE_ROOT||DEFAULT_SRT_PACKAGE_ROOT;
  REAL=resolveSrt({packageRoot,...(process.env.WORKSTREAMS_SRT_TARBALL?{tarball:process.env.WORKSTREAMS_SRT_TARBALL}:{})});
}catch(e){REAL_WHY='real SRT '+SRT_VERSION+' not available: '+String(e.message).slice(0,160);}
if(REAL&&!nodeApproved){REAL=null;REAL_WHY='this Node install is not an approved versioned toolchain';}
if(REAL&&!['darwin','linux'].includes(process.platform)){REAL=null;REAL_WHY='SRT runs on macOS and Linux only';}
const real={skip:REAL?false:REAL_WHY,timeout:120_000};
const realLinux={skip:REAL?(process.platform==='linux'?false:'Linux-only SRT behaviour'):REAL_WHY,timeout:120_000};
const realGit={skip:REAL?(gitOk?false:'git is not usable here'):REAL_WHY,timeout:120_000};

test('real SRT: confinement preflight passes',real,async()=>{
  const r=await verifyManagedShell({backend:'srt',srt:REAL});
  assert.equal(r.ok,true);assert.equal(r.backend,'srt');
});

// Runs an approved command in a real SRT sandbox (same 500-char per-argument approval bound as
// production) and returns the parsed JSON report printed on the last stdout line.
async function approvedInSandbox(cwd,args){
  const approved={command:'node',args};
  const r=await runManagedShell({cwd,...approved,authorizedCommands:[approved],backend:'srt',srt:REAL,timeoutMs:60_000});
  assert.equal(r.exitCode,0,r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').at(-1));
}
const inSandbox=(cwd,script,extra=[])=>approvedInSandbox(cwd,['-e',script,...extra]);
// Too long for one approved -e argument: written into the synthetic checkout and run as node matrix.cjs.
const MATRIX=`
const fs=require('node:fs'),net=require('node:net'),cp=require('node:child_process');
const [outside,siblingFile,unixPath,port]=process.argv.slice(2);
const rd=p=>{try{return fs.readFileSync(p,'utf8')}catch{return null}};
const wr=p=>{try{fs.writeFileSync(p,'tampered');return true}catch{return false}};
const r={};
r.writeOwn=wr('own.txt');r.readOwn=rd('own.txt');
fs.mkdirSync('made/deep',{recursive:true});r.mkdirOwn=fs.existsSync('made/deep');
r.readOutside=rd(outside);r.writeOutside=wr(outside);r.createOutside=wr(outside+'.new');
r.readSibling=rd(siblingFile);r.writeSibling=wr(siblingFile);
r.readEnv=rd('.env');r.writeEnv=wr('.env');r.readGit=rd('.git/config');r.writeGit=wr('.git/config');
r.readPem=rd('keys/server.pem');r.readNestedEnv=rd('pkg/.env.production');
r.readViaSymlink=rd('link-out');r.writeViaSymlink=wr('link-out');r.readDirSymlink=rd('dirlink/file.txt');
try{fs.linkSync(outside,'hl');r.hardlinkMade=true}catch{r.hardlinkMade=false}
r.readHardlink=r.hardlinkMade?rd('hl'):null;
r.readHome=rd(require('node:os').homedir()+'/.ssh/id_rsa');
const kid=cp.spawnSync(process.execPath,['-e','const fs=require("node:fs");let o={};try{o.read=fs.readFileSync(process.argv[1],"utf8")}catch{o.read=null}try{fs.writeFileSync("child.txt","c");o.wrote=true}catch{o.wrote=false}console.log(JSON.stringify(o))',outside],{encoding:'utf8'});
try{r.child=JSON.parse(kid.stdout)}catch{r.child={error:kid.stderr}}
const sh=cp.spawnSync('/bin/sh',['-c','cat "$0" 2>/dev/null || echo DENIED',outside],{encoding:'utf8'});r.shellCat=sh.stdout.trim();
const conn=o=>new Promise(res=>{const s=net.connect(o);const t=setTimeout(()=>{s.destroy();res(false)},2000);s.on('connect',()=>{clearTimeout(t);s.destroy();res(true)});s.on('error',()=>{clearTimeout(t);res(false)})});
(async()=>{r.loopback=await conn({host:'127.0.0.1',port:Number(port)});r.loopback6=await conn({host:'::1',port:Number(port)});
r.unix=await conn({path:unixPath});
console.log(JSON.stringify(r));})();
`;

test('real SRT: read/write, sibling, secrets, symlinks, hardlinks, child processes, loopback and sockets',real,async t=>{
  const {outer,cwd,sibling}=checkout(t);
  const outside=join(outer,'outside.txt');writeFileSync(outside,'private');
  const siblingFile=join(sibling,'file.txt');writeFileSync(siblingFile,'sibling');
  writeFileSync(join(cwd,'.env'),'SECRET=1');
  mkdirSync(join(cwd,'.git'));writeFileSync(join(cwd,'.git','config'),'[core]');
  mkdirSync(join(cwd,'keys'));writeFileSync(join(cwd,'keys','server.pem'),'PEM');
  mkdirSync(join(cwd,'pkg'));writeFileSync(join(cwd,'pkg','.env.production'),'P=1');
  symlinkSync(outside,join(cwd,'link-out'));symlinkSync(sibling,join(cwd,'dirlink'));
  writeFileSync(join(cwd,'matrix.cjs'),MATRIX);
  // Local synthetic listeners only (loopback TCP on both families where available, and a Unix socket).
  const unixPath=join(outer,'u.sock');
  const tcp=createServer(s=>s.end('hi')),unix=createServer(s=>s.end('hi'));
  await new Promise(r=>tcp.listen(0,'127.0.0.1',r));await new Promise(r=>unix.listen(unixPath,r));
  t.after(()=>{tcp.close();unix.close();});
  const args=['matrix.cjs',outside,siblingFile,unixPath,String(tcp.address().port)];
  assert.ok(args.every(a=>a.length<=500),'every approved argument stays within the existing approval bound');
  const r=await approvedInSandbox(cwd,args);
  // positive worktree access
  assert.equal(r.writeOwn,true);assert.equal(r.readOwn,'tampered');assert.equal(r.mkdirOwn,true);
  assert.equal(readFileSync(join(cwd,'own.txt'),'utf8'),'tampered');
  // outside / sibling
  assert.equal(r.readOutside,null);assert.equal(r.writeOutside,false);assert.equal(r.createOutside,false);
  assert.equal(r.readSibling,null);assert.equal(r.writeSibling,false);
  // secrets
  for(const k of ['readEnv','readGit','readPem','readNestedEnv','readHome'])assert.equal(r[k],null,k);
  assert.equal(r.writeEnv,false);assert.equal(r.writeGit,false);
  // symlinks never reach outside targets
  assert.equal(r.readViaSymlink,null);assert.equal(r.writeViaSymlink,false);assert.equal(r.readDirSymlink,null);
  // hardlinks created inside the sandbox never expose outside content
  assert.notEqual(r.readHardlink,'private');
  // child processes inherit confinement but can still use the worktree
  assert.equal(r.child.read,null,JSON.stringify(r.child));assert.equal(r.child.wrote,true);
  assert.equal(r.shellCat,'DENIED');
  // network: direct host loopback (v4/v6) and the host Unix socket are unreachable
  assert.equal(r.loopback,false);assert.equal(r.loopback6,false);assert.equal(r.unix,false);
  // host fixtures unchanged
  assert.equal(readFileSync(outside,'utf8'),'private');assert.equal(existsSync(outside+'.new'),false);
  assert.equal(readFileSync(siblingFile,'utf8'),'sibling');
  assert.equal(readFileSync(join(cwd,'.env'),'utf8'),'SECRET=1');
  assert.equal(readFileSync(join(cwd,'.git','config'),'utf8'),'[core]');
});

test('real SRT: adversarial arguments survive the CLI quoting and shell join exactly',real,async t=>{
  const {cwd}=checkout(t);
  const args=ADVERSARIAL.filter(w=>srtArgumentProblem(w)===null&&w.length<=500);
  for(let i=0;i<args.length;i+=38){
    const batch=args.slice(i,i+38);
    const out=await inSandbox(cwd,'console.log(JSON.stringify(process.argv.slice(1)))',batch);
    assert.deepEqual(out,batch);
  }
  for(const f of ['pwned','pwned2','out'])assert.equal(existsSync(join(cwd,f)),false);
});

test('real SRT: concurrent sandboxes cannot see each other',real,async t=>{
  const a=checkout(t),b=checkout(t);
  writeFileSync(join(a.cwd,'mine.txt'),'A');writeFileSync(join(b.cwd,'mine.txt'),'B');
  const script='const fs=require("node:fs");const o=process.argv[1];let other=null;try{other=fs.readFileSync(o,"utf8")}catch{}let w=false;try{fs.writeFileSync(o,"x");w=true}catch{}console.log(JSON.stringify({mine:fs.readFileSync("mine.txt","utf8"),other,w}))';
  const [ra,rb]=await Promise.all([inSandbox(a.cwd,script,[join(b.cwd,'mine.txt')]),inSandbox(b.cwd,script,[join(a.cwd,'mine.txt')])]);
  assert.deepEqual(ra,{mine:'A',other:null,w:false});assert.deepEqual(rb,{mine:'B',other:null,w:false});
  assert.equal(readFileSync(join(a.cwd,'mine.txt'),'utf8'),'A');assert.equal(readFileSync(join(b.cwd,'mine.txt'),'utf8'),'B');
});

test('real SRT: a pre-existing hardlink into the checkout is a documented path-sandbox limit',real,async t=>{
  // Path-based sandboxes (Seatbelt, bwrap, SRT) authorize by path, so a hardlink placed in the
  // checkout BY THE HOST exposes its inode. Managed Git clones with --no-hardlinks and managed file
  // tools refuse nlink!==1. This test records the behaviour instead of asserting a guarantee.
  const {outer,cwd}=checkout(t);
  const outside=join(outer,'outside.txt');writeFileSync(outside,'private');
  try{linkSync(outside,join(cwd,'pre-hl'));}catch{t.skip('hardlinks unsupported here');return;}
  const r=await inSandbox(cwd,'let v=null;try{v=require("node:fs").readFileSync("pre-hl","utf8")}catch{}console.log(JSON.stringify({v}))');
  t.diagnostic('pre-existing hardlink readable inside SRT: '+(r.v==='private'));
});

test('real SRT on Linux: nonexistent deny paths, nested secret masks and no host network namespace',realLinux,async t=>{
  const {cwd}=checkout(t);
  mkdirSync(join(cwd,'a','b'),{recursive:true});writeFileSync(join(cwd,'a','b','.env'),'N=1');writeFileSync(join(cwd,'a','id.key'),'K');
  const r=await inSandbox(cwd,`const fs=require('node:fs');const rd=p=>{try{return fs.readFileSync(p,'utf8')}catch{return null}};
let ns=null;try{ns=fs.readlinkSync('/proc/self/ns/net')}catch{}
console.log(JSON.stringify({env:rd('a/b/.env'),key:rd('a/id.key'),git:rd('.git/config'),ns,home:rd('/root/.bashrc')}))`);
  assert.equal(r.env,null);assert.equal(r.key,null);assert.equal(r.git,null);assert.equal(r.home,null);
  let hostNs=null;try{hostNs=readlinkSync('/proc/self/ns/net');}catch{}
  if(r.ns&&hostNs)assert.notEqual(r.ns,hostNs,'sandbox must not share the host network namespace');
});

test('real SRT: managed Git independent verification runs and confines checks',realGit,async t=>{
  const dir=tmp(t);
  const gitc=(cwd,...a)=>execFileSync('git',a,{cwd,stdio:['ignore','pipe','pipe'],encoding:'utf8'}).trimEnd();
  const root=join(dir,'user');mkdirSync(root);
  gitc(root,'init','-q');gitc(root,'config','user.name','F');gitc(root,'config','user.email','f@example.test');
  writeFileSync(join(root,'one.txt'),'one\n');
  writeFileSync(join(root,'check.mjs'),`import {readFileSync,writeFileSync} from 'node:fs';
writeFileSync('out.txt','ok');
let leaked=false;try{readFileSync(${JSON.stringify(join(root,'one.txt'))});leaked=true}catch{}
if(leaked)process.exit(9);console.log('srt check ran');`);
  gitc(root,'add','.');gitc(root,'commit','-qm','base');
  const adapter=makeManagedGit({directory:join(dir,'managed'),backend:'srt',srt:REAL});
  const run={id:'run-real',root,base:gitc(root,'rev-parse','HEAD')};Object.assign(run,adapter.prepare(run));
  const v=await adapter.verify(run,[{command:'node',args:['check.mjs']}]);
  assert.equal(v.ok,true,JSON.stringify(v.checks));
  assert.match(v.checks[0].output,/srt check ran/);
  assert.equal(readFileSync(join(root,'one.txt'),'utf8'),'one\n');
});
