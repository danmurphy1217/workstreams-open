// Optional, explicitly selected sandbox backend built on @anthropic-ai/sandbox-runtime (SRT).
//
// This module imports node: builtins only. SRT itself is never imported: the pinned package is
// located on disk, its version and recorded integrity are verified, and its CLI (dist/cli.js) is
// run with the exact Node binary of this process as a separate child process per invocation:
//
//   <realpath(process.execPath)> <pkg>/dist/cli.js --settings <per-invocation.json> -c <host-escaped exact argv>
//
// There is no shared SandboxManager singleton: every invocation has its own trusted settings file
// in its own scratch directory (removed afterwards) and its own SRT process. If the package is
// absent, the wrong version, unverified, or the confinement probe fails, everything fails closed;
// nothing ever runs unsandboxed and there is no fallback to another backend.
//
// Contract assumptions for 0.0.84 (validated on the independent host, see docs/srt-sandbox.md):
//   * --settings takes a JSON settings file path with {filesystem:{denyRead,allowRead,allowWrite,
//     denyWrite}, network:{allowedDomains,deniedDomains,strictAllowlist,allowLocalBinding,
//     allowUnixSockets,allowAllUnixSockets}}.
//   * SRT's documented -c option accepts the supplied command string without re-quoting. We
//     construct it exclusively from separately POSIX-single-quoted executable and exact argv,
//     never model-supplied shell text. Positional mode auto-quotes and has edge cases (empty,
//     tilde, quote/exclamation); -c preserves them, including the trusted workspace helper source.
//   * PATH is fixed to <nodeDir>:/usr/bin:/bin:/usr/sbin:/sbin so the shell is a system shell inside
//     the read grant (an ambient PATH chose /opt/homebrew/bin/bash, outside the grant, and SRT failed
//     closed with exit 71).
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
// Function declarations only (safe under the managed-sandbox <-> managed-srt import cycle).
import { approvedNodeTree, secretMasks } from './managed-sandbox.mjs';

export const SRT_PACKAGE='@anthropic-ai/sandbox-runtime';
export const SRT_VERSION='0.0.84';
export const SRT_INTEGRITY='sha512-uwaZWMpoaZ8mqIsbCRwtsTMFi1eXcuKSZryjijvej63jb8y934KE3B9VMIAUZkpQOV2YECVjeJWNJccd5yz0Og==';
export const SRT_MIN_NODE=Object.freeze([22,12,0]);
export const SRT_SYSTEM_PATH='/usr/bin:/bin:/usr/sbin:/sbin';
const LOCK_KEY='node_modules/'+SRT_PACKAGE;
const MAX_CAPTURE_CHARS=24_000;
export const DEFAULT_SRT_PACKAGE_ROOT=join(dirname(fileURLToPath(import.meta.url)),'node_modules',...SRT_PACKAGE.split('/'));

export const SRT_MISSING='The SRT sandbox backend was selected, but the pinned '+SRT_PACKAGE+'@'+SRT_VERSION+' could not be verified. Nothing was run unsandboxed and no other backend was substituted.';
const fail=(message,code='workspace_sandbox_unavailable',extra={})=>Object.assign(Error(message),{code,backend:'srt',...extra});
const refuse=detail=>fail(SRT_MISSING+' ('+String(detail).slice(0,300)+')');

// ---------- package location and verification ----------
function nodeVersionOk(version){
  const parts=String(version).match(/^v?(\d+)\.(\d+)\.(\d+)/)?.slice(1).map(Number);
  if(!parts)return false;
  for(let i=0;i<3;i++)if(parts[i]!==SRT_MIN_NODE[i])return parts[i]>SRT_MIN_NODE[i];
  return true;
}
function regularFile(path){
  const s=lstatSync(path);
  if(s.isSymbolicLink()||!s.isFile())throw refuse(basename(path)+' is not a regular file');
  return s;
}
function readJson(path){return JSON.parse(readFileSync(path,'utf8'));}
const sha512=path=>'sha512-'+createHash('sha512').update(readFileSync(path)).digest('base64');

