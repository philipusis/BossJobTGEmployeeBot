import { randomBytes } from 'node:crypto';
import { executor, invitation, register, card, saveCard, requests, requestCard, validateField, UserError } from './domain.js';
import { enqueueReply } from './queues.js';
import { menu, cardView, draftView, button, keyboard } from './views.js';
import { logger } from './logger.js';

const expired = () => new UserError('Черновик или кнопка устарели, в том числе после перезапуска. Для регистрации откройте приглашение снова; для редактирования нажмите «Моя карточка».');
export class Handlers {
  constructor({botId,settings}) { Object.assign(this,{botId,settings}); this.drafts=new Map(); }
  async handle(db,row) {
    return logger.profile('action',()=>this.dispatch(db,row));
  }
  async dispatch(db,row) {
    const u=row.payload, cb=u.callback_query, m=cb?.message || u.message, user=cb?.from || m?.from;
    if(!m || !user || m.chat.type!=='private' || String(m.chat.id)!==String(user.id)) return;
    const scope=`${this.botId}:${m.chat.id}:${user.id}`;
    for(const [key,d] of this.drafts) if(d.expires<Date.now()) this.drafts.delete(key);
    let draft=structuredClone(this.drafts.get(scope));
    const reply=view=>enqueueReply(db,this.botId,m.chat.id,row.update_id,view);
    const prompt=()=>({text:`Введите ${ {name:'имя (обязательно)',phone:'телефон или «-», чтобы пропустить',email:'почту или «-», чтобы пропустить'}[draft.field] }.`,
      reply_markup:keyboard([[button('❌ Отмена',`cancel:${draft.nonce}`)]])});
    try {
      const e=await executor(db,user.id);
      if (e && e.telegram_username !== (user.username || null)) {
        await db.query('UPDATE executors SET telegram_username=$2 WHERE id=$1', [e.id, user.username || null]);
      }
      const [action,arg,value]=String(cb?.data || '').split(':');
      if(!cb && u.invitationHash) {
        if(e) { draft=undefined; await reply(menu(e,'Вы уже зарегистрированы.\n')); }
        else if ((await invitation(db,u.invitationHash)).executor_id) {
          const linked = await register(db,u.invitationHash,user,null,this.settings);
          draft=undefined;
          await reply(menu(linked,'Приглашение принято.\n'));
        } else {
          draft={scenario:'registration',hash:u.invitationHash,nonce:randomBytes(6).toString('hex'),expires:Date.now()+1800000,field:'name',name:'',phone:null,email:null};
          await reply(prompt());
        }
      } else if((!cb && /^\/(start|help|cancel)(?:@\w+)?(?:\s|$)/.test(m.text || '')) || (cb && action==='menu')) {
        draft=undefined;
        await reply(menu(e,m.text?.startsWith('/help')?'Откройте карточку, чтобы изменить контакты. Активным исполнителям доступны назначенные заявки. /cancel отменяет текущий диалог.\n':''));
      } else if(cb && action==='card') {
        draft=undefined; await reply(cardView(await card(db,user.id)));
      } else if(cb && action==='edit') {
        const c=await card(db,user.id);
        draft={scenario:'profile',name:c.name,phone:c.phone,email:c.email,version:c.version,nonce:randomBytes(6).toString('hex'),expires:Date.now()+1800000};
        await reply(draftView(draft));
      } else if(cb && action==='list' && /^\d{1,6}$/.test(arg)) {
        await requests(db,user.id,Number(arg)); // Check access now and again when delivering.
        draft=undefined; await reply({view:'requests',page:Number(arg)});
      } else if(cb && action==='request' && /^[1-9]\d{0,18}$/.test(arg) && BigInt(arg)<=9223372036854775807n) {
        await requestCard(db,user.id,arg);
        draft=undefined; await reply({view:'request',requestId:arg});
      } else if(cb && ['field','save','cancel'].includes(action)) {
        if(!draft || draft.nonce!==arg) throw expired();
        if(action==='cancel') { draft=undefined; await reply(menu(e,'Действие отменено.\n')); }
        else if(action==='field') {
          if(!['name','phone','email'].includes(value)) throw expired();
          draft.field=value; draft.manual=true; await reply(prompt());
        } else {
          if(draft.scenario==='registration') {
            await register(db,draft.hash,user,draft,this.settings);
            await reply({ ...menu(await executor(db,user.id)),
              text: 'Вы зарегистрированы. Заявки на работы начнут поступать в ближайшее время' });
          } else await reply(cardView(await saveCard(db,user.id,draft)));
          draft=undefined;
        }
      } else if(!cb && draft?.field) {
        let text=m.text;
        if(m.contact) {
          if(draft.field!=='phone' || String(m.contact.user_id)!==String(user.id)) throw new UserError('Можно отправить только собственный контакт. Введите телефон текстом или «-».');
          text=m.contact.phone_number;
        }
        draft[draft.field]=validateField(draft.field,text);
        if(draft.scenario==='registration' && !draft.manual && draft.field!=='email') {
          draft.field=draft.field==='name'?'phone':'email'; await reply(prompt());
        } else { delete draft.field; delete draft.manual; await reply(draftView(draft)); }
      } else throw expired();
    } catch(e) {
      if(!(e instanceof UserError)) throw e;
      await reply({text:e.message,reply_markup:keyboard([[button('Моя карточка','card'),button('Меню','menu')]])});
    }
    // No draft transition becomes visible until the inbox/business/outbox commit.
    return ()=>{if(draft) this.drafts.set(scope,draft); else this.drafts.delete(scope);};
  }
}
