import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root=fileURLToPath(new URL('../',import.meta.url));
function walk(dir) {return readdirSync(dir,{withFileTypes:true}).flatMap(f=>f.isDirectory()?(['node_modules','.git','logs'].includes(f.name)?[]:walk(dir+'/'+f.name)):f.name.endsWith('.js')?[dir+'/'+f.name]:[]);}
for(const file of walk(root)) {
  const r=spawnSync(process.execPath,['--check',file],{stdio:'inherit'});
  if(r.status) process.exit(r.status);
}
console.log('Синтаксис JavaScript проверен.');