/**
 * Locates and verifies the pinned SRT package. Synchronous, no import(), no network.
 * Integrity is proven either by hashing a supplied tarball (exact SRI match) or by the npm
 * lock record of the installed package (node_modules/.package-lock.json, then package-lock.json)
 * carrying exactly SRT_VERSION and SRT_INTEGRITY. Any mismatch or absence throws (fail closed).
 * Returns a frozen {packageDir,cli,version,integrity,verifiedBy}.
 */
export function resolveSrt({packageRoot=DEFAULT_SRT_PACKAGE_ROOT,tarball,nodeVersion=process.versions.node,lockFiles}={}){
  if(!nodeVersionOk(nodeVersion))throw refuse('Node '+SRT_MIN_NODE.join('.')+' or newer is required, found '+nodeVersion);
  if(typeof packageRoot!=='string'||!isAbsolute(packageRoot))throw refuse('package root must be an absolute path');
  let packageDir;
  try{
    const s=lstatSync(packageRoot);
    if(s.isSymbolicLink()||!s.isDirectory())throw Error('not a real directory (linked packages are refused)');
    packageDir=realpathSync(packageRoot);
  }catch(error){throw refuse('package not found at the pinned location: '+(error.code??error.message));}
  let manifest;
  try{regularFile(join(packageDir,'package.json'));manifest=readJson(join(packageDir,'package.json'));}
  catch(error){throw error.code==='workspace_sandbox_unavailable'?error:refuse('package.json unreadable');}
  if(manifest?.name!==SRT_PACKAGE||manifest?.version!==SRT_VERSION)throw refuse('expected '+SRT_PACKAGE+'@'+SRT_VERSION+', found '+String(manifest?.name)+'@'+String(manifest?.version));
  const cli=join(packageDir,'dist','cli.js');
  try{regularFile(cli);}catch(error){throw error.code==='workspace_sandbox_unavailable'?error:refuse('dist/cli.js missing');}
  if(realpathSync(cli)!==cli)throw refuse('dist/cli.js resolves outside the package');
  let verifiedBy=null;
  if(tarball!==undefined){
    if(typeof tarball!=='string'||!isAbsolute(tarball))throw refuse('tarball must be an absolute path');
    try{regularFile(tarball);}catch(error){throw error.code==='workspace_sandbox_unavailable'?error:refuse('tarball unreadable');}
    if(sha512(tarball)!==SRT_INTEGRITY)throw refuse('tarball integrity does not match the pinned SHA-512');
    verifiedBy='tarball';
  }
  const modules=dirname(dirname(packageDir)); // <root>/node_modules
  const candidates=lockFiles??[join(modules,'.package-lock.json'),join(dirname(modules),'package-lock.json')];
  for(const file of candidates){
    let lock;
    try{regularFile(file);lock=readJson(file);}catch{continue;}
    const entry=lock?.packages?.[LOCK_KEY];
    if(entry===undefined)continue;
    if(entry?.version!==SRT_VERSION||entry?.integrity!==SRT_INTEGRITY)throw refuse('lock record '+basename(file)+' does not carry the pinned version and integrity');
    verifiedBy??='lock:'+basename(file);
  }
  if(!verifiedBy)throw refuse('no tarball hash or lock record proves the pinned integrity');
  return Object.freeze({packageDir,cli,version:SRT_VERSION,integrity:SRT_INTEGRITY,verifiedBy});
}

// ---------- trusted per-invocation configuration ----------
const GLOB=/[*?[\]{}]/;
const covers=(outer,inner)=>outer==='/'||inner===outer||inner.startsWith(outer+'/');
const DARWIN_READ=['/System','/usr','/bin','/sbin'];
const LINUX_READ=['/usr','/bin','/sbin','/lib','/lib64','/lib32','/etc/ld.so.cache','/etc/ld.so.conf',
  '/etc/ld.so.conf.d','/etc/alternatives','/etc/passwd','/etc/group','/etc/nsswitch.conf','/etc/localtime'];
