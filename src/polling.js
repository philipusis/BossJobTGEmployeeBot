import { persistBatch } from './queues.js';
import { retryMs, sleep } from './telegram.js';
import { logger, safeCode } from './logger.js';

export class Poller {
  constructor({ db, botId, api, settings, leader, persist = persistBatch }) {
    Object.assign(this,{ db,botId,api,settings,leader,persist }); this.offset = undefined;
  }
  async step(signal) {
    await this.leader.check();
    const batch = await this.api.call('getUpdates', { timeout:30, allowed_updates:['message','callback_query'],
      ...(this.offset === undefined ? {} : { offset:this.offset }) }, signal);
    if (!batch.length) return;
    // A received batch is saved even if SIGTERM arrives now.
    await this.persist(this.db,this.botId,batch);
    this.offset = Math.max(...batch.map(u=>u.update_id))+1;
  }
  async run(signal) {
    let attempts=0;
    while (!signal.aborted) {
      try { await this.step(signal); attempts=0; }
      catch (e) {
        if (signal.aborted) return;
        if (e.code===409 || e.permanent || e.code==='LEADERSHIP_LOST') throw e;
        const delay=retryMs(++attempts,e);
        logger.warn('poll_retry',{ code:safeCode(e), attempt:attempts,retry_ms:delay });
        await sleep(delay,signal);
      }
    }
  }
}
