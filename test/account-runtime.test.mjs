import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {openManagedStore} from '../managed-store.mjs';
import {makeManagedRuntime} from '../managed-runtime.mjs';
import {accountRoutes} from '../account-routes.mjs';

const TEAM={plan:'team',workspace:'a'.repeat(64),organization:'org'};
const IDENT='e'.repeat(64);
const PERSONAL={plan:'max',workspace:null,identity:IDENT};
const NAMED='p_0123456789abcdef';
const tick=()=>new Promise(r=>setTimeout(r,10));
const until=async(fn,error='Timed out')=>{
  for(let i=0;i<300;i++){const v=fn();if(v)return v;await tick();}
  throw Error(error);
};

function registry(){
  const items=new Map([['default',{id:'default',label:'Default',kind:'default'}],[NAMED,{id:NAMED,label:'Work',kind:'named'}]]);
  return {get(id){const p=items.get(id);if(!p)throw Error('Account profile not found.');return {...p};}};
}
function fakes({active=TEAM,preflightError=null}={}){
  const calls={resolve:0,prepare:0,checkout:0,preflight:[],run:[],readSession:[]};
  const git={
    async prepare(){calls.prepare++;return {cwd:'/tmp/fake-repo',base:'c'.repeat(40)};},
    async checkout(){calls.checkout++;return {cwd:'/tmp/fake-wt',base:'c'.repeat(40)};},
    async integrate(){return {status:'landed',head:'d'.repeat(40)};},
    async verify(){return {ok:true,checks:[],head:'d'.repeat(40)};},
    async inspect(){return {head:'d'.repeat(40),clean:true};},
  };
  const provider={
    async preflight(args){
      calls.preflight.push(structuredClone(args));
      if(preflightError)throw Error(preflightError);
      if(!args.includedOnlyConfirmed)throw Error('Included-usage confirmation is required.');
      return {account:structuredClone(active)};
    },
    async run(args){calls.run.push({profileId:args.profileId,role:args.agent.role});return {text:'',sessionId:'sess-'+args.agent.id};},
    async readSession(args){calls.readSession.push(structuredClone(args));return {messages:[],offset:0};},
  };
  const hooks={resolve(){calls.resolve++;return null;}};
  return {calls,git,provider,hooks};
}
function runtime(store,f,profiles,extra={}){
  return makeManagedRuntime({store,provider:f.provider,git:f.git,hooks:f.hooks,timers:false,
    projectContext:async()=>null,principles:async()=>null,...(profiles!==undefined?{profiles}:{}),...extra});
}
const base=(extra={})=>({title:'Task',goal:'Do the thing',path:'/tmp/fake-repo',checks:[{command:'node',args:['--test']}],limits:{maxRetries:0},...extra});
function sourceRecord(over={}){
  return {id:randomUUID(),title:'Source',goal:'g',guidance:'',root:'/tmp/fake-repo',checks:[],limits:{maxRetries:0},leadModel:'sonnet',implementorModel:'sonnet',
    includedOnlyConfirmed:true,includedOnlyConfirmedAt:new Date(0).toISOString(),accountBindingVersion:1,fableIncludedConfirmed:false,
    providerAccount:structuredClone(TEAM),status:'paused',createdAt:new Date(0).toISOString(),updatedAt:new Date(0).toISOString(),
    agents:[],decisions:[],direction:[],usage:{turns:0,tokens:0,costUsd:0},evidence:null,leadRequested:false,reviewRequested:false,wakeReasons:[],...over};
}

test('a new run pins the selected profile and passes it to preflight, run and readSession', async()=>{
  const store=openManagedStore(':memory:');const f=fakes();const rt=runtime(store,f,registry());
  try{
    const run=await rt.create(base({includedOnlyConfirmed:true,profileId:NAMED}));
    assert.equal(run.profileId,NAMED);
    assert.equal(run.profileLabel,'Work');
    assert.equal(f.calls.preflight[0].profileId,NAMED);
    await until(()=>rt.peek(run.id).agents[0].sessionId,'lead session');
    assert.ok(f.calls.run.length>=1);
    for(const c of f.calls.run)assert.equal(c.profileId,NAMED);
    const lead=rt.peek(run.id).agents[0];
    await rt.inspectSession(run.id,lead.id,0);
    assert.equal(f.calls.readSession[0].profileId,NAMED);
  }finally{rt.close();}
});

