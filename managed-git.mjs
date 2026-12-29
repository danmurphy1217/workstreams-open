import {execFileSync, spawn} from 'node:child_process';
import {mkdirSync, mkdtempSync, realpathSync, lstatSync, rmSync} from 'node:fs';
import {dirname, isAbsolute, join, sep} from 'node:path';
import {homedir} from 'node:os';
import {selectSandboxBackend} from './managed-sandbox.mjs';
import {preflightSrt,runSrtCommand} from './managed-srt.mjs';
import {normalizeChecks,hostCheck,matchingHostReceipt} from './verification-checks.mjs';

const idPattern = /^[a-zA-Z0-9_-]{1,72}$/;
const hashPattern = /^[0-9a-f]{40,64}$/;
const limit = 4 * 1024 * 1024;
const controlledEnv = () => ({
  PATH:process.env.PATH??'/usr/bin:/bin',
  LANG:'en_US.UTF-8', GIT_CONFIG_GLOBAL:'/dev/null', GIT_CONFIG_NOSYSTEM:'1',
  GIT_TERMINAL_PROMPT:'0', GIT_ALLOW_PROTOCOL:'file',
});
function gitWithEnv(cwd, env, ...args) {
  try {
    return execFileSync('git', ['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',
      '-c','commit.gpgsign=false', ...args],
      {cwd,env,stdio:['ignore','pipe','pipe'],timeout:30_000,maxBuffer:limit});
  } catch (e) {
    throw Error('Managed Git '+args[0]+' failed: '+String(e.stderr??e.message).trim().slice(0,450));
  }
}
const git=(cwd,...args)=>gitWithEnv(cwd,controlledEnv(),...args);
// Read only the configured identity from the user's selected repository. Do not import its
// hooks, credentials, signing settings, config, or the agent's environment into managed Git.
function commitIdentity(root){
  const env={...controlledEnv(),HOME:homedir()};
  delete env.GIT_CONFIG_GLOBAL;
  if(process.env.XDG_CONFIG_HOME)env.XDG_CONFIG_HOME=process.env.XDG_CONFIG_HOME;
  let name,email;
  try{
    name=gitWithEnv(root,env,'config','--get','user.name').toString().trim();
    email=gitWithEnv(root,env,'config','--get','user.email').toString().trim();
  }catch{}
  if(!name||!email||/[<>\r\n\0]/.test(name)||!/^([^\s<>@]+)@([^\s<>@]+)$/.test(email)||email.toLowerCase()==='workstreams@localhost')
    throw Error('Configure a valid Git user.name and user.email in the selected repository (or your global Git config) before landing changes.');
  return {GIT_AUTHOR_NAME:name,GIT_AUTHOR_EMAIL:email,GIT_COMMITTER_NAME:name,GIT_COMMITTER_EMAIL:email};
}
const commit=(cwd,identity,...args)=>gitWithEnv(cwd,{...controlledEnv(),...identity},'commit','--no-verify',...args);
const line=(cwd,...args)=>git(cwd,...args).toString().trimEnd();
const list=(cwd,...args)=>git(cwd,...args).toString().split('\0').filter(Boolean);
const head=cwd=>line(cwd,'rev-parse','HEAD');
const changed=(cwd,base,tip)=>list(cwd,'diff','--name-only','-z','--no-renames',base,tip,'--');
const branchFor=(run,agent)=>'workstreams/'+run.id+(agent?'/agent-'+agent.id:'/integration');
function validateID(value){
  if(typeof value!=='string'||!idPattern.test(value))throw Error('Invalid managed Git identifier.');
}
function validateHash(value){
  if(typeof value!=='string'||!hashPattern.test(value))throw Error('Invalid managed Git base.');
}
const clean = cwd => line(cwd,'status','--porcelain','--untracked-files=all') === '';
function checkDirectory(root,check){
  const requested=join(root,check.cwd??'.');
  if(realpathSync(requested)!==requested||!lstatSync(requested).isDirectory()||
    (requested!==root&&!requested.startsWith(root+sep)))throw Error('Verification cwd is not a real directory inside the detached checkout.');
  return requested;
}
function isolatedCheck(cwd, scratch, check, signal, timeoutMs){
  return new Promise(resolveCheck=>{
    if(process.platform!=='darwin'||signal?.aborted){
      resolveCheck({exitCode:null,passed:false,output:signal?.aborted?'Verification was cancelled.':'Independent checks require the macOS filesystem sandbox.'});return;
    }
    const home=realpathSync(homedir());
    const allowed = [cwd,scratch].map(path=>'(subpath '+JSON.stringify(path)+')').join('');
    const nodeBin=dirname(realpathSync(process.execPath));
    const nodeInstall=dirname(nodeBin);
    const readToolchain=nodeInstall.startsWith(join(home,'.nvm','versions','node')+sep)
      ? '(allow file-read* (subpath '+JSON.stringify(nodeInstall)+'))' : '';
    // Temporary test output is isolated. No network or write to the original checkout is allowed.
    const policy='(version 1)(allow default)(deny network*)(deny file-read* (subpath '+JSON.stringify(home)+'))'
      +'(allow file-read* '+allowed+')'+readToolchain+'(deny file-write*)(allow file-write* '+allowed+'(literal "/dev/null"))';
    let stdout='', ended=false, reason;
    const exec=spawn('/usr/bin/sandbox-exec',['-p',policy,'/usr/bin/env',check.command,...check.args],
      {cwd,env:{...controlledEnv(),PATH:nodeBin+':/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',HOME:scratch,TMPDIR:scratch},stdio:['ignore','pipe','pipe'],detached:true});
    const add=data=>{stdout=(stdout+data.toString()).slice(-12000);};
    exec.stdout.on('data',add);exec.stderr.on('data',add);
    const kill=()=>{if(exec.pid)try{process.kill(-exec.pid,'SIGKILL');}catch{}};
    const finish=(code)=>{
      if(ended)return;ended=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);
      kill();resolveCheck({exitCode:code,passed:code===0&&!reason,output:reason?(reason+'\n'+stdout).trim():stdout});
    };
    const abort=()=>{reason='Verification was cancelled.';kill();finish(null);};
    const timer=setTimeout(()=>{reason='Verification exceeded its time limit.';kill();finish(null);},timeoutMs);
    signal?.addEventListener('abort',abort,{once:true});
    if(signal?.aborted)abort();
    exec.on('error',e=>{reason='Unable to run sandboxed checks: '+e.message;finish(null);});
    exec.on('close',code=>finish(code));
  });
}

