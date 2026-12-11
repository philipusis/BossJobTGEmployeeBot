import { config,loadLocalEnv,ConfigError } from '../src/config.js';
import { Telegram } from '../src/telegram.js';
import { safeCode } from '../src/logger.js';
try {
  const c=config(loadLocalEnv()),api=new Telegram(c.token,c.httpTimeout);
  const me=await api.call('getMe'), webhook=await api.call('getWebhookInfo');
  if(String(me.id)===c.adminBotId) throw new ConfigError('EXECUTOR_BOT_TOKEN принадлежит административному боту. Нужен отдельный токен.');
  console.log('OK: getMe исполнительского бота; getWebhookInfo. Webhook '+(webhook.url?'настроен':'не настроен')+'. Сообщения и polling не выполнялись.');
} catch(e) {console.error(e instanceof ConfigError?e.message:'Telegram check failed: '+safeCode(e)); process.exitCode=1;}
