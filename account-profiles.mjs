// Named Claude account profiles via Claude Code's native CLAUDE_CONFIG_DIR.
// Dependency-free (node: builtins + ./agents.mjs). The registry is app-owned and private:
// profiles.json (0600, atomic temp+rename) and one 0700 config directory per named profile.
// It never reads, copies or writes credential files inside a config directory, never starts a
// login and never mutates process.env. The built-in default profile adds no CLAUDE_CONFIG_DIR,
// so it uses the native default Claude Code login.
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  accessSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { safeClaudeEnv } from './agents.mjs';

export const DEFAULT_PROFILE_ID='default';
export const DEFAULT_PROFILE=Object.freeze({id:DEFAULT_PROFILE_ID,label:'Default (native login)',kind:'default'});
export const PROFILE_ID=/^p_[0-9a-f]{16}$/;
export const MAX_NAMED_PROFILES=8;
const PLANS=['pro','max','ultra','team'];
const HEX64=/^[0-9a-f]{64}$/;
const FILE='profiles.json';
const RESERVED_LABELS=new Set(['default',DEFAULT_PROFILE.label.toLowerCase()]);
const UNSAFE_REGISTRY='The account profile registry could not be read safely.';

const sha256=value=>createHash('sha256').update(value).digest('hex');
/** Privacy-preserving account identity: never store or return the email itself. */
export const identityHash=email=>typeof email==='string'&&email.trim()?sha256('workstreams-account:'+email.trim().toLowerCase()):null;
/** Workspace fingerprint (existing rule): sha256 of the raw orgId. */
export const workspaceHash=orgId=>typeof orgId==='string'&&orgId?sha256(orgId):null;
export const isHex64=value=>typeof value==='string'&&HEX64.test(value);

/** Validated, trimmed label: 1-40 printable characters (no control/format characters). */
export function normalizeLabel(label){
  if(typeof label!=='string')throw Error('Enter an account profile label.');
  const value=label.trim();
  if(!value||[...value].length>40||!/^[^\p{C}]+$/u.test(value))throw Error('Use a label of 1-40 printable characters.');
  return value;
}

function findExecutable(command,env){
  const candidates=isAbsolute(command)?[command]:(env.PATH??'').split(':').filter(isAbsolute).map(folder=>join(folder,command));
  for(const path of candidates){
    try{accessSync(path,constants.X_OK);return path;}catch{}
  }
  throw Object.assign(Error('Claude Code was not found.'),{code:'claude_missing'});
}
function execText(binary,args,env){
  return new Promise((resolve,reject)=>{
    const child=execFile(binary,args,{env,cwd:'/',encoding:'utf8',maxBuffer:48*1024,timeout:6000,killSignal:'SIGKILL'},
      (error,stdout)=>error?reject(Object.assign(error,{stdout})):resolve(stdout));
    child.stdin?.end();
  });
}
/**
 * Read-only probe equivalent to managed-claude's: `claude --version` and `claude auth status --json`.
 * Asynchronous so status refreshes never block the server's event loop (running teams stay responsive).
 */
export async function inspectClaude(command,env){
  const binary=findExecutable(command,env);
  const version=(await execText(binary,['--version'],env)).trim();
  // Signed out exits nonzero but still prints structured JSON.
  let buffer;
  try{buffer=await execText(binary,['auth','status','--json'],env);}
  catch(err){buffer=err.stdout;if(!buffer)throw err;}
  return {binary,version,auth:JSON.parse(buffer)};
}

