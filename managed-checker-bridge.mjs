/**
 * Bridge between the provider-facing checker vocabulary (managed-checker-prompt.mjs, used by
 * managed-claude.mjs) and the runtime checker records (managed-checker.mjs).
 *
 * The native Claude checker is offered report_observation / report_checked (see
 * CHECKER_TOOLS_DESCRIPTION). The runtime records feedback and observations with
 * send_feedback / record_observation. This module translates the first into the second so both
 * vocabularies reach the same durable, idempotent records. No new permissions: both sets are
 * read-only feedback actions; editing, landing, approval and agent control stay unavailable.
 *
 * Dependency-free (node: builtins only).
 */
import {createHash} from 'node:crypto';
import {normalizeObservation as normalizeProviderObservation} from './managed-checker-prompt.mjs';
import {CHECKER_TOOLS,checkerPrompt} from './managed-checker.mjs';

/** Provider-facing checker actions translated by providerCheckerCall. */
export const PROVIDER_CHECKER_ACTIONS=Object.freeze(new Set(['report_observation','report_checked']));
/** Every team action the runtime accepts from a checker (read-only feedback only). */
export const RUNTIME_CHECKER_ACTIONS=Object.freeze(new Set([...CHECKER_TOOLS,...PROVIDER_CHECKER_ACTIONS]));

const keyPattern=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const verdicts=new Set(['ok','concerns','blocker','uncertain']);
/** Stable runtime feedback key for a provider checkpoint id. */
export function checkpointKey(checkpoint){
  if(!checkpoint)return null;
  return keyPattern.test(checkpoint)?checkpoint:'cp-'+createHash('sha256').update(checkpoint).digest('hex').slice(0,24);
}
// Runtime feedback ids are `<8 hex>-<seq>-<key>`.
const keyOfId=id=>typeof id==='string'?id.split('-').slice(2).join('-'):'';

/**
 * Translates one provider checker call for checker record `k`.
 * Returns {name,input} for the runtime dispatcher, or {result} when the call is an idempotent
 * repeat of an earlier checkpoint (same checker, same checkpoint id, any review).
 */
export function providerCheckerCall(k,name,input){
  if(name==='report_observation'){
    const o=normalizeProviderObservation(input);
    const key=checkpointKey(o.checkpoint);
    if(key){
      const prior=k.feedback.find(f=>keyOfId(f.id)===key);
      if(prior)return {result:{id:prior.id,status:prior.status,duplicate:true}};
    }
    const evidence=(o.evidence??[]).map(e=>{
      const item={};
      if(e.path)item.path=e.path;
      if(e.line)item.line=e.line;
      if(e.note)item.quote=e.note;
      return item;
    }).filter(e=>e.path||e.quote);
    const out={severity:o.severity,summary:o.summary,evidence};
    if(o.feedback)out.details=o.feedback;
    if(o.uncertainty)out.uncertainty=o.uncertainty;
    if(key)out.key=key;
    return {name:'send_feedback',input:out};
  }
  if(name==='report_checked'){
    if(!input||typeof input!=='object'||Array.isArray(input))throw Error('Invalid checker report.');
    const summary=typeof input.text==='string'&&input.text.trim()?input.text:input.summary;
    if(typeof summary!=='string'||!summary.trim())throw Error('Checker report text is required.');
    const resolves=input.resolves??[];
    if(!Array.isArray(resolves))throw Error('Invalid resolved feedback list.');
    let verdict=input.verdict;
    if(verdict!=null&&!verdicts.has(verdict))throw Error('Checker verdict must be ok, concerns, blocker or uncertain.');
    if(verdict==null){
      // The checker's current view: unresolved material items it has reported and not marked resolved here.
      const open=k.feedback.filter(f=>f.status!=='resolved'&&!resolves.includes(f.id));
      verdict=open.some(f=>f.severity==='blocker')?'blocker':open.some(f=>f.severity==='concern')?'concerns':'ok';
    }
    const out={verdict,summary:summary.trim().slice(0,2000)};
    if(typeof input.uncertainty==='string'&&input.uncertainty.trim())out.uncertainty=input.uncertainty.slice(0,1000);
    if(resolves.length)out.resolves=resolves;
    return {name:'record_observation',input:out};
  }
  return {name,input};
}

/** Prompt bound kept below the provider's 120 000 character limit. */
export const CHECKER_PROMPT_LIMIT=100_000;
/**
 * checkerPrompt with a size bound: if the full prompt is too long, prior feedback details,
 * untracked file text and then the diff are reduced (the checker can still read files directly).
 */
export function boundedCheckerPrompt(run,k,subject,checkpoint,evidence,context={},limit=CHECKER_PROMPT_LIMIT){
  let text=checkerPrompt(run,k,subject,checkpoint,evidence,context);
  if(text.length<=limit)return text;
  const compact={...k,feedback:k.feedback.map(f=>({...f,details:f.details.slice(0,300),suggestion:f.suggestion.slice(0,300),
    evidence:f.evidence.slice(0,2).map(e=>({...e,quote:e.quote?.slice(0,200)}))}))};
  let ev={...evidence,untracked:(evidence?.untracked??[]).map(({text:_,...u})=>({...u,omitted:'read the file with repo_read'}))};
  text=checkerPrompt(run,compact,subject,checkpoint,ev,context);
  for(const size of [20_000,8_000,0]){
    if(text.length<=limit)return text;
    ev={...ev,diff:(evidence?.diff??'').slice(0,size),diffTruncated:true};
    text=checkerPrompt(run,compact,subject,checkpoint,ev,context);
  }
  if(text.length<=limit)return text;
  return checkerPrompt(run,{...compact,feedback:compact.feedback.slice(-5)},subject,checkpoint,ev,{});
}
