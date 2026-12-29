import {maintain} from '../src/server/maintenance';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {Hono} from 'hono';
import {connect,database} from '../src/server/database';
import {createJob,updateReferenceCode} from '../src/server/jobs';
import {metadataPreferenceRoutes,queueInitialMetadata,queueMissingInitialMetadata} from '../src/server/metadata-preferences';
import type {ContextEnv,Env} from '../src/server/types';

test('metadata collection defaults to automatic verified sync and preserves exact media on code changes',async t=>{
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
 const mappingId=crypto.randomUUID();
 const definition={name:'Preferences fixture',panelId:'panel',system:'jav',providers:['jav321'],mappings:[{source:'title',target:'title'}],groupCatalogRevision:null};
 await db.prepare('INSERT INTO metadata_mapping_profiles(id,panel_id,name,definition,created_at,updated_at) VALUES(?,?,?,?::jsonb,0,0)').bind(mappingId,'panel',definition.name,JSON.stringify(definition)).run();
 t.mock.method(globalThis,'fetch',async(input:RequestInfo|URL)=>{
  assert.equal(String(input),'https://panel.example.test/api/v1/integrations/capabilities');
  return Response.json({metadataFields:['title']});
 });
 const api=new Hono<ContextEnv>();api.route('/',metadataPreferenceRoutes);
 const call=(method='GET',body?:unknown)=>api.request(env.PUBLIC_ORIGIN+'/metadata/preferences',{method,headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined},env);
 const input=(slug:string)=>({sourceUrl:'https://jable.tv/videos/'+slug+'/',title:'Fixture',referenceCode:'SAMPLE-001',panelId:'panel',metadataMappingId:mappingId,quality:'highest' as const});
 const tasks=(id:string)=>db.prepare('SELECT * FROM metadata_tasks WHERE job_id=?').bind(id).first<Record<string,unknown>>();
 await t.test('new transfers queue automatically and an explicit opt-out stops future collection',async()=>{
  assert.deepEqual(await (await call()).json(),{autoFetchNew:true});
  const unidentified=await createJob(env,{...input('unidentified'),referenceCode:''});assert.equal(unidentified.reference_code,'');assert.equal((await tasks(unidentified.id))?.status,'queued');
  const automatic=await createJob(env,input('automatic'));assert.equal((await tasks(automatic.id))?.status,'queued');assert.equal((await tasks(automatic.id))?.require_review,0);
  await db.prepare("UPDATE metadata_tasks SET status='approved',attempts=2 WHERE job_id=?").bind(automatic.id).run();
  await Promise.all(Array.from({length:6},()=>queueInitialMetadata(env,automatic.id)));
  assert.equal((await tasks(automatic.id))?.status,'approved');assert.equal((await tasks(automatic.id))?.attempts,2);
  await call('PUT',{autoFetchNew:false});
  const next=await createJob(env,input('manual-again'));assert.equal(await tasks(next.id),null);
  await queueInitialMetadata(env,next.id);assert.equal(await tasks(next.id),null);
 });
 await t.test('enabling automation seeds only missing eligible tasks and never loops settled or reviewed work',async()=>{
  const missing=await createJob(env,{...input('backlog-missing'),referenceCode:''});
  const settled=[];
  for(const status of ['approved','review','no_match']){
   const job=await createJob(env,input('backlog-'+status));
   await db.prepare('INSERT INTO metadata_tasks(id,job_id,status,attempts,created_at) VALUES(?,?,?,2,0)').bind(crypto.randomUUID(),job.id,status).run();settled.push({id:job.id,status});
  }
  const neverRequested=await createJob(env,input('backlog-never-requested'));
  await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,created_at) VALUES(?,?,'not_requested',0)").bind(crypto.randomUUID(),neverRequested.id).run();
  const neverRequestedId=(await tasks(neverRequested.id))?.id;
  const cancelled=await createJob(env,input('backlog-cancelled')),deleted=await createJob(env,input('backlog-deleted'));
  await db.prepare("UPDATE jobs SET status='cancelled' WHERE id=?").bind(cancelled.id).run();
  await db.prepare('UPDATE jobs SET panel_deleted_at=1 WHERE id=?').bind(deleted.id).run();
  assert.equal(await tasks(missing.id),null);
  await Promise.all(Array.from({length:6},()=>call('PUT',{autoFetchNew:true})));
  assert.equal((await tasks(neverRequested.id))?.status,'queued');assert.equal((await tasks(neverRequested.id))?.id,neverRequestedId);
  const initial=await tasks(missing.id);assert.equal(initial?.status,'queued');assert.equal(initial?.require_review,0);
  assert.equal(await tasks(cancelled.id),null);assert.equal(await tasks(deleted.id),null);
  for(const job of settled){assert.equal((await tasks(job.id))?.status,job.status);assert.equal((await tasks(job.id))?.attempts,2);}
  await db.prepare("UPDATE metadata_tasks SET status='approved',attempts=1 WHERE job_id=?").bind(missing.id).run();
  await call('PUT',{autoFetchNew:true});assert.equal((await tasks(missing.id))?.id,initial?.id);assert.equal((await tasks(missing.id))?.status,'approved');
  await call('PUT',{autoFetchNew:false});
 });
 await t.test('bounded recovery skips settled and claimed rows before limiting so every missing task progresses',async()=>{
  const backlog=[];
  for(let index=0;index<5;index++)backlog.push(await createJob(env,input('bounded-'+index)));
  const claimed=await createJob(env,input('bounded-claimed'));
  await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,claim_hash,created_at) VALUES(?,?,'not_requested','preserve-claim',0)").bind(crypto.randomUUID(),claimed.id).run();
  await queueMissingInitialMetadata(env,2);for(const job of backlog)assert.equal(await tasks(job.id),null,'Opt-out prevents maintenance recovery');
  await db.prepare('UPDATE metadata_preferences SET auto_fetch_new=1 WHERE id=1').run();
  await queueMissingInitialMetadata(env,2);
  assert.equal((await Promise.all(backlog.map(job=>tasks(job.id)))).filter(Boolean).length,2);
  await queueMissingInitialMetadata(env,2);await queueMissingInitialMetadata(env,2);
  assert.equal((await Promise.all(backlog.map(job=>tasks(job.id)))).filter(Boolean).length,5);
  assert.equal((await tasks(claimed.id))?.status,'not_requested');assert.equal((await tasks(claimed.id))?.claim_hash,'preserve-claim');
  const before=await Promise.all(backlog.map(job=>tasks(job.id)));await queueMissingInitialMetadata(env,2);
  assert.deepEqual(await Promise.all(backlog.map(job=>tasks(job.id))),before);
  await call('PUT',{autoFetchNew:false});
 });
 await t.test('upgrade enables the installation once and releases queued or review gates without refetching candidates',async()=>{
  const missing=await createJob(env,input('upgrade-missing'));
  const statuses=['queued','review','approved','no_match','not_requested'];
  const existing=[];
  for(const status of statuses){
   const job=await createJob(env,input('upgrade-'+status));
   await db.prepare('INSERT INTO metadata_tasks(id,job_id,status,require_review,attempts,created_at) VALUES(?,?,?,1,2,0)').bind(crypto.randomUUID(),job.id,status).run();
   existing.push({id:job.id,status});
  }
  await migration.unsafe('ALTER TABLE metadata_tasks DROP COLUMN auto_checked_at').simple(); // Simulate the pre-upgrade schema.
  const currentReset=(await migration`SELECT pg_get_functiondef('flow_reset_workspace(text,text,text)'::regprocedure) AS definition`)[0].definition as string;
  const script=await readFile(new URL('../migrations/0031_automatic_metadata.sql',import.meta.url),'utf8');await migration.unsafe(script).simple();
  // The historical migration also replaces reset(). Restore the current
  // definition so this upgrade fixture cannot downgrade the later reset test.
  await migration.unsafe(currentReset).simple();
  assert.deepEqual(await (await call()).json(),{autoFetchNew:true});assert.equal((await tasks(missing.id))?.status,'queued');
  for(const job of existing){
   const task=await tasks(job.id);assert.equal(task?.status,job.status==='not_requested'?'queued':job.status);assert.equal(task?.attempts,2);
   assert.equal(task?.require_review,['queued','review','not_requested'].includes(job.status)?0:1);
  }
  await call('PUT',{autoFetchNew:true});
  for(const job of existing)assert.equal((await tasks(job.id))?.status,job.status==='not_requested'?'queued':job.status);
  await call('PUT',{autoFetchNew:false});
 });
 await t.test('editing a code invalidates old lookup claims without dispatching a replacement',async()=>{
  const job=await createJob(env,input('code-change'));
  await db.prepare("UPDATE jobs SET media_id='exact-media',stage='completed',status='completed',bytes=1000,uploaded_bytes=1000 WHERE id=?").bind(job.id).run();
  await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,claim_hash,lease_until,created_at) VALUES(?,?,'running','old-claim',9999999999,0)").bind(crypto.randomUUID(),job.id).run();
  await db.prepare("UPDATE metadata_tasks SET provider_scope='jav321',status='scoped_running' WHERE job_id=?").bind(job.id).run();
  const updated=await updateReferenceCode(env,job.id,'NEW-002',job.metadata_version,job.reference_code);
  assert.equal(updated.asset_id,job.asset_id);assert.equal(updated.upload_id,job.upload_id);assert.equal(updated.media_id,'exact-media');assert.equal(updated.generation,job.generation);
  assert.equal(updated.bytes,1000);assert.equal(updated.uploaded_bytes,1000);assert.equal(updated.reference_code,'NEW-002');
  const task=await tasks(job.id);assert.equal(task?.status,'not_requested');assert.equal(task?.claim_hash,null);assert.equal(task?.lease_until,null);
  assert.equal(await db.prepare('SELECT provider_scope FROM metadata_tasks WHERE job_id=?').bind(job.id).first('provider_scope'),null);
  await assert.rejects(updateReferenceCode(env,job.id,'OTHER-003',job.metadata_version,job.reference_code));
  assert.equal((await tasks(job.id))?.status,'not_requested');
 });
 await t.test('maintenance never refetches saved or partial metadata, including a due legacy translation timer',async()=>{
  await call('PUT',{autoFetchNew:false});
  const saved=await createJob(env,input('saved-no-task')),partial=await createJob(env,input('partial-with-timer'));
  const metadata=JSON.stringify({automatic:true,patch:{title:'Published title'},projectData:{translationPending:['semanticDescription'],original:{semanticDescription:'Source synopsis'}}});
  for(const job of [saved,partial])await db.prepare("UPDATE jobs SET metadata=?,metadata_version=1,metadata_synced_version=1,metadata_status='partial',stage='completed',status='completed',media_id=? WHERE id=?").bind(metadata,job.id,job.id).run();
  await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,attempts,next_retry_at,created_at) VALUES(?,?,'approved',1,1,0)").bind(crypto.randomUUID(),partial.id).run();
  await call('PUT',{autoFetchNew:true});
  for(let i=0;i<2;i++){
   await db.prepare('UPDATE pool_lock SET maintained_at=0 WHERE id=1').run();
   await maintain(env);
   assert.equal(await tasks(saved.id),null);
   const task=await tasks(partial.id);
   assert.equal(task?.status,'approved');assert.equal(task?.next_retry_at,0);assert.equal(task?.attempts,1);
  }
 });
 await t.test('watcher corrections need both proofs, never change reviewed records or refetch',async()=>{
  const fix=await readFile(new URL('../migrations/0039_watcher_reference_correction.sql',import.meta.url),'utf8');
  await db.prepare("INSERT INTO watchers(id,name,provider,category,panel_id,baseline,created_at) VALUES('audit','Fixture','missav','latest','panel',0,0)").run();
  for(const [slug,heading,previous,version,expected] of [
    ['c-3004','C-3004','','0','C-3004'],['musume-122526_01','MUSUME-122526_01','MUSUME-122526','0','MUSUME-122526-01'],
    ['pacopacomama-122526_100','PACOPACOMAMA-122526_100','PACOPACOMAMA-122526','0','PACOPACOMAMA-122526-100'],
    ['c-3006','C-3005','','0',''],['c-3007','C-3007','CUSTOM','0','CUSTOM'],['c-3008','C-3008','','2','']]){
    await db.prepare(`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,title,reference_code,watcher_id,quality,panel_id,status,stage,media_id,metadata_revision,metadata_version,available_at,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,'audit','highest','panel','completed','completed',?,1,?,0,0,0)`).bind(slug,slug,slug,slug,'https://missav.ai/'+slug,heading+' Example',previous,slug,Number(version)).run();
    await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,created_at) VALUES(?,?,'lookup_failed',0)").bind(slug,slug).run();
    await migration.unsafe(fix).simple();await migration.unsafe(fix).simple();
    const saved=await db.prepare('SELECT reference_code,metadata_version,status,media_id FROM jobs WHERE id=?').bind(slug).first();
    assert.deepEqual({...saved},{reference_code:expected,metadata_version:expected===previous?Number(version):1,status:expected===previous?'completed':'queued',media_id:slug});
    assert.equal((await tasks(slug))?.status,'lookup_failed');
  }
  await db.prepare("UPDATE jobs SET status='completed' WHERE watcher_id='audit'").run();
 });
 await t.test('workspace clear preserves the preference and factory reset restores automatic mode atomically',async()=>{
  await call('PUT',{autoFetchNew:true});
  await db.prepare("INSERT INTO flow_operator VALUES(1,'fixture','fixture-hash','fixture-salt')").run();
  await db.prepare("INSERT INTO sessions(hash,expires_at) VALUES('fixture-session',?)").bind(Math.floor(Date.now()/1000)+3600).run();
  await db.prepare("INSERT INTO retired_media_audits VALUES('retired-job','retired-asset','panel','media',0,'{}')").run();
  await db.prepare("SELECT flow_reset_workspace('workspace','fixture-session','fixture-hash')").run();
  assert.equal(await db.prepare('SELECT count(*) AS n FROM retired_media_audits').first('n'),0);
  assert.deepEqual(await (await call()).json(),{autoFetchNew:true});
  await db.prepare("SELECT flow_reset_workspace('factory','fixture-session','fixture-hash')").run();
  assert.deepEqual(await (await call()).json(),{autoFetchNew:true});
 });
});