/** Status shape from the shared contract. Never includes email, tokens or raw orgId. */
export function profileStatus(profile,{info=null,error=null,checkedAt=null,configDir=null}={}){
  const a=info&&typeof info.auth==='object'&&info.auth?info.auth:{};
  const rawPlan=String(a.subscriptionType??'').toLowerCase();
  const plan=PLANS.includes(rawPlan)?rawPlan:null;
  const loggedIn=!error&&a.loggedIn===true;
  const orgName=typeof a.orgName==='string'?a.orgName.trim():'';
  const named=profile.kind==='named';
  return {
    id:profile.id,label:profile.label,kind:profile.kind,
    loggedIn,plan:loggedIn?plan:null,
    eligible:loggedIn&&a.authMethod==='claude.ai'&&a.apiProvider==='firstParty'&&plan!==null,
    workspace:loggedIn?workspaceHash(a.orgId):null,
    identity:loggedIn?identityHash(a.email):null,
    // Personal organization names often embed the email address; never return those.
    workspaceLabel:loggedIn&&orgName&&!orgName.includes('@')?orgName.slice(0,80):null,
    version:typeof info?.version==='string'?info.version.slice(0,80):null,
    checkedAt,error,
    loginCommand:named&&configDir?'CLAUDE_CONFIG_DIR="'+configDir+'" claude auth login':null,
    configDir:named?configDir:null,
  };
}

