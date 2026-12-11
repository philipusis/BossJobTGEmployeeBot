import { requestView } from '../src/views.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,writeFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config,loadLocalEnv } from '../src/config.js';
import { hashToken,sanitizeUpdate,validateField } from '../src/domain.js';
import { createLogger,safeCode } from '../src/logger.js';
import { Poller } from '../src/polling.js';
import { Telegram,TelegramError,retryMs } from '../src/telegram.js';

const env={DATABASE_URL:'postgresql://test:p%40ss@127.0.0.1:5432/jobstgbot',EXECUTOR_BOT_TOKEN:'123:fake',ADMIN_BOT_TELEGRAM_ID:'456',ADMIN_NOTIFICATION_TELEGRAM_ID:'789'};
test('config: required names, URL, TLS verification, exact polling, IDs, fallback',()=>{
  assert.throws(()=>config({}),/EXECUTOR_BOT_TOKEN/);
  const c=config(env); assert.equal(c.db.ssl.rejectUnauthorized,true); assert.equal(c.pollTimeout,30); assert.ok(c.httpTimeout>30000);
  assert.equal(config({...env,EXECUTOR_BOT_TOKEN:'',BOT_TOKEN:'123:fallback'}).token,'123:fallback');
  assert.equal(config({...env,DATABASE_SSL_MODE:'disable'}).db.ssl,false);
  for(const bad of [{DATABASE_URL:'https://test:secret@localhost/db'},{DATABASE_URL:'postgresql://test:secret@localhost/db?sslmode=no-verify'},
    {DATABASE_URL:'postgresql://localhost/db'},{DATABASE_SSL_MODE:'require'},{DATABASE_CA_FILE:'/nonexistent'},
    {POLL_TIMEOUT_SECONDS:'29'},{TELEGRAM_HTTP_TIMEOUT_MS:'30000'},{DB_POOL_MAX:'1'},{LOG_LEVEL:'verbose'},{ADMIN_BOT_TELEGRAM_ID:'-1'}]) assert.throws(()=>config({...env,...bad}));
  assert.equal(config({...env,BOT_TOKEN:'999:other'}).token,env.EXECUTOR_BOT_TOKEN);
  for(const suffix of ['?host=remote.example','?options=-c%20search_path=public']) assert.throws(()=>config({...env,DATABASE_URL:env.DATABASE_URL+suffix}));
  assert.doesNotThrow(()=>config({DATABASE_URL:env.DATABASE_URL},{databaseOnly:true}));
});
test('only own supplied .env; environment wins; missing .env works',()=>{
  const dir=mkdtempSync(join(tmpdir(),'executor-env-'));
  try {
    writeFileSync(join(dir,'.env'),'LOG_LEVEL=debug\nEXECUTOR_BOT_TOKEN=123:file\n');
    const e={LOG_LEVEL:'warn'}; loadLocalEnv(e,join(dir,'.env'));
    assert.equal(e.LOG_LEVEL,'warn'); assert.equal(e.EXECUTOR_BOT_TOKEN,'123:file');
    assert.deepEqual(loadLocalEnv({...env},join(dir,'absent')),env);
  } finally {rmSync(dir,{recursive:true});}
});
test('inbox contains digest only, strips nested tokens and forged hash',()=>{
  const secret='secret_invite_123';
  const u={update_id:1,invitationHash:'forged',message:{chat:{id:5,type:'private'},from:{id:5},text:`/start executor_${secret}`,reply_to_message:{text:secret}}};
  const safe=sanitizeUpdate(u); assert.equal(safe.invitationHash,hashToken(secret));
  assert.ok(!JSON.stringify(safe).includes(secret)); assert.ok(u.message.text.includes(secret));
  assert.equal(sanitizeUpdate({update_id:2,invitationHash:'forged'}).invitationHash,undefined);
  assert.equal(sanitizeUpdate({message:{chat:{id:5,type:'private'},from:{id:5,username:'executor_ivan'},text:'Привет'}}).message.from.username,'executor_ivan');
});
test('field validation and optional contacts',()=>{
  assert.equal(validateField('name',' Иван '),'Иван'); assert.equal(validateField('phone','-'),null);
  assert.equal(validateField('email','-'),null); assert.equal(validateField('phone','+7 (999) 123-45-67'),'+7 (999) 123-45-67');
  for(const [field,value] of [['name',''],['name','x'.repeat(201)],['phone','123'],['email','bad'],['name','a\nb']]) assert.throws(()=>validateField(field,value));
});
test('logging allowlist excludes secrets, contacts, messages and arbitrary error codes',async()=>{
  const lines=[],log=createLogger('debug',l=>lines.push(l));
  log.info('ready',{token:'secret',text:'private',connectionString:'secret',duration_ms:3});
  log.error('fatal',{code:'secret_token',error:{message:'password'}});
  await assert.rejects(log.profile('db_query',async()=>{throw new Error('secret-password');}));
  assert.ok(!lines.join('').includes('secret')); assert.ok(!lines.join('').includes('private')); assert.equal(safeCode({code:429}),'TELEGRAM_429');
  createLogger('silent',()=>assert.fail()).error('fatal');
  for(const level of ['debug','info','warn','error']) assert.doesNotThrow(()=>createLogger(level));
});
test('polling saves before offset, DB failure keeps offset, empty keeps offset, restart omits offset',async()=>{
  const calls=[],batches=[[{update_id:5},{update_id:8}],[],[{update_id:9}]]; let fail=false,saved=false;
  const args={db:{},botId:'12',settings:{},leader:{check:async()=>{}},api:{call:async(method,p)=>{calls.push(p);return batches.shift();}},persist:async()=>{if(fail) throw new Error('db'); saved=true;}};
  const p=new Poller(args); await p.step(); assert.ok(saved); assert.equal(p.offset,9); assert.ok(!Object.hasOwn(calls[0],'offset'));
  await p.step(); assert.equal(p.offset,9); fail=true; await assert.rejects(p.step()); assert.equal(p.offset,9);
  const q=new Poller({...args,api:{call:async(m,p)=>{assert.ok(!Object.hasOwn(p,'offset'));return [];}}}); await q.step();
});
test('SIGTERM after receiving batch still persists; Telegram 409 exits loop',async()=>{
  const stop=new AbortController(); let persisted=false;
  const p=new Poller({db:{},botId:'1',settings:{},leader:{check:async()=>{}},api:{call:async()=>{stop.abort();return [{update_id:3}];}},persist:async()=>{persisted=true;}});
  await p.run(stop.signal); assert.ok(persisted); assert.equal(p.offset,4);
  p.api.call=async()=>{throw new TelegramError(409);}; await assert.rejects(p.run(new AbortController().signal),e=>e.code===409);
});
test('Telegram transport, timeouts, safe error, retry_after',async()=>{
  const api=new Telegram('123:secret',40000,async(url,o)=>{assert.ok(o.signal);assert.equal(JSON.parse(o.body).timeout,30);return {json:async()=>({ok:false,error_code:429,parameters:{retry_after:90},description:'secret'})};});
  await assert.rejects(api.call('getUpdates',{timeout:30}),e=>{assert.equal(retryMs(1,e),90000);assert.ok(!e.message.includes('secret'));return true;});
});

test('request card displays every contact and optional comment within Telegram limit',()=>{
  const r={id:1,created_at:'2026-12-11T12:00:00Z',title:'Р'.repeat(200),client_name:'К'.repeat(200),
    client_username:'Client_test',client_phone:'+79991234567',client_email:'test@example.com',client_comment:'🛠'.repeat(1500)};
  const text=requestView(r).text;
  for(const field of ['client_username','client_phone','client_email','client_comment']) assert.ok(text.includes(r[field]));
  assert.ok(text.length<=4096);
  assert.ok(!requestView({...r,client_comment:undefined,client_phone:null,client_username:null}).text.includes('Комментарий'));
});
