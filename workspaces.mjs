import { execFile, execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { safeClaudeEnv } from './agents.mjs';
import { promisify } from 'node:util';

const run=(binary,args,cwd)=>execFileSync(binary,args,{
  cwd,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:5000,maxBuffer:512*1024,
  env:safeClaudeEnv(process.env)
}).trimEnd();
const git=(cwd,...args)=>run('git',['--no-optional-locks','-c','core.hooksPath=/dev/null',...args],cwd);
const cleanPath=p=>{
  if(typeof p!=='string'||/[\u0000-\u001f]/.test(p))throw Error('Choose a valid local folder.');
  const path=p.startsWith('~/')?join(homedir(),p.slice(2)):p;
  if(!isAbsolute(path))throw Error('Enter an absolute folder path or use ~/…');
  let real;
  try{real=realpathSync(path);if(!lstatSync(real).isDirectory())throw Error();}
  catch{throw Error('That folder is not accessible on this computer.');}
  return real;
};
export async function browseFolder() {
  if(process.platform!=='darwin')throw Error('Native folder selection is available on macOS. Enter a local path instead.');
  try{
    const {stdout}=await promisify(execFile)('/usr/bin/osascript',[
      '-e','POSIX path of (choose folder with prompt "Choose a Workstreams folder")'
    ],{timeout:90_000,maxBuffer:2048,env:safeClaudeEnv(process.env)});
    return cleanPath(stdout.trimEnd());
  }catch(e){
    if(String(e.stderr??'').includes('-128'))return null;
    throw Error('Could not open the Mac folder picker. Enter a local path instead.');
  }
}
export function inspectFolder(path) {
  const cwd=cleanPath(path);
  let root, repository;
  try {
    root=realpathSync(git(cwd,'rev-parse','--show-toplevel'));
    repository=realpathSync(git(cwd,'rev-parse','--path-format=absolute','--git-common-dir'));
  }catch{return {kind:'folder',cwd,root:cwd,name:basename(cwd)||cwd};}
  const branch=git(root,'branch','--show-current')||null;
  const head=git(root,'rev-parse','--verify','HEAD');
  return {kind:'git',cwd,root,repository,name:basename(repository)==='.git'?basename(dirname(repository)):basename(repository).replace(/\.git$/,''),branch,head,
    dirty:!!git(root,'status','--porcelain','--untracked-files=normal')};
}
export function reviewCheckout(checkout){
  const now=inspectFolder(checkout.cwd);
  if(now.kind!=='git'||now.root!==checkout.root||now.repository!==checkout.repository||now.branch!==checkout.branch){
    throw Error('The connected Git checkout changed. Reconnect before reviewing its files.');
  }
  return {
    files:git(now.cwd,'status','--short','--untracked-files=normal'),
    diff:git(now.cwd,'diff','HEAD','--no-ext-diff','--no-textconv','--').slice(0,38_000),
    at:new Date().toISOString()
  };
}
const branchName=(title,id)=>'workstreams/'+(title.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,55)||'task')+'-'+id;
export function createCheckout({workspace,title,id,directory}) {
  if(workspace.kind!=='git')throw Error('A new worktree needs a Git repository with a commit. You can use this folder as-is instead.');
  if(!/^[a-f0-9-]{36}$/.test(id))throw Error('Invalid workstream ID.');
  const parent=resolve(directory,'worktrees');
  mkdirSync(parent,{recursive:true,mode:0o700});
  const branch=branchName(title,id);
  const cwd=join(parent,id);
  git(workspace.root,'worktree','add','-b',branch,'--',cwd,workspace.head);
  return {...inspectFolder(cwd),source:workspace.cwd,base:workspace.head,managed:true};
}
const shellNames=new Set(['sh','bash','zsh','fish','dash','ksh','tcsh','csh','nu','pwsh','powershell','login','tmux']);
const tmuxFormat=['#{pid}','#{pane_id}','#{pane_pid}','#{pane_dead}','#{pane_current_command}','#{pane_current_path}'].join('\t');
function parsePane(line){
  const [server,id,pid,dead,command,cwd]=line.split('\t');
  if(!/^%\d+$/.test(id??'')||!/^\d+$/.test(server??'')||!/^\d+$/.test(pid??'')||dead!=='0'||!command||!cwd||
     shellNames.has(basename(command).replace(/^-/,'').toLowerCase()))return null;
  return {transport:'tmux',id,server,pid,command,cwd};
}
const paneId=id=>{if(typeof id!=='string'||!/^%\d+$/.test(id))throw Error('Choose an explicit tmux pane.');return id;};
const surfaceId=id=>{if(typeof id!=='string'||!(/^[a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}$/.test(id)))throw Error('Enter the full cmux surface UUID.');return id;};
function tmuxCapture(cmd,args){return run(cmd,args,homedir());}
function supportedText(value){
  if(typeof value!=='string'||!value.trim()||value.length>2000||/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value)||/^[\s]*[/!]/.test(value))throw Error('Stage a single plain-text instruction (no Enter or CLI commands).');
  return value;
}
const execute=promisify(execFile);
async function captureAsync(command,args){
  const r=await execute(command,args,{
    cwd:homedir(),encoding:'utf8',timeout:4000,maxBuffer:128*1024,env:safeClaudeEnv(process.env)
  });
  return r.stdout.trimEnd();
}
export function createTerminalBridge(call=tmuxCapture, read=call===tmuxCapture?captureAsync:async(...args)=>call(...args)) {
  return {
    list(cwd) {
      const local=cleanPath(cwd);
      let raw;
      try{raw=call('tmux',['list-panes','-a','-F',tmuxFormat]);}catch{return [];}
      const candidates=raw.split('\n').map(parsePane).filter(Boolean);
      return candidates.filter(p=>{try{return cleanPath(p.cwd)===local;}catch{return false;}});
    },
    attach(id,cwd){
      const pane=parsePane(call('tmux',['display-message','-p','-t',paneId(id),tmuxFormat]));
      if(!pane||cleanPath(pane.cwd)!==cleanPath(cwd))throw Error('That pane is not an active CLI in the chosen folder.');
      return {...pane,cwd:cleanPath(pane.cwd)};
    },
    stage(target,text){
      const value=supportedText(text);
      // Never send Enter or control characters. The operator submits from the original terminal.
      const current=this.attach(target.id,target.cwd);
      if(current.server!==target.server||current.pid!==target.pid||current.command!==target.command)throw Error('The process in this pane changed. Reconnect before staging text.');
      call('tmux',['send-keys','-t',target.id,'-l','--',value]);
    },
    async capture(target){
      const check=async()=>{
        const p=parsePane(await read('tmux',['display-message','-p','-t',paneId(target.id),tmuxFormat]));
        if(!p||p.server!==target.server||p.pid!==target.pid||p.command!==target.command||cleanPath(p.cwd)!==target.cwd){
          throw Error('The process or folder in this pane changed. Reconnect to read output.');
        }
      };
      await check();
      const output=await read('tmux',['capture-pane','-p','-t',target.id]);
      await check();
      return output.slice(-9000);
    },
    // cmux does not attest to the foreground process or working directory here.
    // Require the stable surface UUID and explicit user confirmation for every paste.
    cmuxTarget(id,cwd){return {transport:'cmux',id:surfaceId(id),cwd:cleanPath(cwd)};},
    async cmuxCapture(target){return (await read('cmux',['read-screen','--surface',surfaceId(target.id)])).slice(-9000);},
    cmuxStage(target,text,confirmed){
      if(confirmed!==true)throw Error('Confirm that this surface is at the intended agent’s input prompt.');
      const value=supportedText(text);
      if(/[\\]/.test(value)||/^\s*-/.test(value))throw Error('This cmux bridge does not accept escapes or arguments as input.');
      call('cmux',['read-screen','--surface',surfaceId(target.id)]); // Require the exact surface to be reachable before staging.
      call('cmux',['send','--surface',surfaceId(target.id),value]);
    }
  };
}
