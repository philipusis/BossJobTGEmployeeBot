import { transaction } from './db.js';
import { requests, requestCard, UserError } from './domain.js';
import { listView, requestView } from './views.js';
import { claimNotification, finishNotification, failNotification } from './queues.js';
import { logger, safeCode } from './logger.js';
import { retryMs } from './telegram.js';

const permanent = code => Object.assign(new Error(code), { code, permanent: true });
const validId = value => /^[1-9]\d{0,18}$/.test(String(value)) && BigInt(value) <= 9223372036854775807n;
export async function notificationMessage(db,row) {
  const p=row.payload;
  if(p?.v!==1) throw permanent('INVALID_PAYLOAD');
  if(p.type==='request_assigned') {
    if(!validId(row.request_id) || !validId(row.executor_id) || !validId(row.recipient_chat_id)) throw permanent('INVALID_PAYLOAD');
    try {
      return await transaction(db, async tx => {
        // Re-read recipient access and assignment for every delivery attempt.
        // The public payload contains no client data or arbitrary message text.
        const request = await requestCard(tx,row.recipient_chat_id,row.request_id);
        if(String(request.executor_id)!==String(row.executor_id)) throw permanent('REQUEST_UNAVAILABLE');
        const card = requestView(request);
        return { ...card, text: `Вам назначен новый запрос.\n\n${card.text}` };
      });
    } catch(error) {
      if(error instanceof UserError) throw permanent('REQUEST_UNAVAILABLE');
      throw error;
    }
  }
  if(p.type!=='executor_reply') throw permanent('INVALID_PAYLOAD');
  // Delayed replies contain only references, never a stale client's contact.
  try {
    if(p.view==='request') return await transaction(db,async tx=>requestView(await requestCard(tx,row.recipient_chat_id,p.requestId)));
    if(p.view==='requests') return await transaction(db,async tx=>listView(await requests(tx,row.recipient_chat_id,p.page),p.page));
  } catch(e) { if(e instanceof UserError) return {text:e.message}; throw e; }
  if(typeof p.text!=='string' || p.text.length>4096) throw Object.assign(new Error('Некорректное уведомление'),{code:'INVALID_PAYLOAD',permanent:true});
  return {text:p.text,...(p.reply_markup?{reply_markup:p.reply_markup}:{})};
}
export async function sendNext({db,botId,api,settings}) {
  const {rows:[cooldown]}=await db.query(`SELECT ceil(extract(epoch FROM(max(next_attempt_at)-now()))*1000) AS wait
    FROM notifications WHERE bot_id=$1 AND status='pending' AND last_error='TELEGRAM_429' AND next_attempt_at>now()`,[botId]);
  if(Number(cooldown.wait)>0) return Number(cooldown.wait);
  const row=await claimNotification(db,botId,settings.leaseSeconds);
  if(!row) return settings.workerInterval;
  try {
    const view=await notificationMessage(db,row);
    const sent=await api.call('sendMessage',{chat_id:row.recipient_chat_id,...view});
    await finishNotification(db,row,sent.message_id);
    logger.debug('outbox_send',{attempt:row.attempts});
  } catch(e) {
    await failNotification(db,row,e);
    logger.warn('outbox_send',{code:safeCode(e),attempt:row.attempts});
    if(e.code===429) return retryMs(row.attempts,e);
  }
  return settings.notificationInterval;
}
