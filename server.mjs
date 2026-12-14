import http from 'node:http';
import { readFileSync } from 'node:fs';
import { resolve,join,dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeRuntime, models } from './agents.mjs';
import { createCore } from './core.mjs';
import { browseFolder } from './workspaces.mjs';
import { neonAdapter } from './neon.mjs';
import { claudeAdapter } from './claude-session.mjs';
import { codexAdapter } from './codex-session.mjs';
import { sessionRegistry } from './sessions.mjs';
import { wireNativeTerminal } from './native-terminal.mjs';
import { makeSample } from './sample.mjs';

const here=dirname(fileURLToPath(import.meta.url));
const assets={'/':['index.html','text/html'], '/app.js':['app.js','text/javascript'], '/workflow.js':['workflow.js','text/javascript'], '/style.css':['style.css','text/css']};
Object.assign(assets,{
  '/native-ui.js':['native-ui.js','text/javascript'],
  '/terminal.js':['../node_modules/@xterm/xterm/lib/xterm.js','text/javascript'],
  '/terminal.css':['../node_modules/@xterm/xterm/css/xterm.css','text/css']
});
export function makeServer(core,runtime,{sampleFolder=null}={}){
  const server=http.createServer(async(req,res)=>{
    const send=(status,body,type='application/json')=>{
      res.writeHead(status,{'Content-Type':type+'; charset=utf-8','Cache-Control':'no-store',
        'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; style-src-elem 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'});
      res.end(type==='application/json'?JSON.stringify(body):body);
    };
    const host=req.headers.host;
    const port=req.socket.localPort;
    if(host!==`127.0.0.1:${port}`) return send(403,{error:'Use the loopback address printed by the server.'});
    const path=(req.url??'').split('?')[0];
    if(req.method==='GET' && Object.hasOwn(assets,path)){
      const [file,type]=assets[path];
      return send(200,readFileSync(join(here,'public',file),'utf8'),type);
    }
    if(req.method==='GET' && path==='/api/state') return send(200,{mode:runtime.mode,models,streams:core.list(),providers:core.providers(),sampleFolder});
    if(req.method!=='POST') return send(404,{error:'Not found.'});
    if(req.headers.origin!==`http://${host}` || req.headers['content-type']!=='application/json') return send(403,{error:'Request must come from this app.'});
    let raw='';
    try{
      for await(const x of req){
        raw+=x;
        if(raw.length>30000) return send(413,{error:'Request too large.'});
      }
      const data=JSON.parse(raw);
      if(!data || typeof data!=='object' || Array.isArray(data)) throw Error('Invalid request.');
      if(path==='/api/streams') return send(201,data.sessionId?await core.connect(data):core.create(data));
      if(path==='/api/saved-sessions') return send(200,await core.conversations(data.path,data.provider));
      const review=/^\/api\/streams\/([a-f0-9-]{36})\/native-review$/.exec(path);
      if(review)return send(200,core.nativeReview(review[1]));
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
    }catch(err){return send(400,{error:err.message});}
  });
  wireNativeTerminal(server,core);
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
  if(sample&&(live||agyEnabled||codexEnabled||claudeEnabled))throw Error('Sample mode cannot enable a real provider.');
  const directory=resolve(process.env.WORKSTREAMS_DATA??join(here,'.local',sample?'sample':live?'claude':'demo'));
  const fixture=sample?makeSample(directory):null;
  const runtime=fixture?.runtime??makeRuntime({repo,live,directory});
  const sessions=sessionRegistry(fixture?{sample:fixture.entry}:{
    antigravity:{label:'Antigravity',adapter:neonAdapter({enabled:agyEnabled})},
    claude:{label:'Claude Code',adapter:claudeAdapter({enabled:claudeEnabled})},
    codex:{label:'Codex',adapter:codexAdapter({enabled:codexEnabled})}
  });
  const core=createCore(runtime,join(directory,'state.json'),{sessions});
  const server=makeServer(core,runtime,{sampleFolder:fixture?.cwd});
  server.listen(Number(process.env.PORT??4319),'127.0.0.1',()=>console.log(`Workstreams · ${runtime.mode} · http://127.0.0.1:${server.address().port}`));
}