test('checker sessions receive the run profile', async()=>{
  const store=openManagedStore(':memory:');const f=fakes();
  let spawned=false;
  f.provider.supportsCheckers=true;
  f.provider.run=async(args)=>{
    f.calls.run.push({profileId:args.profileId,role:args.agent.role});
    if(args.agent.role==='lead'&&!spawned){spawned=true;await args.tools.invoke('spawn_implementor',{assignment:'Build it'});}
    else if(args.agent.role==='implementor')await args.tools.invoke('request_check',{});
    return {text:'ok'};
  };
  const rt=runtime(store,f,registry(),{checkerEvidence:async()=>({digest:'f'.repeat(64)})});
  try{
    const run=await rt.create(base({includedOnlyConfirmed:true,profileId:NAMED}));
    assert.equal(run.checkerMode,'on');
    await until(()=>f.calls.run.some(c=>c.role==='checker'),'checker started');
    for(const role of ['lead','implementor','checker'])assert.ok(f.calls.run.some(c=>c.role===role),role);
    for(const c of f.calls.run)assert.equal(c.profileId,NAMED);
  }finally{rt.close();}
});

test('default and legacy runs pass default/undefined profiles', async()=>{
  const store=openManagedStore(':memory:');const f=fakes();const rt=runtime(store,f,registry());
  try{
    const run=await rt.create(base({includedOnlyConfirmed:true}));
    assert.equal(run.profileId,'default');
    assert.equal(run.profileLabel,'Default');
    assert.equal(f.calls.preflight[0].profileId,'default');
    await until(()=>f.calls.run.length,'lead run');
    assert.equal(f.calls.run[0].profileId,'default');
  }finally{rt.close();}
  // Legacy: a stored run with no profile field resumes without adopting a profile.
  const store2=openManagedStore(':memory:');const legacy=sourceRecord({status:'paused'});store2.save(legacy);
  const f2=fakes();const rt2=runtime(store2,f2,registry());
  try{
    await rt2.action(legacy.id,'resume',{});
    assert.equal(f2.calls.preflight.length,1);
    assert.equal(f2.calls.preflight[0].profileId,undefined);
    assert.equal(rt2.peek(legacy.id).profileId,undefined);
    assert.equal(rt2.peek(legacy.id).profileLabel,undefined);
  }finally{rt2.close();}
  // Without a registry: no profile fields; a named profile is refused before checkout.
  const store3=openManagedStore(':memory:');const f3=fakes();const rt3=runtime(store3,f3);
  try{
    const run=await rt3.create(base({includedOnlyConfirmed:true}));
    assert.equal(run.profileId,undefined);
    assert.equal(run.profileLabel,undefined);
    await assert.rejects(rt3.create(base({includedOnlyConfirmed:true,profileId:NAMED})),/Account profiles are not available/);
    assert.equal(f3.calls.prepare,1);
  }finally{rt3.close();}
});

test('a legacy personal-only run keeps the provider preflight message and never launches', async()=>{
  const store=openManagedStore(':memory:');
  const legacy=sourceRecord({accountBindingVersion:undefined,providerAccount:undefined,status:'paused'});
  delete legacy.accountBindingVersion;delete legacy.providerAccount;store.save(legacy);
  const message='This run was started on a personal account. Sign the default Claude Code login back into that account; a named profile cannot resume this session.';
  const f=fakes({preflightError:message});const rt=runtime(store,f,registry());
  try{
    await rt.action(legacy.id,'resume',{});
    const args=f.calls.preflight[0];
    assert.equal(args.legacyPersonalOnly,true);
    assert.equal(args.profileId,undefined);
    const after=rt.peek(legacy.id);
    assert.equal(after.status,'failed');
    assert.equal(after.reason,message);
    assert.equal(after.profileId,undefined);
    await tick();
    assert.equal(f.calls.run.length,0);
  }finally{rt.close();}
});

test('reuse from a team source without identity works and pins the source profile', async()=>{
  const store=openManagedStore(':memory:');
  const legacySrc=sourceRecord();const namedSrc=sourceRecord({profileId:NAMED,profileLabel:'Work'});
  store.save(legacySrc);store.save(namedSrc);
  const f=fakes();const rt=runtime(store,f,registry());
  try{
    const a=await rt.create(base({reuseSubscriptionFromRunId:legacySrc.id}));
    assert.notEqual(a.status,'failed');
    assert.equal(a.profileId,'default');
    assert.deepEqual(a.providerAccount,TEAM);
    await rt.action(a.id,'stop');
    const b=await rt.create(base({reuseSubscriptionFromRunId:namedSrc.id,profileId:NAMED}));
    assert.equal(b.profileId,NAMED);
    assert.equal(b.profileLabel,'Work');
    assert.equal(f.calls.preflight.at(-1).profileId,NAMED);
  }finally{rt.close();}
});

