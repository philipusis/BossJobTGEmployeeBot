import {config,loadLocalEnv,ConfigError} from './src/config.js';
import {createDatabase} from './src/db.js';
import {createLogger,setLogger,logger,safeCode} from './src/logger.js';
import {SchemaError} from './src/schema.js';
import {Telegram} from './src/telegram.js';
import {run} from './src/app.js';

const stop=new AbortController();
process.once('SIGINT',()=>stop.abort('SIGINT'));
process.once('SIGTERM',()=>stop.abort('SIGTERM'));
try {
  if (process.versions.node.split('.')[0] !== '22') throw new ConfigError('Для запуска нужен Node.js 22. Активируйте версию из .nvmrc.');
  const settings=config(loadLocalEnv());
  setLogger(createLogger(settings.logLevel));
  await run({db:createDatabase(settings.db),api:new Telegram(settings.token,settings.httpTimeout),settings,signal:stop.signal});
} catch(e) {
  if(e instanceof ConfigError || e instanceof SchemaError) console.error(e.message);
  else logger.error('fatal',{code:safeCode(e)});
  process.exitCode=1;
}
