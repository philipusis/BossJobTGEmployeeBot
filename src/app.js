import { performance } from 'node:perf_hooks';
import { leadership } from './db.js';
import { ensureSchema } from './schema.js';
import { Handlers } from './handlers.js';
import { Poller } from './polling.js';
import { recover,claimUpdate,processUpdate,failUpdate } from './queues.js';
import { sendNext } from './notifications.js';
import { sleep,retryMs } from './telegram.js';
import { logger,safeCode } from './logger.js';

export async function run({db,api,settings,signal,onReady=()=>{}}) {
  const start=performance.now(), initialQueries=db.metrics.queries, stop=new AbortController();
  let leader,fatal;
  const halt=()=>{if(!stop.signal.aborted) {logger.info('stopping'); stop.abort();}};
  const crash=e=>{fatal ||= e; halt();};
  const dbFailure=()=>crash(Object.assign(new Error('Потеря соединения'),{code:'LEADERSHIP_LOST'}));
  db.pool.on('error',dbFailure);
  if(signal?.aborted) halt(); else signal?.addEventListener('abort',halt,{once:true});
  logger.info('starting');
  try {
    await ensureSchema(db);
    let me, meAttempt=0;
    while(!stop.signal.aborted) {
      try { me=await api.call('getMe',{},stop.signal); break; }
      catch(e) {
        if(e.permanent || e.code===409) throw e;
        const delay=retryMs(++meAttempt,e);
        logger.warn('retry',{code:safeCode(e),attempt:meAttempt,retry_ms:delay});
        await sleep(delay,stop.signal);
      }
    }
    if(stop.signal.aborted) return;
    const botId=String(me.id);
    if(botId===String(settings.adminBotId)) throw Object.assign(new Error('Токен должен принадлежать исполнительскому боту'),{code:'INVALID_PAYLOAD'});
    leader=await leadership(db,botId,dbFailure);
    let attempt=0;
    while(!stop.signal.aborted) {
      try {await api.call('deleteWebhook',{drop_pending_updates:false},stop.signal); break;}
      catch(e) {
        if(e.permanent || e.code===409) throw e;
        await sleep(retryMs(++attempt,e),stop.signal);
      }
    }
    if(stop.signal.aborted) { if(fatal) throw fatal; return; }
    const handlers=new Handlers({botId,settings});
    const poller=new Poller({db,botId,api,settings,leader});
    const worker=async()=>{
      while(!stop.signal.aborted) {
        let row;
        try {
          await leader.check(); await recover(db,botId);
          row=await claimUpdate(db,botId,settings.leaseSeconds);
          if(row) {
            if(row.payload.callback_query) {
              try {await api.call('answerCallbackQuery',{callback_query_id:row.payload.callback_query.id});}
              catch(e) {logger.warn('callback_failed',{code:safeCode(e)});}
            }
            await logger.profile('inbox_process',()=>processUpdate(db,row,(tx,r)=>handlers.handle(tx,r)));
          }
        } catch(e) {
          if(row) await failUpdate(db,row,e);
          logger.warn('retry',{code:safeCode(e),attempt:row?.attempts});
        }
        await sleep(settings.workerInterval,stop.signal);
      }
    };
    const sender=async()=>{
      while(!stop.signal.aborted) {
        let delay=settings.workerInterval;
        try {await leader.check(); delay=await sendNext({db,botId,api,settings});}
        catch(e) {logger.warn('retry',{code:safeCode(e)}); delay=1000;}
        await sleep(delay,stop.signal);
      }
    };
    const ready={botId,queries:db.metrics.queries-initialQueries,duration_ms:performance.now()-start};
    logger.info('ready',ready); onReady(ready);
    // Every task settles before leadership and the pool are closed.
    await Promise.all([()=>poller.run(stop.signal),worker,sender].map(fn=>fn().catch(crash)));
  } catch(e) {if(!stop.signal.aborted) fatal=e;}
  finally {
    halt(); signal?.removeEventListener('abort',halt);
    leader?.close(); await db.end(); logger.info('stopped');
  }
  if(fatal) throw fatal;
}
