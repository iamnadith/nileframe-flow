import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {connect,database} from '../src/server/database';
import {queueSavedTextRecovery} from '../src/server/metadata-text-recovery';
import type {Env} from '../src/server/types';

test('saved text starts one bounded generation per source digest and preserves stopped work',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL);
  const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='text_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
  const migration=connect(url.href),db=database(url.href,8),env={DB:db} as Env;
  t.after(async()=>{await db.close();await migration.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await migration`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())await migration.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  await db.prepare("INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('connection','https://hub.test','s','Sample','unused',0)").run();
  await db.prepare("INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('panel','connection','Panel','https://panel.test',?,'admin')").bind(crypto.randomUUID()).run();
  const saved=(value='\u3053\u308c\u306f\u8aac\u660e\u3067\u3059')=>JSON.stringify({automatic:true,patch:{referenceCode:'TEXT-001',title:'Existing title'},projectData:{textSources:[{field:'semanticDescription',sourceField:'semanticDescription',language:'ja',value,provider:'libredmm',referenceCode:'TEXT-001',sourceUrl:'https://www.libredmm.com/api/v1/movies/TEXT-001',fetchedAt:'2026-01-01T00:00:00.000Z'}]}});
  async function fixture(status='completed',task='approved'){
    const id=crypto.randomUUID();
    await db.prepare(`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,reference_code,panel_id,status,stage,media_id,metadata,metadata_version,metadata_status,available_at,created_at,updated_at)
      VALUES(?,?,?,?,'https://jable.tv/videos/test/','highest','Source','TEXT-001','panel',?,'completed',?,?,2,'synced',0,0,0)`)
      .bind(id,crypto.randomUUID(),crypto.randomUUID(),id,status,'media-'+id,saved()).run();
    await db.prepare('INSERT INTO metadata_tasks(id,job_id,status,attempts,created_at) VALUES(?,?,?,3,0)').bind(crypto.randomUUID(),id,task).run();return id;
  }
  const id=await fixture(),paused=await fixture('paused'),running=await fixture('completed','running'),review=await fixture('completed','review');
  const counts=await Promise.all([queueSavedTextRecovery(env,50),queueSavedTextRecovery(env,50)]);
  assert.equal(counts.reduce((a,b)=>a+b,0),1);
  assert.deepEqual(await db.prepare('SELECT status,attempts,provider_scope FROM metadata_tasks WHERE job_id=?').bind(id).first(),{status:'scoped_queued',attempts:0,provider_scope:'saved-text'});
  for(const other of [paused,running,review])assert.equal(await db.prepare('SELECT provider_scope FROM metadata_tasks WHERE job_id=?').bind(other).first('provider_scope'),null);
  await db.prepare("UPDATE metadata_tasks SET status='scoped_lookup_failed',attempts=3 WHERE job_id=?").bind(id).run();
  assert.equal(await queueSavedTextRecovery(env,50),0,'An exhausted digest cannot renew its retry budget.');
  await db.prepare('UPDATE jobs SET metadata=? WHERE id=?').bind(saved('\u65b0\u3057\u3044\u8aac\u660e\u3067\u3059'),id).run();
  await db.prepare('UPDATE metadata_preferences SET auto_fetch_new=0 WHERE id=1').run();
  assert.equal(await queueSavedTextRecovery(env,50),0);
  await db.prepare('UPDATE metadata_preferences SET auto_fetch_new=1 WHERE id=1').run();
  assert.equal(await queueSavedTextRecovery(env,50),1,'New source text has a distinct finite generation.');
  const current=await db.prepare('SELECT asset_id,upload_id,media_id,stage,metadata_version,status FROM jobs WHERE id=?').bind(id).first<{stage:string;metadata_version:number;status:string}>();
  assert.equal(current?.stage,'completed');assert.equal(current?.metadata_version,2);assert.equal(current?.status,'completed');
});
