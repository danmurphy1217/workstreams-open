/**
 * HTTP routes for named Claude account profiles (contract: account-profiles v1).
 * No listener of its own: server.mjs calls the handler inside its request handler.
 * GET runs before the POST origin gate; POST runs only after the exact loopback
 * Origin + JSON content-type check. Statuses come from the registry
 * (account-profiles.mjs) and never contain emails or tokens; as defense in depth,
 * any email/token/secret-like key is removed and email-shaped text is redacted
 * before a status or error leaves this module.
 *
 *   GET  /api/managed/accounts[?refresh=1]      -> 200 {profiles:[status...]}
 *   POST /api/managed/accounts {label}          -> 201 status of the created profile
 *   POST /api/managed/accounts/<id>/refresh     -> 200 status
 */
const LIST='/api/managed/accounts';
const REFRESH=/^\/api\/managed\/accounts\/(default|p_[0-9a-f]{16})\/refresh$/;
const SENSITIVE=/email|token|secret|password|credential|cookie|apikey|api_key|orgid|org_id|organization/i;
const EMAIL=/[^\s@"'<>]+@[^\s@"'<>]+\.[^\s@"'<>]+/g;
const redact=text=>text.replace(EMAIL,'[redacted]');

/** Removes sensitive-looking keys and email-shaped text at any depth (statuses are small, flat records). */
function scrub(value,depth=0){
  if(typeof value==='string')return redact(value);
  if(Array.isArray(value))return depth>4?[]:value.map(v=>scrub(v,depth+1));
  if(!value||typeof value!=='object')return value;
  if(depth>4)return null;
  const out={};
  for(const [k,v] of Object.entries(value)){
    if(SENSITIVE.test(k))continue;
    out[k]=scrub(v,depth+1);
  }
  return out;
}
const bad=message=>({status:400,body:{error:message}});
const message=err=>typeof err?.message==='string'&&err.message?redact(err.message.slice(0,300)):'Account profile request failed.';

/**
 * accountRoutes({profiles}) => async (method,path,data,query?) => {status,body}|null
 * path may include a query string; an explicit URLSearchParams (or string) fourth
 * argument takes precedence, for callers that already split the query off.
 */
export function accountRoutes({profiles}){
  if(!profiles||typeof profiles.list!=='function')throw Error('Account profiles registry is required.');
  return async function route(method,path,data,query){
    if(typeof path!=='string')return null;
    const [pathname,search='']=path.split('?',2);
    if(method==='GET'&&pathname===LIST){
      const params=query instanceof URLSearchParams?query:new URLSearchParams(typeof query==='string'?query:search);
      const refresh=params.get('refresh')==='1';
      try{
        const list=await profiles.list({refresh});
        return {status:200,body:{profiles:(Array.isArray(list)?list:[]).map(s=>scrub(s))}};
      }catch(err){return bad(message(err));}
    }
    if(method!=='POST')return null;
    if(pathname===LIST){
      if(!data||typeof data!=='object'||Array.isArray(data))return bad('Invalid request.');
      const label=data.label;
      if(typeof label!=='string'||!label.trim()||label.length>40)return bad('Choose a label of 1-40 characters.');
      try{return {status:201,body:scrub(await profiles.create({label}))};}
      catch(err){return bad(message(err));}
    }
    const match=REFRESH.exec(pathname);
    if(match){
      try{return {status:200,body:scrub(await profiles.refresh(match[1]))};}
      catch(err){return bad(message(err));}
    }
    return null;
  };
}
