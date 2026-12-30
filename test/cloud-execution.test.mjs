// Dependency-free tests for cloud host isolation preflight and loopback-only binding.
// Real bwrap confinement is exercised only on a Linux host with bubblewrap; elsewhere it is skipped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  runConfinementProbe, defaultIsolationProbe, preflightLinuxIsolation, isLoopbackHost, validateLoopbackBind,
  assertLoopbackHost, sandboxCommand, runManagedShell, detectLinuxSandbox, LINUX_SANDBOX_MISSING,
  approvedNodeTree, linuxSandboxCommand, NODE_TREE_UNAPPROVED, selectLinuxStrategy, verifyManagedShell,
  probeOutputProblem, UNSHARE_PATH, UNSHARE_BWRAP_PATH,
} from '../managed-sandbox.mjs';

const fakeBwrap=()=>({kind:'bwrap',executable:'/usr/bin/bwrap'});
const fakeBoth=()=>({kind:'bwrap',executable:'/usr/bin/bwrap',unshare:'/usr/bin/unshare'});
const HOME='/home/alice';
const HOST_NS='net:[4026532379]';
const hostNetNs=()=>HOST_NS;
const NVM_NODE='/home/alice/.nvm/versions/node/v22.11.0/bin/node';
const DEV_HEAD='Inter-|   Receive                            |  Transmit\n face |bytes    packets errs drop fifo frame |bytes\n';
const probeOut=(ns='net:[4026532308]',ifaces=['lo'])=>'NETNS='+ns+'\nNETDEV\n'+DEV_HEAD+ifaces.map(i=>'    '+i+':       0       0    0    0').join('\n')+'\n';
const okExec=()=>probeOut();
const linux={platform:'linux',node:'/usr/bin/node',home:HOME,hostNetNs};
const TMP=realpathSync(tmpdir());
const tempCheckout=()=>realpathSync(mkdtempSync(join(tmpdir(),'cloud-exec-test-')));
// Per-call temp directories differ; compare the command structure with them normalized.
const norm=args=>args.map(a=>a.startsWith(TMP)?'<tmp>':a);
const roMounts=args=>args.flatMap((a,i)=>a==='--ro-bind-try'||a==='--ro-bind'?[args[i+1]]:[]);
const rwMounts=args=>args.flatMap((a,i)=>a==='--bind'?[args[i+1]]:[]);
// --share-net is only acceptable when the exact outer wrapper is present.
const assertShareNetWrapped=(file,args)=>{
  if(!args.includes('--share-net'))return;
  assert.equal(file,UNSHARE_PATH);
  assert.deepEqual(args.slice(0,5),['--user','--map-root-user','--net','--',UNSHARE_BWRAP_PATH]);
  assert.deepEqual(args.slice(5,7),['--unshare-all','--share-net']);
};

test('confinement probe refuses non-Linux and missing bwrap', () => {
  assert.equal(runConfinementProbe({platform:'darwin'}).ok,false);
  assert.equal(defaultIsolationProbe({platform:'win32'}).ok,false);
  const none=runConfinementProbe({...linux,detect:()=>null});
  assert.deepEqual(none,{ok:false,reason:LINUX_SANDBOX_MISSING});
  assert.equal(runConfinementProbe({...linux,detect:()=>({kind:'bwrap',executable:'bwrap'})}).ok,false);
  assert.equal(runConfinementProbe({...linux,detect:()=>{throw Error('boom');}}).ok,false);
});

test('detectLinuxSandbox reports only the fixed unshare binary', () => {
  assert.deepEqual(detectLinuxSandbox({canExecute:p=>p==='/usr/bin/bwrap'||p==='/usr/bin/unshare'}),
    {kind:'bwrap',executable:'/usr/bin/bwrap',unshare:'/usr/bin/unshare'});
  assert.deepEqual(detectLinuxSandbox({canExecute:p=>p==='/usr/local/bin/bwrap'}),{kind:'bwrap',executable:'/usr/local/bin/bwrap',unshare:null});
  assert.equal(detectLinuxSandbox({canExecute:()=>false}),null);
});

