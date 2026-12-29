import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,realpathSync,writeFileSync,readFileSync,existsSync,rmSync,chmodSync,symlinkSync,cpSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {copyPreparedDependencies,readVerificationProfile} from '../managed-verifier.mjs';
import {validateVerificationTools} from '../managed-srt.mjs';
import {makeManagedGit} from '../managed-git.mjs';
const git=(cwd,...args)=>execFileSync('git',args,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe'],env:{...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'}}).trim();
function fixture(t){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'ws-verify-profile-')));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const source=join(dir,'source');mkdirSync(source);git(source,'init','-q');git(source,'config','user.name','Fixture');git(source,'config','user.email','fixture@example.test');
  writeFileSync(join(source,'package.json'),'{"name":"fixture","packageManager":"pnpm@8.15.9"}\n');
  writeFileSync(join(source,'pnpm-lock.yaml'),'lockfileVersion: 6.0\n');
  writeFileSync(join(source,'.gitignore'),'node_modules/\n');
  git(source,'add','.');git(source,'-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','base');
  const sourceHead=git(source,'rev-parse','HEAD');const managed=join(dir,'managed');mkdirSync(managed);const run={id:'run-1',root:source,base:sourceHead,access:{localTest:true}};
  const adapter=makeManagedGit({directory:managed});Object.assign(run,adapter.prepare(run));
  mkdirSync(join(source,'node_modules'));writeFileSync(join(source,'node_modules','fixture'),'prepared');writeFileSync(join(source,'private-note'),'not dependency');
  const profile={version:1,root:source,source,sourceHead,nixRoots:['/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-pnpm-8.15.9']};
  const file=join(managed,run.id,'verification-profile.json');return {dir,source,sourceHead,run,managed,profile,file};
}
// The prepared dependency source must be a separate checkout; use a clone of the
// original fixture so the normal input repository can remain unmodified by verification.
test('private profile requires local-test approval and matching root, revision, ownership and mode',t=>{
  const f=fixture(t);writeFileSync(f.file,JSON.stringify(f.profile),{mode:0o600});
  assert.equal(readVerificationProfile(f.managed,f.run).sourceHead,f.sourceHead);
  assert.throws(()=>readVerificationProfile(f.managed,{...f.run,access:{localTest:false}}),/not approved/);
  assert.throws(()=>readVerificationProfile(f.managed,{...f.run,root:'/wrong'}),/does not match/);
  chmodSync(f.file,0o644);assert.throws(()=>readVerificationProfile(f.managed,f.run),/private/);
  chmodSync(f.file,0o600);writeFileSync(f.file,JSON.stringify({...f.profile,sourceHead:'a'.repeat(40)}));assert.throws(()=>readVerificationProfile(f.managed,f.run),/pinned clean/);
});
test('prepared dependencies are copied only into a fresh checkout with matching manifests',t=>{
  const f=fixture(t);const dest=join(f.dir,'verify');git(f.source,'worktree','add','--detach',dest,f.sourceHead);
  const copier=(a,b)=>cpSync(a,b,{recursive:true,dereference:false,verbatimSymlinks:true});
  assert.equal(copyPreparedDependencies(f.source,dest,f.sourceHead,f.sourceHead,{copy:copier}),1);
  assert.equal(readFileSync(join(dest,'node_modules','fixture'),'utf8'),'prepared');assert.ok(!existsSync(join(dest,'private-note')));
  writeFileSync(join(dest,'node_modules','fixture'),'changed');assert.equal(readFileSync(join(f.source,'node_modules','fixture'),'utf8'),'prepared');
  writeFileSync(join(dest,'pnpm-lock.yaml'),'lockfileVersion: 9.0\n');git(dest,'add','pnpm-lock.yaml');git(dest,'-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','changed');
  assert.throws(()=>copyPreparedDependencies(f.source,dest,git(dest,'rev-parse','HEAD'),f.sourceHead,{copy:()=>assert.fail('copied stale dependencies')}),/stale/);
});
test('invalid toolchain roots are refused rather than allowing broad host access',()=>{
  for(const p of ['/','/nix/store','/Users/me','/nix/store/../tmp'])assert.throws(()=>validateVerificationTools({roots:[p],closure:[p]}),/Invalid verification toolchain/);
});
test('verification setup failure produces an environment blocker with no fake check results',async t=>{
  const f=fixture(t);let checked=false;
  const gitAdapter=makeManagedGit({directory:f.managed,prepareVerification:()=>{throw Error('offline dependencies stale');},runCheck:async()=>{checked=true;return {passed:true};}});
  const result=await gitAdapter.verify(f.run,[{command:'node',args:['--version']}]);
  assert.equal(result.ok,false);assert.equal(result.environmentBlocked,true);assert.deepEqual(result.checks,[]);assert.match(result.reason,/stale/);assert.equal(checked,false);
});
