// An operator-provisioned verification environment. The profile lives beside the run,
// outside every agent checkout. A prepared dependency snapshot is reusable only when
// the tracked dependency inputs match. Commands still execute through SRT, offline.
import {execFileSync} from 'node:child_process';
import {existsSync,lstatSync,readFileSync,realpathSync,cpSync,constants} from 'node:fs';
import {dirname,join,isAbsolute,sep} from 'node:path';
import {preflightSrt,runSrtCommand,validateVerificationTools} from './managed-srt.mjs';
const SHA=/^[a-f0-9]{40,64}$/;
const ID=/^[a-zA-Z0-9_-]{1,72}$/;
const NIX=/^\/nix\/store\/[0-9a-z]{32}-[A-Za-z0-9+._=-]+$/;
const inside=(root,p)=>p===root||p.startsWith(root+sep);
const reject=msg=>{throw Error('Verification environment unavailable: '+msg);};
const git=(cwd,args)=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',...args],{cwd,encoding:'utf8',env:{PATH:process.env.PATH??'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0',GIT_ALLOW_PROTOCOL:'file'},stdio:['ignore','pipe','pipe'],timeout:20_000,maxBuffer:16*1024*1024});
function trackedInputs(cwd,head){
  if(!SHA.test(head))reject('invalid snapshot revision');
  const entries=git(cwd,['ls-tree','-r','-z',head]).split('\0').filter(Boolean);
  return entries.map(x=>{const i=x.indexOf('\t');return {mode:x.slice(0,i).split(' ')[0],hash:x.slice(0,i).split(' ')[2],path:x.slice(i+1)};})
    .filter(x=>/(^|\/)(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|npm-shrinkwrap\.json|package-lock\.json|yarn\.lock|bun\.lockb?|\.pnpmfile\.cjs)$/.test(x.path));
}
const fingerprint=inputs=>JSON.stringify(inputs.map(({mode,hash,path})=>[mode,hash,path]));
function exactDir(p){return typeof p==='string'&&isAbsolute(p)&&realpathSync(p)===p&&lstatSync(p).isDirectory();}
export function readVerificationProfile(directory,run){
  if(!ID.test(run.id))reject('invalid run identifier');
  const file=join(directory,run.id,'verification-profile.json');
  if(!existsSync(file))return null;
  if(run.access?.localTest!==true)reject('local testing is not approved for this run');
  const st=lstatSync(file);if(!st.isFile()||st.isSymbolicLink()||st.uid!==process.getuid?.()||(st.mode&0o077)!==0||st.size>16_384||realpathSync(file)!==file)reject('profile must be a private, operator-owned regular file');
  let p;try{p=JSON.parse(readFileSync(file,'utf8'));}catch{reject('invalid profile JSON');}
  if(p?.version!==1||p.root!==run.root||!SHA.test(p.sourceHead??'')||!Array.isArray(p.nixRoots)||!p.nixRoots.length||p.nixRoots.length>8||p.nixRoots.some(r=>typeof r!=='string'||!NIX.test(r)))reject('profile does not match this run or has invalid pinned toolchain roots');
  if(!exactDir(p.source)||inside(join(directory,run.id),p.source)||inside(p.source,join(directory,run.id)))reject('dependency source must be a separate real checkout');
  if(git(p.source,['rev-parse','--show-toplevel']).trim()!==p.source||git(p.source,['rev-parse','HEAD']).trim()!==p.sourceHead||git(p.source,['status','--porcelain','--untracked-files=no']).trim())reject('prepared dependency source is not the pinned clean revision');
  return p;
}
export function copyPreparedDependencies(source,cwd,head,sourceHead,{copy}={}){
  const from=trackedInputs(source,sourceHead),to=trackedInputs(cwd,head);
  if(fingerprint(from)!==fingerprint(to))reject('prepared dependencies are stale; tracked package manifests or lockfiles changed');
  if(!to.some(e=>e.path.endsWith('pnpm-lock.yaml')))reject('no tracked pnpm lockfile');
  // Only node_modules directories next to a tracked package manifest. No arbitrary copy paths.
  const dirs=to.filter(e=>e.path.endsWith('package.json')).map(e=>join(dirname(e.path),'node_modules'));
  let count=0;
  for(const dir of new Set(dirs)){
    const a=join(source,dir),b=join(cwd,dir);
    if(!existsSync(a))continue;
    if(!inside(source,a)||!inside(cwd,b)||!exactDir(a)||!exactDir(dirname(b))||existsSync(b))reject('dependency tree is not a real isolated directory: '+dir);
    if(copy)copy(a,b);else if(process.platform==='darwin')execFileSync('/bin/cp',['-cRP',a,b],{stdio:['ignore','pipe','pipe'],timeout:120_000});else cpSync(a,b,{recursive:true,dereference:false,verbatimSymlinks:true,mode:constants.COPYFILE_FICLONE,errorOnExist:true,force:false});
    count++;
  }
  if(!count)reject('prepared dependency source contains no installed node_modules');
  return count;
}
export function makeVerificationEnvironment({directory,probe=preflightSrt,runCommand=runSrtCommand,copy,resolveClosure}={}){
  return {
    async prepare(run,cwd,_scratch,evidence){
      const p=readVerificationProfile(directory,run);if(!p)return null;
      if(process.platform!=='darwin')reject('operator-provisioned Nix profile has only been enabled on macOS');
      const closure=resolveClosure?resolveClosure(p.nixRoots):execFileSync('/nix/var/nix/profiles/default/bin/nix-store',['-qR',...p.nixRoots],{encoding:'utf8',env:{PATH:'/usr/bin:/bin'},stdio:['ignore','pipe','pipe'],timeout:20_000,maxBuffer:512*1024}).trim().split('\n');
      const verificationTools=validateVerificationTools({roots:p.nixRoots,closure,resolveLocalhost:p.resolveLocalhost===true});
      await probe({verificationTools});
      const dependencyDirs=copyPreparedDependencies(p.source,cwd,evidence.head,p.sourceHead,{copy});
      return {verificationTools,dependencyDirs,sourceHead:p.sourceHead};
    },
    async check(cwd,check,signal,timeoutMs,environment){
      const result=await runCommand({cwd,command:check.command,args:check.args,signal,timeoutMs,verificationTools:environment.verificationTools});
      return {exitCode:result.exitCode,passed:result.exitCode===0,output:[result.stdout,result.stderr].filter(Boolean).join('\n'),backend:'srt',preparedDependencyDirs:environment.dependencyDirs};
    }
  };
}