test('direct probe runs bwrap --unshare-all with node, write, outside, netns and network checks', () => {
  let seen;
  const result=runConfinementProbe({...linux,detect:fakeBwrap,exec:(file,args,opts)=>{seen={file,args,opts};return okExec();}});
  assert.deepEqual(result,{ok:true,kind:'bwrap',strategy:'direct',executable:'/usr/bin/bwrap'});
  assert.equal(seen.file,'/usr/bin/bwrap');
  assert.equal(seen.args[0],'--unshare-all');
  assert.ok(!seen.args.includes('--share-net'));
  assert.ok(seen.args.includes('--clearenv'));
  const script=seen.args.at(-1);
  for(const piece of ['node -p 21+21','printf x > ok','/bin/cat','outside.txt','/proc/net/dev','lo:','readlink /proc/self/ns/net',HOST_NS])
    assert.ok(script.includes(piece),piece);
  const binds=rwMounts(seen.args);
  assert.equal(binds.length,2);
  assert.ok(binds.every(p=>/\/(checkout|scratch)$/.test(p)));
});

test('probe refuses actual host file mutation even after otherwise valid netns output or execution failure', () => {
  for(const throws of [false,true]){
    const calls=[];
    const result=runConfinementProbe({...linux,detect:fakeBoth,exec:(file,_args,opts)=>{
      calls.push(file);
      writeFileSync(join(dirname(opts.cwd),'outside.txt'),'mutated');
      if(throws)throw Error('interrupted');
      return okExec();
    }});
    assert.equal(result.ok,false);
    assert.match(result.reason,/outside the checkout was writable/);
    assert.deepEqual(calls,['/usr/bin/bwrap']); // no fallback after a real host mutation
  }
});

test('strategy order: unshare+bwrap is tried only after direct fails, with exact argv', () => {
  const calls=[];
  const exec=(file,args)=>{calls.push({file,args});
    if(file==='/usr/bin/bwrap')throw Object.assign(Error('Command failed'),{status:1,stderr:'bwrap: loopback: Failed to create NETLINK_ROUTE socket: Operation not permitted\n'});
    return okExec();};
  const r=selectLinuxStrategy({...linux,detect:fakeBoth,exec});
  assert.deepEqual(r,{ok:true,kind:'bwrap',strategy:'unshare',executable:'/usr/bin/bwrap',unshare:'/usr/bin/unshare'});
  assert.deepEqual(calls.map(c=>c.file),['/usr/bin/bwrap','/usr/bin/unshare']);
  for(const c of calls)assertShareNetWrapped(c.file,c.args);
  assert.ok(!calls[0].args.includes('--share-net'));
  assert.ok(calls[1].args.includes('--share-net'));
  // The bwrap part of the wrapped command is identical to the direct one apart from --share-net.
  const inner=calls[1].args.slice(5).filter(a=>a!=='--share-net');
  assert.deepEqual(norm(inner.slice(0,-1)),norm(calls[0].args.slice(0,-1)));
  // Direct success never runs the alternative.
  const direct=[];
  assert.equal(selectLinuxStrategy({...linux,detect:fakeBoth,exec:(f)=>{direct.push(f);return okExec();}}).strategy,'direct');
  assert.deepEqual(direct,['/usr/bin/bwrap']);
});

