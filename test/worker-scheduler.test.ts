import {periodicCheck} from '../src/server/background-checks';
import test from 'node:test';
import assert from 'node:assert/strict';
import {startWorkerScheduler} from '../src/server/worker-scheduler';
import type {Env} from '../src/server/types';
import {readFile,readdir} from 'node:fs/promises';
import {connect,database} from '../src/server/database';
import {wakeWorkerPool} from '../src/server/worker-wakeup';

const settle=()=>new Promise<void>(resolve=>setImmediate(resolve));
function fixture(initialized=true){
  let timer:(()=>void)|undefined,intervals=0,cleared=0,unref=0,wake=0,access=0,processing=0;const messages:string[]=[];
  const env={DB:{prepare:()=>({first:async()=>initialized?{id:1}:null})}} as unknown as Env;
  const dependencies={interval:(callback:()=>void,ms:number)=>{assert.equal(ms,60000);intervals++;timer=callback;return {unref(){unref++;}} as ReturnType<typeof setInterval>;},clear:()=>{cleared++;},warn:(message:string)=>messages.push(message),wake:async()=>{wake++;},access:async()=>{access++;},processing:async()=>{processing++;}};
  return {env,dependencies,tick:()=>timer!(),counts:()=>({intervals,cleared,unref,wake,access,processing}),messages};
}
test('startup is nonblocking, repeated initialization deduplicates and the minute timer is unrefed',async()=>{
  const f=fixture(),stop=startWorkerScheduler(()=>f.env,f.dependencies);
  assert.equal(f.counts().wake,0);assert.equal(startWorkerScheduler(()=>f.env,f.dependencies),stop);
  await settle();assert.deepEqual(f.counts(),{intervals:1,cleared:0,unref:1,wake:1,access:1,processing:1});
  f.tick();await settle();assert.equal(f.counts().wake,2);stop();assert.equal(f.counts().cleared,1);f.tick();await settle();assert.equal(f.counts().wake,2);
});
test('a slow cycle cannot overlap another timer tick',async()=>{
  const f=fixture();let release!:()=>void;const pending=new Promise<void>(resolve=>{release=resolve;});let calls=0;
  const stop=startWorkerScheduler(()=>f.env,{...f.dependencies,wake:async()=>{calls++;await pending;}});
  await settle();f.tick();f.tick();await settle();assert.equal(calls,1);release();await settle();f.tick();await settle();assert.equal(calls,2);stop();await settle();
});
test('failures are sanitized and independent steps and later cycles continue',async()=>{
  const f=fixture();let calls=0;
  const stop=startWorkerScheduler(()=>f.env,{...f.dependencies,wake:async()=>{calls++;if(calls===1)throw Error('SECRET connection string');},access:async()=>{throw Error('SECRET token');}});
  await settle();assert.equal(f.counts().processing,1);assert.equal(f.messages.some(message=>message.includes('SECRET')),false);
  f.tick();await settle();assert.equal(calls,2);assert.equal(f.counts().processing,2);stop();
});
test('missing configuration or uninitialized operator never dispatches',async()=>{
  const f=fixture(false);let env:Env|null=null;const stop=startWorkerScheduler(()=>env,f.dependencies);
  await settle();assert.equal(f.counts().wake,0);env=f.env;f.tick();await settle();assert.equal(f.counts().wake,0);stop();
});
test('environment factory failures do not permanently stop the scheduler',async()=>{
  const f=fixture();let fail=true;const stop=startWorkerScheduler(()=>{if(fail)throw Error('SECRET');return f.env;},f.dependencies);
  await settle();assert.equal(f.messages.length,1);fail=false;f.tick();await settle();assert.equal(f.counts().wake,1);stop();
});
test('initialized backend queues existing missing metadata at startup without a user cookie',{skip:!process.env.TEST_DATABASE_URL},async t=>{
  const url=new URL(process.env.TEST_DATABASE_URL!),admin=connect(url.href),schema='scheduler_'+crypto.randomUUID().replaceAll('-','');await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
  const migration=connect(url.href),db=database(url.href,4);let stop:(()=>void)|undefined;
  t.after(async()=>{stop?.();await settle();await db.close();await migration.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await migration`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())await migration.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  await db.prepare("INSERT INTO flow_operator(id,username,password_hash,salt) VALUES(1,'fixture','unused-test-hash','unused-test-salt')").run();
  await db.prepare("INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('connection','https://hub.test','sample','Sample','unused',0)").run();await db.prepare("INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('panel','connection','Panel','https://panel.test',?,'admin')").bind(crypto.randomUUID()).run();
  const id=crypto.randomUUID();await db.prepare(`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,reference_code,panel_id,status,stage,available_at,created_at,updated_at)
    VALUES(?,?,?,?,'https://jable.tv/videos/fixture/','highest','Source','TEST-001','panel','queued','queued',0,0,0)`).bind(id,crypto.randomUUID(),crypto.randomUUID(),id).run();
  const env={DB:db,PUBLIC_ORIGIN:'https://flow.example.test',ENCRYPTION_KEY:'a'.repeat(64),SETUP_KEY:'fixture'} as Env;
  let finished!:()=>void;const done=new Promise<void>(resolve=>{finished=resolve;}),f=fixture(),fetch=globalThis.fetch;let network=0;
  globalThis.fetch=async()=>{network++;throw Error('No external network expected');};
  try{
    stop=startWorkerScheduler(()=>env,{...f.dependencies,wake:async current=>{await wakeWorkerPool(current);finished();}});
    let timeout:ReturnType<typeof setTimeout>|undefined;
    try{await Promise.race([done,new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Error('Startup wake timed out')),5000);})]);}finally{if(timeout)clearTimeout(timeout);}
    stop();await settle();
    assert.equal(await db.prepare('SELECT status FROM metadata_tasks WHERE job_id=?').bind(id).first('status'),'queued');
    assert.equal(await db.prepare('SELECT count(*)::int n FROM sessions').first('n'),0);assert.equal(network,0);
  }finally{globalThis.fetch=fetch;stop?.();await settle();}
});

test('periodic reads share one pool check across bundles and retry failed checks',async()=>{
  const {env}=fixture(),other=fixture().env;
  let runs=0;
  const check=async()=>{runs++;};
  const first=periodicCheck('processing',check),second=periodicCheck('processing',check);
  await Promise.all([first(env),second({...env})]);
  await second(env);
  assert.equal(runs,1);
  await second(other);
  assert.equal(runs,2);
  await assert.rejects(periodicCheck('access',async()=>{throw Error('retry');})(env));
  await periodicCheck('access',check)(env);
  assert.equal(runs,3);
});
