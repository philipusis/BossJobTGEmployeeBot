import { readFileSync } from 'node:fs';
import { logger } from './logger.js';

export class SchemaError extends Error {
  constructor() { super('Схема PostgreSQL неполная или занята посторонними объектами. Нужна пустая схема либо все восемь таблиц проекта. Данные не изменены.'); this.code = 'SCHEMA_INCOMPLETE'; }
}
const required = 'services admins executors executor_services requests invitations notifications telegram_updates'.split(' ');
async function inspect(db) {
  const { rows: [s] } = await db.query(`SELECT current_schema() AS name,
    ARRAY(SELECT relname::text FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relkind IN ('r','p')) AS tables,
    (EXISTS(SELECT FROM pg_class WHERE relnamespace=current_schema()::regnamespace)
     OR EXISTS(SELECT FROM pg_proc WHERE pronamespace=current_schema()::regnamespace)
     OR EXISTS(SELECT FROM pg_type WHERE typnamespace=current_schema()::regnamespace)) AS occupied,
    EXISTS(SELECT FROM pg_attribute WHERE attrelid=to_regclass(format('%I.admins',current_schema()))
      AND attname='notify_new_requests' AND atttypid='boolean'::regtype AND attnotnull AND NOT attisdropped) AS subscriptions_ready,
    EXISTS(SELECT FROM pg_attribute WHERE attrelid=to_regclass(format('%I.admins',current_schema()))
      AND attname='notify_executor_registrations' AND atttypid='boolean'::regtype AND attnotnull AND NOT attisdropped) AS executor_subscriptions_ready`);
  if (!s.name || s.name.startsWith('pg_') || s.name === 'information_schema') throw new SchemaError();
  s.ready = required.every(t => s.tables.includes(t));
  if (!s.ready && s.occupied) throw new SchemaError();
  return s;
}
export async function ensureSchema(db, {
  readSql = () => readFileSync(new URL('../sql/001_initial.sql', import.meta.url), 'utf8'),
  readMigration = () => readFileSync(new URL('../sql/003_admin_request_subscriptions.sql', import.meta.url), 'utf8'),
  readExecutorMigration = () => readFileSync(new URL('../sql/004_executor_registration_subscriptions.sql', import.meta.url), 'utf8')
} = {}) {
  const before = await inspect(db);
  if (before.ready && before.subscriptions_ready && before.executor_subscriptions_ready) return false;
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    // Contract with administrative bot: same two-int transaction lock.
    await client.query('SELECT pg_advisory_xact_lock(1247035970, hashtext($1))', [before.name]);
    const state = await inspect(client);
    if (state.name !== before.name) throw new SchemaError();
    const changed = !state.ready || !state.subscriptions_ready || !state.executor_subscriptions_ready;
    if (changed) {
      logger.info(state.ready ? 'schema_migrating' : 'schema_initializing');
      const scripts = state.ready
        ? [!state.subscriptions_ready && readMigration(), !state.executor_subscriptions_ready && readExecutorMigration()].filter(Boolean)
        : [readSql()];
      const sql = scripts.map(script => script.replace(/^BEGIN;\s*$/m, '').replace(/^COMMIT;\s*$/m, '')
        .replaceAll('public.', `"${state.name.replaceAll('"', '""')}".`)).join('\n');
      await client.query(sql);
    }
    await client.query('COMMIT');
    if (changed) logger.info(state.ready ? 'schema_migrated' : 'schema_initialized');
    return changed;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* Session is discarded. */ }
    throw e;
  } finally { client.release(true); }
}
