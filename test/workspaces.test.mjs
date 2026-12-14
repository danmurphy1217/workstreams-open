import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCore } from '../core.mjs';
import { demoRuntime } from '../agents.mjs';
import { createTerminalBridge,inspectFolder } from '../workspaces.mjs';

function fixture(t,bridge){
  const dir=mkdtempSync(join(tmpdir(),'workstreams-folder-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  const repo=join(dir,'project'),file=join(dir,'state','state.json');
  mkdirSync(repo);mkdirSync(join(repo,'nested'));
  const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  git('init','-q','-b','main');
  writeFileSync(join(repo,'example'),'committed\n');
  git('add','example');
  git('-c','user.name=Test','-c','user.email=test@example.test','commit','-qm','fixture');
  writeFileSync(join(repo,'example'),'uncommitted draft\n');
  return {dir,repo,file,git,core:createCore(demoRuntime,file,{bridge})};
}
test('two worktrees from the same repo start at the chosen commit and preserve dirty source files',t=>{
  const {repo,git,core}=fixture(t);
  const input={goal:'Test isolation',checkout:'worktree',path:join(repo,'nested')};
  const base=inspectFolder(repo);
  assert.equal(base.dirty,true);
  const a=core.create({...input,title:'One'});
  const b=core.create({...input,title:'Two'});
  assert.equal(a.workspace.repository,b.workspace.repository);
  assert.equal(a.checkout.base,base.head);
  assert.notEqual(a.checkout.branch,b.checkout.branch);
  assert.notEqual(a.checkout.cwd,b.checkout.cwd);
  writeFileSync(join(a.checkout.cwd,'example'),'first writer\n');
  assert.equal(readFileSync(join(b.checkout.cwd,'example'),'utf8'),'committed\n');
  assert.equal(readFileSync(join(repo,'example'),'utf8'),'uncommitted draft\n');
  assert.equal(git('branch','--show-current'),'main');
});
test('an existing checkout cannot be assigned twice and non-Git folders never initialize Git',t=>{
  const {repo,dir,core}=fixture(t);
  const raw=join(dir,'plain');mkdirSync(raw);
  const data={title:'Own this',goal:'Use existing checkout',checkout:'folder',path:repo};
  assert.equal(core.create(data).checkout.kind,'git');
  assert.throws(()=>core.create({...data,path:join(repo,'nested')}),/already has a workstream/);
  assert.throws(()=>core.create({...data,path:raw,checkout:'worktree'}),/needs a Git repository/);
  assert.equal(core.create({...data,path:raw}).checkout.kind,'folder');
});
test('attach uses exact tmux pane and cwd, never submits Enter, rejects stale or shell targets',async t=>{
  let native,command='agy',pid='303';
  const calls=[];
  const bridge=createTerminalBridge((_binary,args)=>{
    calls.push(args);
    if(args[0]==='display-message'||args[0]==='list-panes') return ['913','%9',pid,'0',command,native].join('\t');
    if(args[0]==='capture-pane')return 'Visible output';
    return '';
  });
  const {repo,core}=fixture(t,bridge);native=inspectFolder(repo).cwd;
  assert.equal(core.terminals(repo)[0].command,'agy');
  const s=core.create({title:'Bring in Neon',goal:'Keep context',checkout:'folder',path:repo,transport:'tmux',terminalId:'%9'});
  assert.equal(await core.screen(s.id),'Visible output');
  assert.throws(()=>core.act(s.id,'start',{}),/existing session/);
  core.act(s.id,'stage',{text:'Review the next patch'});
  assert.deepEqual(calls.at(-1),['send-keys','-t','%9','-l','--','Review the next patch']);
  assert.throws(()=>core.act(s.id,'stage',{text:'multi\nline'}),/single plain-text/);
  pid='304';assert.throws(()=>core.act(s.id,'stage',{text:'Review'}),/changed/);
  command='zsh';assert.throws(()=>core.act(s.id,'stage',{text:'Review'}),/not an active CLI/);
  assert.equal(calls.filter(x=>x[0]==='send-keys').length,1);
  assert.equal(readFileSync(join(repo,'example'),'utf8'),'uncommitted draft\n');
});

test('cmux requires a stable surface UUID and affirmative staging; rejects escaped newline',t=>{
  const sent=[];
  const bridge=createTerminalBridge((binary,args)=>{sent.push([binary,args]);return 'visible';});
  const {repo,core}=fixture(t,bridge);
  const id='ddb5569d-a978-4ec4-a099-496279d69347';
  const data={title:'Bring in Claude',goal:'Preserve terminal',checkout:'folder',path:repo,transport:'cmux'};
  assert.throws(()=>core.create({...data,terminalId:'surface:4'}),/UUID/);
  const s=core.create({...data,terminalId:id});
  assert.throws(()=>core.act(s.id,'stage',{text:'plain text'}),/Confirm/);
  assert.throws(()=>core.act(s.id,'stage',{text:'line\\n',confirmed:true}),/escapes/);
  assert.equal(sent.length,0);
  core.act(s.id,'stage',{text:'Review changes',confirmed:true});
  assert.deepEqual(sent,[['cmux',['read-screen','--surface',id]],['cmux',['send','--surface',id,'Review changes']]]);
});
