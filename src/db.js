import pg from 'pg';
import { performance } from 'node:perf_hooks';
import { logger } from './logger.js';

// Small promise-only facade: all runtime SQL passes through this counter.
export function createDatabase(settings) {
  const pool = new pg.Pool(settings);
  const metrics = { queries: 0 };
  const wrap = client => ({
    query: (...args) => { metrics.queries++; return logger.profile('db_query', () => client.query(...args)); },
    release: destroy => client.release(destroy), on: (...args) => client.on(...args)
  });
  return { metrics, pool,
    query: (...args) => { metrics.queries++; return logger.profile('db_query', () => pool.query(...args)); },
    connect: async () => {
      const start = performance.now();
      try { return wrap(await pool.connect()); }
      finally { logger.debug('db_connect', { duration_ms: performance.now() - start }); }
    },
    end: () => pool.end()
  };
}
export async function transaction(db, work) {
  return logger.profile('db_transaction', async () => {
    const client = await db.connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch { discard = true; }
      throw e;
    } finally { client.release(discard); }
  });
}
export async function leadership(db, botId, onLost) {
  const client = await db.connect();
  let lost = false;
  const fail = () => { if (!lost) { lost = true; onLost(); } };
  client.on('error', fail);
  try {
    const { rows } = await client.query('SELECT pg_try_advisory_lock($1::bigint) AS locked', [botId]);
    if (!rows[0].locked) throw Object.assign(new Error('Уже работает другой экземпляр бота'), { code: 'ALREADY_RUNNING' });
  } catch (e) { client.release(true); throw e; }
  return {
    async check() {
      if (lost) throw Object.assign(new Error('Соединение владельца потеряно'), { code: 'LEADERSHIP_LOST' });
      try { await client.query('SELECT 1'); } catch (e) { fail(); throw e; }
    },
    close() { lost = true; client.release(true); }
  };
}
