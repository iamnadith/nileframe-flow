import test from 'node:test';
import assert from 'node:assert/strict';
import {hasDeferredMetadata} from '../src/server/metadata-retry';
import {scheduleDeferredMetadata} from '../src/server/metadata-retry';
import {readFile,readdir} from 'node:fs/promises';
import {connect,database} from '../src/server/database';
import {now} from '../src/server/security';
import type {Env} from '../src/server/types';
test('automatic retry requires an actual source-backed language gap',()=>{
  const record={automatic:true,patch:{},projectData:{translationPending:['semanticDescription'],original:{semanticDescription:'Source synopsis'}}};
  assert.equal(hasDeferredMetadata(JSON.stringify(record)),true);
  assert.equal(hasDeferredMetadata(JSON.stringify({...record,automatic:false})),true); // Existing source-backed gaps also recover when automation is enabled.
  assert.equal(hasDeferredMetadata(JSON.stringify({...record,patch:{semanticDescription:'Existing English synopsis'}})),false);
  assert.equal(hasDeferredMetadata(JSON.stringify({automatic:true,projectData:{completeness:{missingFields:['series','director','performers']}}})),false);
  assert.equal(hasDeferredMetadata('invalid'),false);
  assert.equal(hasDeferredMetadata(JSON.stringify({automatic:true,projectData:{cast:[{englishAvailable:false}],performerLookups:[{status:'deferred'}]}})),true);
  assert.equal(hasDeferredMetadata(JSON.stringify({...record,patch:{semanticDescription:''},provenance:{semanticDescription:{provider:'manual'}}})),false);
  assert.equal(hasDeferredMetadata(JSON.stringify({...record,patch:{semanticDescription:''}})),false);
  assert.equal(hasDeferredMetadata(JSON.stringify({patch:{performers:['My chosen cast']},projectData:{cast:[{englishAvailable:false}],performerLookups:[{status:'deferred'}]}})),false);
  for(const title of ['Published ** title','Published ●● title','Published ■■ title','Published [censored] title','Published [REDACTED] title']){
    assert.equal(hasDeferredMetadata(JSON.stringify({patch:{title},provenance:{title:{provider:'r18dev'}}})),true);
    assert.equal(hasDeferredMetadata(JSON.stringify({patch:{title},provenance:{title:{provider:'manual'}}})),false);
    assert.equal(hasDeferredMetadata(JSON.stringify({patch:{title}})),false);
  }
});

