// Shared native-session page shaping, plus a tiny helper-process entry for named account profiles.
//
// Imported as a module: exports pure validation/shaping helpers used by managed-claude.mjs for both
// the in-process (default profile) and helper-process (named profile) reads. Importing does not load
// the SDK.
//
// Run as a process (`node managed-session-reader.mjs`): reads one JSON request from stdin
// {sessionId,dir,offset} (offset -1 = latest page), requires the native transcript
// <CLAUDE_CONFIG_DIR>/projects/<encoded dir>/<sessionId>.jsonl to exist (fail closed otherwise),
// then calls the official SDK session APIs (getSessionInfo/getSessionMessages) in this process,
// whose environment carries the profile's CLAUDE_CONFIG_DIR. Prints {ok,info,start,rows} or
// {ok:false,error}. Never starts an inference or reads credentials. The parent re-validates the
// reply (cwd, session id, page bounds) as untrusted input.
//
// HOST VERIFICATION REQUIRED: this relies on the installed SDK resolving its session directory from
// CLAUDE_CONFIG_DIR (as Claude Code does). The transcript pre-check proves the session exists in this
// profile's config dir, not which directory the SDK then read. Confirm on a host with node_modules
// that getSessionInfo/getSessionMessages honour CLAUDE_CONFIG_DIR; if they do not, named-profile
// reads must fail closed instead.
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PAGE_SIZE=40;
export const SESSION_UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// Claude Code names a project directory by replacing every non-alphanumeric character of the
// absolute cwd with '-'. Long names (>200 chars) are truncated to 200 and suffixed with '-<hash>';
// the hash is internal to Claude Code, so for those we accept exactly one matching '<prefix>-*' directory.
// (Documented rule; not verified against the installed CLI here because node_modules is absent.)
const MAX_PROJECT_NAME=200;
export const encodeProjectPath=path=>String(path).replace(/[^a-zA-Z0-9]/g,'-');

export function validateSessionInfo(info,sessionId,root,realdir){
  if(!info||info.sessionId!==sessionId||typeof info.cwd!=='string'||realdir(info.cwd)!==root)
    throw Error('The native session no longer matches this exact checkout.');
}
export function validateSessionRows(raw,sessionId){
  if(!Array.isArray(raw)||raw.some(row=>row?.session_id!==sessionId))
    throw Error('The native session reader returned an unexpected session.');
}
/** SDK options for one page: -1 explicitly requests the recent end of the same owned transcript. */
export const pageOptions=(dir,offset)=>offset===-1?{dir}:{dir,offset,limit:PAGE_SIZE};
/** SDK offsets are from the start. Select only a bounded page for the browser. */
export function selectSessionRows(raw,offset){
  const latest=offset===-1;
  const start=latest?Math.max(0,Math.floor((raw.length-1)/PAGE_SIZE)*PAGE_SIZE-PAGE_SIZE):offset;
  return {start,rows:latest?raw.slice(start):raw};
}
export function shapeSessionPage(sessionId,offset,start,rows){
  const latest=offset===-1;
  return {sessionId,offset:start,previousOffset:start>0?Math.max(0,start-PAGE_SIZE):null,
    nextOffset:!latest&&rows.length===PAGE_SIZE?start+PAGE_SIZE:null,messages:rows.map(row=>{
    const content=row.message?.content;
    const blocks=typeof content==='string'?[{type:'text',text:content}]:Array.isArray(content)?content:[];
    // Keep actual role boundaries; tool results are not human messages.
    // Do not expose hidden thinking or tool inputs.
    const clipped=(value,max)=>value.length>max?value.slice(0,max-23)+'\n[Output clipped by viewer]':value;
    const visible=blocks.flatMap(block=>{
      if(block?.type==='text'&&typeof block.text==='string')return [{kind:'text',text:clipped(block.text,16000)}];
      if(block?.type==='tool_use')return [{kind:'tool_use',text:'Tool: '+String(block.name??'unknown').slice(0,160)}];
      if(block?.type==='tool_result'){
        const result=typeof block.content==='string'?block.content:Array.isArray(block.content)?block.content.filter(x=>x?.type==='text').map(x=>x.text).join('\n'):'';
        return [{kind:'tool_result',text:'Tool result: '+clipped(String(result),2000)}];
      }
      return [];
    });
    let remaining=24000;
    const safe=visible.flatMap(block=>{if(remaining<=0)return [];const text=remaining>30?clipped(block.text,remaining):block.text.slice(0,remaining);remaining-=text.length+1;return [{kind:block.kind,text}];});
    return {role:row.type,text:safe.map(b=>b.text).join('\n'),blocks:safe};
  }).filter(row=>row.text)};
}

