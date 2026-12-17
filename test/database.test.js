import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { localDatabase } from './local-db.js';
import { createDatabase,transaction,leadership } from '../src/db.js';
import { checkSchema } from '../src/schema.js';
import { hashToken,register,executor,card,saveCard,requests,requestCard } from '../src/domain.js';
import { persistBatch,claimUpdate,processUpdate,failUpdate,recover,enqueueReply,claimNotification } from '../src/queues.js';
import { Handlers } from '../src/handlers.js';
import { notificationMessage,sendNext } from '../src/notifications.js';
import { TelegramError } from '../src/telegram.js';
import { run } from '../src/app.js';
import { createLogger,setLogger } from '../src/logger.js';

setLogger(createLogger('silent'));
const adminRecipient='800001';
const settings={adminBotId:'700002',workerInterval:10,leaseSeconds:120,notificationInterval:1100};
const botId='700001';
async function fixture(t,options) {const f=await localDatabase(options); t.after(()=>f.close()); return f;}
async function admin(db) {await db.query("INSERT INTO admins(telegram_user_id,name,notify_executor_registrations) VALUES($1,'Администратор',true) ON CONFLICT DO NOTHING",[adminRecipient]);}
async function invite(db,token=randomUUID(),kind='executor') {
  await db.query('INSERT INTO invitations(kind,token_hash) VALUES($1,$2)',[kind,hashToken(token)]); return token;
}
const profile={name:'Иван',phone:null,email:null};
async function addExecutor(db,id=101,active=false) {
  return (await db.query('INSERT INTO executors(telegram_user_id,name,active) VALUES($1,$2,$3) RETURNING *',[id,'Исполнитель '+id,active])).rows[0];
}
async function addRequest(db,e,service=null) {
  const s=service || (await db.query("INSERT INTO services(title) VALUES('Услуга') RETURNING id")).rows[0].id;
  return (await db.query(`INSERT INTO requests(submission_key,service_id,client_telegram_user_id,client_name,client_phone,executor_id)
    VALUES($1,$2,999,'Клиент','+79991234567',$3) RETURNING *`,[randomUUID(),s,e.id])).rows[0];
}
test('registration: only confirmation consumes invitation; notification contract v1; idempotent and disabled account stays disabled',async t=>{
  const {db}=await fixture(t); await admin(db); const token=await invite(db);
  const e=await transaction(db,tx=>register(tx,hashToken(token),{id:101,username:'ivan'},profile,settings));
  assert.equal(e.active,false); assert.equal(e.telegram_username,'ivan');
  const n=(await db.query('SELECT * FROM notifications')).rows[0];
  assert.equal(n.bot_id,settings.adminBotId); assert.equal(n.recipient_chat_id,adminRecipient);
  assert.equal(n.event_key,`${settings.adminBotId}:${adminRecipient}:executor-registered:${e.id}`);
  assert.deepEqual(n.payload,{v:1,type:'executor_registered'}); assert.equal(n.executor_id,e.id); assert.equal(n.request_id,null); assert.equal(n.status,'pending');
  const i=(await db.query('SELECT * FROM invitations')).rows[0]; assert.equal(i.used_by_telegram_user_id,'101'); assert.ok(i.used_at);
  const same=await transaction(db,tx=>register(tx,hashToken(token),{id:101},{name:'Changed'},settings));
  assert.equal(same.name,profile.name); assert.equal(same.active,false);
  await assert.rejects(transaction(db,tx=>register(tx,hashToken(token),{id:102},profile,settings)),/использовано/);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM notifications')).rows[0].n,1);
  const next=await invite(db); await transaction(db,tx=>register(tx,hashToken(next),{id:101},profile,settings));
  assert.equal((await db.query('SELECT used_at FROM invitations WHERE token_hash=$1',[hashToken(next)])).rows[0].used_at,null);
});
test('targeted start claims the prepared profile only once across multiple invitations', async t => {
  const { db } = await fixture(t);
  await admin(db);
  const { rows: [prepared] } = await db.query("INSERT INTO executors(name,phone,active) VALUES('Анна','1234567',true) RETURNING *");
  const handler = new Handlers({ botId, settings });
  const start = async (id, seq) => {
    const raw = await invite(db);
    await db.query('UPDATE invitations SET executor_id=$1 WHERE token_hash=$2', [prepared.id, hashToken(raw)]);
    const message = { chat: { id, type: 'private' }, from: { id }, text: `/start executor_${raw}` };
    await persistBatch(db, botId, [{ update_id: seq, message }]);
    const row = await claimUpdate(db, botId, 120);
    await processUpdate(db, row, (tx, r) => handler.handle(tx, r));
  };
  await start(101, 1);
  await start(102, 2);
  const linked = await executor(db, 101);
  assert.equal(linked.id, prepared.id);
  assert.equal(linked.name, prepared.name);
  assert.equal(linked.phone, prepared.phone);
  assert.equal(linked.active, true);
  assert.equal(await executor(db, 102), undefined);
  assert.equal(handler.drafts.size, 0);
  assert.equal((await db.query('SELECT id FROM invitations WHERE used_at IS NOT NULL')).rowCount, 1);
  assert.equal((await db.query('SELECT id FROM notifications WHERE executor_id=$1', [prepared.id])).rowCount, 1);
});
test('concurrent use: one invitation/two users; two invitations/one user; kind check',async t=>{
  const {db}=await fixture(t); await admin(db); const token=await invite(db);
  const results=await Promise.allSettled([111,112].map(id=>transaction(db,tx=>register(tx,hashToken(token),{id},profile,settings))));
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  const a=await invite(db),b=await invite(db);
  const same=await Promise.all([a,b].map(token=>transaction(db,tx=>register(tx,hashToken(token),{id:113},profile,settings))));
  assert.equal(same[0].id,same[1].id);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM invitations WHERE used_by_telegram_user_id=113')).rows[0].n,1);
  const wrong=await invite(db,randomUUID(),'admin'); await assert.rejects(transaction(db,tx=>register(tx,hashToken(wrong),{id:114},profile,settings)));
});
test('registration rollback if outbox INSERT fails',async t=>{
  const {db}=await fixture(t); const token=await invite(db);
  await admin(db);
  await db.query(`CREATE FUNCTION reject_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture failure'; END $$;
    CREATE TRIGGER reject_event BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION reject_event()`);
  await assert.rejects(transaction(db,tx=>register(tx,hashToken(token),{id:101},profile,settings)));
  assert.equal((await db.query('SELECT count(*)::int AS n FROM executors')).rows[0].n,0);
  assert.equal((await db.query('SELECT used_at FROM invitations')).rows[0].used_at,null);
});
test('dialog registration, preview, confirm, cancellation, stale buttons, restart, own contact; no raw token in any row',async t=>{
  const {db}=await fixture(t); await admin(db); const raw=await invite(db);
  let handler=new Handlers({botId,settings}), seq=0;
  const send=async(text,data,contact,chatType='private')=>{
    const m={chat:{id:101,type:chatType},from:{id:101,username:'ivan'},text,...(contact?{contact}:{})};
    const u={update_id:++seq,...(data?{callback_query:{id:'cb'+seq,from:{id:101},message:m,data}}:{message:m})};
    await persistBatch(db,botId,[u]); const row=await claimUpdate(db,botId,120);
    await processUpdate(db,row,(tx,r)=>handler.handle(tx,r));
    return (await db.query('SELECT payload FROM notifications WHERE bot_id=$1 ORDER BY id DESC LIMIT 1',[botId])).rows[0]?.payload;
  };
  await send(`/start executor_${raw}`,null,null,'group'); assert.equal(handler.drafts.size,0);
  const prompt = await send(`/start executor_${raw}`);
  assert.equal(prompt.reply_markup.inline_keyboard[0][0].text,'❌ Отмена');
  assert.equal((await db.query('SELECT used_at FROM invitations')).rows[0].used_at,null);
  await send('Иван'); const foreign=await send(undefined,null,{user_id:999,phone_number:'+79991234567'}); assert.match(foreign.text,/собственный/);
  await send(undefined,null,{user_id:101,phone_number:'+79991234567'}); const preview=await send('-'); assert.match(preview.text,/Проверьте/);
  assert.deepEqual(preview.reply_markup.inline_keyboard.at(-1).map(b=>b.text),['💾 Сохранить','❌ Отмена']);
  let d=[...handler.drafts.values()][0]; await send(null,`cancel:${d.nonce}`);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM executors')).rows[0].n,0);
  await send(`/start executor_${raw}`); await send('Иван'); await send('-'); await send('ivan@example.invalid'); d=[...handler.drafts.values()][0];
  const registered=await send(null,`save:${d.nonce}`);
  assert.equal(registered.text,'Вы зарегистрированы. Заявки на работы начнут поступать в ближайшее время');
  assert.equal((await executor(db,101)).active,false);
  const stale=await send(null,`save:${d.nonce}`); assert.match(stale.text,/устарели/);
  await send(null,'edit'); d=[...handler.drafts.values()][0]; handler=new Handlers({botId,settings});
  const restart=await send(null,`save:${d.nonce}`); assert.match(restart.text,/перезапуска/);
  for(const table of ['telegram_updates','notifications','invitations','executors']) {
    const rows=(await db.query(`SELECT row_to_json(t) AS row FROM ${table} t`)).rows;
    assert.ok(!JSON.stringify(rows).includes(raw));
  }
});
test('profile save only allowed fields; admin concurrent snapshot conflict, services/active preserved',async t=>{
  const {db}=await fixture(t); const e=await addExecutor(db);
  const c=await card(db,101); await transaction(db,tx=>saveCard(tx,101,{...c,name:'Новое имя',active:true}));
  assert.equal((await executor(db,101)).active,false);
  const stale=await card(db,101);
  const other=await db.connect(); await other.query('BEGIN'); await other.query("UPDATE executors SET name='Администратор изменил' WHERE id=$1",[e.id]);
  const pending=transaction(db,tx=>saveCard(tx,101,{...stale,phone:'+79991234567'}));
  const rejected=assert.rejects(pending,/изменена администратором/); await other.query('COMMIT'); other.release(); await rejected;
  assert.equal((await executor(db,101)).phone,null);
  await assert.rejects(card(db,999));
});
test('inactive/disabled access, own requests pagination, foreign cards and reassignment; outbox rechecks rights',async t=>{
  const {db}=await fixture(t); const e=await addExecutor(db,101,true), other=await addExecutor(db,102,true);
  const s=(await db.query("INSERT INTO services(title) VALUES('Работа') RETURNING id")).rows[0].id;
  for(let i=0;i<10;i++) await addRequest(db,e,s);
  const foreign=await addRequest(db,other,s);
  assert.equal((await transaction(db,tx=>requests(tx,101,0))).length,9); assert.equal((await transaction(db,tx=>requests(tx,101,1))).length,2);
  await assert.rejects(transaction(db,tx=>requestCard(tx,101,foreign.id)),/не назначена/);
  const own=(await requests(db,101,0))[0]; assert.equal((await transaction(db,tx=>requestCard(tx,101,own.id))).client_phone,'+79991234567');
  await transaction(db,tx=>enqueueReply(tx,botId,101,123,{view:'request',requestId:own.id}));
  const row=(await db.query('SELECT * FROM notifications')).rows[0]; assert.ok(!JSON.stringify(row.payload).includes('7999'));
  await db.query('UPDATE requests SET executor_id=$2 WHERE id=$1',[own.id,other.id]);
  assert.match((await notificationMessage(db,row)).text,/не назначена/);
  await db.query('UPDATE executors SET active=false WHERE id=$1',[e.id]);
  await assert.rejects(transaction(db,tx=>requests(tx,101,0)),/недоступны/);
  assert.match((await notificationMessage(db,row)).text,/недоступны/);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM requests WHERE executor_id=$1',[e.id])).rows[0].n,9);
  assert.ok(await card(db,101));
  const h=new Handlers({botId,settings});
  await transaction(db,tx=>h.handle(tx,{update_id:124,payload:{callback_query:{data:'request:'+own.id,from:{id:101},message:{chat:{id:101,type:'private'}}}}}));
  assert.match((await db.query('SELECT payload FROM notifications ORDER BY id DESC LIMIT 1')).rows[0].payload.text,/недоступны/);
});
test('batch transaction, dedup keeps processed state; ordering blocks later dialog actions, recovery excludes other bot',async t=>{
  const {db}=await fixture(t);
  await persistBatch(db,botId,[{update_id:1},{update_id:2}]);
  const first=await claimUpdate(db,botId,120); assert.equal(first.update_id,'1');
  await failUpdate(db,first,new Error('secret'));
  assert.equal(await claimUpdate(db,botId,120),null);
  await db.query("UPDATE telegram_updates SET next_attempt_at=now()-interval '1 second' WHERE bot_id=$1",[botId]);
  const retry=await claimUpdate(db,botId,120); assert.equal(retry.attempts,2);
  await processUpdate(db,retry,async()=>{}); await persistBatch(db,botId,[{update_id:1,payload:'new'}]);
  const kept=(await db.query('SELECT * FROM telegram_updates WHERE bot_id=$1 AND update_id=1',[botId])).rows[0];
  assert.equal(kept.status,'processed'); assert.equal(kept.attempts,2);
  await persistBatch(db,settings.adminBotId,[{update_id:3}]);
  await db.query("UPDATE telegram_updates SET status='processing',locked_until=now()-interval '1 second' WHERE update_id IN (2,3)");
  await recover(db,botId);
  assert.equal((await db.query('SELECT status FROM telegram_updates WHERE bot_id=$1',[settings.adminBotId])).rows[0].status,'processing');
  assert.equal((await claimUpdate(db,botId,120)).update_id,'2');
  await assert.rejects(persistBatch(db,botId,[{update_id:10},{update_id:-1}]));
  assert.equal((await db.query('SELECT count(*)::int AS n FROM telegram_updates WHERE update_id=10')).rows[0].n,0);
});
test('inbox failure rolls back business and outbox, draft changes after commit only',async t=>{
  const {db}=await fixture(t); await admin(db); const token=await invite(db);
  await persistBatch(db,botId,[{update_id:1}]); const row=await claimUpdate(db,botId,120);
  await assert.rejects(processUpdate(db,row,async tx=>{await register(tx,hashToken(token),{id:101},profile,settings); throw new Error('injected');}));
  assert.equal(await executor(db,101),undefined); assert.equal((await db.query('SELECT used_at FROM invitations')).rows[0].used_at,null);
  await processUpdate(db,row,tx=>register(tx,hashToken(token),{id:101},profile,settings).then(()=>undefined));
  assert.ok(await executor(db,101));
});
test('outbox own bot only, expired lease, temporary/permanent errors, retry_after and sent state',async t=>{
  const {db}=await fixture(t);
  await transaction(db,async tx=>{await enqueueReply(tx,botId,101,1,{text:'Ответ'}); await enqueueReply(tx,settings.adminBotId,102,2,{text:'Другой бот'});});
  await db.query("UPDATE notifications SET status='sending',locked_until=now()-interval '1 second'");
  await recover(db,botId);
  assert.equal((await db.query('SELECT status FROM notifications WHERE bot_id=$1',[settings.adminBotId])).rows[0].status,'sending');
  let calls=0;
  const api={call:async()=>{calls++; throw new TelegramError(429,3);}};
  assert.equal(await sendNext({db,botId,api,settings}),3000);
  assert.ok(await sendNext({db,botId,api,settings})>0); assert.equal(calls,1);
  await db.query('UPDATE notifications SET next_attempt_at=now() WHERE bot_id=$1',[botId]);
  api.call=async()=>({message_id:123}); await sendNext({db,botId,api,settings});
  assert.equal((await db.query('SELECT status FROM notifications WHERE bot_id=$1',[botId])).rows[0].status,'sent');
  await transaction(db,tx=>enqueueReply(tx,botId,101,3,{text:'Ответ'})); api.call=async()=>{throw new TelegramError(403);};
  await sendNext({db,botId,api,settings});
  assert.equal((await db.query('SELECT status FROM notifications WHERE bot_id=$1 ORDER BY id DESC LIMIT 1',[botId])).rows[0].status,'failed');
  assert.equal(await claimNotification(db,botId,120),null);
});
test('ready schema is checked with a single read and leadership excludes a second receiver',async t=>{
  const {db,settings:local,options}=await fixture(t);
  await addExecutor(db); const before=db.metrics.queries;
  await checkSchema(db); assert.equal(db.metrics.queries-before,1);
  assert.equal((await executor(db,101)).name,'Исполнитель 101');
  const a=await leadership(db,botId,()=>{}); const second=createDatabase({...local.db,options});
  try {await assert.rejects(leadership(second,botId,()=>{}),e=>e.code==='ALREADY_RUNNING');} finally {a.close(); await second.end();}
});
test('refuses partial tables and foreign functions/types without changing them',async t=>{
  for(const ddl of ['CREATE TABLE services(id int)', 'CREATE FUNCTION marker() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$',"CREATE TYPE marker AS ENUM('a')"]) {
    const {db}=await fixture(t,{empty:true}); await db.query(ddl);
    await assert.rejects(checkSchema(db),e=>e.code==='SCHEMA_INCOMPLETE');
  }
});
test('ready schema starts normally and empty schema is rejected before Telegram',async()=>{
  for(const empty of [false,true]) {
    const f=await localDatabase({empty}); const stop=new AbortController(); let ready;
    const methods=[];
    const api={call:async(method,params)=>{methods.push(method);if(method==='getMe')return {id:Number(botId)};if(method==='deleteWebhook'){assert.equal(params.drop_pending_updates,false);return true;}return [];} };
    try {
      const start=run({db:f.db,settings,api,signal:stop.signal,onReady:r=>{ready=r;stop.abort();}});
      if (empty) {
        await assert.rejects(start, { code: 'SCHEMA_INCOMPLETE' });
        assert.deepEqual(methods, []);
        const inspect=createDatabase({...f.settings.db,options:f.options});
        try { assert.equal((await inspect.query('SELECT count(*)::int AS n FROM pg_class WHERE relnamespace=current_schema()::regnamespace')).rows[0].n,0); }
        finally { await inspect.end(); }
        continue;
      }
      await start;
      assert.equal(ready.queries,2); assert.deepEqual(methods,['getMe','deleteWebhook']);
      console.log(`ready ${empty?'empty':'existing'}: ${ready.queries} SQL calls, ${ready.duration_ms.toFixed(1)} ms`);
    } finally {await f.close({ended:true});}
  }
});
test('real child SIGTERM finishes in-flight persistence and releases session lock (mock Telegram)',async()=>{
  const f=await localDatabase();
  const child=spawn(process.execPath,[new URL('./runtime-child.js',import.meta.url).pathname],{
    env:{...process.env,TEST_SCHEMA_OPTIONS:f.options},stdio:['ignore','pipe','pipe','ipc']});
  let diagnostics=''; child.stderr.on('data',b=>{diagnostics+=b;});
  try {
    const [message]=await once(child,'message'); assert.equal(message,'received');
    child.kill('SIGTERM'); child.send('persist');
    const [code]=await once(child,'exit'); assert.equal(code,0,diagnostics);
    assert.equal((await f.db.query('SELECT count(*)::int AS n FROM telegram_updates WHERE bot_id=$1 AND update_id=987',[botId])).rows[0].n,1);
    const leader=await leadership(f.db,botId,()=>{}); leader.close();
  } finally {if(child.exitCode===null) child.kill('SIGKILL'); await f.close();}
});

