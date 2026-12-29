// Measured optimization targets with repeated verification (Boris point 10).
// An objective names a metric, a direction, a threshold and an APPROVED check
// (by id, resolved through verificationCapabilities from repo-principles.mjs).
// Measurements run the resolved check several times through an injected runner
// and keep the median, producing digest-pinned evidence tied to an exact commit.
// A small controller decides measure-baseline / continue / retry-measurement /
// target-met / blocked. There is no workflow editor: the work between
// measurements is whatever the injected `iterate` (the agent) chooses to do.
// The runner is only ever invoked with a policy-approved check; nothing here
// builds or invents commands. node: builtins only.
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {neutralize} from './project-context.mjs';
import {findCapability} from './repo-principles.mjs';

const HASH=/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const ID=/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const sha256=value=>createHash('sha256').update(value).digest('hex');
const OUTPUT_SCAN=256*1024, OUTPUT_KEEP=2000;
export const DECISIONS=Object.freeze(['measure-baseline','continue','retry-measurement','target-met','blocked']);
export const BLOCKERS=Object.freeze(['approval-needed','environment','no-progress','baseline-unmeasurable','agent-blocked','iteration-limit','invalid-revision','tampered-evidence']);

// ---------- Objective ----------
const PARSERS=new Set(['regex','json','duration','node-test','exit-code']);
function validateParser(p){
  if(!p||typeof p!=='object'||!PARSERS.has(p.kind))throw Error('Parser kind must be one of '+[...PARSERS].join(', ')+'.');
  if(p.kind==='regex'){
    if(typeof p.pattern!=='string'||!p.pattern||p.pattern.length>200)throw Error('Regex parser needs a pattern up to 200 characters.');
    const flags=p.flags??'';
    if(typeof flags!=='string'||!/^[im]*$/.test(flags))throw Error('Regex flags may only be i and m.');
    let re;try{re=new RegExp(p.pattern,flags);}catch{throw Error('Invalid regex pattern.');}
    const group=p.group??(re.source.includes('(?<value>')?'value':1);
    if(!(group==='value'||(Number.isSafeInteger(group)&&group>=0&&group<=9)))throw Error('Regex group must be 0-9 or "value".');
    return {kind:'regex',pattern:p.pattern,flags,group};
  }
  if(p.kind==='json'){
    if(typeof p.path!=='string'||!/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+){0,9}$/.test(p.path))throw Error('JSON parser needs a dotted path.');
    return {kind:'json',path:p.path};
  }
  if(p.kind==='node-test'){
    const field=p.field??'fail';
    if(!['pass','fail','tests','duration_ms'].includes(field))throw Error('node-test field must be pass, fail, tests or duration_ms.');
    return {kind:'node-test',field};
  }
  return {kind:p.kind};
}
const intIn=(v,d,lo,hi,label)=>{
  if(v==null)return d;
  if(!Number.isSafeInteger(v)||v<lo||v>hi)throw Error(label+' must be an integer from '+lo+' to '+hi+'.');
  return v;
};

/**
 * Validate an objective. Fields:
 *  id, metric, unit?, direction 'minimize'|'maximize', target (number),
 *  checkRef (approved check id), parser {kind:regex|json|duration|node-test|exit-code,...},
 *  samples (1-21, default 5), minImprovement (>=0, default 0 = any strict gain),
 *  maxAttemptsWithoutProgress (1-50, default 3), maxEnvironmentFailures (1-10, default 2),
 *  maxIterations (optional human-set ceiling, default none), requireExitZero (default true
 *  except node-test/exit-code parsers).
 */