test('the same constructor drives probe, verifyManagedShell, workspace ops and approved commands', async () => {
  const cwd=tempCheckout();
  try{
    const exec=(file)=>{if(file==='/usr/bin/bwrap')throw Object.assign(Error('x'),{status:1,stderr:'netlink'});return okExec();};
    const opts={...linux,detect:fakeBoth,exec};
    assert.deepEqual(verifyManagedShell(opts),{kind:'bwrap',strategy:'unshare'});
    const spec=sandboxCommand(cwd,cwd,'/bin/sh',['-c','true'],opts);
    assert.equal(spec.executable,UNSHARE_PATH);
    assertShareNetWrapped(spec.executable,spec.args);
    assert.deepEqual(spec.args,linuxSandboxCommand('/usr/bin/bwrap',cwd,cwd,'/bin/sh',['-c','true'],
      {node:'/usr/bin/node',home:HOME,strategy:'unshare',unshare:'/usr/bin/unshare'}).args);
    let spawned;
    await assert.rejects(runManagedShell({cwd,command:'/bin/sh',args:['-c','true'],authorizedCommands:[{command:'/bin/sh',args:['-c','true']}],
      ...opts,spawnChild:(file,args)=>{spawned={file,args};throw Error('fake spawn');}}),/fake spawn/);
    assert.equal(spawned.file,UNSHARE_PATH);
    assertShareNetWrapped(spawned.file,spawned.args);
    assert.deepEqual(norm(spawned.args),norm(spec.args));
  }finally{rmSync(cwd,{recursive:true,force:true});}
});

test('--share-net never appears without the fixed unshare wrapper', () => {
  const cwd=tempCheckout();
  try{
    const direct=linuxSandboxCommand('/usr/bin/bwrap',cwd,cwd,'/bin/sh',[],{node:'/usr/bin/node',home:HOME});
    assert.ok(!direct.args.includes('--share-net'));
    assert.equal(direct.executable,'/usr/bin/bwrap');
    // Non-fixed or missing binaries are refused for the unshare strategy.
    for(const [bwrap,unshare] of [['/usr/local/bin/bwrap','/usr/bin/unshare'],['/usr/bin/bwrap','/bin/unshare'],
      ['/usr/bin/bwrap','unshare'],['/usr/bin/bwrap',undefined],['/usr/bin/bwrap',null],['bwrap','/usr/bin/unshare']])
      assert.throws(()=>linuxSandboxCommand(bwrap,cwd,cwd,'/bin/sh',[],{node:'/usr/bin/node',home:HOME,strategy:'unshare',unshare}),
        {code:'workspace_sandbox_unavailable'},String(bwrap)+' '+String(unshare));
    assert.throws(()=>linuxSandboxCommand('/usr/bin/bwrap',cwd,cwd,'/bin/sh',[],{node:'/usr/bin/node',home:HOME,strategy:'share-net'}),
      {code:'workspace_sandbox_unavailable'});
  }finally{rmSync(cwd,{recursive:true,force:true});}
});

test('namespace identity equal to the host is refused', () => {
  const same=()=>probeOut(HOST_NS);
  const r=selectLinuxStrategy({...linux,detect:fakeBoth,exec:same});
  assert.equal(r.ok,false);
  assert.match(r.reason,/direct bwrap: the sandbox network namespace is not separate/);
  assert.match(r.reason,/\/usr\/bin\/unshare \+ \/usr\/bin\/bwrap: the sandbox network namespace is not separate/);
  // In-script check (exit 96) and unreadable identity are refusals too.
  assert.equal(selectLinuxStrategy({...linux,detect:fakeBwrap,exec:()=>{throw Object.assign(Error('x'),{status:96});}}).ok,false);
  assert.equal(selectLinuxStrategy({...linux,detect:fakeBwrap,exec:()=>probeOut('')}).ok,false);
  assert.equal(selectLinuxStrategy({...linux,detect:fakeBwrap,exec:()=>''}).ok,false);
  // The host identity must be readable; otherwise nothing is executed.
  let ran=false;
  for(const bad of [()=>{throw Error('no /proc');},()=>'',()=>'pid:[1]'])
    assert.equal(selectLinuxStrategy({...linux,hostNetNs:bad,detect:fakeBoth,exec:()=>{ran=true;return okExec();}}).ok,false);
  assert.equal(ran,false);
  assert.equal(probeOutputProblem(probeOut(),HOST_NS),null);
});