async function assignedEvent(db,e,r,sender=botId) {
  return (await db.query(`INSERT INTO notifications(bot_id,recipient_chat_id,event_key,request_id,executor_id,payload)
    VALUES($1,$2,$3,$4,$5,'{"v":1,"type":"request_assigned"}') ON CONFLICT(event_key) DO NOTHING RETURNING *`,
  [sender,e.telegram_user_id,`${sender}:${e.telegram_user_id}:request-assigned:${r.id}:${e.id}`,r.id,e.id])).rows[0];
}
test('request_assigned v1 delivers all current request details using executor sender; admin outbox untouched',async t=>{
  const {db}=await fixture(t), e=await addExecutor(db,101,true), r=await addRequest(db,e);
  await db.query('UPDATE requests SET client_username=$2,client_email=$3,client_comment=$4 WHERE id=$1',
    [r.id,'Client_test','all@example.com','Позвоните вечером']);
  await db.query('UPDATE services SET active=false WHERE id=$1',[r.service_id]);
  const row=await assignedEvent(db,e,r); await assignedEvent(db,e,r);
  const foreign=await assignedEvent(db,e,r,settings.adminBotId);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM notifications')).rows[0].n,2);
  let calls=0;
  await sendNext({db,botId,settings,api:{async call(method,params){
    calls++; assert.equal(method,'sendMessage'); assert.equal(params.chat_id,'101');
    assert.match(params.text,/^Вам назначен новый запрос\./);
    for(const text of ['Client_test','+79991234567','all@example.com','Позвоните вечером']) assert.ok(params.text.includes(text));
    assert.ok(params.text.length<=4096); return {message_id:123};
  }}});
  assert.equal(calls,1);
  const sent=(await db.query('SELECT * FROM notifications WHERE id=$1',[row.id])).rows[0];
  assert.equal(sent.status,'sent'); assert.equal(sent.telegram_message_id,'123');
  assert.equal((await db.query('SELECT * FROM notifications WHERE id=$1',[foreign.id])).rows[0].attempts,0);
  await sendNext({db,botId,settings,api:{call(){assert.fail('Sent event must not be sent again');}}});
});
test('assignment sender rejects inactive/wrong recipient, changed assignment and malformed contract without leaking client data',async t=>{
  const {db}=await fixture(t), e=await addExecutor(db,101,true), other=await addExecutor(db,102,true), r=await addRequest(db,e);
  const row=await assignedEvent(db,e,r);
  for(const patch of [{request_id:null},{executor_id:null},{recipient_chat_id:-1},{payload:{v:2,type:'request_assigned'}},
    {payload:{v:1,type:'unknown'}},{request_id:'invalid'}]) {
    await assert.rejects(notificationMessage(db,{...row,...patch}),error=>error.permanent && error.code==='INVALID_PAYLOAD');
  }
  for(const patch of [{executor_id:other.id},{recipient_chat_id:'102'},{request_id:'9223372036854775807'}]) {
    await assert.rejects(notificationMessage(db,{...row,...patch}),error=>error.permanent && error.code==='REQUEST_UNAVAILABLE' && !error.message.includes('7999'));
  }
  await db.query('UPDATE executors SET active=false WHERE id=$1',[e.id]);
  await sendNext({db,botId,settings,api:{call(){assert.fail('Inactive executor must not receive client data');}}});
  let saved=(await db.query('SELECT * FROM notifications WHERE id=$1',[row.id])).rows[0];
  assert.equal(saved.status,'failed'); assert.equal(saved.last_error,'REQUEST_UNAVAILABLE');
  await db.query('UPDATE executors SET active=true WHERE id=$1',[e.id]);
  for(const assigned of [null,other.id]) {
    await db.query('UPDATE requests SET executor_id=$2 WHERE id=$1',[r.id,assigned]);
    await assert.rejects(notificationMessage(db,row),error=>error.permanent && error.code==='REQUEST_UNAVAILABLE');
  }
});
test('assignment retry_after and lease recovery survive restart, recheck access on retry; 403 is final',async t=>{
  const {db}=await fixture(t), e=await addExecutor(db,101,true), r=await addRequest(db,e), row=await assignedEvent(db,e,r);
  const old=await claimNotification(db,botId,120);
  await db.query("UPDATE notifications SET locked_until=now()-interval '1 second' WHERE id=$1",[row.id]);
  await recover(db,botId);
  let calls=0;
  const api={async call(){calls++; throw new TelegramError(429,60);}};
  assert.equal(await sendNext({db,botId,settings,api}),60000);
  assert.ok(await sendNext({db,botId,settings,api})>0); assert.equal(calls,1);
  await db.query('UPDATE notifications SET next_attempt_at=now() WHERE id=$1',[row.id]);
  await db.query('UPDATE executors SET active=false WHERE id=$1',[e.id]);
  await sendNext({db,botId,settings,api}); assert.equal(calls,1);
  const failed=(await db.query('SELECT * FROM notifications WHERE id=$1',[row.id])).rows[0];
  assert.equal(failed.status,'failed'); assert.equal(failed.last_error,'REQUEST_UNAVAILABLE');
  await db.query('UPDATE executors SET active=true WHERE id=$1',[e.id]);
  const next=await addRequest(db,e); const nextRow=await assignedEvent(db,e,next);
  await sendNext({db,botId,settings,api:{call:async()=>{throw new TelegramError(403);}}});
  assert.equal((await db.query('SELECT status FROM notifications WHERE id=$1',[nextRow.id])).rows[0].status,'failed');
});

