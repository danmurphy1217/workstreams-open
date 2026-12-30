import { spawn } from 'node-pty';
import { WebSocketServer } from 'ws';
import { safeClaudeEnv } from './agents.mjs';
import { antigravityAttention } from './native-attention.mjs';
import { makeBrowserOrigin } from './browser-origin.mjs';

const LIMIT=512*1024;
export function nativeTerminals(spawnPty=spawn){
  const windows=new Map();
  return {
    has(id){return windows.has(id);},
    attention(id){const w=windows.get(id);return w?.exit===null?w.attention?.read()??null:null;},
    async start(id,resolveLaunch){
      if(windows.has(id))throw Error('The native session is already open or opening.');
      if(windows.size>=8)throw Error('Close a native session before opening another.');
      const w={child:null,output:[],size:0,client:null,exit:null};
      windows.set(id,w);
      try{
        const {command,args,cwd,attentionProtocol}=await resolveLaunch();
        w.attention=attentionProtocol==='agy-osc9'?antigravityAttention():null;
        const env=safeClaudeEnv(process.env);
        if(w.attention)env.AGY_CLI_OSC94='on';
        const child=spawnPty(command,args,{cwd,env,name:'xterm-256color',cols:100,rows:30});
        w.child=child;
        function emit(data){
          if(w.client?.readyState!==1)return;
          if(w.client.bufferedAmount>LIMIT){w.client.terminate();return;}
          w.client.send(JSON.stringify(data));
        }
        child.onData(text=>{
          w.attention?.consume(text);
          w.output.push(text);w.size+=text.length;
          while(w.size>LIMIT&&w.output.length>1)w.size-=w.output.shift().length;
          emit({type:'output',text});
        });
        child.onExit(({exitCode})=>{
          w.exit=exitCode;
          emit({type:'exit',code:exitCode});
          w.client?.close(1000);
          // Retain final screen for a short reconnect window. Never restart a process automatically.
          setTimeout(()=>{if(windows.get(id)===w)windows.delete(id);},30_000).unref();
        });
      }catch(err){windows.delete(id);throw err;}
    },
    attach(id,socket){
      const w=windows.get(id);
      if(!w?.child){socket.close(1008,'No local CLI is running');return;}
      if(w.client?.readyState===1){socket.close(1008,'This terminal is open in another tab');return;}
      w.client=socket;
      if(w.output.length)socket.send(JSON.stringify({type:'replay',text:w.output.join('')}));
      if(w.exit!==null){socket.send(JSON.stringify({type:'exit',code:w.exit}));socket.close();return;}
      socket.on('error',()=>{socket.terminate();});
      socket.on('close',()=>{if(w.client===socket)w.client=null;});
      socket.on('message',(raw,isBinary)=>{
        if(isBinary||w.client!==socket||w.exit!==null)return;
        let msg;try{msg=JSON.parse(raw.toString());}catch{socket.close(1003);return;}
        if(msg?.type==='input'&&typeof msg.text==='string'&&msg.text.length<=24_000){
          try{
            w.child.write(msg.text);
            // xterm sends the Enter key by itself. Pasted text is not a submit.
            if(msg.text==='\r')w.attention?.didSubmit();
          }catch{socket.close(1011,'The CLI closed');}
        }
        else if(msg?.type==='resize'&&Number.isInteger(msg.cols)&&Number.isInteger(msg.rows)&&
          msg.cols>=20&&msg.cols<=350&&msg.rows>=8&&msg.rows<=100){try{w.child.resize(msg.cols,msg.rows);}catch{socket.close(1011,'The CLI closed');}}
        else socket.close(1003);
      });
    }
  };
}

export function wireNativeTerminal(server,core,browserOrigin=makeBrowserOrigin()){
  const wss=new WebSocketServer({noServer:true,maxPayload:96_000});
  server.on('upgrade',(req,socket,head)=>{
    const origin=browserOrigin(req);
    const match=/^\/api\/streams\/([a-f0-9-]{36})\/native-terminal$/.exec(req.url??'');
    if(!origin||req.headers.origin!==origin||!match||
      !core.hasNativeTerminal(match[1])){
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');return;
    }
    wss.handleUpgrade(req,socket,head,ws=>core.attachNativeTerminal(match[1],ws));
  });
}