test('an extra network interface is refused', () => {
  for(const ifaces of [['lo','eth0'],['eth0'],[],['lo','wlan0','docker0']]){
    const r=selectLinuxStrategy({...linux,detect:fakeBoth,exec:()=>probeOut(undefined,ifaces)});
    assert.equal(r.ok,false,ifaces.join(','));
    assert.match(r.reason,/non-loopback network interface/);
  }
  assert.equal(selectLinuxStrategy({...linux,detect:fakeBwrap,exec:()=>{throw Object.assign(Error('x'),{status:95});}}).ok,false);
});

test('both strategies failing is a refusal carrying both reasons', () => {
  const exec=file=>{throw Object.assign(Error('Command failed'),{status:1,stderr:file==='/usr/bin/bwrap'?'bwrap: loopback: NETLINK denied':'unshare: unshare failed: Operation not permitted'});};
  const r=runConfinementProbe({...linux,detect:fakeBoth,exec});
  assert.equal(r.ok,false);
  assert.match(r.reason,/direct bwrap: bwrap: loopback: NETLINK denied/);
  assert.match(r.reason,/\/usr\/bin\/unshare \+ \/usr\/bin\/bwrap: unshare: unshare failed/);
  assert.match(r.reason,/Nothing was run unsandboxed/);
  assert.equal(preflightLinuxIsolation({probe:()=>r}).ok,false);
  assert.throws(()=>verifyManagedShell({...linux,detect:fakeBoth,exec}),{code:'workspace_sandbox_unavailable'});
  assert.throws(()=>sandboxCommand('/tmp/x','/tmp/y','/bin/sh',[],{...linux,detect:fakeBoth,exec}),{code:'workspace_sandbox_unavailable'});
});

test('non-fixed or missing unshare/bwrap binaries never run the alternative', () => {
  for(const found of [{kind:'bwrap',executable:'/usr/bin/bwrap'},{kind:'bwrap',executable:'/usr/bin/bwrap',unshare:null},
    {kind:'bwrap',executable:'/usr/bin/bwrap',unshare:'unshare'},{kind:'bwrap',executable:'/usr/bin/bwrap',unshare:'/tmp/unshare'},
    {kind:'bwrap',executable:'/usr/local/bin/bwrap',unshare:'/usr/bin/unshare'}]){
    const files=[];
    const r=selectLinuxStrategy({...linux,detect:()=>found,exec:f=>{files.push(f);throw Object.assign(Error('x'),{status:1,stderr:'netlink'});}});
    assert.equal(r.ok,false);
    assert.match(r.reason,/not available/);
    assert.deepEqual(files,[found.executable]);
  }
});

test('confinement probe fails closed with a specific reason per failed check', () => {
  const cases={91:'node',92:'write inside',93:'readable',94:'writable',95:'loopback',96:'namespace'};
  for(const [status,word] of Object.entries(cases)){
    const r=runConfinementProbe({...linux,detect:fakeBoth,exec:()=>{throw Object.assign(Error('x'),{status:Number(status)});}});
    assert.equal(r.ok,false);
    assert.match(r.reason,new RegExp(word));
  }
  const odd=runConfinementProbe({...linux,detect:fakeBwrap,exec:()=>{throw Error('setting up uid map: Permission denied');}});
  assert.equal(odd.ok,false);
  assert.match(odd.reason,/uid map/);
});