test('contradictory or unknown profiles are rejected before any git or provider call', async()=>{
  const store=openManagedStore(':memory:');
  const namedSrc=sourceRecord({profileId:NAMED});const legacySrc=sourceRecord();
  store.save(namedSrc);store.save(legacySrc);
  const f=fakes();const rt=runtime(store,f,registry());
  try{
    await assert.rejects(rt.create(base({reuseSubscriptionFromRunId:namedSrc.id,profileId:'default'})),/contradicts the subscription source run/);
    await assert.rejects(rt.create(base({reuseSubscriptionFromRunId:legacySrc.id,profileId:NAMED})),/contradicts the subscription source run/);
    await assert.rejects(rt.create(base({includedOnlyConfirmed:true,profileId:'p_ffffffffffffffff'})),/Account profile not found/);
    await assert.rejects(rt.create(base({includedOnlyConfirmed:true,profileId:42})),/Account profile not found/);
    assert.equal(f.calls.resolve,0);assert.equal(f.calls.prepare,0);assert.equal(f.calls.checkout,0);
    assert.equal(f.calls.preflight.length,0);assert.equal(f.calls.run.length,0);
  }finally{rt.close();}
  // A source pinned to a named profile cannot be reused by a runtime without profiles.
  const store2=openManagedStore(':memory:');const src=sourceRecord({profileId:NAMED});store2.save(src);
  const f2=fakes();const rt2=runtime(store2,f2);
  try{
    await assert.rejects(rt2.create(base({reuseSubscriptionFromRunId:src.id})),/Account profiles are not available/);
    assert.equal(f2.calls.resolve,0);assert.equal(f2.calls.prepare,0);assert.equal(f2.calls.preflight.length,0);
  }finally{rt2.close();}
});

test('personal sources require a verified identity', async()=>{
  const store=openManagedStore(':memory:');
  const noIdent=sourceRecord({providerAccount:{plan:'pro',workspace:null}});
  const badIdent=sourceRecord({providerAccount:{plan:'pro',workspace:null,identity:'xyz'}});
  const withIdent=sourceRecord({providerAccount:structuredClone(PERSONAL)});
  for(const r of [noIdent,badIdent,withIdent])store.save(r);
  const f=fakes({active:PERSONAL});const rt=runtime(store,f,registry());
  try{
    await assert.rejects(rt.create(base({reuseSubscriptionFromRunId:noIdent.id})),/Team plan account or an identity-verified personal account/);
    await assert.rejects(rt.create(base({reuseSubscriptionFromRunId:badIdent.id})),/Team plan/);
    assert.equal(f.calls.prepare,0);assert.equal(f.calls.preflight.length,0);
    const run=await rt.create(base({reuseSubscriptionFromRunId:withIdent.id}));
    assert.notEqual(run.status,'failed');
    assert.deepEqual(run.providerAccount,PERSONAL);
    assert.deepEqual(f.calls.preflight[0].account,PERSONAL);
  }finally{rt.close();}
});

test('provider account mismatch fails the run and never launches a model', async()=>{
  const store=openManagedStore(':memory:');
  const message='The active Claude account is a different account from the one bound to this run.';
  const f=fakes({preflightError:message});const rt=runtime(store,f,registry());
  try{
    const run=await rt.create(base({includedOnlyConfirmed:true,profileId:NAMED}));
    assert.equal(run.status,'failed');
    assert.equal(run.reason,message);
    await tick();
    assert.equal(f.calls.run.length,0);
  }finally{rt.close();}
});

test('resume cannot change the profile', async()=>{
  const store=openManagedStore(':memory:');const f=fakes();const rt=runtime(store,f,registry());
  try{
    const run=await rt.create(base({includedOnlyConfirmed:true,profileId:NAMED}));
    await until(()=>rt.peek(run.id).status==='blocked','lead finished');
    await rt.action(run.id,'pause');
    await assert.rejects(rt.action(run.id,'resume',{profileId:'default'}),/stays pinned to its original account profile/);
    await assert.rejects(rt.action(run.id,'resume',{profileId:NAMED}),/stays pinned/);
    assert.equal(rt.peek(run.id).profileId,NAMED);
    const preflights=f.calls.preflight.length;
    await rt.action(run.id,'resume',{});
    assert.equal(f.calls.preflight.length,preflights+1);
    assert.equal(f.calls.preflight.at(-1).profileId,NAMED);
  }finally{rt.close();}
});

