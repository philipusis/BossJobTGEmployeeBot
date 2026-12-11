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
     OR EXISTS(SELECT FROM pg_type WHERE typnamespace=current_schema()::regnamespace)) AS occupied`);
  if (!s.name || s.name.startsWith('pg_') || s.name === 'information_schema') throw new SchemaError();
  s.ready = required.every(t => s.tables.includes(t));
  if (!s.ready && s.occupied) throw new SchemaError();
  return s;
}
export async function ensureSchema(db, { readSql = () => readFileSync(new URL('../sql/001_initial.sql', import.meta.url), 'utf8') } = {}) {
  const before = await inspect(db);
  if (before.ready) return false;
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    // Contract with administrative bot: same two-int transaction lock.
    await client.query('SELECT pg_advisory_xact_lock(1247035970, hashtext($1))', [before.name]);
    const state = await inspect(client);
    if (state.name !== before.name) throw new SchemaError();
    if (!state.ready) {
      logger.info('schema_initializing');
      const sql = readSql().replace(/^BEGIN;\s*$/m, '').replace(/^COMMIT;\s*$/m, '')
        .replaceAll('public.', `"${state.name.replaceAll('"', '""')}".`);
      await client.query(sql);
    }
    await client.query('COMMIT');
    if (!state.ready) logger.info('schema_initialized');
    return !state.ready;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* Session is discarded. */ }
    throw e;
  } finally { client.release(true); }
}