/**
 * Independent check under the explicitly selected SRT backend (macOS or Linux). A fresh SRT
 * process, settings file and scratch directory per check; an unverified SRT package or any
 * failure is a failed check, never an unsandboxed run.
 */
export function makeSrtCheck(srtOptions={}){
  return async function srtCheck(cwd,_scratch,check,signal,timeoutMs){
    if(signal?.aborted)return {exitCode:null,passed:false,output:'Verification was cancelled.'};
    try{
      // Independent verification must prove confinement itself, not rely on a provider's earlier probe.
      await preflightSrt(srtOptions);
      signal?.throwIfAborted();
      const r=await runSrtCommand({cwd,command:check.command,args:[...check.args],signal,timeoutMs,...srtOptions});
      const output=(r.stdout+(r.stderr?'\n'+r.stderr:'')).slice(-12000);
      return {exitCode:r.exitCode,passed:r.exitCode===0,output,backend:'srt'};
    }catch(e){
      return {exitCode:null,passed:false,output:String(e?.message??e).slice(0,600),backend:'srt'};
    }
  };
}

export function makeManagedGit({directory,runCheck,backend,srt,prepareVerification}={}){
  if(!directory)throw Error('Managed Git needs a private data directory.');
  // Explicit selection; the existing macOS Seatbelt verifier stays the default.
  runCheck??=selectSandboxBackend(backend)==='srt'?makeSrtCheck(srt?{srt}:{}):isolatedCheck;
  mkdirSync(directory,{recursive:true,mode:0o700});
  const storage=realpathSync(directory);
  function folder(run){
    validateID(run.id);
    return join(storage,run.id);
  }
  function expected(run,agent){
    if(agent)validateID(agent.id);
    return join(folder(run),agent?'agent-'+agent.id:'integration');
  }
  function assertCheckout(run,agent){
    const claimed=agent?.cwd??run.cwd;
    const cwd=expected(run,agent);
    if(claimed!==cwd||realpathSync(cwd)!==cwd||
      line(cwd,'rev-parse','--show-toplevel')!==cwd||line(cwd,'branch','--show-current')!==branchFor(run,agent)||
      realpathSync(line(cwd,'rev-parse','--path-format=absolute','--git-common-dir'))!==join(expected(run),'.git'))
      throw Error('Managed Git checkout identity changed.');
    return cwd;
  }
  function prepare(run){
    if(typeof run.root!=='string'||!isAbsolute(run.root))throw Error('Select a local Git repository.');
    const origin=realpathSync(run.root);
    if(!lstatSync(origin).isDirectory())throw Error('Select a local Git repository.');
    const base=run.base??head(origin);
    validateHash(base);
    if(head(origin)!==base)throw Error('The selected checkout moved before the team started.');
    commitIdentity(origin); // Fail before launching agents when no publishing identity is configured.
    const baseDir=folder(run), cwd=expected(run), branch=branchFor(run);
    mkdirSync(baseDir,{mode:0o700});
    // Never share refs, hook configuration, or object hardlinks with the user checkout.
    git(baseDir,'clone','--local','--no-hardlinks','--no-checkout','--',origin,cwd);
    git(cwd,'remote','remove','origin');
    git(cwd,'switch','-c',branch,base);
    return {base,cwd,branch};
  }
  function checkout(run,agent){
    const from=assertCheckout(run);validateHash(run.base);
    const cwd=expected(run,agent), branch=branchFor(run,agent);
    if(!clean(from))throw Error('The managed integration checkout is not clean.');
    const base=head(from);
    git(from,'worktree','add','-b',branch,'--',cwd,base);
    return {cwd,base,branch};
  }
  function inspect(run){
    const cwd=assertCheckout(run);
    validateHash(run.base);
    const tip=head(cwd);
    const diff=git(cwd,'diff','--no-ext-diff','--no-textconv',run.base,'--').toString();
    const files=[...new Set([...changed(cwd,run.base,tip),...list(cwd,'diff','--name-only','-z','HEAD','--')])].sort();
    return {base:run.base,head:tip,clean:clean(cwd),changedFiles:files,diff:diff.slice(0,60_000),
      diffTruncated:diff.length>60_000,untracked:list(cwd,'ls-files','--others','--exclude-standard','-z'),at:new Date().toISOString()};
  }
  function integrate(run,agent){
    const target=assertCheckout(run), source=assertCheckout(run,agent);
    validateHash(agent.base);validateHash(run.base);
    if(!clean(target))throw Error('The integration checkout is not clean. Nothing was landed.');
    git(source,'merge-base','--is-ancestor',agent.base,'HEAD');
    git(target,'merge-base','--is-ancestor',agent.base,'HEAD');
    // Resolve before staging anything, including resumed runs created by an older runtime.
    const identity=commitIdentity(realpathSync(run.root));
    const untracked=list(source,'ls-files','--others','--exclude-standard','-z');
    if(!clean(source)){
      git(source,'add','-A','--','.');
      if(!clean(source))commit(source,identity,'-m','Workstreams implementor '+agent.id);
    }
    const sourceCommit=head(source), before=head(target), files=changed(source,agent.base,sourceCommit);
    const details={agentId:agent.id,base:agent.base,head:before,sourceCommit,changedFiles:files,untracked};
    if(!files.length)return {...details,status:'noChange',conflicts:[],diff:''};
    const diff=git(source,'diff','--binary','--full-index','--no-ext-diff','--no-textconv',agent.base,sourceCommit,'--');
    const patch=diff.toString().slice(0,60_000);
    const occupied=changed(target,agent.base,before);
    const conflicts=files.filter(file=>occupied.some(other=>file===other||file.startsWith(other+'/')||other.startsWith(file+'/')));
    if(conflicts.length)return {...details,status:'conflict',conflicts,diff:patch};
    // Apply atomically without 3-way conflict markers or writes to the user checkout.
    try{
      execFileSync('git',['-c','core.hooksPath=/dev/null','apply','--index','--binary','-'],
        {cwd:target,env:controlledEnv(),input:diff,stdio:['pipe','pipe','pipe'],timeout:30_000,maxBuffer:limit});
    }catch{
      if(!clean(target))throw Error('Integration needs inspection after a failed patch.');
      return {...details,status:'conflict',conflicts:files,diff:patch};
    }
    try{commit(target,identity,'-m','Workstreams landing from '+agent.id);}
    catch(e){
      git(target,'restore','--source=HEAD','--staged','--worktree','--',...files);
      throw e;
    }
    return {...details,head:head(target),status:'landed',conflicts:[],diff:patch,diffTruncated:diff.length>60_000};
  }
  async function verify(run,checks,signal){
    const selected=normalizeChecks(checks);
    const target=assertCheckout(run);
    if(!clean(target))throw Error('Independent verification needs a clean managed integration checkout.');
    const evidence=inspect(run);
    if(!selected.length)return {...evidence,ok:false,checks:[],reason:'No independent verification checks were specified.'};
    // An explicit owner-host check must have a matching successful receipt for this
    // exact revision. Free-text host requests and agent reports cannot satisfy it.
    const missingHostChecks=selected.flatMap((check,i)=>hostCheck(check)&&!matchingHostReceipt(run,evidence.head,check,i+1)?[i+1]:[]);
    if(missingHostChecks.length)return {...evidence,ok:false,checks:[],environmentBlocked:true,missingHostChecks,
      reason:'Awaiting exact owner-host verification receipts for check(s): '+missingHostChecks.join(', ')+'. No checks were executed.'};
    const directory=mkdtempSync(join(folder(run),'verify-'));
    const cwd=join(directory,'checkout'), scratch=join(directory,'scratch');
    let added=false;
    const outcomes=[];
    try{
      mkdirSync(scratch,{mode:0o700});
      git(target,'worktree','add','--detach','--',cwd,evidence.head);
      added=true;
      let environment=null;
      if(prepareVerification&&selected.some(c=>!hostCheck(c))){
        try{environment=await prepareVerification(run,cwd,scratch,evidence);}
        catch(error){return {...evidence,ok:false,checks:[],environmentBlocked:true,reason:String(error?.message??error).slice(0,600)};}
      }
      for(const [index,check] of selected.entries()){
        if(signal?.aborted)break;
        let checkCwd;
        try{checkCwd=checkDirectory(cwd,check);}
        catch(error){return {...evidence,ok:false,checks:outcomes,environmentBlocked:true,reason:'Verification cwd unavailable: '+String(error?.message??error).slice(0,400)};}
        if(hostCheck(check)){
          const receipt=matchingHostReceipt(run,evidence.head,check,index+1);
          outcomes.push({...check,exitCode:0,passed:true,output:receipt.output,environment:receipt.environment,
            receiptAt:receipt.at,source:receipt.source,runtimeExecuted:false,backend:'owner-host',independent:true});
        }else{
          const result=await runCheck(checkCwd,scratch,{command:check.command,args:check.args},signal,Math.min(120_000,run.limits?.maxElapsedMs??120_000),environment);
          outcomes.push({...check,...result,runtimeExecuted:true,independent:true});
          if(!result.passed)break;
        }
      }
    }finally{
      if(added)git(target,'worktree','remove','--force','--',cwd);
      rmSync(directory,{recursive:true,force:true});
    }
    const current=inspect(run);
    if(current.head!==evidence.head||!current.clean)
      return {...evidence,ok:false,checks:outcomes,currentHead:current.head,stale:true,reason:'Integration revision or working tree changed during verification; verify the current revision again.'};
    return {...evidence,ok:outcomes.length===selected.length&&outcomes.every(x=>x.passed),checks:outcomes};
  }
  return {prepare,checkout,integrate,verify,inspect};
}
