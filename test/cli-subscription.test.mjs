import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {openManagedStore} from '../managed-store.mjs';
import {makeManagedRuntime} from '../managed-runtime.mjs';

const ACTIVE={plan:'team',workspace:'a'.repeat(64),organization:'org'};
const OTHER={plan:'team',workspace:'b'.repeat(64),organization:'org2'};
const tick=()=>new Promise(r=>setTimeout(r,10));

function fakes({active=ACTIVE}={}){
  const calls={resolve:0,prepare:0,checkout:0,preflight:0,run:0,preflightArgs:[]};
  const git={
    async prepare(){calls.prepare++;return {cwd:'/tmp/fake-repo',base:'c'.repeat(40)};},
    async checkout(){calls.checkout++;return {cwd:'/tmp/fake-wt',base:'c'.repeat(40)};},
    async integrate(){return {status:'landed',head:'d'.repeat(40)};},
    async verify(){return {ok:true,checks:[],head:'d'.repeat(40)};},
    async inspect(){return {head:'d'.repeat(40),clean:true};},
  };
  // Simulates the real preflight rule: a pinned account must match the active account.
  const provider={
    async preflight(args){
      calls.preflight++;calls.preflightArgs.push(structuredClone(args));
      if(!args.includedOnlyConfirmed)throw Error('Included-usage confirmation is required.');
      if(args.account&&JSON.stringify(args.account)!==JSON.stringify(active))throw Error('The active Claude account differs from the account bound to this run.');
      return {account:structuredClone(active)};
    },
    async run(){calls.run++;return {text:''};},
  };
  const hooks={resolve(){calls.resolve++;return null;}};
  return {calls,git,provider,hooks};
}
function runtime(store,f){
  return makeManagedRuntime({store,provider:f.provider,git:f.git,hooks:f.hooks,timers:false,
    projectContext:async()=>null,principles:async()=>null});
}
const base=(extra={})=>({title:'Task',goal:'Do the thing',path:'/tmp/fake-repo',checks:[{command:'node',args:['--test']}],limits:{maxRetries:0},...extra});
function sourceRecord(over={}){
  return {id:randomUUID(),title:'Source',goal:'g',guidance:'',root:'/tmp/fake-repo',checks:[],limits:{maxRetries:0},leadModel:'sonnet',implementorModel:'sonnet',
    includedOnlyConfirmed:true,includedOnlyConfirmedAt:new Date(0).toISOString(),accountBindingVersion:1,fableIncludedConfirmed:false,
    providerAccount:structuredClone(ACTIVE),status:'paused',createdAt:new Date(0).toISOString(),updatedAt:new Date(0).toISOString(),
    agents:[],decisions:[],direction:[],usage:{turns:0,tokens:0,costUsd:0},evidence:null,leadRequested:false,reviewRequested:false,wakeReasons:[],...over};
}

test('existing browser path is unchanged and seeds a reusable source', async()=>{
  const store=openManagedStore(':memory:');const f=fakes();const rt=runtime(store,f);
  try{
    const src=await rt.create(base({includedOnlyConfirmed:true}));
    assert.deepEqual(src.providerAccount,ACTIVE);
    assert.equal(src.includedOnlyConfirmed,true);
    assert.equal(src.fableIncludedConfirmed,false);
    assert.equal(src.accountBindingVersion,1);
    assert.equal(src.subscriptionSource,undefined);
    assert.equal(f.calls.preflightArgs[0].account,null);
    assert.equal(f.calls.preflightArgs[0].includedOnlyConfirmed,true);
    await tick();
    assert.ok(f.calls.run>=1,'lead launched on the browser path');
    const next=await rt.create(base({reuseSubscriptionFromRunId:src.id}));
    assert.deepEqual(next.providerAccount,ACTIVE);
    assert.equal(next.subscriptionSource.runId,src.id);
    assert.deepEqual(f.calls.preflightArgs[1].account,ACTIVE);
  }finally{rt.close();}
});

test('reuse copies the confirmed binding and preflight receives the source account', async()=>{
  const store=openManagedStore(':memory:');
  const src=sourceRecord({fableIncludedConfirmed:true});store.save(src);
  const f=fakes();const rt=runtime(store,f);
  try{
    const run=await rt.create(base({reuseSubscriptionFromRunId:src.id,leadModel:'fable'}));
    assert.deepEqual(run.providerAccount,src.providerAccount);
    assert.equal(run.includedOnlyConfirmed,true);
    assert.equal(typeof run.includedOnlyConfirmedAt,'string');
    assert.equal(run.fableIncludedConfirmed,true);
    assert.equal(run.accountBindingVersion,1);
    assert.equal(run.subscriptionSource.runId,src.id);
    assert.equal(typeof run.subscriptionSource.at,'string');
    assert.equal(f.calls.prepare,1);assert.equal(f.calls.preflight,1);
    const args=f.calls.preflightArgs[0];
    assert.deepEqual(args.account,src.providerAccount);
    assert.equal(args.includedOnlyConfirmed,true);
    assert.equal(args.fableIncludedConfirmed,true);
    assert.equal(args.legacyPersonalOnly,false);
    assert.notEqual(run.status,'failed');
    // The source run is not resumed or changed by being reused.
    assert.equal(rt.peek(src.id).status,'paused');
    assert.deepEqual(rt.peek(src.id).providerAccount,ACTIVE);
    // Consistent explicit flags are accepted.
    await tick();
    const again=await rt.create(base({reuseSubscriptionFromRunId:src.id,includedOnlyConfirmed:true,fableIncludedConfirmed:true}));
    assert.equal(again.subscriptionSource.runId,src.id);
  }finally{rt.close();}
});

