import { execFileSync } from 'node:child_process';
import { existsSync,mkdirSync,writeFileSync,realpathSync,readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { demoRuntime } from './agents.mjs';

export function makeSample(directory){
  const cwd=join(directory,'sample-repo');
  mkdirSync(cwd,{recursive:true,mode:0o700});
  if(!existsSync(join(cwd,'.git'))){
    if(readdirSync(cwd).length)throw Error('The sample destination already contains files. Choose an empty data directory.');
    const git=(...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','commit.gpgSign=false',...args],
      {cwd,stdio:'pipe',timeout:5000});
    git('init','-q','-b','main');
    writeFileSync(join(cwd,'notes.txt'),'Decisions and next steps for the demo.\n',{flag:'wx'});
    git('add','--','notes.txt');
    git('-c','user.name=Workstreams sample','-c','user.email=sample@example.test','commit','-qm','Start the sample repository');
    writeFileSync(join(cwd,'notes.txt'),'Decisions and next steps for the demo.\nUncommitted: split the smoke test from the UI tests.\n');
  }
  const folder=realpathSync(cwd);
  const sessions=[
    {id:'sample-released',title:'Eval runner discussion',cwd:folder,updatedAt:null,status:'idle'},
    {id:'sample-busy',title:'Release checklist',cwd:folder,updatedAt:null,status:'active'}
  ];
  return {
    cwd:folder,
    runtime:{...demoRuntime,async lead(s,signal){
      if(!s.workers.length)return demoRuntime.lead(s,signal);
      const decision=s.brief.decisions.at(-1);
      if(decision)return {action:'finish',text:'Demo complete. Your decision is recorded; no implementation or test ran.',tasks:[],
        checkpoint:{built:'The sample recorded the decision without editing a repo.',learning:'A source change and a change of project scope are different approvals.',reportedChecks:'Simulation only.',next:'Review the brief and the decision history.'}};
      return {action:'propose_change',text:'The demo surfaced a choice before changing course.',tasks:[],
        checkpoint:{built:'Two sample executor tasks reported their results.',learning:'The slower check depends on setup outside the initial scope.',reportedChecks:'Simulation only.',next:'Wait for a decision about the extra work.'},
        proposal:{approach:'Add a separate integration test to the sample scope.',reason:'It would cover the setup condition the narrower task does not check.',impact:'One additional task, outside the original scope.'}};
    }},
    entry:{label:'Sample CLI (no model calls)',adapter:{
      enabled:true,simulated:true,
      async list(selected){return selected===folder?sessions:[];},
      async send(session,_text,signal,onText){
        if(session.id!==sessions[0].id||session.cwd!==folder)throw Error('That sample session is not available.');
        await wait(280,null,{signal});
        const excerpt='From the saved discussion: keep the smoke test separate';
        onText(excerpt);
        await wait(330,null,{signal});
        return {reply:excerpt+' from the UI tests. This is a simulated reply. No model was called.',permissionsDenied:0};
      }
    }}
  };
}
