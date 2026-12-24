import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {Hono} from 'hono';
import {connect,database} from '../src/server/database';
import {createJob,updateReferenceCode} from '../src/server/jobs';
import {metadataPreferenceRoutes,queueInitialMetadata} from '../src/server/metadata-preferences';
import type {ContextEnv,Env} from '../src/server/types';

test('metadata collection defaults to deliberate requests and preserves exact media on code changes',async t=>{
 assert.ok(process.env.TEST_DATABASE_URL);
 const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='preferences_'+crypto.randomUUID().replaceAll('-','');
 await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
 const db=database(url.href,8),migration=connect(url.href);
 t.after(async()=>{await db.close();await migration.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
 await migration`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
 for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())await migration.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
 const env={DB:db,ENCRYPTION_KEY:'a'.repeat(64),PUBLIC_ORIGIN:'https://flow.example.test'} as Env;
 await db.prepare("INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('connection','https://hub.example.test','fixture','Fixture','',0)").run();
 await db.prepare("INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('panel','connection','Fixture','https://panel.example.test',?,'admin')").bind(crypto.randomUUID()).run();
 const api=new Hono<ContextEnv>();api.route('/',metadataPreferenceRoutes);
 const call=(method='GET',body?:unknown)=>api.request(env.PUBLIC_ORIGIN+'/metadata/preferences',{method,headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined},env);
 const input=(slug:string)=>({sourceUrl:'https://jable.tv/videos/'+slug+'/',title:'Fixture',referenceCode:'SAMPLE-001',panelId:'panel',quality:'highest' as const});
 const tasks=(id:string)=>db.prepare('SELECT * FROM metadata_tasks WHERE job_id=?').bind(id).first<Record<string,unknown>>();
 await t.test('new transfers do not create lookup demand unless explicitly opted in',async()=>{
  assert.deepEqual(await (await call()).json(),{autoFetchNew:false});
  const manual=await createJob(env,input('manual'));assert.equal(await tasks(manual.id),null);
  assert.equal((await call('PUT',{autoFetchNew:true})).status,200);
  const automatic=await createJob(env,input('automatic'));assert.equal((await tasks(automatic.id))?.status,'queued');
  await db.prepare("UPDATE metadata_tasks SET status='approved',attempts=2 WHERE job_id=?").bind(automatic.id).run();
  await Promise.all(Array.from({length:6},()=>queueInitialMetadata(env,automatic.id)));
  assert.equal((await tasks(automatic.id))?.status,'approved');assert.equal((await tasks(automatic.id))?.attempts,2);
  await call('PUT',{autoFetchNew:false});
  const next=await createJob(env,input('manual-again'));assert.equal(await tasks(next.id),null);
 });
 await t.test('editing a code invalidates old lookup claims without dispatching a replacement',async()=>{
  const job=await createJob(env,input('code-change'));
  await db.prepare("UPDATE jobs SET media_id='exact-media',stage='completed',status='completed',bytes=1000,uploaded_bytes=1000 WHERE id=?").bind(job.id).run();
  await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,claim_hash,lease_until,created_at) VALUES(?,?,'running','old-claim',9999999999,0)").bind(crypto.randomUUID(),job.id).run();
  const updated=await updateReferenceCode(env,job.id,'NEW-002',job.metadata_version,job.reference_code);
  assert.equal(updated.asset_id,job.asset_id);assert.equal(updated.upload_id,job.upload_id);assert.equal(updated.media_id,'exact-media');assert.equal(updated.generation,job.generation);
  assert.equal(updated.bytes,1000);assert.equal(updated.uploaded_bytes,1000);assert.equal(updated.reference_code,'NEW-002');
  const task=await tasks(job.id);assert.equal(task?.status,'not_requested');assert.equal(task?.claim_hash,null);assert.equal(task?.lease_until,null);
  await assert.rejects(updateReferenceCode(env,job.id,'OTHER-003',job.metadata_version,job.reference_code));
  assert.equal((await tasks(job.id))?.status,'not_requested');
 });
 await t.test('workspace clear preserves the preference and factory reset restores manual mode atomically',async()=>{
  await call('PUT',{autoFetchNew:true});
  await db.prepare("INSERT INTO flow_operator VALUES(1,'fixture','fixture-hash','fixture-salt')").run();
  await db.prepare("INSERT INTO sessions(hash,expires_at) VALUES('fixture-session',?)").bind(Math.floor(Date.now()/1000)+3600).run();
  await db.prepare("SELECT flow_reset_workspace('workspace','fixture-session','fixture-hash')").run();
  assert.deepEqual(await (await call()).json(),{autoFetchNew:true});
  await db.prepare("SELECT flow_reset_workspace('factory','fixture-session','fixture-hash')").run();
  assert.deepEqual(await (await call()).json(),{autoFetchNew:false});
 });
});