test('agent tool input may not carry profile fields', async()=>{
  const store=openManagedStore(':memory:');const f=fakes();
  let invoke=null;const gate={};gate.p=new Promise(r=>{gate.open=r;});
  f.provider.run=async(args)=>{invoke=args.tools.invoke;gate.open();await new Promise(r=>args.signal.addEventListener('abort',r,{once:true}));return {text:''};};
  const rt=runtime(store,f,registry());
  try{
    await rt.create(base({includedOnlyConfirmed:true,profileId:NAMED}));
    await gate.p;
    await assert.rejects(invoke('team_status',{profileId:'default'}),/Invalid team tool input/);
    await assert.rejects(invoke('team_status',{profileLabel:'x'}),/Invalid team tool input/);
  }finally{rt.close();}
});

function routeRegistry(){
  const list=[{id:'default',label:'Default',kind:'default',loggedIn:true,plan:'team',eligible:true,workspace:'a'.repeat(64),identity:IDENT,
    workspaceLabel:null,version:'2.0.0',checkedAt:null,error:'Signed in as leak@example.com',loginCommand:null,configDir:null,email:'leak@example.com',accessToken:'secret',orgId:'org-1'}];
  const calls={list:[],create:[],refresh:[]};
  return {calls,
    async list(opts){calls.list.push(opts);return structuredClone(list);},
    async create({label}){calls.create.push(label);
      if(list.some(p=>p.label.toLowerCase()===label.trim().toLowerCase()))throw Error('Choose a unique label.');
      const s={id:NAMED,label,kind:'named',loggedIn:false,plan:null,eligible:false,workspace:null,identity:null,workspaceLabel:null,version:null,
        checkedAt:null,error:null,loginCommand:'CLAUDE_CONFIG_DIR="/x" claude auth login',configDir:'/x',userEmail:'a@b.co'};list.push(s);return structuredClone(s);},
    async refresh(id){calls.refresh.push(id);const s=list.find(p=>p.id===id);if(!s)throw Error('Account profile not found.');return structuredClone(s);},
    get(id){const s=list.find(p=>p.id===id);if(!s)throw Error('Account profile not found.');return s;},
  };
}

test('account routes list, create, refresh and validate without exposing emails', async()=>{
  const reg=routeRegistry();const route=accountRoutes({profiles:reg});
  const listed=await route('GET','/api/managed/accounts',null);
  assert.equal(listed.status,200);
  assert.equal(listed.body.profiles.length,1);
  assert.equal(listed.body.profiles[0].identity,IDENT);
  assert.equal(listed.body.profiles[0].orgId,undefined);
  assert.deepEqual(reg.calls.list.at(-1),{refresh:false});
  const refreshedList=await route('GET','/api/managed/accounts',null,new URLSearchParams('refresh=1'));
  assert.equal(refreshedList.status,200);
  assert.deepEqual(reg.calls.list.at(-1),{refresh:true});
  await route('GET','/api/managed/accounts?refresh=1',null);
  assert.deepEqual(reg.calls.list.at(-1),{refresh:true});
  const created=await route('POST','/api/managed/accounts',{label:'Work'});
  assert.equal(created.status,201);
  assert.equal(created.body.id,NAMED);
  assert.equal(created.body.loginCommand,'CLAUDE_CONFIG_DIR="/x" claude auth login');
  const refreshed=await route('POST','/api/managed/accounts/'+NAMED+'/refresh',{});
  assert.equal(refreshed.status,200);
  assert.deepEqual(reg.calls.refresh,[NAMED]);
  for(const bad of [{},{label:''},{label:'   '},{label:'x'.repeat(41)},{label:7}]){
    const out=await route('POST','/api/managed/accounts',bad);
    assert.equal(out.status,400,JSON.stringify(bad));assert.equal(typeof out.body.error,'string');
  }
  const dup=await route('POST','/api/managed/accounts',{label:'default'});
  assert.equal(dup.status,400);
  const missing=await route('POST','/api/managed/accounts/p_ffffffffffffffff/refresh',{});
  assert.equal(missing.status,400);assert.match(missing.body.error,/not found/);
  assert.equal(await route('POST','/api/managed/accounts/../refresh',{}),null);
  assert.equal(await route('GET','/api/managed/runs',null),null);
  assert.equal(await route('DELETE','/api/managed/accounts',null),null);
  const all=JSON.stringify([listed,refreshedList,created,refreshed,await route('GET','/api/managed/accounts',null)]);
  assert.doesNotMatch(all,/email/i);
  assert.doesNotMatch(all,/@/);
  assert.doesNotMatch(all,/leak@example\.com|a@b\.co|secret|org-1/);
  assert.doesNotMatch(all,/token/i);
});
