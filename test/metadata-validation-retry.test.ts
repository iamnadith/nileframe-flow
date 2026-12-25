import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {connect,database} from '../src/server/database';
import {recoverSavedTextValidationRetries} from '../src/server/metadata-validation-retry';
import {now} from '../src/server/security';
import type {Env} from '../src/server/types';

test('existing saved-text validation errors gain one bounded timer without accepting failed output',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL);
  const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='validation_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
  const sql=connect(url.href),db=database(url.href,8),env={DB:db} as Env;
  t.after(async()=>{await db.close();await sql.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await sql`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())await sql.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  await db.prepare("INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('connection','https://hub.test','s','Sample','unused',0)").run();
  await db.prepare("INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('panel','connection','Panel','https://panel.test',?,'admin')").bind(crypto.randomUUID()).run();
  const saved=JSON.stringify({automatic:true,patch:{referenceCode:'TEXT-001',title:'Existing title'},projectData:{textSources:[{field:'semanticDescription',sourceField:'semanticDescription',language:'ja',value:'\u3053\u308c\u306f\u8aac\u660e\u3067\u3059',provider:'libredmm',referenceCode:'TEXT-001',sourceUrl:'https://www.libredmm.com/api/v1/movies/TEXT-001',fetchedAt:'2026-01-01T00:00:00.000Z'}]}});
  async function fixture(error='TranslationValidationFailed',attempts=1,scope='saved-text',state='completed'){
    const id=crypto.randomUUID();
    await db.prepare(`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,reference_code,panel_id,status,stage,media_id,metadata,metadata_version,metadata_status,available_at,created_at,updated_at)
      VALUES(?,?,?,?,'https://jable.tv/videos/test/','highest','Source','TEXT-001','panel',?,'completed',?,?,2,'partial',0,0,0)`)
      .bind(id,crypto.randomUUID(),crypto.randomUUID(),id,state,'media-'+id,saved).run();
    await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,attempts,created_at,error,provider_scope) VALUES(?,?,'scoped_lookup_failed',?,?,?,?)")
      .bind(crypto.randomUUID(),id,attempts,now()-900,JSON.stringify([{provider:'translation',error}]),scope).run();
    await db.prepare("INSERT INTO events(job_id,kind,data,dedupe,created_at) VALUES(?,'metadata_candidates','{}',?,?)").bind(id,crypto.randomUUID(),now()-700).run();return id;
  }
  const eligible=await fixture(),exhausted=await fixture('TranslationValidationFailed',3),catalog=await fixture('TranslationValidationFailed',1,'jav321'),input=await fixture('TranslationValidationFailed:input_limit'),paused=await fixture('TranslationValidationFailed',1,'saved-text','paused');
  assert.equal(await recoverSavedTextValidationRetries(env),1);
  const task=await db.prepare('SELECT status,attempts,next_retry_at FROM metadata_tasks WHERE job_id=?').bind(eligible).first<{status:string;attempts:number;next_retry_at:number}>();
  assert.equal(task?.status,'scoped_lookup_failed');assert.equal(task?.attempts,1);assert.ok(task!.next_retry_at>0&&task!.next_retry_at<=now());
  assert.equal(await recoverSavedTextValidationRetries(env),0);
  for(const id of [exhausted,catalog,input,paused])assert.equal(await db.prepare('SELECT next_retry_at FROM metadata_tasks WHERE job_id=?').bind(id).first('next_retry_at'),0);
  assert.equal(await db.prepare('SELECT metadata FROM jobs WHERE id=?').bind(eligible).first('metadata'),saved,'Rejected output never replaces saved metadata.');
  await db.prepare('UPDATE metadata_preferences SET auto_fetch_new=0 WHERE id=1').run();await fixture();assert.equal(await recoverSavedTextValidationRetries(env),0);
});