test('deferred metadata scheduling and requeueing are bounded and snapshot-fenced in PostgreSQL',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL,'Use a disposable PostgreSQL database.');
  const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='retry_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
  const sql=connect(url.href),db=database(url.href,8),env={DB:db} as Env;
  t.after(async()=>{await db.close();await sql.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await sql`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())
    await sql.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  await db.prepare("INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('connection','https://hub.example.test','sample','Sample','unused',0)").run();
  await db.prepare("INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('panel','connection','Panel','https://panel.example.test',?,'admin')").bind(crypto.randomUUID()).run();
  const sourceGap={automatic:true,patch:{title:'My title'},projectData:{translationPending:['semanticDescription'],original:{semanticDescription:'Published source synopsis'}}};
  async function reset(){await db.prepare("UPDATE metadata_tasks SET status='no_match'").run();await db.prepare('UPDATE metadata_preferences SET auto_fetch_new=1 WHERE id=1').run();}
  async function fixture(metadata:unknown=sourceGap,attempts=1,timer=0){
    const id=crypto.randomUUID(),taskId=crypto.randomUUID();
    await db.prepare(`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,reference_code,panel_id,status,stage,metadata,metadata_status,metadata_version,available_at,created_at,updated_at)
      VALUES(?,?,?,?,'https://jable.tv/videos/retry/','highest','Source title','RETRY-001','panel','completed','completed',?,'partial',1,0,0,0)`)
      .bind(id,crypto.randomUUID(),crypto.randomUUID(),id,JSON.stringify(metadata)).run();
    await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,attempts,next_retry_at,require_review,created_at) VALUES(?,?,'approved',?,?,0,0)")
      .bind(taskId,id,attempts,timer).run();return {id,taskId};
  }
  const task=async(id:string)=>{const row=await db.prepare('SELECT status,attempts,next_retry_at,require_review FROM metadata_tasks WHERE id=?').bind(id).first<{status:string;attempts:number;next_retry_at:number;require_review:number}>();assert.ok(row);return row;};
  await t.test('enabled source gaps schedule after at least one hour without changing attempts or manual values',async()=>{
    await reset();const f=await fixture(),before=now();await scheduleDeferredMetadata(env);
    const row=await task(f.taskId);assert.equal(row.status,'approved');assert.equal(row.attempts,1);assert.ok(row.next_retry_at>=before+3600&&row.next_retry_at<=now()+3600);
    assert.equal(JSON.parse((await db.prepare('SELECT metadata FROM jobs WHERE id=?').bind(f.id).first<string>('metadata'))!).patch.title,'My title');
    const timer=row.next_retry_at;await scheduleDeferredMetadata(env);assert.equal((await task(f.taskId)).next_retry_at,timer);
  });
  await t.test('preference and optional missing fields cannot create retry demand',async()=>{
    await reset();const disabled=await fixture();await db.prepare('UPDATE metadata_preferences SET auto_fetch_new=0 WHERE id=1').run();await scheduleDeferredMetadata(env);
    assert.equal((await task(disabled.taskId)).next_retry_at,0);
    await reset();const optional=await fixture({automatic:true,projectData:{completeness:{missingFields:['series','director','performers']},cast:[]}});await scheduleDeferredMetadata(env);
    assert.equal((await task(optional.taskId)).next_retry_at,0);
    const cleared=await fixture({...sourceGap,patch:{semanticDescription:''}});await scheduleDeferredMetadata(env);assert.equal((await task(cleared.taskId)).next_retry_at,0);
  });
  await t.test('attempts stay capped at three, with later retries spaced farther apart',async()=>{
    await reset();const second=await fixture(sourceGap,2),third=await fixture(sourceGap,3),before=now();await scheduleDeferredMetadata(env);
    assert.ok((await task(second.taskId)).next_retry_at>=before+7200);assert.equal((await task(third.taskId)).next_retry_at,0);
    await db.prepare('UPDATE metadata_tasks SET next_retry_at=? WHERE id=?').bind(now()-1,third.taskId).run();await scheduleDeferredMetadata(env);
    assert.equal((await task(third.taskId)).status,'approved');assert.equal((await task(third.taskId)).next_retry_at,0);
  });
  await t.test('due timers requeue only current source gaps and do not reset attempt counts',async()=>{
    await reset();const f=await fixture(sourceGap,2,now()-1);await scheduleDeferredMetadata(env);
    assert.deepEqual(await task(f.taskId),{status:'queued',attempts:2,next_retry_at:0,require_review:0});
  });
  await t.test('a source-proven masked title is repaired within the same bounded retry budget',async()=>{
    await reset();const f=await fixture({patch:{title:'Published ** title'},provenance:{title:{provider:'r18dev'}}});
    await scheduleDeferredMetadata(env);assert.ok((await task(f.taskId)).next_retry_at>=now()+3599);
    await db.prepare('UPDATE metadata_tasks SET next_retry_at=? WHERE id=?').bind(now()-1,f.taskId).run();await scheduleDeferredMetadata(env);
    assert.equal((await task(f.taskId)).status,'queued');assert.equal((await task(f.taskId)).attempts,1);
  });
  await t.test('stale due timers for repaired, malformed and optional-only metadata are cleared',async()=>{
    await reset();const repaired=await fixture({...sourceGap,patch:{semanticDescription:'Saved English synopsis'}},1,now()-1);
    const optional=await fixture({automatic:true,projectData:{completeness:{missingFields:['series']}}},1,now()-1);
    const malformed=await fixture({automatic:true,projectData:{translationPending:'semanticDescription',presentation:{untranslatedFields:{broken:true}}}},1,now()-1);
    await scheduleDeferredMetadata(env);
    for(const f of [repaired,optional,malformed]){assert.equal((await task(f.taskId)).status,'approved');assert.equal((await task(f.taskId)).next_retry_at,0);}
  });
  await t.test('manual edits between retry read and commit win the metadata snapshot fence',async()=>{
    await reset();const f=await fixture(sourceGap,1,now()-1);let changed=false;
    const racing={...env,DB:{...db,batch:async(statements:Parameters<typeof db.batch>[0])=>{
      if(!changed){changed=true;await db.prepare('UPDATE jobs SET metadata=?,metadata_version=metadata_version+1 WHERE id=?').bind(JSON.stringify({...sourceGap,patch:{semanticDescription:'Concurrent manual synopsis'}}),f.id).run();}
      return db.batch(statements);
    }}} as Env;
    await scheduleDeferredMetadata(racing);assert.equal((await task(f.taskId)).status,'approved');
    await scheduleDeferredMetadata(env);assert.equal((await task(f.taskId)).next_retry_at,0);
  });
  await t.test('stopped or deleted jobs cannot restart from a due metadata timer',async()=>{
    await reset();const paused=await fixture(sourceGap,1,now()-1),deleted=await fixture(sourceGap,1,now()-1);
    await db.prepare("UPDATE jobs SET status='paused' WHERE id=?").bind(paused.id).run();await db.prepare('UPDATE jobs SET panel_deleted_at=? WHERE id=?').bind(now(),deleted.id).run();
    await scheduleDeferredMetadata(env);assert.equal((await task(paused.taskId)).status,'approved');assert.equal((await task(deleted.taskId)).status,'approved');
  });
  await t.test('fifty harmless older records cannot starve a later real gap',async()=>{
    await reset();
    for(let index=0;index<51;index++){
      const settled=await fixture({automatic:true,patch:{title:'Complete title'},projectData:{translationPending:[],cast:[{englishAvailable:true}]}});
      await db.prepare('UPDATE metadata_tasks SET created_at=? WHERE id=?').bind(index,settled.taskId).run();
    }
    const pending=await fixture();await db.prepare('UPDATE metadata_tasks SET created_at=100 WHERE id=?').bind(pending.taskId).run();
    await scheduleDeferredMetadata(env);assert.equal((await task(pending.taskId)).next_retry_at,0);
    assert.equal(await db.prepare("SELECT count(*)::int n FROM metadata_tasks WHERE status='approved' AND auto_checked_at>0").first('n'),50);
    await scheduleDeferredMetadata(env);assert.ok((await task(pending.taskId)).next_retry_at>=now()+3599);
  });
});
