import { cpSync,existsSync,mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { loadLocalEnv } from '../src/config.js';

const root=fileURLToPath(new URL('../',import.meta.url));
const directory=mkdtempSync(join(tmpdir(),'executor-standalone-'));
const local=loadLocalEnv({});
const env={...process.env};
for(const key of ['DATABASE_URL','DATABASE_SSL_MODE','DATABASE_CA_FILE','TEST_WINDOWS_PG_HOST','TEST_LOCAL_DB_CONFIRMED']) {
  if(env[key]===undefined && local[key]!==undefined) env[key]=local[key];
}
env.EXECUTOR_BOT_TOKEN='700001:fake'; env.ADMIN_BOT_TELEGRAM_ID='700002'; env.ADMIN_NOTIFICATION_TELEGRAM_ID='800001';
delete env.NODE_PATH;
const npm=process.platform==='win32'?'npm.cmd':'npm';
try {
  for(const name of ['package.json','package-lock.json','.npmrc','.nvmrc','.node-version','.env.example','index.js','src','scripts','test','sql','docs','README.md']) cpSync(join(root,name),join(directory,name),{recursive:true});
  if(existsSync(join(directory,'.env')) || existsSync(join(directory,'node_modules')) || existsSync(join(directory,'bots'))) throw new Error('Isolation failed');
  for(const args of [['ci','--ignore-scripts','--no-audit','--no-fund'],['run','check'],['test'],['run','test:db']]) {
    const r=spawnSync(npm,args,{cwd:directory,env,stdio:'inherit'});
    if(r.status!==0) throw new Error('Standalone command failed');
  }
  console.log('OK: самостоятельные npm ci, синтаксис, тесты, запуск без .env и SIGTERM. Telegram API — имитация; PostgreSQL — Windows-хост.');
} catch {console.error('Проверка самостоятельной установки не пройдена.');process.exitCode=1;}
finally {rmSync(directory,{recursive:true,force:true});}