export function validateObjective(input){
  if(!input||typeof input!=='object'||Array.isArray(input))throw Error('Invalid objective.');
  if(typeof input.id!=='string'||!ID.test(input.id))throw Error('Objective id must be 1-80 safe characters.');
  if(typeof input.metric!=='string'||!input.metric.trim()||input.metric.length>80)throw Error('Objective needs a metric name.');
  if(!['minimize','maximize'].includes(input.direction))throw Error('Direction must be minimize or maximize.');
  if(typeof input.target!=='number'||!Number.isFinite(input.target))throw Error('Target must be a finite number.');
  if(typeof input.checkRef!=='string'||!input.checkRef||input.checkRef.length>80)throw Error('Objective must reference an approved check id.');
  const parser=validateParser(input.parser);
  const minImprovement=input.minImprovement??0;
  if(typeof minImprovement!=='number'||!Number.isFinite(minImprovement)||minImprovement<0)throw Error('minImprovement must be >= 0.');
  const unit=input.unit==null?'':String(input.unit).slice(0,20);
  return Object.freeze({id:input.id,metric:input.metric.trim(),unit,direction:input.direction,target:input.target,
    checkRef:input.checkRef,parser,samples:intIn(input.samples,5,1,21,'samples'),minImprovement,
    maxAttemptsWithoutProgress:intIn(input.maxAttemptsWithoutProgress,3,1,50,'maxAttemptsWithoutProgress'),
    maxEnvironmentFailures:intIn(input.maxEnvironmentFailures,2,1,10,'maxEnvironmentFailures'),
    maxIterations:input.maxIterations==null?null:intIn(input.maxIterations,null,1,10_000,'maxIterations'),
    requireExitZero:typeof input.requireExitZero==='boolean'?input.requireExitZero:!['node-test','exit-code'].includes(parser.kind)});
}

// ---------- Parsing and statistics ----------
const toNumber=v=>{
  if(typeof v==='number')return Number.isFinite(v)?v:null;
  if(typeof v!=='string'||!/^\s*[-+]?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?\s*$/.test(v))return null;
  const n=Number(v);return Number.isFinite(n)?n:null;
};
/** Extract a numeric value from one run result per the parser. Returns number|null. */
export function parseMetric(parser,{stdout='',exitCode,durationMs}={}){
  const out=String(stdout??'').slice(-OUTPUT_SCAN);
  switch(parser.kind){
    case 'duration':return typeof durationMs==='number'&&Number.isFinite(durationMs)&&durationMs>=0?durationMs:null;
    case 'exit-code':return Number.isSafeInteger(exitCode)?exitCode:null;
    case 'regex':{
      const m=new RegExp(parser.pattern,parser.flags).exec(out);
      if(!m)return null;
      return toNumber(parser.group==='value'?m.groups?.value:m[parser.group]);
    }
    case 'json':{
      let v;try{v=JSON.parse(out);}catch{return null;}
      for(const k of parser.path.split('.')){
        if(v==null||typeof v!=='object'||!Object.prototype.hasOwnProperty.call(v,k))return null;
        v=v[k];
      }
      return toNumber(v);
    }
    case 'node-test':{
      // TAP ("# pass 3") and spec ("ℹ pass 3") reporter summaries; last occurrence wins.
      const re=new RegExp('^\\s*(?:#|\\u2139)\\s*'+parser.field+'\\s+([0-9.]+)\\s*$','gm');
      let last=null,m;while((m=re.exec(out)))last=m[1];
      return toNumber(last);
    }
  }
  return null;
}
export function median(values){
  const v=values.filter(x=>typeof x==='number'&&Number.isFinite(x)).sort((a,b)=>a-b);
  if(!v.length)return null;
  const mid=v.length>>1;
  return v.length%2?v[mid]:(v[mid-1]+v[mid])/2;
}
export const meetsTarget=(objective,value)=>typeof value==='number'&&Number.isFinite(value)&&
  (objective.direction==='minimize'?value<=objective.target:value>=objective.target);
/** Signed improvement of `after` over `before` (positive = better). */
export const improvement=(objective,before,after)=>objective.direction==='minimize'?before-after:after-before;

