// The following controls only declared plan changes. It is not a semantic verifier of worker edits.
const text=(x,max=1200)=>typeof x==='string'?x.trim().slice(0,max):'';
export function newBrief(){
  return {baseline:'',approach:'',implementation:'',checkpoints:[],pending:null,decisions:[],next:''};
}

export function normalizeCheckpoint(checkpoint){
  if(!checkpoint||typeof checkpoint!=='object'||Array.isArray(checkpoint))return null;
  return {
    approach:text(checkpoint.approach),
    built:text(checkpoint.built),
    learning:text(checkpoint.learning),
    reportedChecks:text(checkpoint.reportedChecks),
    next:text(checkpoint.next)
  };
}
export function normalizeProposal(proposal){
  if(!proposal||typeof proposal!=='object'||Array.isArray(proposal))return null;
  const next={
    approach:text(proposal.approach),
    reason:text(proposal.reason),
    impact:text(proposal.impact)
  };
  if(!next.approach||!next.reason||!next.impact)return null;
  return next;
}
export function recordCheckpoint(brief,checkpoint,at,workerIds,revision){
  if(!checkpoint)return;
  if(checkpoint.approach){
    if(!brief.baseline)brief.baseline=checkpoint.approach;
    if(!brief.approach)brief.approach=checkpoint.approach;
    brief.implementation=checkpoint.approach;
  }
  if(checkpoint.next)brief.next=checkpoint.next;
  const {built,learning,reportedChecks}=checkpoint;
  if(!built&&!learning&&!reportedChecks)return;
  const last=brief.checkpoints.at(-1);
  if(last&&last.revision===revision&&last.built===built&&last.learning===learning&&last.reportedChecks===reportedChecks)return;
  brief.checkpoints.push({at,built,learning,reportedChecks,workerIds,revision});
}
