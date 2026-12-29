// One verification approval format, used before launch, owner edits and final verification.
// No generic shell wrappers or environment injection. A host check is an exact owner
// attestation on a clean revision, never a command executed by Workstreams or its agents.
import {isDeepStrictEqual} from 'node:util';

const programs=new Set(['node','npm','pnpm','yarn','bun','python','python3','pytest','go','cargo','swift','make','xcodebuild','ruby','bundle']);
const fields=new Set(['command','args','cwd','execution']);
const cleanText=x=>typeof x==='string'&&!/[\u0000-\u001f\u007f]/.test(x);
export function normalizeCheck(check){
  if(!check||typeof check!=='object'||Array.isArray(check)||Object.keys(check).some(k=>!fields.has(k))||
    !programs.has(check.command)||!Array.isArray(check.args)||check.args.length>40||
    check.args.some(x=>!cleanText(x)||x.length>512))
    throw Error('Verification needs an allowed test command and a plain argument list, not a shell command. Use an explicit verification cwd instead of direnv, env -C or cd.');
  const cwd=check.cwd??'.';
  // Reject non-canonical paths and control/hidden metadata directories. Actual detached path
  // containment (including symlinks) is checked by Managed Git just before verification.
  if(!cleanText(cwd)||cwd.length>400||cwd.startsWith('/')||cwd.includes('\\')||
    (cwd!=='.'&&cwd.split('/').some(x=>!x||x==='.'||x==='..'||x==='.git')))
    throw Error('Verification cwd must be a safe repository-relative directory.');
  const execution=check.execution??'sandbox';
  if(!['sandbox','host'].includes(execution))throw Error('Verification execution must be sandbox or explicitly owner-host.');
  return {command:check.command,args:check.args.slice(),...(cwd!=='.'?{cwd}:{}),...(execution==='host'?{execution}: {})};
}
export function normalizeChecks(checks,{max=12,required=false}={}){
  if(!Array.isArray(checks)||checks.length>max||(required&&!checks.length))
    throw Error('Choose '+(required?'one to ':'up to ')+(max===8?'eight':max)+' independent verification checks.');
  return checks.map(normalizeCheck);
}
export const sameCheck=(a,b)=>isDeepStrictEqual(normalizeCheck(a),normalizeCheck(b));
export const sameCheckList=(a,b)=>isDeepStrictEqual(a,b); // existing legacy inputs may be invalid and must be replaceable.
export const hostCheck=check=>check.execution==='host';
export const repoRootSandboxCheck=check=>!hostCheck(check)&&(!check.cwd||check.cwd==='.');
const SENSITIVE=/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\b(?:sk-ant-|sk-proj-|sk-|gh[pousr]_|github_pat_|xox[abprs]-)[A-Za-z0-9_-]{12,}|\bBearer\s+[A-Za-z0-9._~+/=-]{8,}|\b(?:[a-z][a-z0-9+.-]*):\/\/[^\s/:]+:[^\s/@]+@/i;
const ASSIGNMENT=/\b(?:[\w-]*(?:api[_-]?key|token|secret|password|passwd|credential|private[_-]?key)[\w-]*)\s*[:=]\s*\S+/i;
// Do not propagate raw potential credential material into durable state, events or prompts.
// Operators submit deliberately sanitized logs; reject suspicious text rather than clipping a token.
export function receiptText(value,label,max){
  if(typeof value!=='string'||!value.trim()||value.length>max||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)||SENSITIVE.test(value)||ASSIGNMENT.test(value))
    throw Error('Provide bounded, sanitized '+label+' without credentials or control sequences.');
  return value;
}
export function normalizeHostReceipts(run,input,head,at){
  if(!input||input.confirmed!==true||input.head!==head||!Array.isArray(input.results)||!input.results.length||
    input.results.length>run.checks.length||Object.keys(input).some(k=>!['head','confirmed','environment','results'].includes(k)))
    throw Error('Confirm owner-host verification for the exact clean integrated revision and chosen check results.');
  const environment=receiptText(input.environment,'environment description',1000);
  const seen=new Set();
  return input.results.map(r=>{
    if(!r||!Number.isSafeInteger(r.check)||r.check<1||r.check>run.checks.length||seen.has(r.check)||
      Object.keys(r).some(k=>!['check','command','args','cwd','exitCode','output'].includes(k)))
      throw Error('Provide each exact approved host check number once.');
    seen.add(r.check);
    const expected=normalizeCheck(run.checks[r.check-1]);
    const actual=normalizeCheck({command:r.command,args:r.args,cwd:r.cwd,execution:'host'});
    if(!hostCheck(expected)||!sameCheck(expected,actual))
      throw Error('Host receipt must match the exact approved host check program, argv and cwd.');
    if(r.exitCode!==0)throw Error('A nonzero or absent exit status cannot be accepted as a passing host receipt.');
    const output=receiptText(r.output,'check output',12000);
    return {head,check:r.check,...actual,exitCode:0,output,environment,at,source:'owner-host-receipt',runtimeExecuted:false};
  });
}
export function matchingHostReceipt(run,head,check,index){
  const receipt=run.hostVerificationReceipts?.find(x=>x.head===head&&x.check===index&&x.source==='owner-host-receipt'&&x.runtimeExecuted===false);
  if(!receipt||receipt.exitCode!==0)return null;
  try {
    if(!sameCheck(check,{command:receipt.command,args:receipt.args,cwd:receipt.cwd,execution:receipt.execution}))return null;
    receiptText(receipt.output,'check output',12000);receiptText(receipt.environment,'environment description',1000);
  }catch{return null;}
  return receipt;
}