// ---------- Evidence ----------
const ENV_CODES=new Set(['ENOENT','EACCES','EPERM','ETIMEDOUT','EAGAIN','EMFILE','ENOMEM','ENOSPC','ECONNREFUSED','EAI_AGAIN','SANDBOX_UNAVAILABLE']);
function classify(objective,res){
  if(!res||typeof res!=='object')return {status:'environment_error',reason:'runner returned no result'};
  if(res.timedOut)return {status:'environment_error',reason:'timed out'};
  if(res.signal)return {status:'environment_error',reason:'killed by '+String(res.signal).slice(0,20)};
  if(res.error)return {status:'environment_error',reason:String(res.error).slice(0,80)};
  if(!Number.isSafeInteger(res.exitCode))return {status:'environment_error',reason:'no exit code'};
  if(objective.requireExitZero&&res.exitCode!==0)return {status:'check_failed',reason:'exit '+res.exitCode};
  return null;
}
/** Deterministic JSON with sorted object keys at every level. */
export function stableStringify(v){
  if(Array.isArray(v))return '['+v.map(x=>x===undefined?'null':stableStringify(x)).join(',')+']';
  if(v&&typeof v==='object')return '{'+Object.keys(v).filter(k=>v[k]!==undefined).sort()
    .map(k=>JSON.stringify(k)+':'+stableStringify(v[k])).join(',')+'}';
  return JSON.stringify(v??null);
}
const digestOf=({id,digest,...body})=>sha256(stableStringify(body));
function seal(record){
  const digest=digestOf(record);
  return Object.freeze({...record,id:digest.slice(0,24),digest});
}
/** True when an evidence record has not been altered since it was sealed. */
export function verifyEvidence(e){
  if(!e||typeof e!=='object'||typeof e.digest!=='string')return false;
  const d=digestOf(e);
  return d===e.digest&&e.id===d.slice(0,24);
}

/**
 * Measure an objective at an exact revision.
 * @param runner async ({command,args,timeoutMs,revision,checkId}) => {exitCode,stdout,stderr,durationMs?,timedOut?,signal?,error?}
 *               The server should pass its sandboxed runner bound to a checkout of `revision`.
 * @param now    monotonic ms clock used for wall-clock duration when the runner does not report one.
 * Returns sealed evidence {objectiveId,metric,unit,direction,target,revision,phase,seq,check,capabilitiesDigest,
 *   samples,values,median,status,reason,outputTail,startedAt,finishedAt,id,digest}.
 * status: ok | check_failed | unparseable | environment_error | approval_needed.
 */
export async function measure({objective,capabilities,runner,revision,phase='candidate',clock=Date.now,now=()=>performance.now(),seq=0}){
  const obj=validateObjective(objective);
  if(typeof revision!=='string'||!HASH.test(revision))throw Error('Evidence must be tied to a full commit SHA.');
  if(!['baseline','candidate'].includes(phase))throw Error('Phase must be baseline or candidate.');
  const startedAt=new Date(clock()).toISOString();
  const base={objectiveId:obj.id,metric:obj.metric,unit:obj.unit,direction:obj.direction,target:obj.target,
    revision,phase,seq,capabilitiesDigest:capabilities?.digest??null};
  const check=findCapability(capabilities,obj.checkRef);
  if(!check){
    return seal({...base,check:{id:obj.checkRef,command:null,args:null},samples:[],values:[],median:null,
      status:'approval_needed',reason:'check "'+obj.checkRef+'" is not an approved command in the current policy',
      outputTail:'',startedAt,finishedAt:new Date(clock()).toISOString()});
  }
  if(typeof runner!=='function')throw Error('Measurement needs a runner.');
  const samples=[];let failure=null,outputTail='';
  for(let i=0;i<obj.samples;i++){
    const t0=now();let res;
    try{res=await runner({command:check.command,args:check.args.slice(),timeoutMs:check.timeoutMs,revision,checkId:check.id});}
    catch(err){res={error:err?.code&&ENV_CODES.has(err.code)?err.code:'runner error: '+String(err?.message??err).slice(0,60)};}
    const durationMs=typeof res?.durationMs==='number'?res.durationMs:Math.max(0,now()-t0);
    outputTail=neutralize(String(res?.stdout??'').slice(-OUTPUT_KEEP));
    const bad=classify(obj,res);
    if(bad){samples.push({exitCode:res?.exitCode??null,durationMs,value:null,...bad});failure=bad;break;}
    const value=parseMetric(obj.parser,{stdout:res.stdout,exitCode:res.exitCode,durationMs});
    if(value==null){failure={status:'unparseable',reason:'metric not found in output'};
      samples.push({exitCode:res.exitCode,durationMs,value:null,...failure});break;}
    samples.push({exitCode:res.exitCode,durationMs,value,status:'ok',reason:''});
  }
  const values=samples.filter(s=>s.status==='ok').map(s=>s.value);
  return seal({...base,check:{id:check.id,command:check.command,args:check.args.slice()},samples,values,
    median:failure?null:median(values),status:failure?failure.status:'ok',reason:failure?failure.reason:'',
    outputTail,startedAt,finishedAt:new Date(clock()).toISOString()});
}

