import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {connect,database} from '../src/server/database';
import {getSettings,saveSettings} from '../src/server/connections';
import {authorizePanel} from '../src/server/uploads';
import {reconcilePanelAccess} from '../src/server/panel-access-recovery';
import {wakeWorkerPool} from '../src/server/worker-wakeup';
import {now,seal} from '../src/server/security';
import type {Env} from '../src/server/types';

test('saved consent recovery keeps exact assets and serializes live checks',async t=>{
 assert.ok(process.env.TEST_DATABASE_URL,'Requires disposable PostgreSQL.');
 const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='access_'+crypto.randomUUID().replaceAll('-','');
 await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
 const db=database(url.href,12),migration=connect(url.href);
 t.after(async()=>{await db.close();await migration.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
 await migration`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
 for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())await migration.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
 const env={DB:db,ENCRYPTION_KEY:'a'.repeat(64),PUBLIC_ORIGIN:'https://flow.example.test',NILEFRAME_DASHBOARD_URL:'https://hub.example.test'} as Env;
 const installation=crypto.randomUUID();
 await saveSettings(env,{dashboard:env.NILEFRAME_DASHBOARD_URL!});
 await db.prepare("INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('connection',?,'operator','Fixture',?,?)").bind(env.NILEFRAME_DASHBOARD_URL!,await seal(env,{access_token:'fixture-access'},'connection:connection'),now()+3600).run();
 await db.prepare("INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('panel','connection','Fixture','https://panel.example.test',?,'admin')").bind(installation).run();
 async function job(status='blocked',error:string|null='panel_approval_required'){
  const id=crypto.randomUUID();await db.prepare(`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,title,reference_code,panel_id,status,stage,error,media_id,bytes,uploaded_bytes,total_bytes,metadata,metadata_version,available_at,created_at,updated_at,quality)
   VALUES(?,?,?,?,'https://jable.tv/videos/fixture/','Fixture','FIX-001','panel',?,'registered',?,'registered-media',1000,1000,1000,?,2,0,1,1,'highest')`)
   .bind(id,crypto.randomUUID(),crypto.randomUUID(),id,status,error,JSON.stringify({automatic:false,patch:{title:'Manual title'}})).run();return id;
 }
 const read=(id:string)=>db.prepare('SELECT * FROM jobs WHERE id=?').bind(id).first<Record<string,unknown>>();
 const reset=()=>db.prepare('UPDATE panels SET access_checked_at=0,access_lease_until=0,access_lease_id=NULL').run();
 await t.test('saving the same Dashboard URL preserves the OAuth client identity and secret',async()=>{
  const clientId='nf_client_'+'b'.repeat(32),clientSecret='s'.repeat(43);
  await saveSettings(env,{dashboard:env.NILEFRAME_DASHBOARD_URL!,clientId,clientSecret});const before=await getSettings(env);
  await saveSettings(env,{dashboard:env.NILEFRAME_DASHBOARD_URL!});const after=await getSettings(env);
  assert.equal(after?.clientId,clientId);assert.equal(after?.clientSecret,clientSecret);assert.equal(after?.instanceId,before?.instanceId);
  await saveSettings(env,{dashboard:env.NILEFRAME_DASHBOARD_URL!,clientId:'nf_client_'+'c'.repeat(32)});
  assert.equal((await getSettings(env))?.clientSecret,undefined,'A different client must never inherit the prior secret.');
 });
 await t.test('approved session resumes only approval-blocked jobs while preserving registration and manual metadata',async()=>{
  const pending=await job(),unrelated=await job('failed','source_unavailable'),paused=await job('paused');const before=await read(pending),original=globalThis.fetch;
  globalThis.fetch=async(url,init)=>{assert.equal(String(url),'https://panel.example.test/api/v1/integrations/session');assert.equal(new Headers(init?.headers).get('X-Nileframe-Installation'),installation);return Response.json({authorized:true,installationId:installation});};
  try{
   assert.equal(await reconcilePanelAccess(env),1);const after=await read(pending);assert.equal(after?.status,'queued');assert.equal(after?.error,null);
   for(const field of ['asset_id','upload_id','media_id','stage','metadata','metadata_version','bytes','uploaded_bytes','total_bytes','generation'])assert.deepEqual(after?.[field],before?.[field],field);
   assert.equal((await read(unrelated))?.error,'source_unavailable');assert.equal((await read(paused))?.status,'paused');
  }finally{globalThis.fetch=original;}
 });
 await t.test('access diagnostics distinguish connector, installation and storage failures without reflecting remote messages',async()=>{
  const original=globalThis.fetch;
  try{
   for(const [status,code,expected] of [
    [404,'integration_unavailable',/active Dashboard connection/],
    [404,'unknown',/endpoint/],
    [409,'storage_unavailable',/storage destination/],
    [409,'destination_mismatch',/different panel/],
    [403,'access_revoked',/Access denied/],
    [503,'request_failed',/could not verify/],
    [428,'panel_approval_required',/valid approval/],
    [200,'unexpected',/valid approval/],
   ] as const){
    globalThis.fetch=async()=>Response.json({code,error:'sensitive',authorized:'true',installationId:installation,approvalUrl:'bad url'},{status});
    await assert.rejects(()=>authorizePanel(env,'panel'),(error:Error)=>expected.test(error.message)&&!error.message.includes('sensitive'));
   }
   globalThis.fetch=async()=>new Response('<html>sensitive</html>',{status:404});
   await assert.rejects(()=>authorizePanel(env,'panel'),/endpoint/);
   globalThis.fetch=async()=>{throw new Error('sensitive');};
   await assert.rejects(()=>authorizePanel(env,'panel'),/could not be reached/);
  }finally{globalThis.fetch=original;}
 });
 await t.test('pending consent, outages and mismatched installations never grant or resume access',async()=>{
  for(const mode of ['pending','outage','wrong','revoked']){
   const id=await job(),original=globalThis.fetch;await reset();
   globalThis.fetch=async()=>mode==='pending'?Response.json({approvalUrl:'https://panel.example.test/integrations/approve?request=fixture'},{status:428}):mode==='outage'?Response.json({error:'Unavailable'},{status:503}):mode==='revoked'?Response.json({code:'access_revoked'},{status:403}):Response.json({authorized:true,installationId:crypto.randomUUID()});
   try{assert.equal(await reconcilePanelAccess(env),0);assert.equal((await read(id))?.status,'blocked',mode);}
   finally{globalThis.fetch=original;await db.prepare("UPDATE jobs SET status='cancelled' WHERE id=?").bind(id).run();}
  }
 });
 await t.test('parallel tabs/hosts make one session check per panel and recheck after the throttle',async()=>{
  const id=await job(),original=globalThis.fetch;await reset();let requests=0;
  globalThis.fetch=async()=>{requests++;return Response.json({approvalUrl:'https://panel.example.test/integrations/approve?request=fixture'},{status:428});};
  try{
   await Promise.all(Array.from({length:8},()=>reconcilePanelAccess(env)));assert.equal(requests,1);assert.equal((await read(id))?.status,'blocked');
   await reset();globalThis.fetch=async()=>{requests++;return Response.json({authorized:true,installationId:installation});};
   assert.equal(await reconcilePanelAccess(env),1);assert.equal(requests,2);assert.equal((await read(id))?.status,'queued');
  }finally{globalThis.fetch=original;}
 });
 await t.test('workspace auto wake is throttled across hosts without an extra manual request',async()=>{
  let reservations=0;const wrapped={...env,DB:{...db,prepare(sql:string){if(sql.startsWith('UPDATE pool_lock SET key=?'))reservations++;return db.prepare(sql);}}} as Env;
  await db.prepare('UPDATE pool_lock SET auto_checked_at=0,maintained_at=0 WHERE id=1').run();
  await Promise.all(Array.from({length:8},()=>wakeWorkerPool(wrapped)));assert.equal(reservations,1);
  await wakeWorkerPool(wrapped);assert.equal(reservations,1);
 });
});