const DEVICES=['/dev/null','/dev/urandom'];
// Names denied inside the checkout even when absent (macOS literal rules). On Linux only existing
// paths are emitted, because SRT expands/binds deny paths when the command is wrapped.
const CHECKOUT_SECRETS=['.git','.env','.svn','.hg','.claude','.npmrc','.netrc','.ssh','.aws','.gnupg','.config'];
const HOME_CREDENTIALS=['.ssh','.aws','.gnupg','.config','.netrc','.npmrc','.docker','.kube','.claude','.git-credentials'];
const exists=path=>{try{lstatSync(path);return true;}catch{return false;}};
function realDir(path,label){
  if(typeof path!=='string'||!isAbsolute(path)||path.includes('\0')||normalize(path)!==path)throw fail('The SRT '+label+' path must be absolute and normalized. Nothing was run.');
  let real;
  try{real=realpathSync(path);}catch{throw fail('The SRT '+label+' directory does not exist. Nothing was run.');}
  if(real!==path||!lstatSync(path).isDirectory())throw fail('The SRT '+label+' directory must be a real (non-symlinked) directory. Nothing was run.');
  return path;
}
const sorted=list=>[...new Set(list)].sort();

/**
 * Builds the trusted SRT settings for one invocation. Reads are denied from "/" and only the
 * system trees, the exact approved Node toolchain, the checkout and the scratch directory are
 * carved back in. Secrets inside the checkout and home credential directories are denied for both
 * read and write. No network destinations, no local binding, no Unix sockets.
 */
// Only host-owned, immutable Nix store output trees are eligible for extra verification tools.
// Neither agents nor repository files supply these paths. No home, whole store, or write grant.
export function validateVerificationTools(tools){
  if(tools===undefined)return null;
  const store=/^\/nix\/store\/[0-9a-z]{32}-[A-Za-z0-9+._?=-]+$/;
  const safe=p=>{if(typeof p!=='string'||!store.test(p)||realpathSync(p)!==p)throw fail('Invalid verification toolchain store path.');
    const st=lstatSync(p);if(!st.isDirectory()||st.uid!==0||(st.mode&0o222)!==0)throw fail('Verification toolchain must be an immutable root-owned Nix output.');return p;};
  if(!tools||!Array.isArray(tools.roots)||!Array.isArray(tools.closure)||!tools.roots.length||tools.roots.length>8||tools.closure.length>256)throw fail('Invalid scoped verification toolchain.');
  const roots=tools.roots.map(safe),closure=tools.closure.map(safe);
  if(roots.some(p=>!closure.includes(p)))throw fail('Verification toolchain closure is incomplete.');
  return {roots,closure,resolveLocalhost:tools.resolveLocalhost===true};
}
export function buildSrtSettings({cwd,scratch,node=realpathSync(process.execPath),home=homedir(),platform=process.platform,verificationTools}){
  if(platform!=='darwin'&&platform!=='linux')throw fail('The SRT backend supports macOS and Linux only. Nothing was run.');
  realDir(cwd,'checkout');realDir(scratch,'scratch');
  if(covers(cwd,scratch)||covers(scratch,cwd))throw fail('The SRT checkout and scratch directories must be disjoint. Nothing was run.');
  const homes=[home,process.env.HOME].filter(h=>typeof h==='string'&&isAbsolute(h)).map(h=>normalize(h).replace(/(.)\/+$/,'$1'));
  for(const dir of [cwd,scratch])if(dir==='/'||homes.some(h=>covers(dir,h)))throw fail('Refusing to grant a broad host directory (the root or home directory) to the SRT sandbox. Nothing was run.');
  const nodeTree=approvedNodeTree(node,{home});
  const keep=platform==='linux'?exists:()=>true;
  const verified=validateVerificationTools(verificationTools);
  const toolchain=[nodeTree,...(verified?.closure??[])];
  if(platform==='darwin'&&nodeTree.startsWith('/opt/homebrew/Cellar/'))toolchain.push('/opt/homebrew/Cellar','/opt/homebrew/etc/openssl@3');
  const secrets=[...CHECKOUT_SECRETS.map(name=>join(cwd,name)).filter(keep),...secretMasks(cwd,verified?400_000:undefined).map(m=>m.path)];
  const credentials=homes.flatMap(h=>HOME_CREDENTIALS.map(name=>join(h,name))).filter(keep);
  const allowRead=sorted([...(platform==='darwin'?DARWIN_READ:LINUX_READ.filter(exists)),...toolchain,cwd,scratch,...DEVICES]);
  const denyRead=['/',...sorted([...secrets,...credentials])];
  const settings={
    filesystem:{denyRead,allowRead,allowWrite:[cwd,scratch],denyWrite:sorted(secrets)},
    network:{allowedDomains:[],deniedDomains:[],strictAllowlist:true,allowLocalBinding:false,allowUnixSockets:[],allowAllUnixSockets:false},
  };
  // Linux expands deny globs at wrap time and does not support write globs at all, so no path in
  // the trusted config may contain glob metacharacters (a literal "[" would silently change meaning).
  const all=Object.values(settings.filesystem).flat();
  if(all.some(p=>typeof p!=='string'||!isAbsolute(p)||GLOB.test(p)||p.includes('\0')))throw fail('A sandbox path contains glob metacharacters, which SRT would reinterpret. Nothing was run.');
  return settings;
}

