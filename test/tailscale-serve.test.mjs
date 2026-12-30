import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { WebSocket } from 'ws';
import { makeServer } from '../server.mjs';
import { makeBrowserOrigin } from '../browser-origin.mjs';

const remote='https://mac.example-tailnet.ts.net';
const login='owner@example.test';
const host=new URL(remote).host;
const proxyHeaders={host,'x-forwarded-host':host,'x-forwarded-proto':'https','tailscale-user-login':login};
const settings={tailscaleOrigin:remote,tailscaleLogin:login};
const id='11111111-1111-1111-1111-111111111111';
const route='/api/streams/'+id+'/native-terminal';

function coreFixture(){
  const created=[];
  return {created,core:{
    list:()=>created,providers:()=>[],
    create:data=>{created.push(data);return data;},
    hasNativeTerminal:value=>value===id,
    attachNativeTerminal:(_id,ws)=>ws.on('message',raw=>ws.send(raw))
  }};
}
async function start(t,options={}){
  const {core,created}=coreFixture();
  const server=makeServer(core,{mode:'demo'},options);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const port=server.address().port;
  const local='http://127.0.0.1:'+port;
  return {local,port,created};
}
async function request(port,path,headers={},method='GET',body=''){
  return new Promise((resolve,reject)=>{
    const req=http.request({host:'127.0.0.1',port,path,headers,method},res=>{
      const chunks=[];
      res.on('data',x=>chunks.push(x));
      res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text:Buffer.concat(chunks).toString()}));
    });
    req.on('error',reject);req.end(body);
  });
}
function connect(port,headers){
  return new WebSocket('ws://127.0.0.1:'+port+route,{headers});
}
function denied(port,headers){
  const ws=connect(port,headers);
  return new Promise((resolve,reject)=>{
    ws.once('error',err=>{try{assert.match(err.message,/403/);resolve();}catch(error){reject(error);}});
    ws.once('open',()=>{ws.close();reject(Error('Unexpected WebSocket upgrade'));});
  });
}
async function echo(t,port,headers){
  const ws=connect(port,headers);
  t.after(()=>ws.terminate());
  await once(ws,'open');
  ws.send('test input');
  assert.equal((await once(ws,'message'))[0].toString(),'test input');
  ws.close();
  await once(ws,'close');
}

test('Tailscale configuration is explicit and rejects arbitrary origins or missing login',()=>{
  for(const bad of [
    {tailscaleOrigin:remote},{tailscaleLogin:login},
    {...settings,tailscaleOrigin:'http://mac.example-tailnet.ts.net'},
    {...settings,tailscaleOrigin:remote+'/path'},
    {...settings,tailscaleOrigin:remote+'?x=1'},
    {...settings,tailscaleOrigin:'https://mac.example-tailnet.ts.net:444'},
    {...settings,tailscaleOrigin:'https://example.com'},
    {...settings,tailscaleOrigin:'https://*.example-tailnet.ts.net'},
    {...settings,tailscaleOrigin:'https://someone@mac.example-tailnet.ts.net'},
    {...settings,tailscaleLogin:'one@example.test, two@example.test'}
  ])assert.throws(()=>makeBrowserOrigin(bad),/exact Tailscale HTTPS origin and login/);
  const checked=makeBrowserOrigin(settings);
  assert.equal(checked({headers:proxyHeaders,socket:{remoteAddress:'192.168.1.10',localPort:4320}}),null);
});

test('default local mode refuses remote HTTP and WebSocket requests',async t=>{
  const {port,local}=await start(t,{tailscaleOrigin:'',tailscaleLogin:''});
  assert.equal((await request(port,'/api/state')).status,200);
  assert.equal((await request(port,'/api/state',proxyHeaders)).status,403);
  assert.equal((await request(port,'/api/state',{host:'evil.example'})).status,403);
  await denied(port,{...proxyHeaders,origin:remote});
  await echo(t,port,{origin:local});
});

test('private Serve mode requires exact Host, HTTPS proxy and owner identity on reads and writes',async t=>{
  const {port,local,created}=await start(t,settings);
  const good=await request(port,'/',proxyHeaders);
  assert.equal(good.status,200);
  assert.match(good.headers['content-security-policy'],/connect-src 'self' wss:\/\/mac\.example-tailnet\.ts\.net;/);
  assert.equal((await request(port,'/api/state',proxyHeaders)).status,200);
  for(const bad of [
    {host},
    {...proxyHeaders,host:'another.example-tailnet.ts.net'},
    {...proxyHeaders,'tailscale-user-login':'someone-else@example.test'},
    {...proxyHeaders,'x-forwarded-host':'not-the-app.example'},
    {...proxyHeaders,'x-forwarded-proto':'http'},
    {...proxyHeaders,'tailscale-funnel-request':'?1'},
    {...proxyHeaders,host:'127.0.0.1:'+port}
  ]){
    assert.equal((await request(port,'/api/state',bad)).status,403);
    assert.equal((await request(port,'/api/streams',{...bad,origin:remote,'content-type':'application/json'},'POST','{}')).status,403);
  }
  const body=JSON.stringify({title:'Test',goal:'No real model'});
  const post=(headers)=>request(port,'/api/streams',headers,'POST',body);
  assert.equal((await post(proxyHeaders)).status,403);
  assert.equal((await post({...proxyHeaders,origin:'https://evil.example','content-type':'application/json'})).status,403);
  assert.equal((await post({...proxyHeaders,origin:local,'content-type':'application/json'})).status,403);
  assert.equal((await post({...proxyHeaders,origin:remote})).status,403);
  assert.equal(created.length,0);
  assert.equal((await post({...proxyHeaders,origin:remote,'content-type':'application/json'})).status,201);
  assert.equal((await post({origin:local,'content-type':'application/json'})).status,201);
  assert.equal(created.length,2);
});

test('HTTP ingress stays local even in private Serve mode',async t=>{
  let ingressCalls=0;
  const {port}=await start(t,{...settings,boris:{ingress:{handle:()=>{ingressCalls++;return {status:200,body:{ok:true}};}}}});
  assert.equal((await request(port,'/api/ingress/test',proxyHeaders,'POST','{}')).status,403);
  assert.equal(ingressCalls,0);
  assert.equal((await request(port,'/api/ingress/test',{},'POST','{}')).status,200);
  assert.equal(ingressCalls,1);
});

test('native terminal upgrade uses the same exact Serve Host, login and Origin',async t=>{
  const {port,local}=await start(t,settings);
  for(const bad of [
    {...proxyHeaders},
    {...proxyHeaders,origin:'https://not-the-app.example'},
    {...proxyHeaders,origin:local},
    {...proxyHeaders,origin:remote,'tailscale-user-login':'wrong@example.test'},
    {...proxyHeaders,origin:remote,'tailscale-funnel-request':'?1'},
    {...proxyHeaders,origin:remote,host:'evil.example'},
    {...proxyHeaders,origin:remote,'x-forwarded-proto':'http'}
  ])await denied(port,bad);
  await echo(t,port,{...proxyHeaders,origin:remote});
  await echo(t,port,{origin:local});
  assert.match(readFileSync(new URL('../public/native-ui.js',import.meta.url),'utf8'),/location\.protocol==='https:'\?'wss:\/\/':'ws:\/\//);
});
