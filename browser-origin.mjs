// Local browser requests remain the default. A single exact Tailscale HTTPS
// origin can be opted in, with Serve's authenticated user header. The server
// must stay loopback-only; a local process is already a trusted owner.
export function makeBrowserOrigin({tailscaleOrigin='',tailscaleLogin=''}={}){
  let remote=null;
  if(tailscaleOrigin||tailscaleLogin){
    try{remote=new URL(tailscaleOrigin);}catch{throw Error('Set an exact Tailscale HTTPS origin and login.');}
    const hostname=/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2,}ts\.net$/;
    if((tailscaleOrigin!==remote.origin&&tailscaleOrigin!==remote.origin+'/')||
      remote.protocol!=='https:'||remote.port||!hostname.test(remote.hostname)||
      typeof tailscaleLogin!=='string'||!tailscaleLogin||/[\s,]/.test(tailscaleLogin))
      throw Error('Set an exact Tailscale HTTPS origin and login.');
  }
  return req=>{
    const {headers,socket}=req;
    const host=headers.host,local='127.0.0.1:'+socket.localPort;
    // Serve clears the incoming identity and Funnel headers and supplies its
    // own. Do not trust forwarded IPs or dynamically derive an allowed origin.
    if(socket.remoteAddress!=='127.0.0.1'||headers['tailscale-funnel-request']!==undefined)return null;
    if(host===local){
      // Never treat a proxied request as a local browser request.
      if(headers['tailscale-user-login']!==undefined||
        headers['x-forwarded-host']!==undefined||headers['x-forwarded-proto']!==undefined)return null;
      return 'http://'+local;
    }
    if(remote&&host===remote.host&&headers['tailscale-user-login']===tailscaleLogin&&
      headers['x-forwarded-host']===remote.host&&headers['x-forwarded-proto']==='https')
      return remote.origin;
    return null;
  };
}