test('registration notifies only active registration subscribers; request subscription is independent; retry never adds events',async t=>{
  const {db}=await fixture(t); await admin(db);
  await db.query(`INSERT INTO admins(telegram_user_id,name,active,notify_new_requests,notify_executor_registrations) VALUES
    (800002,'Second',true,true,true),(800003,'Inactive',false,true,true),(800005,'Requests only',true,true,false)`);
  const token=await invite(db);
  const created=await transaction(db,tx=>register(tx,hashToken(token),{id:901},profile,settings));
  const events=(await db.query('SELECT * FROM notifications ORDER BY recipient_chat_id')).rows;
  assert.deepEqual(events.map(n=>n.recipient_chat_id),[adminRecipient,'800002']);
  for(const n of events) {
    assert.equal(n.event_key,`${settings.adminBotId}:${n.recipient_chat_id}:executor-registered:${created.id}`);
    assert.deepEqual(n.payload,{v:1,type:'executor_registered'});
  }
  await db.query("INSERT INTO admins(telegram_user_id,name) VALUES(800004,'New admin')");
  await transaction(db,tx=>register(tx,hashToken(token),{id:901},profile,settings));
  assert.equal((await db.query('SELECT count(*)::int AS n FROM notifications')).rows[0].n,2);
});
test('failure for one registration recipient rolls back executor, invitation consumption and all events',async t=>{
  const {db}=await fixture(t); await admin(db);
  await db.query("INSERT INTO admins(telegram_user_id,name,notify_executor_registrations) VALUES(800002,'Second',true)");
  await db.query('ALTER TABLE notifications ADD CONSTRAINT test_recipient_failure CHECK(recipient_chat_id<>800002)');
  const token=await invite(db);
  await assert.rejects(transaction(db,tx=>register(tx,hashToken(token),{id:902},profile,settings)));
  assert.equal((await db.query('SELECT count(*)::int AS n FROM executors')).rows[0].n,0);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM notifications')).rows[0].n,0);
  assert.equal((await db.query('SELECT used_at FROM invitations')).rows[0].used_at,null);
  await db.query('ALTER TABLE notifications DROP CONSTRAINT test_recipient_failure');
  await transaction(db,tx=>register(tx,hashToken(token),{id:902},profile,settings));
  assert.equal((await db.query('SELECT count(*)::int AS n FROM notifications')).rows[0].n,2);
});

test('zero registration subscribers still saves executor and consumes invitation without admin events',async t=>{
  const {db}=await fixture(t);
  await db.query(`INSERT INTO admins(telegram_user_id,name,active,notify_new_requests,notify_executor_registrations) VALUES
    (800010,'Requests only',true,true,false),(800011,'Inactive subscriber',false,false,true)`);
  const token=await invite(db);
  const created=await transaction(db,tx=>register(tx,hashToken(token),{id:903},profile,settings));
  assert.equal(created.active,false);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM notifications')).rows[0].n,0);
  assert.ok((await db.query('SELECT used_at FROM invitations')).rows[0].used_at);
});
test('executor rejects legacy subscriptions without migrating the table',async t=>{
  const {db,schema}=await fixture(t);
  await db.query('ALTER TABLE admins DROP COLUMN notify_executor_registrations');
  await assert.rejects(checkSchema(db), { code: 'SCHEMA_INCOMPLETE' });
  assert.equal((await db.query("SELECT FROM information_schema.columns WHERE table_schema=$1 AND table_name='admins' AND column_name='notify_executor_registrations'",[schema])).rowCount,0);
});
