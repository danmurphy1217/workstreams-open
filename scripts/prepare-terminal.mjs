import { chmodSync, existsSync } from 'node:fs';
if(process.platform==='darwin'){
  // node-pty 1.1.0 ships its macOS prebuilt helper without the executable bit.
  const helper=new URL('../node_modules/node-pty/prebuilds/darwin-'+process.arch+'/spawn-helper',import.meta.url);
  if(existsSync(helper))chmodSync(helper,0o755);
}