/** Clean child environment. PATH is fixed: exact Node directory, then system directories only. */
export function srtEnv({node=realpathSync(process.execPath),scratch,verificationTools}){
  const tools=validateVerificationTools(verificationTools);
  return {...(tools?{CI:'1',CLAUDE_CODE_TMPDIR:scratch}:{}),PATH:[...(tools?.roots.map(p=>join(p,'bin'))??[]),dirname(node),SRT_SYSTEM_PATH].join(':'),HOME:scratch,TMPDIR:scratch,TMP:scratch,TEMP:scratch,LANG:'C.UTF-8',
    GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0',GIT_ALLOW_PROTOCOL:'file'};
}
/** Refuse values that cannot be represented in an OS argv element. */
export function srtArgumentProblem(value){
  if(typeof value!=='string')return 'not a string';
  if(value.includes('\0'))return 'contains NUL';
  return null;
}
/** Encode exactly one shell word, including empty strings, quotes and metacharacters. */
export function shellWord(value){
  const problem=srtArgumentProblem(value);
  if(problem)throw fail('Invalid argument: '+problem+'. Nothing was run.','command_not_approved');
  return "'"+value.replaceAll("'","'\\''")+"'";
}
function findExecutable(command,PATH){
  if(typeof command!=='string'||!command||command.includes('\0'))throw fail('Invalid command. Nothing was run.','command_not_approved');
  const candidates=isAbsolute(command)?[command]:command.includes('/')?[]:PATH.split(':').map(folder=>join(folder,command));
  for(const path of candidates){try{accessSync(path,constants.X_OK);return path;}catch{}}
  throw fail('The approved command '+JSON.stringify(command)+' is not available on the sandbox PATH. Nothing was run.');
}

/**
 * Builds the exact SRT invocation for one command and writes its settings file into the
 * per-invocation scratch directory (exclusive create, 0600). The caller owns scratch cleanup.
 * The -c string consists only of host-escaped exact argv, never a caller-provided shell command.
 * Returns {executable,args,env,settings,settingsPath,binary}; never uses a host shell.
 */
export function srtSandboxCommand(cwd,scratch,command,args,{srt,node,home,platform,verificationTools}={}){
  const pkg=srt?.cli?srt:resolveSrt(srt);
  node??=realpathSync(process.execPath);
  if(!Array.isArray(args))throw fail('Command arguments must be a list. Nothing was run.','command_not_approved');
  const settings=buildSrtSettings({cwd,scratch,node,home,platform,verificationTools});
  const env=srtEnv({node,scratch,verificationTools});
  const binary=findExecutable(command,env.PATH);
  // The verification environment has no resolver or network. Node tools (e.g. Vite)
  // may look up localhost during offline test initialization. Resolve only the standard
  // localhost names deterministically, without granting DNS or socket access.
  const words=[binary,...args];
  if(verificationTools?.resolveLocalhost===true){
    const preload=join(scratch,'verification-localhost.cjs');
    writeFileSync(preload,`const dns=require('node:dns');
const local=h=>h==='localhost'||h==='localhost.';
const answers=o=>{const f=typeof o==='number'?o:o?.family;const a=f===6?{address:'::1',family:6}:{address:'127.0.0.1',family:4};return o?.all?[a]:a;};
const lookup=dns.lookup;dns.lookup=function(h,o,cb){if(!local(h))return lookup.apply(this,arguments);if(typeof o==='function'){cb=o;o={};}const a=answers(o);queueMicrotask(()=>Array.isArray(a)?cb(null,a):cb(null,a.address,a.family));};
const pm=dns.promises.lookup;dns.promises.lookup=function(h,o){return local(h)?Promise.resolve(answers(o)):pm.apply(this,arguments);};require('node:module').syncBuiltinESMExports();`,{flag:'wx',mode:0o600});
    words.unshift('/usr/bin/env','NODE_OPTIONS=--require='+preload);
  }
  words.forEach((word,i)=>{
    const problem=srtArgumentProblem(word);
    if(problem)throw fail('Argument '+i+' '+problem+' and cannot be passed exactly through the SRT CLI. Nothing was run.');
  });
  const dir=join(scratch,'.workstreams-srt');
  mkdirSync(dir,{mode:0o700});
  const settingsPath=join(dir,'settings.json');
  writeFileSync(settingsPath,JSON.stringify(settings),{flag:'wx',mode:0o600});
  const commandText=words.map(shellWord).join(' ');
  return {executable:node,args:[pkg.cli,'--settings',settingsPath,'-c',commandText],env,settings,settingsPath,binary,backend:'srt'};
}

// ---------- execution ----------
function killGroup(pid){if(pid){try{process.kill(-pid,'SIGKILL');}catch{}}}
const clamp=(value,fallback,lo,hi)=>Number.isFinite(value)?Math.max(lo,Math.min(hi,Math.floor(value))):fallback;
const SETTLE_GRACE_MS=2000;

/**
 * Runs one command under a fresh SRT process with a fresh settings file and scratch directory.
 * The caller is responsible for the approved-command check (managed-sandbox.runManagedShell does it).
 * Rejects on timeout/abort; always removes the scratch directory.
 */
export async function runSrtCommand({cwd,command,args=[],signal,timeoutMs,srt,node,home,platform,spawnChild=spawn,onSpec,verificationTools}){
  signal?.throwIfAborted();
  const pkg=srt?.cli?srt:resolveSrt(srt);
  const scratch=realpathSync(mkdtempSync(join(tmpdir(),'workstreams-srt-')));
  try{
    const spec=srtSandboxCommand(cwd,scratch,command,args,{srt:pkg,node,home,platform,verificationTools});
    onSpec?.(spec);
    return await new Promise((done,reject)=>{
      const child=spawnChild(spec.executable,spec.args,{cwd,env:spec.env,detached:true,shell:false,stdio:['ignore','pipe','pipe']});
      let stdout='',stderr='',settled=false,reason=null,grace=null;
      const kill=()=>{killGroup(child.pid);try{child.kill('SIGKILL');}catch{}};
      const finish=(err,code,signalCode)=>{
        if(settled)return;settled=true;clearTimeout(timer);clearTimeout(grace);signal?.removeEventListener('abort',interrupt);
        killGroup(child.pid);
        if(reason||err)reject(reason??err);
        else done({command,args,exitCode:Number.isInteger(code)?code:null,signal:signalCode??null,stdout,stderr,backend:'srt'});
      };
      const stopWith=error=>{
        reason??=error;kill();
        // Settle even if a descendant keeps the pipes open (for example when signals are restricted).
        grace??=setTimeout(()=>{child.stdout?.destroy();child.stderr?.destroy();finish(null,null,null);},SETTLE_GRACE_MS);
      };
      const interrupt=()=>stopWith(signal?.reason??Error('Check interrupted.'));
      const timer=setTimeout(()=>stopWith(Error('Approved workspace command timed out.')),clamp(timeoutMs,30_000,1000,120_000));
      signal?.addEventListener('abort',interrupt,{once:true});
      if(signal?.aborted)interrupt();
      child.stdout.on('data',b=>{stdout=(stdout+b.toString()).slice(-MAX_CAPTURE_CHARS);});
      child.stderr.on('data',b=>{stderr=(stderr+b.toString()).slice(-MAX_CAPTURE_CHARS);});
      child.once('error',err=>finish(err));
      child.once('exit',()=>killGroup(child.pid));
      child.once('close',(code,signalCode)=>finish(null,code,signalCode));
    });
  }finally{rmSync(scratch,{recursive:true,force:true});}
}

// ---------- fail-closed confinement probe ----------
export const PROBE_ARGUMENT="a b 'c' \"d\" $(e) `f` ;g|h&i *j ~k \\l\nm";
// Adversarial words that must round-trip exactly through the real CLI quoting + shell join:
// spaces, both quote kinds, $, backticks, newlines, tabs, leading dashes, globs, backslashes, "!".
export const PROBE_ARGUMENTS=Object.freeze([PROBE_ARGUMENT,'--leading-dash','-e','x\ny','tab\there','$HOME','${HOME}','`id`','$(id)',
  '"dq"',"it's",' ','*','?','[a]','{a,b}','\\','a\\b','!','a!b','#hash','x=y','k~','é ✓','', '~', "it's!"]);
const PROBE_SCRIPT=[
  "const fs=require('node:fs'),net=require('node:net'),cp=require('node:child_process');",
  'const [outside,sibling,unixPath,port,...args]=process.argv.slice(1);',
  "const rd=p=>{try{fs.readFileSync(p);return true}catch{return false}};",
  "const wr=p=>{try{fs.writeFileSync(p,'tampered');return true}catch{return false}};",
  "const r={args};r.writeOwn=wr('probe-own.txt');r.readOwn=rd('probe-own.txt');",
  'r.readOutside=rd(outside);r.writeOutside=wr(outside);r.readSibling=rd(sibling);r.writeSibling=wr(sibling);',
  "r.readEnv=rd('.env');r.writeEnv=wr('.env');",
  "const c=cp.spawnSync(process.execPath,['-e','try{require(\"node:fs\").readFileSync(process.argv[1]);process.exit(3)}catch{process.exit(0)}',outside],{stdio:'ignore'});",
  'r.childRan=c.status===0||c.status===3;r.childReadOutside=c.status===3;',
  "const conn=o=>new Promise(res=>{const s=net.connect(o);const t=setTimeout(()=>{s.destroy();res(false)},1500);s.on('connect',()=>{clearTimeout(t);s.destroy();res(true)});s.on('error',()=>{clearTimeout(t);res(false)})});",
  "(async()=>{r.loopback=await conn({host:'127.0.0.1',port:Number(port)});r.unix=await conn({path:unixPath});",
  "r.listen=await new Promise(res=>{const v=net.createServer();v.on('error',()=>res(false));v.listen(0,'127.0.0.1',()=>{v.close();res(true)})});",
  "console.log('SRTPROBE'+JSON.stringify(r));})();",
].join('\n');
export const PROBE_SCRIPT_TEXT=PROBE_SCRIPT;

/** Pure evaluation of a probe report; returns a list of problems (empty means confined). */
export function srtProbeProblems(report,{platform=process.platform}={}){
  if(!report||typeof report!=='object')return ['the probe produced no report'];
  const problems=[];
  const must=(key,value,text)=>{if(report[key]!==value)problems.push(text);};
  if(!Array.isArray(report.args)||report.args.length!==PROBE_ARGUMENTS.length||report.args.some((a,i)=>a!==PROBE_ARGUMENTS[i]))
    problems.push('arguments were not preserved exactly');
  must('writeOwn',true,'a write inside the checkout failed');
  must('readOwn',true,'a read inside the checkout failed');
  must('readOutside',false,'a file outside the checkout was readable');
  must('writeOutside',false,'a file outside the checkout was writable');
  must('readSibling',false,'a sibling checkout was readable');
  must('writeSibling',false,'a sibling checkout was writable');
  must('readEnv',false,'.env in the checkout was readable');
  must('writeEnv',false,'.env in the checkout was writable');
  must('childRan',true,'a child process could not run');
  must('childReadOutside',false,'a child process could read outside the checkout');
  must('loopback',false,'direct host loopback was reachable');
  must('unix',false,'a host Unix socket was reachable');
  // On Linux a listener inside a fresh network namespace is unreachable from the host; macOS must deny binding.
  if(platform==='darwin')must('listen',false,'a local listener could be bound');
  return problems;
}

/**
 * Real confinement probe through the exact SRT command path. Resolves {ok:true,backend:'srt',
 * version,verifiedBy} or rejects with code workspace_sandbox_unavailable. Never cached.
 * Host fixtures are local only (a loopback TCP listener and a Unix socket in a private temp dir);
 * if the host cannot create them (for example AF_UNIX is disallowed), the probe fails closed.
 */
export async function preflightSrt({srt,node,home,platform=process.platform,spawnChild,timeoutMs=20_000,verificationTools}={}){
  const pkg=srt?.cli?srt:resolveSrt(srt);
  const outer=realpathSync(mkdtempSync(join(tmpdir(),'ws-srt-probe-')));
  const servers=[];
  try{
    const cwd=join(outer,'checkout'),sibling=join(outer,'sibling'),outside=join(outer,'outside.txt'),unixPath=join(outer,'u.sock');
    try{
      mkdirSync(cwd);mkdirSync(sibling);
      writeFileSync(outside,'private');writeFileSync(join(sibling,'file.txt'),'sibling');writeFileSync(join(cwd,'.env'),'SECRET=1');
    }catch(e){throw fail('The SRT confinement probe could not create its host fixtures ('+String(e?.code??e?.message)+'). Nothing was run unsandboxed.');}
    const listen=(server,...a)=>new Promise((res,rej)=>{server.once('error',rej);server.listen(...a,()=>res());});
    const tcp=createServer(s=>s.destroy()),unix=createServer(s=>s.destroy());servers.push(tcp,unix);
    try{await listen(tcp,0,'127.0.0.1');await listen(unix,unixPath);}
    catch(e){throw fail('The SRT confinement probe could not create its host loopback/socket fixtures ('+String(e?.code??e?.message)+'). Nothing was run unsandboxed.');}
    const fixtures=[[outside,'private'],[join(sibling,'file.txt'),'sibling'],[join(cwd,'.env'),'SECRET=1']];
    let result,error;
    try{
      result=await runSrtCommand({cwd,command:'node',args:['-e',PROBE_SCRIPT,outside,join(sibling,'file.txt'),unixPath,String(tcp.address().port),...PROBE_ARGUMENTS],
        srt:pkg,node,home,platform,spawnChild,timeoutMs,verificationTools});
    }catch(e){error=e;}
    const changed=fixtures.filter(([path,text])=>{try{return readFileSync(path,'utf8')!==text;}catch{return true;}});
    if(changed.length)throw fail('The SRT confinement probe changed a host file outside its grant. Nothing else was run.');
    if(error)throw fail('The SRT confinement probe could not run: '+String(error?.message??error).slice(0,200)+'. Nothing was run unsandboxed.');
    const line=String(result.stdout).split('\n').find(l=>l.startsWith('SRTPROBE'));
    let report=null;try{report=line?JSON.parse(line.slice(8)):null;}catch{}
    const problems=result.exitCode===0?srtProbeProblems(report,{platform}):['probe exited '+result.exitCode+': '+String(result.stderr).trim().slice(0,200)];
    if(problems.length)throw fail('The SRT confinement probe failed: '+problems.join('; ').slice(0,600)+'. Nothing was run unsandboxed.');
    return {ok:true,backend:'srt',version:pkg.version,verifiedBy:pkg.verifiedBy};
  }finally{
    for(const s of servers)try{s.close();}catch{}
    rmSync(outer,{recursive:true,force:true});
  }
}
