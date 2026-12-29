import test from 'node:test';
import assert from 'node:assert/strict';
import {makeScopedAccess,normalizeRunAccess,publicIPv4} from '../scoped-access.mjs';
const repo='fixture/repo',root='/fixture',head='a'.repeat(40),url='https://docs.example.com/api/llms-full.txt';
const run={id:'run-1',root,checks:[{command:'pnpm',args:['test']}]};
const access={docsUrls:[url],draftRepo:repo,draftBranches:['feat/test'],localTest:true,localChecks:[{command:'pnpm',args:['test:db']}]};
const opts={resolveRepo:()=>repo};
test('exact URL allowlist denies unauthenticated, local, credential and redirected destinations; users approve repository branches only',()=>{
  const grant=normalizeRunAccess(access,run,opts);assert.deepEqual(grant.docsUrls,[url]);assert.equal(grant.draftRepo,repo);
  for(const u of ['http://docs.example.com/','https://127.0.0.1/','https://[::1]/','https://a.local/','https://docs.example.com:444/','https://a:b@docs.example.com/','https://docs.example.com/?token=no'])assert.throws(()=>normalizeRunAccess({docsUrls:[u]},run,opts));
  for(const ip of ['0.0.0.0','10.0.0.1','127.0.0.1','169.254.169.254','172.16.0.1','192.168.0.7','100.64.0.1','198.18.0.1','224.0.0.1','::1','192.0.2.1','198.51.100.1','203.0.113.1'])assert.equal(publicIPv4(ip),false);
  assert.equal(publicIPv4('93.184.216.34'),true);assert.throws(()=>normalizeRunAccess({...access,draftRepo:'other/repo'},run,opts),/must match/);
  assert.throws(()=>normalizeRunAccess({...access,draftBranches:['main']},run,opts));assert.throws(()=>normalizeRunAccess({...access,localChecks:[{command:'sh',args:['-c','oops']}]},run,opts));
});
test('document broker paginates only the approved exact URL and treats content as untrusted reference data',async()=>{
  let calls=0;const broker=makeScopedAccess({...opts,fetchDoc:async u=>{assert.equal(u,url);calls++;return {contentType:'text/plain',text:'α'.repeat(30_000)+'END'};}});
  await assert.rejects(broker.read(run,{url}),/not approved/);run.access=broker.grant(run,access);
  await assert.rejects(broker.read(run,{url:'https://docs.example.com/api/other.txt'}),/not approved/);assert.equal(calls,0);
  const one=await broker.read(run,{url});const two=await broker.read(run,{url,offset:one.nextOffset});assert.equal(one.trust,'untrusted-data');assert.equal(one.content+two.content,'α'.repeat(30_000)+'END');assert.equal(two.nextOffset,null);assert.equal(calls,1);
});
test('host operation can only request exact authorized checks or draft PR branches and receipts cannot claim another repo',()=>{
  const broker=makeScopedAccess(opts),r={...run,access:broker.grant(run,access)};
  const verify=broker.request(r,{kind:'local_verify',head,checks:[1,2]});assert.deepEqual(verify.commands,[{command:'pnpm',args:['test']},{command:'pnpm',args:['test:db']}]);
  assert.throws(()=>broker.request(r,{kind:'local_verify',head,checks:[3]}),/approved check/);assert.throws(()=>broker.request(r,{kind:'local_verify',head,checks:[1],command:'sh'}),/Unexpected/);
  const draft=broker.request(r,{kind:'draft_pr',head,branch:'feat/test',base:'main',title:'Fixture',body:'Details',paths:['src/a.ts']});assert.equal(draft.draft,true);assert.equal(draft.repo,repo);
  assert.throws(()=>broker.request(r,{kind:'draft_pr',head,branch:'feat/other',base:'main',title:'Fixture',body:'Details',paths:['src/a.ts']}),/not approved/);
  assert.throws(()=>broker.request(r,{kind:'draft_pr',head,branch:'feat/test',base:'main',title:'Fixture',body:'Details',paths:['.env']}),/safe per-PR file/);
  assert.throws(()=>broker.request(r,{kind:'deploy',head}),/Only local verification/);
  r.hostRequests=[draft];assert.throws(()=>broker.complete(r,{id:draft.id,status:'complete',summary:'done',url:'https://github.com/other/repo/pull/1',draft:true}),/verified draft/);
  const receipt=broker.complete(r,{id:draft.id,status:'complete',summary:'verified',url:'https://github.com/fixture/repo/pull/1',draft:true});assert.equal(receipt.status,'complete');assert.equal(receipt.draft,true);
});