const realDirectory=path=>{
  const st=lstatSync(path);
  if(st.isSymbolicLink()||!st.isDirectory())throw Error('not a directory');
  return path;
};
/** Absolute path of the existing native transcript, or throws. No symlinks are followed. */
export function findTranscript(configDir,dir,sessionId){
  if(typeof configDir!=='string'||!isAbsolute(configDir)||!SESSION_UUID.test(sessionId??'')||typeof dir!=='string'||!isAbsolute(dir))
    throw Error('missing');
  const projects=realDirectory(join(realDirectory(configDir),'projects'));
  const name=encodeProjectPath(dir);
  const candidates=name.length<=MAX_PROJECT_NAME?[name]:
    readdirSync(projects).filter(entry=>entry.startsWith(name.slice(0,MAX_PROJECT_NAME)+'-'));
  const found=candidates.flatMap(entry=>{
    try{
      realDirectory(join(projects,entry));
      const file=join(projects,entry,sessionId+'.jsonl');
      const st=lstatSync(file);
      return st.isFile()&&!st.isSymbolicLink()?[file]:[];
    }catch{return [];}
  });
  if(found.length!==1)throw Error('missing');
  return found[0];
}

export async function readNamedSession(request,{env=process.env,sdk}={}){
  const {sessionId,dir,offset}=request??{};
  if(!SESSION_UUID.test(sessionId??'')||!Number.isSafeInteger(offset)||offset< -1||offset>100000||typeof dir!=='string'||!isAbsolute(dir))
    return {ok:false,error:'Select an existing managed session and valid page.'};
  try{findTranscript(env.CLAUDE_CONFIG_DIR,dir,sessionId);}
  catch{return {ok:false,error:'The session transcript was not found in this account profile.'};}
  try{
    const api=sdk??await import('@anthropic-ai/claude-agent-sdk');
    if(typeof api.getSessionInfo!=='function'||typeof api.getSessionMessages!=='function')
      return {ok:false,error:'The local session reader is unavailable.'};
    const info=await api.getSessionInfo(sessionId,{dir});
    if(!info||info.sessionId!==sessionId||typeof info.cwd!=='string')
      return {ok:false,error:'The native session no longer matches this exact checkout.'};
    const raw=await api.getSessionMessages(sessionId,pageOptions(dir,offset));
    validateSessionRows(raw,sessionId);
    const {start,rows}=selectSessionRows(raw,offset);
    // Only fields the shaper reads cross the process boundary.
    return {ok:true,info:{sessionId:info.sessionId,cwd:info.cwd},start,
      rows:rows.map(row=>({session_id:row.session_id,type:row.type,message:{content:row.message?.content}}))};
  }catch(err){
    return {ok:false,error:/unexpected session/.test(String(err?.message))?err.message:'The local session reader failed.'};
  }
}

const entry=(()=>{
  try{return Boolean(process.argv[1])&&realpathSync(process.argv[1])===realpathSync(fileURLToPath(import.meta.url));}
  catch{return false;}
})();
if(entry){
  let out;
  try{out=await readNamedSession(JSON.parse(readFileSync(0,'utf8')));}
  catch{out={ok:false,error:'The session read request was invalid.'};}
  process.stdout.write(JSON.stringify(out));
}
