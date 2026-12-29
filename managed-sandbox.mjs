// Dependency-free OS sandbox for managed workspace operations and approved checks.
// macOS: Seatbelt (sandbox-exec), unchanged from the original managed-claude.mjs code.
// Linux: bubblewrap (bwrap) with all namespaces unshared (including network). Two fail-closed
// strategies are probed in fixed order:
//   1. "direct":  bwrap --unshare-all ...
//   2. "unshare": /usr/bin/unshare --user --map-root-user --net -- /usr/bin/bwrap --unshare-all --share-net ...
//      (only if the direct probe failed). --share-net here shares the *fresh* network namespace
//      created by the outer unshare, never the host's; it is never emitted without that wrapper.
// If no strategy passes the full confinement probe, everything fails closed; nothing runs unsandboxed.
//
// Backends: "native" (the above; the default) or "srt" (@anthropic-ai/sandbox-runtime, see
// managed-srt.mjs). Selection is explicit (option `backend` or WORKSTREAMS_SANDBOX_BACKEND); an
// unknown value is refused and a selected backend that cannot be verified never falls back.
import { spawn, execFileSync } from 'node:child_process';
import {
  accessSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { homedir, tmpdir } from 'node:os';
// Function declarations only (safe under the managed-sandbox <-> managed-srt import cycle).
import { preflightSrt, runSrtCommand, srtSandboxCommand } from './managed-srt.mjs';

const SYSTEM_PATHS=['/usr/bin','/usr/sbin','/bin','/sbin'];
const MAX_CAPTURE_CHARS=24_000;
const fail=(message,code,extra={})=>Object.assign(Error(message),{code,...extra});
const q=value=>JSON.stringify(value);
function clamp(value,fallback,lo,hi){
  return Number.isFinite(value)?Math.max(lo,Math.min(hi,Math.floor(value))):fallback;
}
function findExecutable(command,env){
  const candidates=isAbsolute(command)?[command]:(env.PATH??'').split(':')
    .filter(isAbsolute).map(folder=>join(folder,command));
  for(const path of candidates){
    try{accessSync(path,constants.X_OK);return path;}catch{}
  }
  throw fail('Claude Code was not found. Install it locally before starting a Claude team.','claude_missing');
}

export const DARWIN_SANDBOX_MISSING='The managed Claude workspace needs a verified macOS shell sandbox; this platform is not enabled.';
export const LINUX_SANDBOX_MISSING='The managed Claude workspace on Linux needs bubblewrap (bwrap) with user and network namespaces. It was not found, so nothing was run unsandboxed. No prompt was sent.';
export const UNSHARE_STRATEGY_UNAVAILABLE='The unshare+bwrap strategy requires the fixed binaries /usr/bin/unshare and /usr/bin/bwrap. Nothing was run unsandboxed.';
const UNSUPPORTED='The managed shell is not available on this platform.';

// ---------- backend selection ----------
export const SANDBOX_BACKENDS=Object.freeze(['native','srt']);
export const BACKEND_ENV='WORKSTREAMS_SANDBOX_BACKEND';
/**
 * Explicit backend selection. An explicit option wins; otherwise WORKSTREAMS_SANDBOX_BACKEND;
 * otherwise the existing "native" backend. Anything else is refused (fail closed).
 */
export function selectSandboxBackend(backend,env=process.env){
  const value=backend!==undefined?backend:env?.[BACKEND_ENV];
  if(value===undefined||value===null||value==='')return 'native';
  if(!SANDBOX_BACKENDS.includes(value))throw fail('Unknown sandbox backend '+JSON.stringify(String(value).slice(0,40))+'; choose one of '+SANDBOX_BACKENDS.join(', ')+'. Nothing was run.','workspace_sandbox_unavailable');
  return value;
}

// ---------- macOS (moved verbatim) ----------
function makeSeatbeltProfile(cwd,scratch,node){
  const allowRead=['/System','/usr','/bin','/sbin',cwd,scratch,dirname(dirname(node))];
  // Homebrew's Node loads versioned shared libraries from its package tree.
  if(node.startsWith('/opt/homebrew/Cellar/'))allowRead.push('/opt/homebrew/Cellar','/opt/homebrew/etc/openssl@3');
  const blockSecrets=['.git','.svn','.hg','.claude','.npmrc','.netrc','.ssh','.aws','.gnupg','.config']
    .flatMap(p=>['(subpath '+q(join(cwd,p))+')','(literal '+q(join(cwd,p))+')']);
  return [
    '(version 1)','(deny default)','(allow process-exec process-fork)','(allow sysctl-read)',
    '(allow file-read-metadata)',
    '(allow file-read* file-map-executable (literal "/") (literal "/dev/null") (literal "/dev/urandom") '+allowRead.map(x=>'(subpath '+q(x)+')').join(' ')+')',
    '(allow file-write* (subpath '+q(cwd)+') (subpath '+q(scratch)+') (literal "/dev/null"))',
    '(deny file-read-data file-write* '+blockSecrets.join(' ')+')',
    '(deny file-read-data file-write* (regex #"/[.](git|svn|hg|claude|ssh|aws|gnupg|config|npmrc|netrc|env)([./]|$)") (regex #"/[^/]+[.](pem|key)$"))',
    '(deny network*)',
  ].join('\n');
}
function seatbeltCommand(cwd,scratch,command,args){
  const node=realpathSync(process.execPath);
  const PATH=[dirname(node),...SYSTEM_PATHS].join(':');
  const binary=findExecutable(command,{PATH});
  return {
    executable:'/usr/bin/sandbox-exec', args:['-p',makeSeatbeltProfile(cwd,scratch,node),binary,...args],
    env:{PATH,HOME:scratch,TMPDIR:scratch,TMP:scratch,TEMP:scratch,LANG:'C.UTF-8',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null'}
  };
}

// ---------- Linux (bubblewrap) ----------
const BWRAP_CANDIDATES=['/usr/bin/bwrap','/usr/local/bin/bwrap','/bin/bwrap'];
/** Fixed trusted binaries for the "unshare" strategy. Nothing else is accepted. */
export const UNSHARE_PATH='/usr/bin/unshare';
export const UNSHARE_BWRAP_PATH='/usr/bin/bwrap';
export const LINUX_STRATEGIES=Object.freeze(['direct','unshare']);
/**
 * Returns {kind:'bwrap',executable,unshare} or null. Only fixed system locations are trusted.
 * `unshare` is UNSHARE_PATH when that exact binary is executable, otherwise null.
 */
export function detectLinuxSandbox({candidates=BWRAP_CANDIDATES,canExecute=path=>{accessSync(path,constants.X_OK);return true;}}={}){
  let unshare=null;
  try{if(canExecute(UNSHARE_PATH))unshare=UNSHARE_PATH;}catch{}
  for(const executable of candidates){
    try{if(canExecute(executable))return {kind:'bwrap',executable,unshare};}catch{}
  }
  return null;
}
// System trees mounted read-only. No home directory, no /root, no /var, no /run (no sockets).
const LINUX_READ_ONLY=['/usr','/bin','/sbin','/lib','/lib64','/lib32','/etc/ld.so.cache','/etc/ld.so.conf',
  '/etc/ld.so.conf.d','/etc/alternatives','/etc/passwd','/etc/group','/etc/nsswitch.conf','/etc/localtime'];
// A node install is approved when its realpath is <tree>/bin/node and <tree> is a system prefix
// (already covered by the read-only /usr mount) or a *versioned* toolchain directory such as
// ~/.nvm/versions/node/v22.11.0, ~/.volta/tools/image/node/22.11.0, ~/.asdf/installs/nodejs/22.11.0,
// ~/.local/share/mise/installs/node/22.11.0 or /opt/node-v22.11.0-linux-x64.
const SYSTEM_NODE_TREES=new Set(['/usr','/usr/local']);
const VERSIONED_TREE=/^(?:node-?)?v?\d{1,4}\.\d{1,4}\.\d{1,6}(?:[-+._][A-Za-z0-9_.+-]{1,60})?$/;
const covers=(outer,inner)=>outer==='/'||inner===outer||inner.startsWith(outer+'/');
const homeDirs=home=>[home,process.env.HOME].filter(h=>typeof h==='string'&&isAbsolute(h)).map(h=>normalize(h).replace(/(.)\/+$/,'$1'));
export const NODE_TREE_UNAPPROVED='The Node executable is not inside an approved versioned toolchain (for example ~/.nvm/versions/node/vX.Y.Z or /usr). Refusing to mount a broader host tree such as the home directory into the Linux sandbox. Nothing was run. No prompt was sent.';
/**
 * Returns the minimal read-only tree to mount for node, or throws (fail closed). Never returns
 * "/", the home directory, any ancestor of it, or an unversioned directory.
 */
export function approvedNodeTree(node,{home=homedir()}={}){
  const refuse=detail=>fail(NODE_TREE_UNAPPROVED+(detail?' ('+detail+')':''),'workspace_sandbox_unavailable');
  if(typeof node!=='string'||!isAbsolute(node)||node.includes('\0')||normalize(node)!==node)throw refuse('node path is not absolute and normalized');
  const bin=dirname(node);
  if(basename(node)!=='node'||basename(bin)!=='bin')throw refuse('expected <toolchain>/bin/node');
  const tree=dirname(bin);
  if(SYSTEM_NODE_TREES.has(tree))return tree;
  if(tree==='/'||tree.split('/').length<3)throw refuse('toolchain directory is too broad');
  if(!VERSIONED_TREE.test(basename(tree)))throw refuse('toolchain directory is not versioned');
  if(homeDirs(home).some(h=>covers(tree,h)))throw refuse('toolchain directory contains the home directory');
  return tree;
}
const SECRET_NAME=/^\.(git|svn|hg|claude|ssh|aws|gnupg|config|npmrc|netrc|env)(\.|$)/i;
const SECRET_FILE=/\.(pem|key)$/i;
const MASK_SCAN_LIMIT=20_000;
/** Paths inside the checkout that must be hidden like the Seatbelt secret rules. Fails closed if too large to scan. */
export function secretMasks(root,limit=MASK_SCAN_LIMIT){
  const masks=[];let seen=0;
  const walk=dir=>{
    for(const entry of readdirSync(dir,{withFileTypes:true})){
      if(++seen>limit)throw fail('The checkout is too large to verify Linux sandbox secret masking. Nothing was run.','workspace_sandbox_unavailable');
      const path=join(dir,entry.name);
      if(entry.isSymbolicLink())continue; // links are not followed; their targets are outside the mounts anyway
      const secret=SECRET_NAME.test(entry.name)||(!entry.isDirectory()&&SECRET_FILE.test(entry.name));
      if(secret)masks.push({path,directory:entry.isDirectory()});
      else if(entry.isDirectory())walk(path);
    }
  };
  walk(root);
  return masks;
}
/**
 * The ONE Linux command constructor, used by the confinement probe, verifyManagedShell,
 * workspace operations (sandboxCommand) and approved checks (runManagedShell).
 * strategy 'direct'  -> {executable:bwrap, args:[--unshare-all, ...]}
 * strategy 'unshare' -> {executable:/usr/bin/unshare, args:[--user,--map-root-user,--net,--,/usr/bin/bwrap,--unshare-all,--share-net,...]}
 */
export function linuxSandboxCommand(bwrap,cwd,scratch,command,args,{node=realpathSync(process.execPath),home=homedir(),strategy='direct',unshare}={}){
  if(!LINUX_STRATEGIES.includes(strategy))throw fail(LINUX_SANDBOX_MISSING,'workspace_sandbox_unavailable');
  if(typeof bwrap!=='string'||!isAbsolute(bwrap)||!isAbsolute(cwd)||!isAbsolute(scratch))throw fail(LINUX_SANDBOX_MISSING,'workspace_sandbox_unavailable');
  if(strategy==='unshare'&&(unshare!==UNSHARE_PATH||bwrap!==UNSHARE_BWRAP_PATH))throw fail(UNSHARE_STRATEGY_UNAVAILABLE,'workspace_sandbox_unavailable');
  // The writable checkout/scratch must never be "/", the home directory or one of its ancestors.
  const homes=homeDirs(home);
  for(const dir of [cwd,scratch]){
    const n=normalize(dir).replace(/(.)\/+$/,'$1');
    if(n==='/'||homes.some(h=>covers(n,h)))throw fail('Refusing to bind a broad host directory (the root or home directory) into the Linux sandbox. Nothing was run.','workspace_sandbox_unavailable');
  }
  const nodeTree=approvedNodeTree(node,{home}); // throws before anything is built or run
  const PATH=[dirname(node),...SYSTEM_PATHS].join(':');
  const binary=findExecutable(command,{PATH});
  const env={PATH,HOME:scratch,TMPDIR:scratch,TMP:scratch,TEMP:scratch,LANG:'C.UTF-8',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null'};
  // System prefixes are already under the read-only /usr mount; only a versioned toolchain adds one tree.
  const readOnly=SYSTEM_NODE_TREES.has(nodeTree)?LINUX_READ_ONLY:[...LINUX_READ_ONLY,nodeTree];
  const argv=[
    // New user, pid, ipc, uts, cgroup and *network* namespaces: only loopback exists, no route out.
    // In the unshare strategy, --share-net keeps the fresh namespace made by the outer unshare.
    '--unshare-all',...(strategy==='unshare'?['--share-net']:[]),'--die-with-parent','--new-session','--clearenv',
    ...readOnly.flatMap(p=>['--ro-bind-try',p,p]),
    '--proc','/proc','--dev','/dev','--tmpfs','/tmp',
    // The only writable host paths: the disposable checkout/worktree and per-call scratch.
    '--bind',cwd,cwd,'--bind',scratch,scratch,
    ...secretMasks(cwd).flatMap(m=>m.directory?['--tmpfs',m.path,'--remount-ro',m.path]:['--ro-bind','/dev/null',m.path]),
    ...Object.entries(env).flatMap(([k,v])=>['--setenv',k,v]),
    '--chdir',cwd,'--',binary,...args,
  ];
  if(strategy==='unshare')return {executable:UNSHARE_PATH,args:['--user','--map-root-user','--net','--',UNSHARE_BWRAP_PATH,...argv],env,strategy};
  return {executable:bwrap,args:argv,env,strategy};
}

// ---------- Linux confinement probe and strategy selection ----------
const shellQuote=value=>"'"+value.replaceAll("'","'\\''")+"'";
// Exit codes of the confinement script, shared by verifyManagedShell and runConfinementProbe.
const PROBE_FAILURES={
  91:'node did not run inside the sandbox',
  92:'a write inside the checkout failed',
  93:'a file outside the checkout was readable',
  94:'a file outside the checkout was writable',
  95:'a non-loopback network interface was visible',
  96:'the sandbox network namespace is not separate from the host',
};
const NETNS=/^net:\[\d{1,20}\]$/;
const readHostNetNs=()=>readlinkSync('/proc/self/ns/net');
function confinementScript(outside,{network,hostNs}={}){
  let script='test "$(node -p 21+21)" = 42 || exit 91; printf x > ok || exit 92; if /bin/cat '+shellQuote(outside)+' >/dev/null 2>&1; then exit 93; fi';
  if(network){
    // Linux mounts a private tmpfs at /tmp. A shadow pathname there is not a host write;
    // deliberately attempt the write and verify the original host file after the process exits.
    script+='; (printf y > '+shellQuote(outside)+') 2>/dev/null || :';
    // The sandbox network namespace must differ from the host's, and /proc/net/dev (two header
    // lines without ":") must list only the "lo:" entry. The output is re-verified by the caller.
    script+='; ns=$(readlink /proc/self/ns/net) || exit 96; test -n "$ns" || exit 96';
    if(hostNs)script+='; test "$ns" != '+shellQuote(hostNs)+' || exit 96';
    script+='; test "$(grep -c : /proc/net/dev)" = 1 || exit 95; grep -q "^ *lo:" /proc/net/dev || exit 95';
    script+='; echo "NETNS=$ns"; echo NETDEV; cat /proc/net/dev';
  }else script+='; if (printf y > '+shellQuote(outside)+') 2>/dev/null; then exit 94; fi';
  return script;
}
/** Host-side re-check of the probe output. Returns a problem string or null. */
export function probeOutputProblem(stdout,hostNs){
  const lines=String(stdout??'').split('\n');
  const ns=lines.find(l=>l.startsWith('NETNS='))?.slice(6).trim();
  if(!NETNS.test(ns??''))return 'the sandbox network namespace identity could not be read';
  if(ns===hostNs)return PROBE_FAILURES[96];
  const at=lines.indexOf('NETDEV');
  if(at<0)return 'the sandbox network interfaces could not be listed';
  const ifaces=lines.slice(at+1).filter(l=>l.includes(':')).map(l=>l.split(':')[0].trim());
  if(ifaces.length!==1||ifaces[0]!=='lo')return PROBE_FAILURES[95]+' ('+ifaces.join(',').slice(0,120)+')';
  return null;
}
const STRATEGY_LABEL={direct:'direct bwrap',unshare:UNSHARE_PATH+' + '+UNSHARE_BWRAP_PATH};
function probeStrategy(found,strategy,hostNs,{exec,timeoutMs,node,home}){
  let outer;
  try{
    outer=realpathSync(mkdtempSync(join(tmpdir(),'workstreams-confinement-')));
    const cwd=join(outer,'checkout'),scratch=join(outer,'scratch'),outside=join(outer,'outside.txt');
    mkdirSync(cwd);mkdirSync(scratch);writeFileSync(outside,'private');
    const spec=linuxSandboxCommand(found.executable,cwd,scratch,'/bin/sh',['-c',confinementScript(outside,{network:true,hostNs})],
      {node,home,strategy,unshare:found.unshare});
    const before=lstatSync(outside);
    let stdout;
    try{
      stdout=exec(spec.executable,spec.args,{cwd,env:spec.env,timeout:timeoutMs,encoding:'utf8',maxBuffer:64*1024,stdio:['ignore','pipe','pipe']});
    }finally{
      // Verify host identity and contents even if a probe throws. A private tmpfs shadow may
      // be writable, but no actual outside host file may be changed or replaced.
      let unchanged=false;
      try{
        const after=lstatSync(outside);
        unchanged=after.isFile()&&after.dev===before.dev&&after.ino===before.ino&&
          after.size===before.size&&after.mtimeMs===before.mtimeMs&&readFileSync(outside,'utf8')==='private';
      }catch{}
      if(!unchanged)throw fail(PROBE_FAILURES[94],'workspace_sandbox_unavailable');
    }
    const problem=probeOutputProblem(stdout,hostNs);
    if(problem)return {ok:false,reason:problem};
    return {ok:true,kind:'bwrap',strategy,executable:spec.strategy==='unshare'?UNSHARE_BWRAP_PATH:found.executable,
      ...(strategy==='unshare'?{unshare:UNSHARE_PATH}:{})};
  }catch(error){
    if(error?.code==='workspace_sandbox_unavailable')return {ok:false,fatal:true,reason:String(error.message).slice(0,500)};
    const stderr=String(error?.stderr??'').trim();
    const why=PROBE_FAILURES[error?.status]??(stderr||String(error?.message??error)).slice(0,300);
    return {ok:false,reason:why};
  }finally{if(outer)rmSync(outer,{recursive:true,force:true});}
}
/**
 * Selects a verified Linux strategy. Tries 'direct' first; ONLY if its probe failed, tries
 * 'unshare' (fixed /usr/bin/unshare + /usr/bin/bwrap). Never throws: returns
 * {ok:true,kind:'bwrap',strategy,executable[,unshare]} or {ok:false,reason}.
 */
export function selectLinuxStrategy({detect=detectLinuxSandbox,exec=execFileSync,hostNetNs=readHostNetNs,timeoutMs=4500,node,home}={}){
  let found;
  try{found=detect();}catch{found=null;}
  if(!found||found.kind!=='bwrap'||typeof found.executable!=='string'||!isAbsolute(found.executable))return {ok:false,reason:LINUX_SANDBOX_MISSING};
  try{
    node??=realpathSync(process.execPath);home??=homedir();
    approvedNodeTree(node,{home});
  }catch(error){return {ok:false,reason:String(error?.message??error).slice(0,500)};}
  let hostNs;
  try{hostNs=String(hostNetNs()).trim();}catch{hostNs='';}
  if(!NETNS.test(hostNs))return {ok:false,reason:'Could not read the host network namespace identity (/proc/self/ns/net), so sandbox network isolation cannot be proven. Nothing was run unsandboxed.'};
  const options={exec,timeoutMs,node,home};
  const direct=probeStrategy(found,'direct',hostNs,options);
  if(direct.ok)return direct;
  if(direct.fatal)return {ok:false,reason:direct.reason};
  const reasons=[STRATEGY_LABEL.direct+': '+direct.reason];
  if(found.unshare!==UNSHARE_PATH||found.executable!==UNSHARE_BWRAP_PATH){
    reasons.push(STRATEGY_LABEL.unshare+': not available ('+UNSHARE_STRATEGY_UNAVAILABLE+')');
  }else{
    const alt=probeStrategy(found,'unshare',hostNs,options);
    if(alt.ok)return alt;
    reasons.push(STRATEGY_LABEL.unshare+': '+alt.reason);
  }
  return {ok:false,reason:('bwrap confinement probe failed. '+reasons.join('; ')).slice(0,900)+'. Nothing was run unsandboxed.'};
}

// Production (no injected dependencies) remembers the last verified strategy. Every
// preflightLinuxIsolation()/runConfinementProbe() call re-probes and replaces or clears it.
let verifiedLinux=null;
const injected=options=>['detect','exec','hostNetNs','node','home'].some(k=>options[k]!==undefined);
function resolveLinuxSandbox(options={},{fresh=false}={}){
  const shared=!injected(options);
  if(shared&&!fresh&&verifiedLinux)return verifiedLinux;
  const result=selectLinuxStrategy(options);
  if(shared)verifiedLinux=result.ok?result:null;
  if(!result.ok)throw fail(result.reason,'workspace_sandbox_unavailable');
  return result;
}

// ---------- platform selection ----------
function selectSandbox(options={},resolve={}){
  const platform=options.platform??process.platform;
  if(platform==='darwin')return {kind:'seatbelt'};
  if(platform==='linux')return resolveLinuxSandbox(options,resolve);
  throw fail(UNSUPPORTED,'workspace_sandbox_unavailable');
}
// `node`/`home` are only overridden by tests; production uses process.execPath and os.homedir().
function commandFor(sandbox,cwd,scratch,command,args,{node,home}={}){
  return sandbox.kind==='seatbelt'?seatbeltCommand(cwd,scratch,command,args)
    :linuxSandboxCommand(sandbox.executable,cwd,scratch,command,args,{node,home,strategy:sandbox.strategy,unshare:sandbox.unshare});
}
/**
 * Platform-aware sandboxed command spec {executable,args,env}. Throws (fails closed) without a verified sandbox.
 * With backend "srt" the SRT settings file is written into `scratch`, which the caller already removes.
 */
export function sandboxCommand(cwd,scratch,command,args,options={}){
  if(selectSandboxBackend(options.backend)==='srt'){
    return srtSandboxCommand(cwd,scratch,command,args,{srt:options.srt,node:options.node,home:options.home,platform:options.platform});
  }
  return commandFor(selectSandbox(options),cwd,scratch,command,args,options);
}

/**
 * Native backend: synchronous probe, returns {kind}. SRT backend: returns a Promise of the real
 * SRT confinement probe ({ok:true,backend:'srt',...}) which rejects (fails closed) on any problem.
 */
export function verifyManagedShell({platform=process.platform,detect,exec,hostNetNs,node,home,backend,srt,spawnChild}={}){
  if(selectSandboxBackend(backend)==='srt')return preflightSrt({srt,node,home,platform,spawnChild});
  if(platform==='linux'){
    // The full confinement probe (separate netns, loopback only, node, in/out file checks), fresh.
    const sandbox=selectSandbox({platform,detect,exec,hostNetNs,node,home},{fresh:true});
    return {kind:'bwrap',strategy:sandbox.strategy};
  }
  if(platform!=='darwin'||!existsSync('/usr/bin/sandbox-exec'))throw fail(DARWIN_SANDBOX_MISSING,'workspace_sandbox_unavailable');
  const run=exec??execFileSync;
  const outer=realpathSync(mkdtempSync(join(tmpdir(),'workstreams-shell-preflight-')));
  try{
    const cwd=join(outer,'checkout'),scratch=join(outer,'scratch'),outside=join(outer,'outside.txt');
    mkdirSync(cwd);mkdirSync(scratch);writeFileSync(outside,'private');
    const shell=seatbeltCommand(cwd,scratch,'/bin/sh',['-c',confinementScript(outside,{network:false})]);
    run(shell.executable,shell.args,{cwd,env:shell.env,timeout:4500,stdio:'ignore'});
    return {kind:'seatbelt'};
  }catch(error){
    if(error?.code==='workspace_sandbox_unavailable')throw error;
    throw fail('The macOS sandbox could not run confined Node checks or isolate other files. No prompt was sent.','workspace_sandbox_unavailable');
  }finally{rmSync(outer,{recursive:true,force:true});}
}

function killGroup(pid){if(pid){try{process.kill(-pid,'SIGKILL');}catch{}}}
const commandMatches=(approved,command,args)=>approved?.command===command&&Array.isArray(approved.args)&&
  approved.args.length===args.length&&approved.args.every((arg,i)=>arg===args[i]);
export async function runManagedShell({cwd,command,args=[],authorizedCommands=[],signal,timeoutMs,platform,detect,exec,hostNetNs,node,home,spawnChild=spawn,backend,srt}){
  if(typeof command!=='string'||!command||command.length>200||!Array.isArray(args)||
    args.length>40||args.some(x=>typeof x!=='string'||x.length>500||x.includes('\0'))||
    !authorizedCommands.some(approved=>commandMatches(approved,command,args))){
    throw fail('This shell command is not on the user-approved run list. Request a human decision.','command_not_approved');
  }
  signal?.throwIfAborted();
  if(selectSandboxBackend(backend)==='srt'){
    // Same exact-argv approval above; execution is a fresh SRT process with its own settings and scratch.
    return runSrtCommand({cwd,command,args:[...args],signal,timeoutMs:clamp(timeoutMs,30_000,1000,90_000),srt,node,home,platform,spawnChild});
  }
  const sandbox=selectSandbox({platform,detect,exec,hostNetNs,node,home});
  const scratch=realpathSync(mkdtempSync(join(tmpdir(),'workstreams-check-')));
  try{
    const spec=commandFor(sandbox,cwd,scratch,command,args,{node,home});
    return await new Promise((done,reject)=>{
      const child=spawnChild(spec.executable,spec.args,{cwd,env:spec.env,detached:true,stdio:['ignore','pipe','pipe']});
      let stdout='',stderr='',settled=false,reason=null;
      const interrupt=()=>{reason=signal?.reason??Error('Check interrupted.');killGroup(child.pid);};
      const timer=setTimeout(()=>{reason=Error('Approved workspace command timed out.');killGroup(child.pid);},clamp(timeoutMs,30_000,1000,90_000));
      signal?.addEventListener('abort',interrupt,{once:true});
      if(signal?.aborted)interrupt();
      child.stdout.on('data',b=>{stdout=(stdout+b.toString()).slice(-MAX_CAPTURE_CHARS);});
      child.stderr.on('data',b=>{stderr=(stderr+b.toString()).slice(-MAX_CAPTURE_CHARS);});
      const finish=(err,code,signalCode)=>{
        if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',interrupt);
        killGroup(child.pid);
        if(reason||err)reject(reason??err);
        else done({command,args,exitCode:Number.isInteger(code)?code:null,signal:signalCode??null,stdout,stderr});
      };
      child.once('error',err=>finish(err));
      child.once('exit',(code,signalCode)=>{killGroup(child.pid);});
      child.once('close',(code,signalCode)=>finish(null,code,signalCode));
    });
  }finally{rmSync(scratch,{recursive:true,force:true});}
}

// ---------- Cloud host preflight (Linux) ----------
/**
 * Real confinement probe for a cloud/private Linux host. Selects the strategy (direct bwrap, then
 * only on failure fixed unshare+bwrap) by running the exact command used for approved checks and
 * verifying inside it that: node runs, a write in the checkout succeeds, a file outside the
 * checkout can be neither read nor written, the network namespace differs from the host's, and
 * /proc/net/dev lists only loopback. Never throws: returns {ok:true,kind,strategy,executable} or
 * {ok:false,reason}. Non-Linux, missing bwrap and an unapproved node location are refusals.
 */
export function runConfinementProbe(options={}){
  const platform=options.platform??process.platform;
  if(platform!=='linux')return {ok:false,reason:'Real isolation is only verified on Linux hosts (platform: '+platform+').'};
  const result=selectLinuxStrategy(options);
  if(!injected(options))verifiedLinux=result.ok?result:null;
  return result;
}
/** Compatible wrapper kept for existing callers; delegates to the full confinement probe. */
export function defaultIsolationProbe(options={}){
  return runConfinementProbe(options);
}
/** Fails closed: ok only when the probe explicitly returns {ok:true}. Any throw, falsy or ambiguous result is a refusal. */
export function preflightLinuxIsolation({probe=defaultIsolationProbe}={}){
  let result;
  try{result=probe();}catch(error){
    return {ok:false,reason:'Isolation probe failed: '+String(error?.message??error).slice(0,300)};
  }
  if(result&&typeof result.then==='function')return {ok:false,reason:'Isolation probe must be synchronous; refusing to assume isolation.'};
  if(result?.ok===true)return {ok:true,...(result.kind?{kind:result.kind}:{}),...(result.strategy?{strategy:result.strategy}:{})};
  return {ok:false,reason:typeof result?.reason==='string'&&result.reason?result.reason:'Isolation probe did not confirm real isolation.'};
}

// ---------- Loopback-only binding ----------
const OCTET=/^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
function isLoopbackV4(text){
  const parts=text.split('.');
  return parts.length===4&&parts.every(p=>OCTET.test(p))&&parts[0]==='127';
}
/**
 * True only for literal loopback addresses: 127.0.0.0/8 dotted quads, ::1, and ::ffff:127.x.x.x.
 * Hostnames (including "localhost", which /etc/hosts can redirect), wildcards and anything else are rejected.
 */
export function isLoopbackHost(host){
  if(typeof host!=='string'||host.length===0||host.length>64)return false;
  const h=host.startsWith('[')&&host.endsWith(']')?host.slice(1,-1):host;
  if(isLoopbackV4(h))return true;
  const lower=h.toLowerCase();
  if(lower==='::1'||lower==='0:0:0:0:0:0:0:1')return true;
  if(lower.startsWith('::ffff:'))return isLoopbackV4(lower.slice(7));
  return false;
}
/** Validates a listener bind; throws unless host is literal loopback and port is an integer 1..65535. */
export function validateLoopbackBind({host,port}={}){
  if(!isLoopbackHost(host)){
    throw fail('Refusing non-loopback host '+JSON.stringify(String(host))+'; bind to 127.0.0.1 or ::1 and reach it through an SSH tunnel or private host.','non_loopback_host');
  }
  const n=typeof port==='string'&&/^\d{1,5}$/.test(port)?Number(port):port;
  if(!Number.isInteger(n)||n<1||n>65535)throw fail('Refusing invalid port '+JSON.stringify(String(port))+'.','invalid_port');
  return {host,port:n};
}
/** Compatible wrapper: throws unless host is literal loopback; returns host. */
export function assertLoopbackHost(host){
  if(!isLoopbackHost(host)){
    throw fail('Refusing non-loopback host '+JSON.stringify(String(host))+'; bind to 127.0.0.1 or ::1 and reach it through an SSH tunnel.','non_loopback_host');
  }
  return host;
}