test('approvedNodeTree accepts only system prefixes and versioned toolchain directories', () => {
  assert.equal(approvedNodeTree('/usr/bin/node',{home:HOME}),'/usr');
  assert.equal(approvedNodeTree('/usr/local/bin/node',{home:HOME}),'/usr/local');
  assert.equal(approvedNodeTree(NVM_NODE,{home:HOME}),'/home/alice/.nvm/versions/node/v22.11.0');
  assert.equal(approvedNodeTree('/home/alice/.volta/tools/image/node/22.11.0/bin/node',{home:HOME}),'/home/alice/.volta/tools/image/node/22.11.0');
  assert.equal(approvedNodeTree('/home/alice/.asdf/installs/nodejs/20.18.1/bin/node',{home:HOME}),'/home/alice/.asdf/installs/nodejs/20.18.1');
  assert.equal(approvedNodeTree('/opt/node-v22.11.0-linux-x64/bin/node',{home:HOME}),'/opt/node-v22.11.0-linux-x64');
  const refused=[
    '/home/alice/bin/node','/home/bin/node','/bin/node','/opt/bin/node','/home/alice/tools/node/bin/node',
    '/home/alice/.nvm/versions/node/v22.11.0/bin/nodejs','/home/alice/.nvm/versions/node/v22.11.0/node',
    '/home/alice/x/../.nvm/versions/node/v22.11.0/bin/node','node','',null,undefined,
  ];
  for(const node of refused)
    assert.throws(()=>approvedNodeTree(node,{home:HOME}),{code:'workspace_sandbox_unavailable'},String(node));
  assert.throws(()=>approvedNodeTree('/srv/v1.2.3/bin/node',{home:'/srv/v1.2.3'}),{code:'workspace_sandbox_unavailable'});
  assert.throws(()=>approvedNodeTree('/srv/v1.2.3/bin/node',{home:'/srv/v1.2.3/'}),{code:'workspace_sandbox_unavailable'});
});

test('node under home or an unapproved path: refusal and no home bind in either strategy', async () => {
  const cwd=tempCheckout();
  try{
    for(const node of ['/home/alice/bin/node','/home/alice/tools/node/bin/node','/bin/node']){
      for(const strategy of ['direct','unshare']){
        let error;
        try{linuxSandboxCommand('/usr/bin/bwrap',cwd,cwd,'/bin/sh',[],{node,home:HOME,strategy,unshare:'/usr/bin/unshare'});}catch(e){error=e;}
        assert.equal(error?.code,'workspace_sandbox_unavailable',node);
        assert.ok(error.message.startsWith(NODE_TREE_UNAPPROVED.slice(0,40)),error.message);
      }
      assert.throws(()=>sandboxCommand(cwd,cwd,'/bin/sh',[],{...linux,detect:fakeBoth,exec:okExec,node}),
        {code:'workspace_sandbox_unavailable'});
    }
    let executed=false;
    const probe=runConfinementProbe({...linux,detect:fakeBoth,node:'/home/alice/bin/node',exec:()=>{executed=true;return okExec();}});
    assert.equal(executed,false);
    assert.equal(probe.ok,false);
    assert.match(probe.reason,/approved versioned toolchain/);
    assert.equal(preflightLinuxIsolation({probe:()=>probe}).ok,false);
    let spawned=false;
    await assert.rejects(runManagedShell({cwd,command:'/bin/sh',args:['-c','true'],authorizedCommands:[{command:'/bin/sh',args:['-c','true']}],
      ...linux,detect:fakeBoth,exec:okExec,node:'/home/alice/bin/node',spawnChild:()=>{spawned=true;throw Error('spawned');}}),
      {code:'workspace_sandbox_unavailable'});
    assert.equal(spawned,false);
  }finally{rmSync(cwd,{recursive:true,force:true});}
});