// The caller's environment is `sourceEnv`; `env(id)` below is the public per-profile environment.
// (They must not share a name: a hoisted `function env` would shadow the parameter.)
export function makeProfileRegistry({directory,env:sourceEnv=process.env,command='claude',inspect=inspectClaude,clock=Date.now}={}){
  if(typeof directory!=='string'||!isAbsolute(directory))throw Error('Account profile directory must be an absolute app-owned path.');
  let records=null;
  const statuses=new Map(), pending=new Map();
  const ownedByMe=st=>typeof process.getuid!=='function'||st.uid===process.getuid();

  const privateDir=(path,what)=>{
    const st=lstatSync(path);
    if(st.isSymbolicLink()||!st.isDirectory())throw Error(what+' is not a real directory.');
    if((st.mode&0o077)!==0)throw Error(what+' must not be accessible to other users.');
    if(!ownedByMe(st))throw Error(what+' is not owned by this user.');
    return st;
  };
  function root(){
    mkdirSync(directory,{recursive:true,mode:0o700});
    // Check the configured path itself first, so a symlinked or loose root is refused instead of followed.
    privateDir(directory,'The account profile directory');
    const real=realpathSync(directory);
    privateDir(real,'The account profile directory');
    return real;
  }
  // profiles.json must be this user's private (0600), single-link ordinary file; never a symlink.
  const privateFile=st=>st.isFile()&&!st.isSymbolicLink()&&st.nlink===1&&(st.mode&0o077)===0&&ownedByMe(st);
  function readRegistry(file){
    let st;
    try{st=lstatSync(file);}
    catch(err){if(err.code==='ENOENT')return null;throw Error(UNSAFE_REGISTRY);}
    if(!privateFile(st))throw Error(UNSAFE_REGISTRY);
    let fd;
    try{fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);}
    catch{throw Error(UNSAFE_REGISTRY);}
    try{
      const opened=fstatSync(fd);
      if(!privateFile(opened)||opened.ino!==st.ino||opened.dev!==st.dev)throw Error(UNSAFE_REGISTRY);
      return JSON.parse(readFileSync(fd,'utf8'));
    }catch{throw Error(UNSAFE_REGISTRY);}
    finally{closeSync(fd);}
  }
  function load(){
    if(records)return records;
    const base=root();
    // Throws before anything is applied; records stay unset on failure.
    const parsed=readRegistry(join(base,FILE));
    const seen=new Set();
    records=(Array.isArray(parsed?.profiles)?parsed.profiles:[]).flatMap(p=>{
      if(!PROFILE_ID.test(p?.id??''))return [];
      let label;try{label=normalizeLabel(p.label);}catch{return [];}
      const key=label.toLowerCase();
      if(seen.has(key)||seen.has(p.id)||RESERVED_LABELS.has(key))return [];
      seen.add(key);seen.add(p.id);
      return [{id:p.id,label,kind:'named',createdAt:typeof p.createdAt==='string'?p.createdAt:null}];
    }).slice(0,MAX_NAMED_PROFILES);
    return records;
  }
  function save(next){
    const base=root(), file=join(base,FILE);
    const temp=join(base,'.'+FILE+'.'+randomBytes(8).toString('hex')+'.tmp');
    const body=JSON.stringify({version:1,profiles:next.map(({id,label,createdAt})=>({id,label,createdAt}))},null,2)+'\n';
    try{
      writeFileSync(temp,body,{mode:0o600,flag:'wx'});
      renameSync(temp,file);
    }catch(err){rmSync(temp,{force:true});throw err;}
    records=next;
  }
  function get(id){
    if(id===DEFAULT_PROFILE_ID)return {...DEFAULT_PROFILE};
    const found=typeof id==='string'&&PROFILE_ID.test(id)?load().find(p=>p.id===id):null;
    if(!found)throw Error('Account profile not found.');
    return {id:found.id,label:found.label,kind:'named'};
  }
  /** Absolute, verified config directory for a named profile. Fails closed. */
  function configDir(id){
    const profile=get(id);
    if(profile.kind!=='named')throw Error('The default profile uses the native Claude Code login directory.');
    const base=root(), path=join(base,profile.id);
    privateDir(path,'The account profile config directory');
    const real=realpathSync(path);
    if(real!==path||dirname(real)!==base)throw Error('The account profile config directory escapes the registry.');
    return real;
  }
  /** A fresh object on every call; never mutates process.env or the caller's environment. */
  function env(id){
    const profile=get(id);
    const out=safeClaudeEnv(sourceEnv);
    if(profile.kind==='named')out.CLAUDE_CONFIG_DIR=configDir(profile.id);
    return out;
  }
  const iso=()=>new Date(clock()).toISOString();
  async function check(id){
    const profile=get(id);
    let dir=null, status;
    try{
      if(profile.kind==='named')dir=configDir(id);
    }catch{
      status=profileStatus(profile,{error:'The account profile directory failed its safety checks.',checkedAt:iso()});
    }
    if(!status){
      try{
        const info=await inspect(command,env(id));
        status=profileStatus(profile,{info,checkedAt:iso(),configDir:dir});
      }catch(err){
        status=profileStatus(profile,{configDir:dir,checkedAt:iso(),
          error:err?.code==='claude_missing'?'Claude Code was not found.':'Could not read the Claude Code sign-in status.'});
      }
    }
    statuses.set(id,status);
    return status;
  }
  async function refresh(id){
    get(id);
    if(pending.has(id))return pending.get(id);
    const job=check(id).finally(()=>pending.delete(id));
    pending.set(id,job);
    return job;
  }
  async function list({refresh:force=false}={}){
    const ids=[DEFAULT_PROFILE_ID,...load().map(p=>p.id)];
    return Promise.all(ids.map(id=>!force&&statuses.has(id)?statuses.get(id):refresh(id)));
  }
  async function create({label}={}){
    const value=normalizeLabel(label);
    const current=load();
    if(RESERVED_LABELS.has(value.toLowerCase())||current.some(p=>p.label.toLowerCase()===value.toLowerCase()))
      throw Error('An account profile with that label already exists.');
    if(current.length>=MAX_NAMED_PROFILES)throw Error('At most '+MAX_NAMED_PROFILES+' named account profiles are allowed.');
    let id;
    do{id='p_'+randomBytes(8).toString('hex');}while(current.some(p=>p.id===id));
    const base=root(), path=join(base,id);
    mkdirSync(path,{mode:0o700});
    try{save([...current,{id,label:value,kind:'named',createdAt:iso()}]);}
    catch(err){rmSync(path,{recursive:true,force:true});throw err;}
    // No auth action and no status probe: a new profile is reported signed out with its login command.
    // It is not cached, so the next list() checks it.
    return profileStatus(get(id),{configDir:configDir(id)});
  }
  function sessionTranscriptDir(id){return configDir(id);}
  return {list,get,create,refresh,env,sessionTranscriptDir};
}