test('account mismatch is refused by preflight and no model launches', async()=>{
  const store=openManagedStore(':memory:');
  const src=sourceRecord();store.save(src);
  const f=fakes({active:OTHER});const rt=runtime(store,f);
  try{
    const run=await rt.create(base({reuseSubscriptionFromRunId:src.id}));
    assert.equal(run.status,'failed');
    assert.match(run.reason,/differs/);
    assert.deepEqual(run.providerAccount,ACTIVE);
    await tick();
    assert.equal(f.calls.preflight,1);
    assert.equal(f.calls.run,0);
  }finally{rt.close();}
});

test('invalid reuse requests are rejected before checkout or any provider call', async()=>{
  const store=openManagedStore(':memory:');
  const ok=sourceRecord();
  const noAccount=sourceRecord({providerAccount:undefined});
  const personal=sourceRecord({providerAccount:{...ACTIVE,plan:'pro'}});
  const badPrint=sourceRecord({providerAccount:{...ACTIVE,workspace:'xyz'}});
  const upperPrint=sourceRecord({providerAccount:{...ACTIVE,workspace:'A'.repeat(64)}});
  const unconfirmed=sourceRecord({includedOnlyConfirmed:false});
  for(const r of [ok,noAccount,personal,badPrint,upperPrint,unconfirmed])store.save(r);
  const f=fakes();const rt=runtime(store,f);
  const cases=[
    [{reuseSubscriptionFromRunId:'not-a-uuid'},/Invalid subscription source/],
    [{reuseSubscriptionFromRunId:''},/Invalid subscription source/],
    [{reuseSubscriptionFromRunId:42},/Invalid subscription source/],
    [{reuseSubscriptionFromRunId:ok.id+'x'},/Invalid subscription source/],
    [{reuseSubscriptionFromRunId:randomUUID()},/not found/],
    // IDs are matched exactly; an uppercase form of a stored lowercase ID is not found.
    [{reuseSubscriptionFromRunId:ok.id.toUpperCase()},/not found/],
    [{reuseSubscriptionFromRunId:noAccount.id},/no verified provider account/],
    [{reuseSubscriptionFromRunId:personal.id},/Team plan/],
    [{reuseSubscriptionFromRunId:badPrint.id},/workspace fingerprint/],
    [{reuseSubscriptionFromRunId:upperPrint.id},/workspace fingerprint/],
    [{reuseSubscriptionFromRunId:unconfirmed.id},/included-usage confirmation/],
    [{reuseSubscriptionFromRunId:ok.id,leadModel:'fable'},/Fable/],
    [{reuseSubscriptionFromRunId:ok.id,implementorModel:'fable'},/Fable/],
    [{reuseSubscriptionFromRunId:ok.id,checkerModel:'fable'},/Fable/],
    [{reuseSubscriptionFromRunId:ok.id,includedOnlyConfirmed:false},/contradicts/],
    [{reuseSubscriptionFromRunId:ok.id,fableIncludedConfirmed:true},/contradicts/],
  ];
  try{
    for(const [extra,pattern] of cases){
      await assert.rejects(rt.create(base(extra)),pattern,JSON.stringify(extra));
    }
    await tick();
    assert.equal(f.calls.resolve,0);
    assert.equal(f.calls.prepare,0);
    assert.equal(f.calls.checkout,0);
    assert.equal(f.calls.preflight,0);
    assert.equal(f.calls.run,0);
    // Nothing was created and the sources were not touched.
    assert.equal(rt.list().length,6);
    for(const r of rt.list())assert.equal(r.status,'paused');
  }finally{rt.close();}
});

test('without reuse, missing confirmation still fails closed in preflight', async()=>{
  const store=openManagedStore(':memory:');const f=fakes();const rt=runtime(store,f);
  try{
    const run=await rt.create(base());
    assert.equal(run.status,'failed');
    assert.equal(run.includedOnlyConfirmed,false);
    assert.equal(run.subscriptionSource,undefined);
    await tick();
    assert.equal(f.calls.run,0);
  }finally{rt.close();}
});
