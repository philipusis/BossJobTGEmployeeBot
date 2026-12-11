import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

export class ConfigError extends Error {}
export function loadLocalEnv(env = process.env, file = new URL('../.env', import.meta.url)) {
  try {
    const local = parseEnv(readFileSync(file, 'utf8'));
    for (const key of Object.keys(local)) if (env[key] === undefined) env[key] = local[key];
  } catch (e) { if (e.code !== 'ENOENT') throw new ConfigError('Не удалось прочитать .env бота'); }
  return env;
}
export function config(env = process.env, { databaseOnly = false } = {}) {
  const token = env.EXECUTOR_BOT_TOKEN || env.BOT_TOKEN;
  const required = { DATABASE_URL: env.DATABASE_URL, ...(!databaseOnly ? {
    EXECUTOR_BOT_TOKEN: token, ADMIN_BOT_TELEGRAM_ID: env.ADMIN_BOT_TELEGRAM_ID,
    ADMIN_NOTIFICATION_TELEGRAM_ID: env.ADMIN_NOTIFICATION_TELEGRAM_ID } : {}) };
  const missing = Object.keys(required).filter(k => !required[k]?.trim());
  if (missing.length) throw new ConfigError(`Заполните обязательные настройки: ${missing.join(', ')}`);
  let url;
  try { url = new URL(env.DATABASE_URL); } catch { throw new ConfigError('Некорректный DATABASE_URL'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.username || !url.password || !url.port || url.pathname.length < 2 || url.hash) throw new ConfigError('DATABASE_URL: необходима полная строка подключения PostgreSQL с логином, паролем, портом и именем БД');
  if ([...url.searchParams.keys()].some(k => k.toLowerCase().startsWith('ssl'))) throw new ConfigError('TLS задаётся через DATABASE_SSL_MODE и DATABASE_CA_FILE, без ssl-параметров URL');
  if (url.search) throw new ConfigError('DATABASE_URL: параметры после ? не поддерживаются; пул, TLS и таймауты задаются отдельными настройками');
  try { decodeURIComponent(url.username); decodeURIComponent(url.password); decodeURIComponent(url.pathname); }
  catch { throw new ConfigError('DATABASE_URL: некорректное URL-кодирование'); }
  if (!databaseOnly) {
    if (!/^\d+:[\w-]+$/.test(token)) throw new ConfigError('Некорректный EXECUTOR_BOT_TOKEN');
    for (const name of ['ADMIN_BOT_TELEGRAM_ID', 'ADMIN_NOTIFICATION_TELEGRAM_ID']) {
      if (!/^[1-9]\d{0,15}$/.test(env[name]) || !Number.isSafeInteger(Number(env[name]))) throw new ConfigError(`Некорректный ${name}`);
    }
  }
  const integer = (key, fallback, min, max) => {
    const n = Number(env[key] || fallback);
    if (!Number.isInteger(n) || n < min || n > max) throw new ConfigError(`Некорректный ${key}`);
    return n;
  };
  const mode = env.DATABASE_SSL_MODE || 'verify-full';
  if (!['disable', 'verify-full'].includes(mode)) throw new ConfigError('DATABASE_SSL_MODE: disable или verify-full');
  let ssl = false;
  if (mode === 'verify-full') {
    ssl = { rejectUnauthorized: true };
    if (env.DATABASE_CA_FILE) {
      try { ssl.ca = readFileSync(env.DATABASE_CA_FILE, 'utf8'); }
      catch { throw new ConfigError('Не удалось прочитать DATABASE_CA_FILE'); }
    }
  }
  const logLevel = env.LOG_LEVEL || 'info';
  if (!['debug', 'info', 'warn', 'error', 'silent'].includes(logLevel)) throw new ConfigError('LOG_LEVEL: debug, info, warn, error, silent');
  return { token, adminBotId: env.ADMIN_BOT_TELEGRAM_ID, recipient: env.ADMIN_NOTIFICATION_TELEGRAM_ID, logLevel,
    pollTimeout: integer('POLL_TIMEOUT_SECONDS', 30, 30, 30),
    httpTimeout: integer('TELEGRAM_HTTP_TIMEOUT_MS', 40000, 35000, 60000),
    workerInterval: integer('WORKER_INTERVAL_MS', 500, 10, 10000),
    leaseSeconds: integer('QUEUE_LEASE_SECONDS', 120, 90, 600),
    notificationInterval: integer('NOTIFICATION_INTERVAL_MS', 1100, 1000, 10000),
    db: { connectionString: env.DATABASE_URL, ssl,
      max: integer('DB_POOL_MAX', 5, 3, 20), connectionTimeoutMillis: integer('DB_CONNECT_TIMEOUT_MS', 5000, 1000, 30000),
      statement_timeout: integer('DB_STATEMENT_TIMEOUT_MS', 10000, 1000, 30000),
      idle_in_transaction_session_timeout: 30000, application_name: 'jobstgbot-executor' } };
}
