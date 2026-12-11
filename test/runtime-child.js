import { once } from 'node:events';
import { localSettings } from './local-db.js';
import { createDatabase } from '../src/db.js';
import { run } from '../src/app.js';
import { setLogger,createLogger } from '../src/logger.js';
const settings={...localSettings(),adminBotId:'700002',recipient:'800001',workerInterval:20,leaseSeconds:120,notificationInterval:1100};
setLogger(createLogger('silent'));
const stop=new AbortController(); process.once('SIGTERM',()=>stop.abort());
let received=false;
const api={call:async(method)=>{
  if(method==='getMe') return {id:700001};
  if(method==='deleteWebhook') return true;
  if(method==='getUpdates' && !received) {
    received=true; const release=once(process,'message'); process.send('received'); await release;
    return [{update_id:987}];
  }
  return [];
}};
await run({db:createDatabase({...settings.db,options:process.env.TEST_SCHEMA_OPTIONS}),api,settings,signal:stop.signal});
process.disconnect();
