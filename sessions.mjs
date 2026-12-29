// The workspace UI consumes this interface; transport and model selection belong to adapters.
// list(cwd) -> {id,title,cwd,updatedAt,status}[]
// send({id,cwd},text,signal,onText) -> {reply,permissionsDenied}; onText receives accumulated reply.
export function sessionRegistry(entries={}) {
  return {
    available(){return Object.entries(entries).map(([id,{label,adapter}])=>({id,label,enabled:adapter.enabled,simulated:Boolean(adapter.simulated),requiresRelease:Boolean(adapter.requiresRelease),native:Boolean(adapter.enabled&&adapter.nativeLaunch),fresh:Boolean(adapter.enabled&&adapter.nativeStart),nativePermissionBypass:Boolean(adapter.enabled&&adapter.nativePermissionBypass===true),description:adapter.description??null}));},
    get(id){
      if(typeof id!=='string'||!Object.hasOwn(entries,id))throw Error('This session provider is not supported.');
      const entry=entries[id];
      if(!entry.adapter.enabled)throw Error(entry.label+' resume is not enabled on this server.');
      return entry;
    }
  };
}
