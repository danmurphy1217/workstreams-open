import http from 'node:http';
import { readFileSync } from 'node:fs';
import { resolve,join,dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeRuntime, models } from './agents.mjs';
import {makeCodexTeam} from './team-codex.mjs';
import { createCore } from './core.mjs';
import { browseFolder } from './workspaces.mjs';
import { neonAdapter } from './neon.mjs';
import { claudeAdapter } from './claude-session.mjs';
import { codexAdapter } from './codex-session.mjs';
import { sessionRegistry } from './sessions.mjs';
import { wireNativeTerminal } from './native-terminal.mjs';
import { makeBrowserOrigin } from './browser-origin.mjs';
import { makeSample } from './sample.mjs';
import { mkdirSync } from 'node:fs';

const here=dirname(fileURLToPath(import.meta.url));
const assets={'/':['index.html','text/html'], '/app.js':['app.js','text/javascript'], '/workflow.js':['workflow.js','text/javascript'], '/style.css':['style.css','text/css']};
Object.assign(assets,{
  '/native-ui.js':['native-ui.js','text/javascript'],
  '/conversation.js':['conversation.js','text/javascript'],
  // Review recommendation and artifacts panels in the existing managed run view.
  '/boris-ui.js':['boris-ui.js','text/javascript'],
  // Routines page: markup and its external module script (no inline script; CSP script-src 'self').
  '/routines.html':['routines.html','text/html'],
  '/routines.js':['routines.js','text/javascript'],
  '/terminal.js':['../node_modules/@xterm/xterm/lib/xterm.js','text/javascript'],
  '/terminal.css':['../node_modules/@xterm/xterm/css/xterm.css','text/css']
});
// The app may frame/play only same-origin artifact URLs; those responses carry their own
// sandbox CSP (opaque origin, no network), see artifacts.mjs.
export const BASE_CSP="default-src 'none'; script-src 'self'; style-src 'self'; style-src-elem 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
export const APP_CSP="default-src 'none'; script-src 'self'; style-src 'self'; style-src-elem 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self'; media-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const ARTIFACT_PATH=/^\/api\/managed\/artifacts\/([0-9a-f]{32})$/;
export function makeServer(core,runtime,{sampleFolder=null,managed=null,routineRoutes=null,boris=null,accounts=null,managedBillingConfirmed=process.env.WORKSTREAMS_CLAUDE_INCLUDED_ONLY_CONFIRMED==='1',tailscaleOrigin=process.env.WORKSTREAMS_TAILSCALE_ORIGIN,tailscaleLogin=process.env.WORKSTREAMS_TAILSCALE_LOGIN}={}){
  const browserOrigin=makeBrowserOrigin({tailscaleOrigin,tailscaleLogin});
  const server=http.createServer(async(req,res)=>{
    const origin=browserOrigin(req);
    const send=(status,body,type='application/json')=>{
      let csp=type==='text/html'&&(req.url??'').split('?')[0]==='/'?APP_CSP:BASE_CSP;
      // Some browsers do not treat a secure WebSocket as connect-src 'self'.
      if(type==='text/html'&&origin?.startsWith('https://'))csp=csp.replace("connect-src 'self';","connect-src 'self' "+origin.replace('https:','wss:')+';');
      res.writeHead(status,{'Content-Type':type+'; charset=utf-8','Cache-Control':'no-store',
        'Content-Security-Policy':csp,
        'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'});
      res.end(type==='application/json'?JSON.stringify(body):body);
    };
    const failure=err=>send(Number.isSafeInteger(err?.status)&&err.status>=400&&err.status<500?err.status:400,{error:err?.message??'Request failed.'});
    if(!origin) return send(403,{error:'Use the loopback address printed by the server or the configured private Tailscale URL.'});
    const path=(req.url??'').split('?')[0];
    // Optional message ingress: disabled unless configured; bearer-token (hash) and loopback peer only.
    // It runs before the browser Origin check because callers are local tools/SSH tunnels, not the UI.
    if(boris&&path.startsWith('/api/ingress/')){
      if(origin.startsWith('https://'))return send(403,{error:'Message ingress is local only.'});
      const chunks=[];let size=0;
      try{
        for await(const x of req){size+=x.length;if(size>20_000)return send(413,{error:'Message too large.'});chunks.push(x);}
        const out=boris.ingress.handle({method:req.method,path,headers:req.headers,remoteAddress:req.socket.remoteAddress,body:Buffer.concat(chunks)});
        return out?send(out.status,out.body):send(404,{error:'Not found.'});
      }catch(err){return failure(err);}
    }
    if(req.method==='GET' && Object.hasOwn(assets,path)){
      const [file,type]=assets[path];
      return send(200,readFileSync(join(here,'public',file),'utf8'),type);
    }
    if(req.method==='GET' && path==='/api/state') return send(200,{mode:runtime.mode,models,streams:core.list(),providers:core.providers(),teamEnabled:Boolean(runtime.team||managed),managedEnabled:Boolean(managed),managedBillingConfirmed:Boolean(managed&&managedBillingConfirmed),accountProfiles:Boolean(managed&&accounts),sampleFolder});
    // Artifacts: headers come from artifacts.mjs (sandbox CSP, nosniff, attachment for download, Range for video).
    // No X-Frame-Options DENY here; the CSP allows framing by this app only.
    const artifact=ARTIFACT_PATH.exec(path);
    if(managed&&boris&&req.method==='GET'&&artifact){
      try{
        const query=new URL(req.url,'http://127.0.0.1').searchParams;
        const opened=await boris.openArtifact(artifact[1],{download:query.get('download')==='1',range:req.headers.range});
        if(!opened)return send(404,{error:'Artifact not found.'});
        res.writeHead(opened.status,opened.headers);
        const stream=opened.stream();
        if(!stream)return res.end();
        stream.on('error',()=>res.destroy());
        return void stream.pipe(res);
      }catch(err){return failure(err);}
    }
    if(managed&&boris&&req.method==='GET'){
      try{const out=await boris.routes('GET',path,null);if(out)return send(out.status,out.body);}
      catch(err){return failure(err);}
    }
    // Routines (recurring managed work): read routes and routine blockers in the existing Inbox list.
    if(managed&&routineRoutes&&req.method==='GET'){
      try{const out=await routineRoutes('GET',path,null);if(out)return send(out.status,out.body);}
      catch(err){return send(400,{error:err.message});}
    }
    // Named Claude account profiles (read-only status list; no emails or tokens).
    if(managed&&accounts&&req.method==='GET'){
      try{
        const query=new URL(req.url??'/','http://127.0.0.1').searchParams;
        const out=await accounts('GET',path,null,query);if(out)return send(out.status,out.body);
      }catch(err){return send(400,{error:err.message});}
    }
    if(managed&&req.method==='GET'&&path==='/api/managed/runs')return send(200,[...(boris?.inboxItems()??[]),...managed.list()]);
    const managedDetail=/^\/api\/managed\/runs\/([a-f0-9-]{36})$/.exec(path);
    if(managed&&req.method==='GET'&&managedDetail){
      try{return send(200,managed.detail(managedDetail[1]));}
      catch(err){return send(404,{error:err.message});}
    }
    const managedVerification=/^\/api\/managed\/runs\/([a-f0-9-]{36})\/verification$/.exec(path);
    if(managed&&req.method==='GET'&&managedVerification){
      try{return send(200,await managed.verification(managedVerification[1]));}
      catch(err){return send(400,{error:err.message});}
    }
    const managedSession=/^\/api\/managed\/runs\/([a-f0-9-]{36})\/agents\/([a-f0-9-]{36})\/session$/.exec(path);
    if(managed&&req.method==='GET'&&managedSession){
      try{
        const offset=Number(new URL(req.url,'http://127.0.0.1').searchParams.get('offset')??0);
        return send(200,await managed.inspectSession(managedSession[1],managedSession[2],offset));
      }catch(err){return send(400,{error:err.message});}
    }
    if(req.method!=='POST') return send(404,{error:'Not found.'});
    if(req.headers.origin!==origin || req.headers['content-type']!=='application/json') return send(403,{error:'Request must come from this app.'});
    const chunks=[];let bytes=0;
    try{
      for await(const x of req){
        bytes+=x.length;
        if(bytes>2_000_000) return send(413,{error:'Request too large. Your input was not submitted.'});
        chunks.push(x);
      }
      const data=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if(!data || typeof data!=='object' || Array.isArray(data)) throw Error('Invalid request.');
      // Human-only project, policy, tool, steward and artifact actions (this browser app; agents have no route here).
      if(managed&&boris){const out=await boris.routes('POST',path,data);if(out)return send(out.status,out.body);}
      if(managed&&routineRoutes){
        const out=await routineRoutes('POST',path,data);
        if(out){if(path==='/api/routines'&&out.status===201)boris?.linkRoutine(out.body);return send(out.status,out.body);}
      }
      // Account profile create/refresh: human-only, behind the exact browser Origin check above.
      if(managed&&accounts){const out=await accounts('POST',path,data);if(out)return send(out.status,out.body);}
      if(managed&&path==='/api/managed/runs')return send(201,await managed.create(data));
      const managedAction=/^\/api\/managed\/runs\/([a-f0-9-]{36})\/(pause|resume|stop|direction|decision|accept|access|host-result|checks|verification-result)$/.exec(path);
      if(managed&&managedAction)return send(200,await managed.action(managedAction[1],managedAction[2],data));
      if(path==='/api/streams') return send(201,data.sessionId?await core.connect(data):core.create(data));
      if(path==='/api/saved-sessions') return send(200,await core.conversations(data.path,data.provider));
      const review=/^\/api\/streams\/([a-f0-9-]{36})\/native-review$/.exec(path);
      if(review)return send(200,core.nativeReview(review[1]));
      const executor=/^\/api\/streams\/([a-f0-9-]{36})\/executors\/([a-f0-9-]{36})\/native-terminal$/.exec(path);
      if(executor)return send(200,await core.openExecutorTerminal(executor[1],executor[2]));
      const terminal=/^\/api\/streams\/([a-f0-9-]{36})\/native-terminal$/.exec(path);
      if(terminal) return send(200,await core.openNativeTerminal(terminal[1]));
      const conversation=/^\/api\/streams\/([a-f0-9-]{36})\/session-message$/.exec(path);
      if(conversation) return send(200,await core.sendSession(conversation[1],data.text));
      if(path==='/api/browse-folder') return send(200,{path:await browseFolder()});
      if(path==='/api/inspect-folder') return send(200,core.inspect(data.path));
      if(path==='/api/find-terminals') return send(200,core.terminals(data.path));
      const screen=/^\/api\/streams\/([a-f0-9-]{36})\/screen$/.exec(path);
      if(screen) return send(200,{screen:await core.screen(screen[1])});
      const match=/^\/api\/streams\/([a-f0-9-]{36})\/(start|message|stop|delegate|models|accept|stage|disconnect|resolve-change)$/.exec(path);
      if(!match) return send(404,{error:'Not found.'});
      return send(200,core.act(match[1],match[2],data));
    }catch(err){return failure(err);}
  });
  wireNativeTerminal(server,core,browserOrigin);
  return server;
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const i=process.argv.indexOf('--repo');
  if(i>=0&&!process.argv[i+1]) throw Error('--repo requires a path.');
  const repo=i>=0?process.argv[i+1]:undefined;
  const live=Boolean(repo)||process.argv.includes('--live');
  const sample=process.argv.includes('--sample');
  const agyEnabled=process.argv.includes('--agy-resume')&&process.env.WORKSTREAMS_AGY_INCLUDED_USAGE_CONFIRMED==='1';
  const codexEnabled=process.argv.includes('--codex-resume');
  const claudeEnabled=process.argv.includes('--claude-resume')&&process.env.WORKSTREAMS_SUBSCRIPTION_CONFIRMED==='1';
  const managedEnabled=process.argv.includes('--managed-claude');
  if(sample&&(live||agyEnabled||codexEnabled||claudeEnabled||managedEnabled))throw Error('Sample mode cannot enable a real provider.');
  const directory=resolve(process.env.WORKSTREAMS_DATA??join(here,'.local',sample?'sample':live?'claude':'demo'));
  const fixture=sample?makeSample(directory):null;
  const baseRuntime=fixture?.runtime??makeRuntime({repo,live,directory});
  const runtime={...baseRuntime,team:codexEnabled?makeCodexTeam():null};
  const sessions=sessionRegistry(fixture?{sample:fixture.entry}:{
    antigravity:{label:'Antigravity',adapter:neonAdapter({enabled:agyEnabled})},
    claude:{label:'Claude Code',adapter:claudeAdapter({enabled:claudeEnabled})},
    codex:{label:'Codex',adapter:codexAdapter({enabled:codexEnabled})}
  });
  const core=createCore(runtime,join(directory,'state.json'),{sessions});
  let managed=null,routineRoutes=null,boris=null,accounts=null,stopRoutines=()=>{},closeManaged=null;
  if(managedEnabled){
    const [{openManagedStore},{makeManagedRuntime,managedLimits},{makeManagedGit},{makeManagedClaude,runManagedShell},{makeBoris},{makeProfileRegistry},{accountRoutes}]=await Promise.all([
      import('./managed-store.mjs'),import('./managed-runtime.mjs'),import('./managed-git.mjs'),import('./managed-claude.mjs'),import('./managed-boris.mjs'),
      import('./account-profiles.mjs'),import('./account-routes.mjs')
    ]);
    const home=join(directory,'managed');
    mkdirSync(home,{recursive:true,mode:0o700});
    const owner=process.env.USER||'local';
    const store=openManagedStore(join(home,'teams.sqlite'));
    const {makeVerificationEnvironment}=await import('./managed-verifier.mjs');
    const verificationEnvironment=makeVerificationEnvironment({directory:home});
    const git=makeManagedGit({directory:home,prepareVerification:verificationEnvironment.prepare,runCheck:async(cwd,_scratch,check,signal,timeoutMs,environment)=>{
      try{
        if(environment)return await verificationEnvironment.check(cwd,check,signal,timeoutMs,environment);
        const result=await runManagedShell({
          cwd,command:check.command,args:check.args,authorizedCommands:[check],signal,timeoutMs
        });
        return {exitCode:result.exitCode,passed:result.exitCode===0,
          output:[result.stdout,result.stderr].filter(Boolean).join('\n')};
      }catch(error){return {exitCode:null,passed:false,output:String(error?.message??error).slice(0,500)};}
    }});
    // Named Claude account profiles (native CLAUDE_CONFIG_DIR per profile) live under the managed home, never in a repo.
    const profiles=makeProfileRegistry({directory:join(home,'accounts'),env:process.env});
    // Projects, policy, tools, steward and artifacts share teams.sqlite (additive tables only).
    // Artifacts live beside the run folders, never inside a worktree.
    boris=makeBoris({store,git,owner,env:process.env,artifactDir:join(home,'artifacts')});
    managed=makeManagedRuntime({store,provider:makeManagedClaude({profiles}),git,hooks:boris.hooks,profiles});
    accounts=accountRoutes({profiles});
    // Routines: scheduled starts go through managed.create (same preflights as the launch form).
    // The claim ID is persisted on the run so an interrupted start is adopted, never duplicated.
    const routinesModule=await import('./routines.mjs');
    const routines=routinesModule.makeRoutines({store,validateLimits:managedLimits,
      start:routinesModule.managedStarter(managed,{tagClaim:true,forwardProject:true}),runStatus:routinesModule.managedRunStatus(managed),
      recoverClaim:routinesModule.managedClaimRecovery(()=>managed.list())});
    boris.attach({managed,routines});
    routineRoutes=routinesModule.routineRoutes({routines,owner,listRuns:()=>[...boris.inboxItems(),...managed.list()]});
    // Non-overlapping tick: a slow tick (e.g. a start preflight) is never re-entered by the next interval.
    let ticking=null,stopped=false;
    const tick=()=>{
      if(ticking||stopped)return;
      ticking=Promise.resolve().then(()=>routines.tick())
        .catch(err=>console.error('Routine tick failed:',err?.message??err))
        .finally(()=>{ticking=null;});
    };
    const routineTimer=setInterval(tick,30_000);
    routineTimer.unref();
    setImmediate(tick); // Recover interrupted claims / coalesce missed ticks soon after restart.
    stopRoutines=()=>{stopped=true;clearInterval(routineTimer);};
    closeManaged=()=>{managed.close();return store;};
    if(boris.ingressConfig.enabled)console.log('Workstreams · message ingress enabled (loopback, bearer token).');
  }
  const server=makeServer(core,runtime,{sampleFolder:fixture?.cwd,managed,routineRoutes,boris,accounts});
  if(closeManaged){
    const stop=()=>{stopRoutines();const store=closeManaged();server.close(()=>{store.close();process.exit(0);});};
    for(const sig of ['SIGTERM','SIGINT'])process.once(sig,stop);
  }
  server.listen(Number(process.env.PORT??4319),'127.0.0.1',()=>console.log(`Workstreams · ${runtime.mode} · http://127.0.0.1:${server.address().port}`));
}