/** Before/after comparison of two ok evidence records for the same objective and check. */
export function compareEvidence(objective,before,after){
  if(!verifyEvidence(before)||!verifyEvidence(after))throw Error('Evidence record failed digest verification.');
  if(before.status!=='ok'||after.status!=='ok')throw Error('Only successful measurements can be compared.');
  if(before.objectiveId!==objective.id||after.objectiveId!==objective.id)throw Error('Evidence belongs to another objective.');
  if(stableStringify(before.check)!==stableStringify(after.check))throw Error('Evidence used different checks; not comparable.');
  const delta=after.median-before.median;
  return {metric:objective.metric,unit:objective.unit,direction:objective.direction,target:objective.target,
    before:{revision:before.revision,median:before.median,samples:before.values.length,evidenceId:before.id},
    after:{revision:after.revision,median:after.median,samples:after.values.length,evidenceId:after.id},
    delta,relativeChange:before.median!==0?delta/Math.abs(before.median):null,
    improved:improvement(objective,before.median,after.median)>0,targetMet:meetsTarget(objective,after.median)};
}

// ---------- Controller ----------
/**
 * Decide the next step from the evidence history (oldest first).
 * Returns {decision,reason,blocker?,best,bestRevision,gap,attemptsWithoutProgress,iterations,comparison?,revision?,phase?}.
 */
export function decideNext(objective,history=[]){
  const obj=validateObjective(objective);
  const H=history.filter(e=>e&&e.objectiveId===obj.id);
  const done=(decision,reason,extra={})=>({decision,reason,...extra});
  if(H.some(e=>!verifyEvidence(e)))return done('blocked','an evidence record failed digest verification',{blocker:'tampered-evidence'});
  if(!H.length)return done('measure-baseline','no baseline yet');
  const last=H.at(-1);
  if(last.status==='approval_needed')return done('blocked',last.reason,{blocker:'approval-needed'});
  if(last.status==='environment_error'){
    let n=0;for(let i=H.length-1;i>=0&&H[i].status==='environment_error'&&H[i].revision===last.revision;i--)n++;
    if(n>=obj.maxEnvironmentFailures)return done('blocked','measurement failed for environmental reasons '+n+' times: '+last.reason,{blocker:'environment'});
    return done('retry-measurement','environmental failure: '+last.reason,{revision:last.revision,phase:last.phase});
  }
  const baseline=H.find(e=>e.phase==='baseline'&&e.status==='ok');
  if(!baseline){
    const b=H.filter(e=>e.phase==='baseline').at(-1);
    return done('blocked','baseline could not be measured: '+(b?.reason||b?.status||'missing'),{blocker:'baseline-unmeasurable'});
  }
  let best=baseline.median,bestEvidence=baseline,since=0,iterations=0;
  for(const e of H){
    if(e.phase!=='candidate'||e.status==='environment_error')continue;
    iterations++;
    if(e.status==='ok'&&improvement(obj,best,e.median)>obj.minImprovement){best=e.median;bestEvidence=e;since=0;}
    else since++;
  }
  const gap=obj.direction==='minimize'?best-obj.target:obj.target-best;
  const state={best,bestRevision:bestEvidence.revision,gap:Math.max(0,gap),attemptsWithoutProgress:since,iterations};
  if(last.status==='ok'&&meetsTarget(obj,last.median)){
    return done('target-met',obj.metric+' '+last.median+(obj.unit?' '+obj.unit:'')+' meets target '+obj.target,
      {...state,comparison:compareEvidence(obj,baseline,last)});
  }
  if(since>=obj.maxAttemptsWithoutProgress)return done('blocked','no progress in '+since+' attempts',{...state,blocker:'no-progress'});
  if(obj.maxIterations!=null&&iterations>=obj.maxIterations)return done('blocked','human-set iteration ceiling reached',{...state,blocker:'iteration-limit'});
  const why=last.phase==='baseline'?'baseline measured':last.status==='ok'?'target not met yet':'last attempt '+last.status+': '+last.reason;
  return done('continue',why,state);
}

/**
 * Iterate automatically until the target is met or a real blocker appears.
 * @param iterate async ({decision,objective,history,capabilities}) => {revision} | {blocked:{reason,approvalNeeded?}}
 *                The agent does whatever work it chooses and returns the new committed revision.
 * @param store   optional {load(id)->run|null, save(run,expectedVersion)->bool}; a run resumes from its stored history.
 * Returns {outcome:'target-met'|'blocked',decision,history,comparison?}.
 */
