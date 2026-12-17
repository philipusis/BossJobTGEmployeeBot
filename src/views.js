export const button = (text,callback_data) => ({text,callback_data});
export const keyboard = rows => ({inline_keyboard:rows});
const cut = (value, limit = 600) => String(value).slice(0,limit);
export const menu = (e, prefix = '') => ({ text: prefix + (e ? (e.active ? 'Личный кабинет исполнителя' : 'Рабочие функции недоступны. Обратитесь к администратору.') : 'Для регистрации откройте ссылку-приглашение администратора.'),
  reply_markup:keyboard(e ? [[button('Моя карточка','card')],...(e.active ? [[button('Мои заявки','list:0')]] : [])] : []) });
export function cardView(e) {
  return { text:`Имя: ${cut(e.name)}\nТелефон: ${cut(e.phone || 'Не указано')}\nПочта: ${cut(e.email || 'Не указано')}\nTelegram ID: ${e.telegram_user_id}\nВиды работ: ${cut(e.services.map(s=>s.title+(s.active?'':' (недоступна)')).join(', ') || 'Не указано')}\nСтатус: ${e.active?'🟢 Активен':'🔴 Неактивен'}`,
    reply_markup:keyboard([[button('✏️ Редактировать','edit')],[button('Меню','menu')]]) };
}
export function draftView(d) {
  return { text:`${d.scenario==='registration'?'Проверьте данные для регистрации':'Редактирование карточки'}\nИмя: ${d.name || 'Не указано'}\nТелефон: ${d.phone || 'Не указано'}\nПочта: ${d.email || 'Не указано'}`,
    reply_markup:keyboard([
      [button('Имя',`field:${d.nonce}:name`),button('Телефон',`field:${d.nonce}:phone`),button('Почта',`field:${d.nonce}:email`)],
      [button('💾 Сохранить',`save:${d.nonce}`),button('❌ Отмена',`cancel:${d.nonce}`)]]) };
}
export function listView(rows,page) {
  const keys=rows.slice(0,8).map(r=>[button(`№${r.id} · ${r.title}`.slice(0,60),`request:${r.id}`)]);
  const navigation=[];
  if(page) navigation.push(button('← Назад',`list:${page-1}`));
  if(rows.length>8) navigation.push(button('Далее →',`list:${page+1}`));
  if(navigation.length) keys.push(navigation);
  keys.push([button('Обновить',`list:${page}`),button('Меню','menu')]);
  return {text:`Мои заявки · страница ${page+1}${rows.length?'':'\nЗаявок на этой странице нет.'}`,reply_markup:keyboard(keys)};
}
export function requestView(r) {
  const contacts = [r.client_username && `Telegram: @${r.client_username}`, r.client_phone && `Телефон: ${r.client_phone}`,
    r.client_email && `Email: ${r.client_email}`].filter(Boolean).join('\n') || 'У клиента нет публичного контакта для связи.';
  return {text:`Запрос №${r.id}\nСоздан: ${new Date(r.created_at).toLocaleString('ru-RU',{timeZone:'Europe/Moscow'})} (МСК)\nУслуга: ${cut(r.title,200)}\nКлиент: ${cut(r.client_name,200)}\n${contacts}${r.client_comment ? '\nКомментарий: '+r.client_comment : ''}`,
    reply_markup:keyboard([[button('К списку','list:0'),button('Меню','menu')]])};
}