test('approved versioned node path: only the minimal node tree is added read-only', async () => {
  const cwd=tempCheckout();
  try{
    for(const strategy of ['direct','unshare']){
      const spec=linuxSandboxCommand('/usr/bin/bwrap',cwd,cwd,'/bin/sh',['-c','true'],{node:NVM_NODE,home:HOME,strategy,unshare:'/usr/bin/unshare'});
      assertShareNetWrapped(spec.executable,spec.args);
      const ro=roMounts(spec.args);
      assert.ok(ro.includes('/home/alice/.nvm/versions/node/v22.11.0'));
      for(const broad of ['/','/home','/home/alice','/home/alice/.nvm','/home/alice/.nvm/versions/node'])
        assert.ok(!ro.includes(broad)&&!rwMounts(spec.args).includes(broad),broad);
      assert.deepEqual(rwMounts(spec.args),[cwd,cwd]);
      assert.ok(ro.every(p=>p.startsWith('/usr')||p.startsWith('/bin')||p.startsWith('/sbin')||p.startsWith('/lib')||
        p.startsWith('/etc/')||p==='/home/alice/.nvm/versions/node/v22.11.0'),ro.join(','));
      assert.equal(spec.env.PATH.split(':')[0],'/home/alice/.nvm/versions/node/v22.11.0/bin');
      assert.equal(spec.env.HOME,cwd);
    }
    const sys=roMounts(linuxSandboxCommand('/usr/bin/bwrap',cwd,cwd,'/bin/sh',[],{node:'/usr/bin/node',home:HOME}).args);
    assert.ok(!sys.some(p=>p.startsWith('/home')),sys.join(','));
    let spawned;
    await assert.rejects(runManagedShell({cwd,command:'/bin/sh',args:['-c','true'],authorizedCommands:[{command:'/bin/sh',args:['-c','true']}],
      ...linux,detect:fakeBwrap,exec:okExec,node:NVM_NODE,spawnChild:(file,args)=>{spawned={file,args};throw Error('fake spawn');}}),/fake spawn/);
    assert.equal(spawned.file,'/usr/bin/bwrap');
    assert.ok(!spawned.args.includes('--share-net'));
    assert.ok(roMounts(spawned.args).includes('/home/alice/.nvm/versions/node/v22.11.0'));
    assert.ok(!roMounts(spawned.args).includes(HOME)&&!rwMounts(spawned.args).includes(HOME));
  }finally{rmSync(cwd,{recursive:true,force:true});}
});

test('the writable checkout is never the root or home directory', () => {
  for(const strategy of ['direct','unshare']){
    const o={node:'/usr/bin/node',home:HOME,strategy,unshare:'/usr/bin/unshare'};
    assert.throws(()=>linuxSandboxCommand('/usr/bin/bwrap','/','/tmp','/bin/sh',[],o),{code:'workspace_sandbox_unavailable'});
    assert.throws(()=>linuxSandboxCommand('/usr/bin/bwrap',HOME,'/tmp','/bin/sh',[],o),{code:'workspace_sandbox_unavailable'});
    assert.throws(()=>linuxSandboxCommand('/usr/bin/bwrap','/home','/tmp','/bin/sh',[],o),{code:'workspace_sandbox_unavailable'});
    assert.throws(()=>linuxSandboxCommand('/usr/bin/bwrap','/tmp/x',HOME+'/','/bin/sh',[],o),{code:'workspace_sandbox_unavailable'});
  }
});

test('preflightLinuxIsolation is fail-closed', () => {
  assert.equal(preflightLinuxIsolation({probe:()=>{throw Error('nope');}}).ok,false);
  assert.equal(preflightLinuxIsolation({probe:()=>Promise.resolve({ok:true})}).ok,false);
  assert.equal(preflightLinuxIsolation({probe:()=>undefined}).ok,false);
  assert.equal(preflightLinuxIsolation({probe:()=>({ok:'yes'})}).ok,false);
  assert.equal(preflightLinuxIsolation({probe:()=>({ok:1})}).ok,false);
  assert.deepEqual(preflightLinuxIsolation({probe:()=>({ok:true,kind:'bwrap'})}),{ok:true,kind:'bwrap'});
  assert.deepEqual(preflightLinuxIsolation({probe:()=>({ok:true,kind:'bwrap',strategy:'unshare'})}),{ok:true,kind:'bwrap',strategy:'unshare'});
  if(process.platform!=='linux')assert.equal(preflightLinuxIsolation().ok,false);
});

test('only literal loopback hosts are accepted', () => {
  for(const h of ['127.0.0.1','127.1.2.3','127.255.255.255','::1','[::1]','0:0:0:0:0:0:0:1','::ffff:127.0.0.1','::FFFF:127.9.9.9'])
    assert.equal(isLoopbackHost(h),true,h);
  for(const h of ['localhost','0.0.0.0','::','','10.0.0.1','128.0.0.1','127.0.0.256','127.0.0','127.0.0.1.5','127.00.0.1',
    '127.0.0.1 ','::ffff:10.0.0.1','::ffff:0.0.0.0','example.com','127.0.0.1.nip.io',null,undefined,127001,{}])
    assert.equal(isLoopbackHost(h),false,String(h));
});

