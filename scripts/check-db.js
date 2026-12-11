import { localSettings } from '../test/local-db.js';
import { createDatabase } from '../src/db.js';
import { safeCode } from '../src/logger.js';
let db;
try {
  db=createDatabase(localSettings().db);
  await db.query('SELECT 1');
  const {rows:[s]}=await db.query('SELECT version() AS version');
  if(!/Visual C\+\+|mingw|windows/i.test(s.version)) throw new Error('Ожидался Windows-сервер');
  console.log('OK: SELECT 1, PostgreSQL Windows, jobstgbot. Данные не изменены.');
} catch(e) {console.error('Проверка локальной PostgreSQL не пройдена:',safeCode(e)); process.exitCode=1;}
finally {await db?.end();}
