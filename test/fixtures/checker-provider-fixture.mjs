// Deterministic provider fixture for checker tests. Dependency-free and network-free.
//
// It drives the REAL managed-claude.mjs provider (role tool lists, checker action filter,
// startup validation, quota handling) with a scripted in-process SDK double, so tests can run
// concurrent implementor + checker sessions with feedback and repair without a model.
//
//   const {makeFixtureProvider}=await import('./fixtures/checker-provider-fixture.mjs');
//   const fx=await makeFixtureProvider();            // default "calc" scenario behaviors
//   await fx.provider.run({agent,cwd,prompt,tools,...}); // same contract as makeManagedClaude().run
//   fx.provider.supportsCheckers                      // mirrors the real provider (true)
//   fx.log                                            // ordered {seq,role,agentId,type,...} events
//   fx.overlapped(implementorId,checkerId)            // true if the two sessions ran concurrently
//
// Test doubles (clearly NOT the production confinement): the SDK, the workspace file
// operation (host fs with relative-path checks instead of Seatbelt/bubblewrap), the shell
// (always refuses) and the Linux isolation preflight. Real sandbox confinement is covered by
// test/managed-claude.test.mjs and the host confinement checks. If '@anthropic-ai/claude-agent-sdk'
// or 'zod' are not installed, their imports are replaced by inert stubs (the SDK is injected anyway).
import module from 'node:module';
import {lstatSync,mkdirSync,readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {isAbsolute,join} from 'node:path';

const SDK='@anthropic-ai/claude-agent-sdk';
const STUB_SOURCES={
  [SDK]:"export const query=()=>{throw Error('Stub SDK: no real Claude session in tests.')};"+
    "export const tool=(name,description,schema,handler)=>({name,description,schema,handler});"+
    "export const createSdkMcpServer=c=>c;export const getSessionInfo=async()=>null;export const getSessionMessages=async()=>[];",
  zod:"const chain=new Proxy(function(){},{get:(t,k)=>k==='then'?undefined:chain,apply:()=>chain});export const z=chain;export default chain;",
};
let loaded=null;
/** Imports managed-claude.mjs, stubbing the SDK/zod imports only when they are not installed. */
export async function loadManagedClaude(){
  if(loaded)return loaded;
  const stubs={};
  for(const name of Object.keys(STUB_SOURCES)){
    try{await import(name);}catch{stubs[name]='data:text/javascript,'+encodeURIComponent(STUB_SOURCES[name]);}
  }
  if(Object.keys(stubs).length){
    if(typeof module.registerHooks==='function'){
      module.registerHooks({resolve(specifier,context,next){
        return Object.hasOwn(stubs,specifier)?{url:stubs[specifier],shortCircuit:true}:next(specifier,context);
      }});
    }else{
      const hook='const stubs='+JSON.stringify(stubs)+';export async function resolve(s,c,n){return Object.hasOwn(stubs,s)?{url:stubs[s],shortCircuit:true}:n(s,c);}';
      module.register('data:text/javascript,'+encodeURIComponent(hook),import.meta.url);
    }
  }
  const mod=await import('../../managed-claude.mjs');
  loaded={...mod,stubbed:Object.keys(stubs)};
  return loaded;
}

export const ID_AUTH={loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty',subscriptionType:'max'};
export const FOUND={binary:'/bin/false',version:'2.1.170 (Claude Code)',auth:ID_AUTH};
export const FIX_TOKEN='use a+b';
export const BUGGY='export const add=(a,b)=>a-b;\n';
export const FIXED='export const add=(a,b)=>a+b;\n';

/** Host-side test double for the sandboxed workspace operation (relative paths only, no symlinks, no dotfiles). */
export function hostWorkspaceOperation(root,operation,input={}){
  const resolve=(raw,allowRoot)=>{
    if(raw==='.'&&allowRoot)return root;
    if(typeof raw!=='string'||!raw||isAbsolute(raw)||raw.includes('\\')||raw.includes('\0')||raw.split('/').some(p=>!p||p==='.'||p==='..'||p.startsWith('.')))
      throw Error('That path is outside the allowed workspace.');
    let p=root;
    for(const part of raw.split('/')){p=join(p,part);try{if(lstatSync(p).isSymbolicLink())throw Error('Symlinks are not followed.');}catch(e){if(e.code!=='ENOENT')throw e;}}
    return p;
  };
  try{
    if(operation==='read'){const text=readFileSync(resolve(input.path),'utf8');const off=input.offset??0,len=input.length??8000;return {path:input.path,text:text.slice(off,off+len),nextOffset:off+len<text.length?off+len:null};}
    if(operation==='list')return {path:input.path??'.',entries:readdirSync(resolve(input.path??'.',true),{withFileTypes:true})
      .filter(e=>!e.name.startsWith('.')&&(e.isFile()||e.isDirectory())).map(e=>({name:e.name,kind:e.isDirectory()?'directory':'file'}))};
    if(operation==='mkdir'){mkdirSync(resolve(input.path),{recursive:true});return {path:input.path};}
    if(operation==='write'){writeFileSync(resolve(input.path),input.text);return {path:input.path,bytes:Buffer.byteLength(input.text)};}
  }catch(e){return {error:e.code?'The workspace file is unavailable.':String(e.message).slice(0,300)};}
  return {error:'Unsupported workspace operation'};
}

const parse=text=>{try{return JSON.parse(text);}catch{return null;}};
const value=r=>r?.isError?{error:r.content?.[0]?.text??'error'}:{value:parse(r?.content?.[0]?.text)};

/** Default deterministic "calc" scenario: implementor writes add(), checker reviews it, implementor repairs on feedback. */
export const defaultBehaviors={
  async lead(){return {text:'Lead fixture turn.'};},
  async implementor(ctx){
    // Shape-agnostic: any routed feedback that reaches the implementor's prompt carries FIX_TOKEN.
    const repair=ctx.prompt.includes(FIX_TOKEN);
    const w=await ctx.call('repo_write',{path:'calc.mjs',text:repair?FIXED:BUGGY});
    if(w.error)throw Error('fixture implementor could not write: '+w.error);
    ctx.emit({type:'wrote',file:'calc.mjs',repair});
    // Stay live until our checker has looked (bounded), so the sessions genuinely overlap.
    if(!repair&&ctx.options.overlap!==false)await ctx.waitFor(e=>e.type==='observed'&&e.target===ctx.agent.id,ctx.options.overlapMs??2000);
    await ctx.call('team',{action:'report_landed',input:{text:repair?'Repaired add() per checker feedback.':'Implemented add().'}});
    return {text:repair?'repaired':'implemented'};
  },
  async checker(ctx){
    const target=ctx.agent.checks??ctx.agent.implementorId;
    await ctx.waitFor(e=>e.type==='wrote'&&e.agentId===target,ctx.options.overlapMs??2000);
    const read=await ctx.call('repo_read',{path:'calc.mjs'});
    const text=read.value?.text??'';
    const buggy=text.includes('a-b');
    const observation=read.error?{severity:'info',summary:'calc.mjs is not present yet.',uncertainty:'The implementor may not have written it yet.',checkpoint:'calc:missing'}
      :buggy?{severity:'concern',summary:'add() subtracts instead of adding.',feedback:'In calc.mjs, '+FIX_TOKEN+' instead of a-b.',
        evidence:[{path:'calc.mjs',line:1,note:'returns a-b'}],uncertainty:'Only calc.mjs was read; no tests were run.',checkpoint:'calc:buggy'}
      :{severity:'info',summary:'add() returns a+b.',evidence:[{path:'calc.mjs',line:1,note:'returns a+b'}],uncertainty:'Static read only.',checkpoint:'calc:fixed'};
    const sent=await ctx.call('team',{action:'report_observation',input:observation});
    ctx.emit({type:'observed',target,severity:observation.severity,checkpoint:observation.checkpoint,delivered:!sent.error});
    await ctx.call('team',{action:'report_checked',input:{text:'Checked calc.mjs: '+observation.summary}});
    return {text:observation.summary};
  },
};

/**
 * @param behaviors  {lead,implementor,checker}(ctx) -> {text}|{rate}|{result} ; ctx.call(toolName,input) uses the real bound tools
 * @param options    passed to behaviors as ctx.options (overlap, overlapMs)
 * @param workspaceOperation  defaults to hostWorkspaceOperation (test double)
 */
export async function makeFixtureProvider({behaviors={},options={},workspaceOperation=hostWorkspaceOperation,runShell,platform=process.platform}={}){
  const {makeManagedClaude,ROLE_SYSTEM_PROMPTS}=await loadManagedClaude();
  const roles={...defaultBehaviors,...behaviors};
  const log=[];let seq=0;const waiters=new Set();
  const emit=entry=>{
    const e={seq:++seq,...entry};log.push(e);
    for(const w of [...waiters])if(w.pred(e)){waiters.delete(w);clearTimeout(w.timer);w.resolve(e);}
    return e;
  };
  const waitFor=(pred,ms=2000)=>{
    const hit=log.find(pred);if(hit)return Promise.resolve(hit);
    return new Promise(resolve=>{const w={pred,resolve};w.timer=setTimeout(()=>{waiters.delete(w);resolve(null);},ms);waiters.add(w);});
  };
  // The real provider does not hand the agent record to the SDK. Pair each query with the
  // run() call that produced it by (role system prompt, prompt), first in first out.
  const pendingAgents=new Map();
  const keyOf=(system,prompt)=>system+'\0'+prompt;
  const launches=[];
  const sdk={
    tool:(name,description,schema,handler)=>({name,description,schema,handler}),
    createSdkMcpServer:config=>config,
    getSessionInfo:async()=>null,getSessionMessages:async()=>[],
    query({prompt,options:opts}){
      const bound=Object.fromEntries(opts.mcpServers.workstreams.tools.map(x=>[x.name,x.handler]));
      const agent=pendingAgents.get(keyOf(opts.systemPrompt,prompt))?.shift()??{id:'unknown',role:'unknown'};
      return (async function*(){
        const sessionId=opts.resume??opts.sessionId;
        launches.push({role:agent.role,agentId:agent.id,allowedTools:[...opts.allowedTools],systemPrompt:opts.systemPrompt,cwd:opts.cwd,
          sessionId,tools:opts.tools,permissionMode:opts.permissionMode,canUseTool:opts.canUseTool});
        yield {type:'system',subtype:'init',cwd:opts.cwd,apiKeySource:'none',permissionMode:'dontAsk',session_id:sessionId,
          tools:opts.allowedTools,mcp_servers:[{name:'workstreams',status:'connected'}]};
        emit({role:agent.role,agentId:agent.id,type:'start',sessionId});
        const ctx={agent,prompt,parsed:parse(prompt),cwd:opts.cwd,options,waitFor,
          tools:Object.keys(bound),
          emit:e=>emit({role:agent.role,agentId:agent.id,...e}),
          async call(name,input){
            if(!bound[name]){emit({role:agent.role,agentId:agent.id,type:'tool_unavailable',name});return {error:'Tool not offered to this role.'};}
            const r=value(await bound[name](input));
            emit({role:agent.role,agentId:agent.id,type:'tool',name,action:input?.action,error:r.error});
            return r;
          }};
        let out;
        try{out=await (roles[agent.role]??(async()=>({text:'noop'})))(ctx)??{};}
        finally{emit({role:agent.role,agentId:agent.id,type:'end'});}
        if(out.rate){yield {type:'rate_limit_event',rate_limit_info:out.rate};return;}
        yield {type:'result',subtype:'success',is_error:false,session_id:sessionId,result:out.text??'',num_turns:1,duration_ms:1,
          usage:{input_tokens:1,output_tokens:1},total_cost_usd:0,...(out.result??{})};
      })();
    },
  };
  const inner=makeManagedClaude({confirmed:true,inspect:async()=>FOUND,shellProbe:()=>{},platform,
    isolationPreflight:()=>({ok:true,fixture:true}),workspaceOperation,sdk,
    runShell:runShell??(async()=>{throw Object.assign(Error('Fixture shell refuses commands.'),{code:'command_not_approved'});})});
  const provider={
    mode:inner.mode,supportsCheckers:inner.supportsCheckers===true,preflight:inner.preflight,readSession:inner.readSession,
    async run(opts){
      const system=ROLE_SYSTEM_PROMPTS[opts?.agent?.role];
      const key=system&&typeof opts.prompt==='string'?keyOf(system,opts.prompt):null;
      const tag={...(opts?.agent??{})};
      if(key){const q=pendingAgents.get(key)??[];q.push(tag);pendingAgents.set(key,q);}
      try{return await inner.run(opts);}
      finally{
        // Drop the tag if run() failed before reaching query().
        const q=key&&pendingAgents.get(key);
        if(q){const i=q.indexOf(tag);if(i>=0)q.splice(i,1);if(!q.length)pendingAgents.delete(key);}
      }
    },
  };
  const span=id=>{const s=log.find(e=>e.agentId===id&&e.type==='start'),f=log.findLast(e=>e.agentId===id&&e.type==='end');return s&&f?[s.seq,f.seq]:null;};
  return {provider,log,launches,waitFor,emit,
    overlapped(a,b){const x=span(a),y=span(b);return !!(x&&y&&x[0]<y[1]&&y[0]<x[1]);}};
}