test('validateLoopbackBind refuses non-loopback binds and bad ports', () => {
  assert.deepEqual(validateLoopbackBind({host:'127.0.0.1',port:8787}),{host:'127.0.0.1',port:8787});
  assert.deepEqual(validateLoopbackBind({host:'::1',port:'65535'}),{host:'::1',port:65535});
  for(const host of ['0.0.0.0','::','[::]','192.168.1.5','10.0.0.2','203.0.113.7','localhost','example.com',''])
    assert.throws(()=>validateLoopbackBind({host,port:8787}),{code:'non_loopback_host'},host);
  for(const port of [0,-1,65536,1.5,'80a','',null,undefined,NaN,'0x50'])
    assert.throws(()=>validateLoopbackBind({host:'127.0.0.1',port}),{code:'invalid_port'},String(port));
  assert.throws(()=>validateLoopbackBind(),{code:'non_loopback_host'});
});

test('assertLoopbackHost wrapper', () => {
  assert.equal(assertLoopbackHost('127.0.0.1'),'127.0.0.1');
  assert.equal(assertLoopbackHost('::1'),'::1');
  assert.throws(()=>assertLoopbackHost('0.0.0.0'),{code:'non_loopback_host'});
  assert.throws(()=>assertLoopbackHost('localhost'),{code:'non_loopback_host'});
});

test('cloud paths add no public listener: the only listen() binds literal 127.0.0.1', () => {
  const read=file=>readFileSync(new URL('../'+file,import.meta.url),'utf8');
  const server=read('server.mjs');
  const listens=[...server.matchAll(/\.listen\(([^;]*)/g)].map(m=>m[1]);
  assert.equal(listens.length,1,'exactly one listen call in server.mjs');
  assert.match(listens[0],/^[^,]+,\s*'127\.0\.0\.1'\s*,/);
  assert.match(server,/const origin=browserOrigin\(req\)/);
  assert.match(server,/if\(!origin\) return send\(403,/);
  const origin=read('browser-origin.mjs');
  assert.match(origin,/local='127\.0\.0\.1:'\+socket.localPort/);
  for(const file of ['managed-claude.mjs','managed-sandbox.mjs','routines.mjs','managed-store.mjs','managed-runtime.mjs']){
    const text=read(file);
    assert.doesNotMatch(text,/\.listen\(|createServer\(|0\.0\.0\.0['"]\s*[,)]/,file);
  }
});

test('Linux execution fails closed without bwrap and unapproved commands never run', async () => {
  assert.throws(()=>sandboxCommand('/tmp','/tmp','/bin/sh',[],{...linux,detect:()=>null}),{code:'workspace_sandbox_unavailable'});
  assert.throws(()=>sandboxCommand('/tmp','/tmp','/bin/sh',[],{platform:'freebsd'}),{code:'workspace_sandbox_unavailable'});
  await assert.rejects(runManagedShell({cwd:'/tmp',command:'node',args:['-v'],authorizedCommands:[{command:'node',args:['--test']}]}),{code:'command_not_approved'});
  await assert.rejects(runManagedShell({cwd:'/tmp',command:'node',args:['-v'],authorizedCommands:[{command:'node',args:['-v']}],...linux,detect:()=>null}),{code:'workspace_sandbox_unavailable'});
});

const realBwrap=process.platform==='linux'&&detectLinuxSandbox();
test('real bwrap confinement on this Linux host', {skip:realBwrap?false:'requires Linux with bubblewrap'}, () => {
  const r=runConfinementProbe();
  assert.equal(r.ok,true,r.reason);
  assert.equal(existsSync(r.executable),true);
  assert.ok(['direct','unshare'].includes(r.strategy));
});