export async function runOptimization({id,objective,capabilities,runner,baselineRevision,iterate,store,history=[],clock=Date.now,now}){
  const obj=validateObjective(objective);
  if(typeof iterate!=='function')throw Error('Optimization needs an iterate function.');
  const runId=id??obj.id;
  const stored=store?.load(runId)??null;
  const hist=stored?[...stored.history]:[...history];
  let version=stored?.version??0;
  const persist=(outcome=null,decision=null)=>{
    if(!store)return;
    const next={id:runId,objective:obj,baselineRevision:baselineRevision??null,history:hist,outcome,decision,
      version:version+1,updatedAt:new Date(clock()).toISOString()};
    if(!store.save(next,version))throw Error('Optimization run changed elsewhere; reload before retrying.');
    version++;
  };
  const finish=d=>{persist(d.decision,d);return {outcome:d.decision,decision:d,history:hist,comparison:d.comparison};};
  const record=e=>{hist.push(e);persist();};
  const m=(revision,phase)=>measure({objective:obj,capabilities,runner,revision,phase,clock,now,seq:hist.length});
  for(;;){
    const d=decideNext(obj,hist);
    if(d.decision==='target-met'||d.decision==='blocked')return finish(d);
    if(d.decision==='measure-baseline'){
      if(typeof baselineRevision!=='string'||!HASH.test(baselineRevision))
        return finish({decision:'blocked',reason:'baseline revision must be a full commit SHA',blocker:'invalid-revision'});
      record(await m(baselineRevision,'baseline'));continue;
    }
    if(d.decision==='retry-measurement'){record(await m(d.revision,d.phase));continue;}
    let step;
    try{step=await iterate({decision:d,objective:obj,history:hist.slice(),capabilities});}
    catch(err){step={blocked:{reason:'agent error: '+String(err?.message??err).slice(0,160)}};}
    if(step?.blocked)return finish({decision:'blocked',reason:String(step.blocked.reason??'agent reported a blocker').slice(0,300),
      blocker:step.blocked.approvalNeeded?'approval-needed':'agent-blocked'});
    if(typeof step?.revision!=='string'||!HASH.test(step.revision))
      return finish({decision:'blocked',reason:'agent did not return a full commit SHA',blocker:'invalid-revision'});
    record(await m(step.revision,'candidate'));
  }
}

/** In-memory optimization run store with the compare-and-swap contract. */
export function memoryOptimizationStore(){
  const rows=new Map();
  return {
    load:id=>rows.has(id)?JSON.parse(rows.get(id)):null,
    list:()=>[...rows.values()].map(r=>JSON.parse(r)),
    save(run,expectedVersion){
      if(!run||typeof run!=='object'||run.version!==expectedVersion+1)throw Error('Invalid optimization run.');
      const prior=rows.has(run.id)?JSON.parse(rows.get(run.id)).version:0;
      if(prior!==expectedVersion)return false;
      rows.set(run.id,JSON.stringify(run));return true;
    },
  };
}

/**
 * Plain execFile runner (no shell). Only for already-approved checks; the
 * managed server should prefer its verified sandbox runner. Environment is
 * reduced to PATH/LANG/HOME so credentials in the parent env are not passed on.
 */
export function execRunner({cwd,maxBuffer=4*1024*1024}={}){
  return ({command,args,timeoutMs})=>new Promise(done=>{
    const t0=performance.now();
    execFile(command,args,{cwd,shell:false,timeout:timeoutMs,maxBuffer,encoding:'utf8',
      env:{PATH:process.env.PATH??'/usr/bin:/bin',LANG:'C',HOME:process.env.HOME??'/tmp'}},(err,stdout,stderr)=>{
      const durationMs=performance.now()-t0;
      if(err&&typeof err.code==='string')return done({error:err.code,stdout,stderr,durationMs});
      if(err&&err.killed)return done({timedOut:true,signal:err.signal,stdout,stderr,durationMs});
      if(err&&err.signal)return done({signal:err.signal,stdout,stderr,durationMs});
      done({exitCode:err?err.code:0,stdout,stderr,durationMs});
    });
  });
}
