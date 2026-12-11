import { performance } from 'node:perf_hooks';

const levels = { debug: 10, info: 20, warn: 30, error: 40, silent: Infinity };
const events = new Set('starting ready stopping stopped fatal schema_initializing schema_initialized schema_migrating schema_migrated db_query db_connect db_transaction telegram_request leadership_lost poll_retry inbox_batch inbox_process inbox_recovered outbox_recovered outbox_send retry callback_failed action'.split(' '));
const numbers = new Set('duration_ms count attempt retry_ms inserted duplicates batch_size queries'.split(' '));
const codes = new Set('ALREADY_RUNNING LEADERSHIP_LOST SCHEMA_INCOMPLETE OPERATION_FAILED INVALID_PAYLOAD REQUEST_UNAVAILABLE ECONNRESET ECONNREFUSED ETIMEDOUT ENOTFOUND EHOSTUNREACH EACCES EPERM'.split(' '));
export function safeCode(error) {
  const c = error?.code;
  if (Number.isInteger(c) && c >= 100 && c <= 599) return `TELEGRAM_${c}`;
  return codes.has(c) || /^(?:TELEGRAM_[1-5]\d{2}|[0-9]{2}[A-Z0-9]{3}|XX[0-9A-Z]{3})$/.test(c || '') ? c : 'OPERATION_FAILED';
}
export function createLogger(level = 'info', output = (line, severity) => (severity >= 30 ? process.stderr : process.stdout).write(line)) {
  if (!Object.hasOwn(levels, level)) throw new Error('LOG_LEVEL: debug, info, warn, error, silent');
  const log = {};
  for (const [name, severity] of Object.entries(levels)) log[name] = (event, fields = {}) => {
    if (severity < levels[level] || name === 'silent' || !events.has(event)) return;
    const record = { time: new Date().toISOString(), level: name, event };
    for (const [key, value] of Object.entries(fields)) {
      if (numbers.has(key) && Number.isFinite(value) && value >= 0) record[key] = Math.round(value * 100) / 100;
      if (key === 'code') record.code = safeCode({ code: value });
      if (key === 'method' && ['getMe','getWebhookInfo','getUpdates','deleteWebhook','sendMessage','answerCallbackQuery'].includes(value)) record.method = value;
    }
    output(JSON.stringify(record) + '\n', severity);
  };
  log.profile = async (event, operation, fields = {}) => {
    const started = performance.now();
    try { return await operation(); }
    finally { log.debug(event, { ...fields, duration_ms: performance.now() - started }); }
  };
  return log;
}
export let logger = createLogger();
export function setLogger(value) { logger = value; }
