import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,copyFileSync,writeFileSync,readFileSync,rmSync,linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve,dirname } from 'node:path';
import { spawn,spawnSync } from 'node:child_process';

if(!process.argv[2]) throw new Error('Укажите путь к start-executor.sh для проверки его копии.');
const root=mkdtempSync(join(tmpdir(),'executor-launcher-'));
try {
  const bot=join(root,'bots/executor');
  mkdirSync(join(bot,'node_modules/pg'),{recursive:true});
  writeFileSync(join(bot,'node_modules/pg/package.json'),'{}');
  copyFileSync(resolve(process.argv[2]),join(root,'start-executor.sh'));
  mkdirSync(join(bot,'logs'));
  writeFileSync(join(bot,'logs/executor.log'),'OLD_LOG\n');
  linkSync(join(bot,'logs/executor.log'),join(root,'old-log'));
  writeFileSync(join(bot,'index.js'),`console.log('stdout marker'); console.error('stderr marker');
if (!process.cwd().endsWith('/bots/executor')) process.exit(99);
if (process.argv[2] === 'wait') {process.on('SIGTERM',()=>{console.log('terminated');process.exit(0);});console.log('wait_ready');setInterval(()=>{},1000);}
else process.exit(23);
`);
  const env={...process.env,PATH:dirname(process.execPath)+':'+process.env.PATH};
  for(let i=0;i<2;i++) {
    const r=spawnSync('/bin/sh',[join(root,'start-executor.sh')],{cwd:tmpdir(),env,encoding:'utf8'});
    assert.equal(r.status,23,r.stderr);
  }
  const file=join(bot,'logs/executor.log');
  const log=readFileSync(file,'utf8');
  assert.equal(log.match(/stdout marker/g).length,1); assert.equal(log.match(/stderr marker/g).length,1);
  assert.ok(!log.includes('OLD_LOG'));
  assert.equal(readFileSync(join(root,'old-log'),'utf8'),'OLD_LOG\n','old log must be unlinked, not truncated');
  const child=spawn('/bin/sh',[join(root,'start-executor.sh'),'wait'],{cwd:tmpdir(),env,stdio:'ignore'});
  try {
    const exited=new Promise((res,rej)=>{child.once('exit',(code,signal)=>res({code,signal}));child.once('error',rej);});
    const deadline=Date.now()+5000;
    while(true) {
      let current='';
      try { current=readFileSync(file,'utf8'); } catch(error) { if(error.code!=='ENOENT') throw error; }
      if(current.includes('wait_ready')) break;
      if(Date.now()>deadline) throw new Error('Launcher did not start');
      await new Promise(r=>setTimeout(r,10));
    }
    child.kill('SIGTERM');
    const end=await exited; assert.equal(end.code,0); assert.equal(end.signal,null);
    assert.match(readFileSync(file,'utf8'),/terminated/);
  } finally {if(child.exitCode===null) child.kill('SIGKILL');}
  rmSync(join(bot,'node_modules'),{recursive:true});
  const missing=spawnSync('/bin/sh',[join(root,'start-executor.sh')],{env,encoding:'utf8'});
  assert.equal(missing.status,1); assert.match(missing.stderr,/npm ci/);
  console.log('OK: launcher cwd, local dependencies, old log removal, stdout/stderr, exit code, exec/SIGTERM. No Telegram or DB.');
} finally {rmSync(root,{recursive:true,force:true});}
