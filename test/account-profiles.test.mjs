// Account profile registry: pure node:test, no network, no node_modules, no real Claude login.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  makeProfileRegistry, normalizeLabel, identityHash, workspaceHash, profileStatus, inspectClaude, DEFAULT_PROFILE, PROFILE_ID,
} from '../account-profiles.mjs';
import {
  encodeProjectPath, findTranscript, readNamedSession, selectSessionRows, shapeSessionPage,
} from '../managed-session-reader.mjs';

const HEX64=/^[0-9a-f]{64}$/;
const EMAIL='Person.Example@Example.invalid';
const ORG='org-synthetic-1234';
const SESSION='460342ec-db86-4560-94f3-598b478b98f2';
const baseEnv={HOME:'/fixture-home',PATH:'/bin:/usr/bin',ANTHROPIC_API_KEY:'secret-key',CLAUDE_CODE_OAUTH_TOKEN:'secret-token',
  CLAUDE_CONFIG_DIR:'/repo/evil-config',ANTHROPIC_BASE_URL:'https://example.invalid'};
const signedIn={loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty',subscriptionType:'max',email:EMAIL,orgId:ORG,orgName:EMAIL+"'s Organization"};

function home(t){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'ws-profiles-test-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return {base:dir,directory:join(dir,'accounts')};
}
function registry(t,options={}){
  const {base,directory}=home(t);
  const calls=[];
  const inspect=options.inspect??((command,env)=>{calls.push({command,env});return {binary:'/bin/claude',version:'2.1.180 (Claude Code)',auth:signedIn};});
  const reg=makeProfileRegistry({directory,env:baseEnv,inspect,clock:()=>Date.UTC(2026,11,29)});
  return {reg,calls,base,directory};
}

test('default profile is built in and adds no CLAUDE_CONFIG_DIR; ambient secrets are stripped',async t=>{
  const {reg}=registry(t);
  assert.deepEqual(reg.get('default'),{...DEFAULT_PROFILE});
  const env=reg.env('default');
  assert.deepEqual(env,{HOME:'/fixture-home',PATH:'/bin:/usr/bin'});
  assert.equal('CLAUDE_CONFIG_DIR' in env,false);
  assert.throws(()=>reg.sessionTranscriptDir('default'),/default profile/);
  assert.throws(()=>reg.get('p_0000000000000000'),/^Error: Account profile not found\.$/);
  assert.throws(()=>reg.get('../x'),/Account profile not found\./);
  assert.throws(()=>reg.env(undefined),/Account profile not found\./);
  assert.throws(()=>makeProfileRegistry({directory:'relative/accounts'}),/absolute/);
});

test('env(id) is built from the injected caller env (HOME/PATH), not from the registry method itself',async t=>{
  // Regression: the env option must not be shadowed by the public env(id) method.
  const {directory}=home(t);
  const injected={HOME:'/injected-home',PATH:'/injected/bin:/usr/bin',USER:'fixture',ANTHROPIC_API_KEY:'secret-key',CLAUDE_CONFIG_DIR:'/repo/evil-config'};
  const reg=makeProfileRegistry({directory,env:injected,inspect:()=>assert.fail('no probe')});
  const def=reg.env('default');
  assert.equal(def.HOME,'/injected-home');
  assert.equal(def.PATH,'/injected/bin:/usr/bin');
  assert.equal(def.USER,'fixture');
  assert.equal('CLAUDE_CONFIG_DIR' in def,false,'default never carries CLAUDE_CONFIG_DIR, even when the caller env has one');
  assert.equal(def.ANTHROPIC_API_KEY,undefined);
  const id=(await reg.create({label:'Named'})).id;
  const named=reg.env(id);
  assert.equal(named.HOME,'/injected-home');
  assert.equal(named.PATH,'/injected/bin:/usr/bin');
  assert.equal(named.CLAUDE_CONFIG_DIR,join(realpathSync(directory),id));
  assert.equal(named.ANTHROPIC_API_KEY,undefined);
  assert.notEqual(named.HOME,process.env.HOME==='/injected-home'?null:process.env.HOME);
  // The caller env object is not mutated.
  assert.equal(injected.CLAUDE_CONFIG_DIR,'/repo/evil-config');
});

test('named profile: private registry, random id, 0700 config dir and env with only safe keys plus CLAUDE_CONFIG_DIR',async t=>{
  const {reg,calls,directory}=registry(t);
  const before={...process.env};
  const status=await reg.create({label:'  Work account '});
  assert.match(status.id,PROFILE_ID);
  assert.equal(status.label,'Work account');
  assert.equal(status.kind,'named');
  assert.equal(status.loggedIn,false);
  assert.equal(calls.length,0,'creating a profile performs no auth or status action');
  const real=realpathSync(directory);
  assert.equal(status.configDir,join(real,status.id));
  assert.equal(status.loginCommand,'CLAUDE_CONFIG_DIR="'+join(real,status.id)+'" claude auth login');
  assert.equal(statSync(real).mode&0o777,0o700);
  assert.equal(statSync(join(real,status.id)).mode&0o777,0o700);
  const file=join(real,'profiles.json');
  assert.equal(statSync(file).mode&0o777,0o600);
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')).profiles.map(p=>[p.id,p.label]),[[status.id,'Work account']]);
  const env=reg.env(status.id);
  assert.deepEqual(Object.keys(env).sort(),['CLAUDE_CONFIG_DIR','HOME','PATH']);
  assert.equal(env.CLAUDE_CONFIG_DIR,join(real,status.id));
  assert.equal(reg.sessionTranscriptDir(status.id),join(real,status.id));
  assert.deepEqual({...process.env},before,'no process.env mutation');
  // A second registry instance reads the same persisted record.
  const again=makeProfileRegistry({directory,env:baseEnv,inspect:()=>assert.fail('not needed')});
  assert.deepEqual(again.get(status.id),{id:status.id,label:'Work account',kind:'named'});
});

test('labels are validated, unique case-insensitively and capped at eight named profiles',async t=>{
  assert.equal(normalizeLabel(' a '),'a');
  for(const bad of ['', '   ', 'x'.repeat(41), 'tab\there', 'nl\nx', 'bell\u0007', '‮flip', 7, null])
    assert.throws(()=>normalizeLabel(bad),/label/i,String(bad));
  assert.equal(normalizeLabel('é'.repeat(40)).length,40);
  const {reg}=registry(t);
  await reg.create({label:'Team'});
  await assert.rejects(reg.create({label:'team'}),/already exists/);
  await assert.rejects(reg.create({label:'default (NATIVE login)'}),/already exists/);
  await assert.rejects(reg.create({label:'DEFAULT'}),/already exists/);
  for(let i=2;i<=8;i++)await reg.create({label:'P'+i});
  await assert.rejects(reg.create({label:'Ninth'}),/At most 8/);
  assert.equal((await reg.list()).length,9);
});

test('symlinked, swapped, traversal and loose-permission config dirs are refused (fail closed)',async t=>{
  const {reg,directory,base}=registry(t);
  const a=(await reg.create({label:'A'})).id;
  const b=(await reg.create({label:'B'})).id;
  const c=(await reg.create({label:'C'})).id;
  const real=realpathSync(directory);
  // Loose permissions.
  chmodSync(join(real,a),0o755);
  assert.throws(()=>reg.env(a),/other users/);
  chmodSync(join(real,a),0o700);
  assert.equal(reg.env(a).CLAUDE_CONFIG_DIR,join(real,a));
  // Replaced by a symlink to a directory outside the registry.
  const outside=join(base,'outside');mkdirSync(outside,{mode:0o700});
  rmSync(join(real,b),{recursive:true});symlinkSync(outside,join(real,b));
  assert.throws(()=>reg.env(b),/not a real directory/);
  assert.throws(()=>reg.sessionTranscriptDir(b),/not a real directory/);
  // Replaced by a file.
  rmSync(join(real,c),{recursive:true});writeFileSync(join(real,c),'x');
  assert.throws(()=>reg.env(c),/not a real directory/);
  // Traversal-shaped ids never resolve to a profile.
  for(const id of ['../outside','p_../../x','P_0123456789ABCDEF','/abs'])assert.throws(()=>reg.env(id),/not found/);
  // A loose registry root is refused too.
  chmodSync(real,0o755);
  assert.throws(()=>reg.env(a),/other users/);
  chmodSync(real,0o700);
  // Unsafe directories are reported in status without probing Claude.
  const status=await reg.refresh(b);
  assert.equal(status.loggedIn,false);assert.match(status.error,/safety checks/);assert.equal(status.configDir,null);
});

test('a registry root that is a symlink is refused before it is canonicalized',async t=>{
  const {base}=home(t);
  const target=join(base,'real-accounts');mkdirSync(target,{mode:0o700});
  const link=join(base,'accounts');symlinkSync(target,link);
  const reg=makeProfileRegistry({directory:link,env:baseEnv,inspect:()=>assert.fail('no probe')});
  await assert.rejects(reg.create({label:'Work'}),/not a real directory/);
  assert.throws(()=>reg.get('p_0123456789abcdef'),/not a real directory/);
  await assert.rejects(reg.list(),/not a real directory/);
  assert.equal(existsSync(join(target,'profiles.json')),false,'nothing is written through the symlinked root');
  // The canonical target itself is accepted (the refusal is about the symlink, not the directory).
  const direct=makeProfileRegistry({directory:target,env:baseEnv,inspect:()=>assert.fail('no probe')});
  assert.match((await direct.create({label:'Work'})).id,PROFILE_ID);
});

test('a registry root with group or other permission bits is refused',async t=>{
  for(const mode of [0o750,0o705,0o777]){
    const {directory}=home(t);
    mkdirSync(directory,{mode:0o700});
    chmodSync(directory,mode);
    const reg=makeProfileRegistry({directory,env:baseEnv,inspect:()=>assert.fail('no probe')});
    await assert.rejects(reg.create({label:'Work'}),/must not be accessible to other users/,mode.toString(8));
    assert.throws(()=>reg.get('p_0123456789abcdef'),/must not be accessible to other users/);
    assert.equal(existsSync(join(directory,'profiles.json')),false);
  }
});

test('profiles.json must be a private 0600 regular file: 0644 or a symlink is refused at load and never partially applied',async t=>{
  const {reg,directory,base}=registry(t);
  const id=(await reg.create({label:'Work'})).id;
  const real=realpathSync(directory), file=join(real,'profiles.json');
  const fresh=()=>makeProfileRegistry({directory,env:baseEnv,inspect:()=>assert.fail('no probe')});
  for(const mode of [0o644,0o640,0o604]){
    chmodSync(file,mode);
    const loose=fresh();
    assert.throws(()=>loose.get(id),/^Error: The account profile registry could not be read safely\.$/,mode.toString(8));
    await assert.rejects(loose.list(),/could not be read safely/);
    await assert.rejects(loose.create({label:'Other'}),/could not be read safely/);
  }
  chmodSync(file,0o600);
  // Refused loads applied nothing: the file still has exactly the original record and loads cleanly.
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')).profiles.map(p=>p.id),[id]);
  assert.deepEqual(fresh().get(id),{id,label:'Work',kind:'named'});
  // A symlink is refused even when its target is a private 0600 file.
  const elsewhere=join(base,'elsewhere.json');
  writeFileSync(elsewhere,readFileSync(file),{mode:0o600});
  rmSync(file);symlinkSync(elsewhere,file);
  assert.throws(()=>fresh().get(id),/could not be read safely/);
});

test('a symlinked registry file is not trusted',async t=>{
  const {base,directory}=home(t);
  mkdirSync(directory,{mode:0o700});
  writeFileSync(join(base,'elsewhere.json'),JSON.stringify({profiles:[{id:'p_0123456789abcdef',label:'Injected'}]}));
  symlinkSync(join(base,'elsewhere.json'),join(directory,'profiles.json'));
  const reg=makeProfileRegistry({directory,env:baseEnv,inspect:()=>({})});
  assert.throws(()=>reg.get('p_0123456789abcdef'),/could not be read safely/);
});

test('status never contains an email, orgId or token; identity and workspace are sha256 hex',async t=>{
  const {reg,calls}=registry(t);
  const id=(await reg.create({label:'Personal'})).id;
  const all=await reg.list();
  assert.equal(all.length,2);
  const named=all.find(s=>s.id===id), def=all.find(s=>s.id==='default');
  for(const s of all){
    const text=JSON.stringify(s);
    assert.ok(!text.toLowerCase().includes(EMAIL.toLowerCase()),'no email');
    assert.ok(!text.includes(ORG),'no orgId');
    assert.ok(!/secret|token/i.test(text),'no tokens');
    assert.deepEqual(Object.keys(s).sort(),['checkedAt','configDir','eligible','error','id','identity','kind','label','loggedIn','loginCommand','plan','version','workspace','workspaceLabel'].sort());
    assert.match(s.identity,HEX64);assert.match(s.workspace,HEX64);
    assert.equal(s.loggedIn,true);assert.equal(s.plan,'max');assert.equal(s.eligible,true);
    assert.equal(s.workspaceLabel,null,'org names embedding an email are withheld');
    assert.equal(s.checkedAt,'2026-12-29T00:00:00.000Z');
    assert.equal(s.version,'2.1.180 (Claude Code)');
  }
  assert.equal(named.identity,createHash('sha256').update('workstreams-account:'+EMAIL.trim().toLowerCase()).digest('hex'));
  assert.equal(named.identity,identityHash('  '+EMAIL.toUpperCase()+' '));
  assert.equal(named.workspace,createHash('sha256').update(ORG).digest('hex'));
  assert.equal(def.loginCommand,null);assert.equal(def.configDir,null);
  assert.ok(named.loginCommand.includes(named.configDir));
  // Inspect got the profile env: default without CLAUDE_CONFIG_DIR, named with its own.
  assert.equal(calls.find(c=>!c.env.CLAUDE_CONFIG_DIR).env.HOME,'/fixture-home');
  assert.equal(calls.find(c=>c.env.CLAUDE_CONFIG_DIR).env.CLAUDE_CONFIG_DIR,named.configDir);
  for(const c of calls)assert.equal(c.env.ANTHROPIC_API_KEY,undefined);
  assert.equal(identityHash(undefined),null);assert.equal(identityHash('  '),null);assert.equal(workspaceHash(''),null);
});

test('signed-out, ineligible and failed status probes are reported without throwing',async t=>{
  let auth={loggedIn:false};
  const {reg}=registry(t,{inspect:()=>{if(auth==='throw')throw Object.assign(Error('nope'),{code:'claude_missing'});return {binary:'/bin/claude',version:'2.1.180',auth};}});
  let s=await reg.refresh('default');
  assert.equal(s.loggedIn,false);assert.equal(s.eligible,false);assert.equal(s.plan,null);assert.equal(s.identity,null);assert.equal(s.error,null);
  auth={...signedIn,email:undefined,apiProvider:'bedrock',orgName:'Acme Team'};
  s=await reg.refresh('default');
  assert.equal(s.loggedIn,true);assert.equal(s.eligible,false);assert.equal(s.identity,null);assert.equal(s.workspaceLabel,'Acme Team');
  auth={...signedIn,subscriptionType:'enterprise'};
  s=await reg.refresh('default');
  assert.equal(s.plan,null);assert.equal(s.eligible,false);
  auth='throw';
  s=await reg.refresh('default');
  assert.equal(s.loggedIn,false);assert.equal(s.error,'Claude Code was not found.');
  assert.equal(profileStatus({id:'x',label:'x',kind:'named'},{info:{auth:signedIn},error:'boom'}).identity,null);
});

test('default status probe is asynchronous, tolerates the signed-out nonzero exit and uses the given env',{skip:process.platform==='win32'},async t=>{
  const {base}=home(t);
  const bin=join(base,'bin');mkdirSync(bin);
  writeFileSync(join(bin,'claude'),[
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "2.1.180 (Claude Code)"; exit 0; fi',
    'if [ -n "$CLAUDE_CONFIG_DIR" ]; then echo \'{"loggedIn":false,"profile":"named"}\'; exit 1; fi',
    'echo \'{"loggedIn":true}\'',
  ].join('\n')+'\n',{mode:0o755});
  let ticked=false;
  setImmediate(()=>{ticked=true;});
  const info=await inspectClaude('claude',{PATH:bin});
  assert.equal(ticked,true,'the event loop kept running during the probe');
  assert.equal(info.version,'2.1.180 (Claude Code)');
  assert.deepEqual(info.auth,{loggedIn:true});
  assert.equal(info.binary,join(bin,'claude'));
  const signedOut=await inspectClaude('claude',{PATH:bin,CLAUDE_CONFIG_DIR:join(base,'cfg')});
  assert.deepEqual(signedOut.auth,{loggedIn:false,profile:'named'});
  await assert.rejects(inspectClaude('claude',{PATH:join(base,'nowhere')}),e=>e.code==='claude_missing');
});

test('list is cached unless refresh is requested; concurrent refreshes share one probe',async t=>{
  let n=0;
  const {reg}=registry(t,{inspect:async()=>{n++;await new Promise(r=>setTimeout(r,5));return {binary:'/bin/claude',version:'2.1.180',auth:signedIn};}});
  await reg.list();assert.equal(n,1);
  await reg.list();assert.equal(n,1);
  await reg.list({refresh:true});assert.equal(n,2);
  await Promise.all([reg.refresh('default'),reg.refresh('default')]);assert.equal(n,3);
  await assert.rejects(reg.refresh('p_ffffffffffffffff'),/Account profile not found\./);
});

test('concurrent env() calls for two profiles stay distinct fresh objects',async t=>{
  const {reg}=registry(t);
  const a=(await reg.create({label:'A'})).id, b=(await reg.create({label:'B'})).id;
  const envs=await Promise.all(Array.from({length:20},(_,i)=>Promise.resolve().then(()=>reg.env(i%2?a:b))));
  envs.forEach((e,i)=>assert.ok(e.CLAUDE_CONFIG_DIR.endsWith('/'+(i%2?a:b))));
  envs[0].CLAUDE_CONFIG_DIR='/tampered';
  assert.ok(reg.env(b).CLAUDE_CONFIG_DIR.endsWith('/'+b));
  assert.equal(reg.env('default').CLAUDE_CONFIG_DIR,undefined);
});

test('named session reader requires the native transcript under CLAUDE_CONFIG_DIR before calling the SDK',async t=>{
  const {base}=home(t);
  const config=join(base,'cfg');mkdirSync(config,{mode:0o700});
  const cwd=join(base,'work tree.x');mkdirSync(cwd);
  assert.equal(encodeProjectPath('/a/b c.d_e'),'-a-b-c-d-e');
  let sdkCalls=0;
  const rows=Array.from({length:3},(_,i)=>({session_id:SESSION,type:'assistant',message:{content:'row '+i},extra:'dropped'}));
  const sdk={getSessionInfo:async(id,o)=>{sdkCalls++;assert.deepEqual(o,{dir:cwd});return {sessionId:id,cwd};},getSessionMessages:async(id,o)=>{assert.deepEqual(o,{dir:cwd,offset:0,limit:40});return rows;}};
  const req={sessionId:SESSION,dir:cwd,offset:0};
  let out=await readNamedSession(req,{env:{CLAUDE_CONFIG_DIR:config},sdk});
  assert.deepEqual(out,{ok:false,error:'The session transcript was not found in this account profile.'});
  out=await readNamedSession(req,{env:{},sdk});
  assert.equal(out.ok,false);
  assert.equal(sdkCalls,0);
  const project=join(config,'projects',encodeProjectPath(cwd));mkdirSync(project,{recursive:true});
  // A symlinked transcript is not accepted.
  writeFileSync(join(base,'real.jsonl'),'{}');symlinkSync(join(base,'real.jsonl'),join(project,SESSION+'.jsonl'));
  assert.equal((await readNamedSession(req,{env:{CLAUDE_CONFIG_DIR:config},sdk})).ok,false);
  rmSync(join(project,SESSION+'.jsonl'));writeFileSync(join(project,SESSION+'.jsonl'),'{}\n');
  assert.equal(findTranscript(config,cwd,SESSION),join(project,SESSION+'.jsonl'));
  out=await readNamedSession(req,{env:{CLAUDE_CONFIG_DIR:config},sdk});
  assert.equal(out.ok,true);assert.equal(out.start,0);
  assert.deepEqual(out.info,{sessionId:SESSION,cwd});
  assert.deepEqual(out.rows[0],{session_id:SESSION,type:'assistant',message:{content:'row 0'}});
  assert.equal(sdkCalls,1);
  assert.equal((await readNamedSession({...req,sessionId:'nope'},{env:{CLAUDE_CONFIG_DIR:config},sdk})).ok,false);
  const foreign={getSessionInfo:sdk.getSessionInfo,getSessionMessages:async()=>[{session_id:'other'}]};
  assert.match((await readNamedSession(req,{env:{CLAUDE_CONFIG_DIR:config},sdk:foreign})).error,/unexpected session/);
  // A transcript stored under another profile's config dir does not satisfy this profile.
  const other=join(base,'cfg-other');mkdirSync(join(other,'projects',encodeProjectPath(cwd)),{recursive:true,mode:0o700});
  assert.deepEqual(await readNamedSession(req,{env:{CLAUDE_CONFIG_DIR:other},sdk}),
    {ok:false,error:'The session transcript was not found in this account profile.'});
  assert.throws(()=>findTranscript(other,cwd,SESSION));
  assert.equal(sdkCalls,2);
});

test('long project paths use the truncated prefix and require exactly one match',async t=>{
  const {base}=home(t);
  const config=join(base,'cfg');mkdirSync(join(config,'projects'),{recursive:true});
  const long='/'+'a'.repeat(240);
  const prefix=encodeProjectPath(long).slice(0,200);
  const one=join(config,'projects',prefix+'-abc123');mkdirSync(one);
  writeFileSync(join(one,SESSION+'.jsonl'),'{}\n');
  assert.equal(findTranscript(config,long,SESSION),join(one,SESSION+'.jsonl'));
  const two=join(config,'projects',prefix+'-def456');mkdirSync(two);
  writeFileSync(join(two,SESSION+'.jsonl'),'{}\n');
  assert.throws(()=>findTranscript(config,long,SESSION),'ambiguous matches fail closed');
});

test('shared page shaping matches the latest/offset paging rules',()=>{
  const raw=Array.from({length:125},(_,i)=>({session_id:SESSION,type:'user',message:{content:[{type:'text',text:'R'+i},{type:'thinking',thinking:'hidden'}]}}));
  const {start,rows}=selectSessionRows(raw,-1);
  assert.equal(start,80);assert.equal(rows.length,45);
  const page=shapeSessionPage(SESSION,-1,start,rows);
  assert.equal(page.previousOffset,40);assert.equal(page.nextOffset,null);
  assert.doesNotMatch(JSON.stringify(page),/hidden/);
  const first=shapeSessionPage(SESSION,0,0,raw.slice(0,40));
  assert.equal(first.nextOffset,40);assert.equal(first.previousOffset,null);
});
