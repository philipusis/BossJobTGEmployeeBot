import { createHash } from 'node:crypto';

export const hashToken = text => createHash('sha256').update(text).digest('hex');
export class UserError extends Error {}
export const unavailable = 'Рабочие функции недоступны. Обратитесь к администратору. Карточка и её редактирование доступны в меню.';
export function sanitizeUpdate(update) {
  // Allowlist input fields. Nested replies, captions and arbitrary Telegram data
  // are not needed by this application and never enter its inbox.
  const scrub = value => typeof value === 'string' ? value.replace(/(?:executor_|admin_)[A-Za-z0-9_-]+/g, '[приглашение скрыто]') : value;
  const user = u => u && ({ id: u.id, username: /^[A-Za-z0-9_]{5,32}$/.test(u.username || '') ? u.username : undefined });
  const message = m => m && ({ message_id: m.message_id, chat: { id: m.chat.id, type: m.chat.type },
    from: user(m.from), text: scrub(m.text), ...(m.contact ? { contact: {
      user_id: m.contact.user_id, phone_number: scrub(m.contact.phone_number) } } : {}) });
  const result = { update_id: update.update_id };
  if (update.message) result.message = message(update.message);
  if (update.callback_query) result.callback_query = { id: update.callback_query.id,
    from: user(update.callback_query.from), message: message(update.callback_query.message), data: scrub(update.callback_query.data) };
  const match = update.message?.text?.match(/^\/start(?:@\w+)?\s+executor_([A-Za-z0-9_-]{1,55})\s*$/);
  if (match) result.invitationHash = hashToken(match[1]);
  return result;
}
export function validateField(field, value) {
  if (typeof value !== 'string') throw new UserError('Отправьте текстовое значение.');
  const text = value.trim();
  if (field !== 'name' && text === '-') return null;
  if (!text || text.length > (field === 'name' ? 200 : 254) || /[\x00-\x1f]/.test(text)) throw new UserError('Значение пустое, слишком длинное или содержит управляющие символы. Повторите ввод.');
  if (field === 'phone' && (!/^\+?[\d ()-]+$/.test(text) || text.replace(/\D/g, '').length < 7 || text.replace(/\D/g, '').length > 15)) throw new UserError('Введите телефон из 7–15 цифр, например +7 999 123-45-67, или «-».');
  if (field === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) throw new UserError('Введите почту вида name@example.ru или «-».');
  return text;
}
export async function executor(db, userId, lock = false) {
  return (await db.query(`SELECT * FROM executors WHERE telegram_user_id=$1${lock ? ' FOR UPDATE' : ''}`, [userId])).rows[0];
}
export async function invitation(db, hash, lock = false) {
  const row = (await db.query(`SELECT * FROM invitations WHERE kind='executor' AND token_hash=$1${lock ? ' FOR UPDATE' : ''}`, [hash])).rows[0];
  if (!row || row.used_at) throw new UserError('Приглашение недействительно или уже использовано. Запросите новую ссылку у администратора.');
  return row;
}
export async function register(db, hash, user, draft, settings) {
  // Serialize different invitations used by the same account. This namespace is
  // distinct from the schema lock and the one-bigint polling session lock.
  await db.query('SELECT pg_advisory_xact_lock(1247035971, hashtext($1))', [String(user.id)]);
  const existing = await executor(db, user.id, true);
  if (existing) return existing; // Never reactivate, consume another invite or rewrite services.
  const invite = await invitation(db, hash, true);
  const { rows: admins } = await db.query(`SELECT telegram_user_id FROM admins
    WHERE active AND notify_executor_registrations ORDER BY id FOR SHARE`);
  let created;
  if (invite.executor_id) {
    ({ rows: [created] } = await db.query(`UPDATE executors SET telegram_user_id=$2, telegram_username=$3
      WHERE id=$1 AND telegram_user_id IS NULL RETURNING *`, [invite.executor_id, user.id, user.username || null]));
    if (!created) throw new UserError('Исполнитель уже принял приглашение.');
  } else {
    const name = validateField('name', draft.name);
    const phone = draft.phone == null ? null : validateField('phone', draft.phone);
    const email = draft.email == null ? null : validateField('email', draft.email);
    ({ rows: [created] } = await db.query(`INSERT INTO executors (telegram_user_id,telegram_username,name,phone,email,active)
      VALUES ($1,$2,$3,$4,$5,false) RETURNING *`, [user.id, user.username || null, name, phone, email]));
  }
  await db.query('UPDATE invitations SET used_at=now(),used_by_telegram_user_id=$2 WHERE id=$1', [invite.id, user.id]);
  await db.query(`INSERT INTO notifications (bot_id,recipient_chat_id,event_key,executor_id,payload)
    SELECT $1::bigint,recipient,$1::text||':'||recipient::text||':executor-registered:'||$3::text,
      $3::bigint,'{"v":1,"type":"executor_registered"}'::jsonb
    FROM unnest($2::bigint[]) AS recipient ON CONFLICT(event_key) DO NOTHING`,
  [settings.adminBotId, admins.map(admin => admin.telegram_user_id), created.id]);
  return created;
}
export async function card(db, userId, lock = false) {
  const e = await executor(db, userId, lock);
  if (!e) throw new UserError('Для регистрации откройте приглашение администратора.');
  const { rows: services } = await db.query(`SELECT s.id,s.title,s.active FROM services s JOIN executor_services es ON es.service_id=s.id
    WHERE es.executor_id=$1 ORDER BY s.id`, [e.id]);
  return { ...e, services, version: hashToken(JSON.stringify([e.name,e.phone,e.email,e.active,services.map(s => s.id)])) };
}
export async function saveCard(db, userId, draft) {
  const current = await card(db, userId, true);
  if (current.version !== draft.version) throw new UserError('Карточка уже изменена администратором. Нажмите «Моя карточка» и начните редактирование заново.');
  const name = validateField('name', draft.name);
  const phone = draft.phone == null ? null : validateField('phone', draft.phone);
  const email = draft.email == null ? null : validateField('email', draft.email);
  await db.query('UPDATE executors SET name=$2,phone=$3,email=$4 WHERE id=$1', [current.id,name,phone,email]);
  return card(db, userId);
}
export async function requireActive(db, userId) {
  const e = (await db.query('SELECT * FROM executors WHERE telegram_user_id=$1 FOR SHARE', [userId])).rows[0];
  if (!e?.active) throw new UserError(unavailable);
  return e;
}
export async function requests(db, userId, page) {
  const e = await requireActive(db, userId);
  return (await db.query(`SELECT r.id,s.title FROM requests r JOIN services s ON s.id=r.service_id
    WHERE r.executor_id=$1 ORDER BY r.created_at DESC,r.id DESC LIMIT 9 OFFSET $2`, [e.id,page*8])).rows;
}
export async function requestCard(db, userId, id) {
  const e = await requireActive(db, userId);
  const r = (await db.query(`SELECT r.*,s.title FROM requests r JOIN services s ON s.id=r.service_id
    WHERE r.id=$1 AND r.executor_id=$2 FOR SHARE OF r`, [id,e.id])).rows[0];
  if (!r) throw new UserError('Заявка больше не назначена вам или недоступна. Обновите список.');
  return r;
}
