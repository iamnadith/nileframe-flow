import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {Hono} from 'hono';
import {connect,database} from '../src/server/database';
import {queueAvdanyuMetadata} from '../src/server/metadata-avdanyu';
import {scheduleDeferredMetadata} from '../src/server/metadata-retry';
import {reconcileAutomaticMetadata} from '../src/server/metadata-auto';
import {workerTasks} from '../src/server/tasks';
import {metadataCandidate,verifiedCandidate} from '../src/server/metadata-auto-policy';
import {metadataContentIdentity,metadataContentIdentityHash} from '../src/server/metadata-content-identity';
import {now} from '../src/server/security';
import type {ContextEnv,Env} from '../src/server/types';

const referenceCode='TEST-001';
const proof={provider:'r18dev',referenceCode,sourceUrl:'https://r18.dev/videos/vod/movies/detail/-/combined=h_123test00001/json',fetchedAt:'2026-01-01T00:00:00.000Z'};
const saved=(count=0)=>({automatic:true,patch:{referenceCode,title:'Current title',performers:Array.from({length:count},(_,i)=>'Person '+i)},
  provenance:{referenceCode:proof,title:proof,performers:proof},projectData:{presentation:{language:'en',formatVersion:7,untranslatedFields:['performers']},
    cast:[{name:'Native credit',englishAvailable:false}],performerLookups:[{status:'unavailable'}]}});
const incoming=()=>{
  const source={...proof,provider:'avdanyu',sourceUrl:'https://avdanyuwiki.com/works/h_123test00001'};
  return metadataCandidate.parse({provider:'avdanyu',referenceCode,patch:{referenceCode,title:'Other title',studio:'Additional studio'},
    provenance:{referenceCode:source,title:source,studio:source},projectData:{contentId:'h_123test00001',presentation:{language:'en',formatVersion:7}}});
};
function edition(contentId:string){
  const value=saved();
  for(const field of ['referenceCode','title','performers'] as const)value.provenance[field]={...proof,sourceUrl:proof.sourceUrl.replace('h_123test00001',contentId)};
  return value;
}

test('AVDanyu candidates accept only the configured HTTPS hosts',()=>{
  assert.equal(verifiedCandidate(incoming(),referenceCode),true);
  for(const origin of ['http://avdanyuwiki.com','https://avdanyuwiki.com.evil.test','https://user:password@avdanyuwiki.com','https://avdanyuwiki.com:444']){
    const value=incoming();for(const field of Object.keys(value.provenance))value.provenance[field].sourceUrl=origin+'/works/test';
    assert.equal(verifiedCandidate(value,referenceCode),false);
  }
});

test('finite scoped AVDanyu generations use disposable PostgreSQL',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL);
  const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='avdanyu_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
  const sql=connect(url.href),db=database(url.href,8),env={DB:db} as Env;
  t.after(async()=>{await db.close();await sql.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await sql`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')&&name<'0036').sort())
    await sql.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  await db.prepare("INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('connection','https://hub.test','s','Sample','unused',0)").run();
  await db.prepare("INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('panel','connection','Panel','https://panel.test',?,'admin')").bind(crypto.randomUUID()).run();
  await db.prepare("INSERT INTO accounts(id,login,token,updated_at) VALUES('account','fixture','unused',0)").run();
  const api=new Hono<ContextEnv>();api.use('*',async(c,next)=>{c.set('account','account');c.set('workerRun',null);await next();});api.route('/',workerTasks);
  const call=(path:string,body:unknown={},scope='avdanyu',currentEnv=env)=>api.request(path,{method:'POST',headers:{'Content-Type':'application/json','X-Flow-Metadata-Scopes':scope},body:JSON.stringify(body)},currentEnv);
  async function fixture(data:unknown=saved(),status='completed'){
    // Keep each subcase isolated while retaining the same migrated schema.
    await db.prepare('UPDATE jobs SET panel_deleted_at=1').run();
    await db.prepare('UPDATE metadata_preferences SET auto_fetch_new=1 WHERE id=1').run();
    const id=crypto.randomUUID();
    await db.prepare(`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,reference_code,panel_id,status,stage,media_id,metadata,metadata_version,metadata_synced_version,metadata_status,available_at,created_at,updated_at)
      VALUES(?,?,?,?,'https://jable.tv/videos/test/','highest','Source',?,'panel',?,'registered',?,?,2,2,'partial',0,0,0)`)
      .bind(id,crypto.randomUUID(),crypto.randomUUID(),id,referenceCode,status,'media-'+id,JSON.stringify(data)).run();return id;
  }
  const legacy=await fixture();
  await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,provider_scope,attempts,created_at) VALUES('legacy',?,'scoped_lookup_failed','jav321',2,0)").bind(legacy).run();
  await assert.rejects(db.prepare("UPDATE metadata_tasks SET provider_scope='avdanyu' WHERE id='legacy'").run(),/provider_scope_check/);
  await sql.unsafe(await readFile(new URL('../migrations/0036_avdanyu_metadata.sql',import.meta.url),'utf8')).simple();
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')&&name>'0036_avdanyu_metadata.sql').sort())
    await sql.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  assert.deepEqual(await db.prepare("SELECT status,provider_scope,attempts FROM metadata_tasks WHERE id='legacy'").first(),{status:'scoped_lookup_failed',provider_scope:'jav321',attempts:2});
  await assert.rejects(db.prepare("UPDATE metadata_tasks SET provider_scope='unknown' WHERE id='legacy'").run(),/provider_scope_check/);
  await assert.rejects(db.prepare("UPDATE metadata_tasks SET provider_scope='avdanyu',status='queued' WHERE id='legacy'").run(),/scope_state_check/);

  await t.test('every cast size queues once; refreshed proof time does not renew the budget',async()=>{
    for(const size of [0,1,128]){
      const id=await fixture(saved(size));assert.equal(await queueAvdanyuMetadata(env),1);
      assert.equal(await db.prepare('SELECT provider_scope FROM metadata_tasks WHERE job_id=?').bind(id).first('provider_scope'),'avdanyu');
      await db.prepare("UPDATE metadata_tasks SET status='scoped_lookup_failed',attempts=3 WHERE job_id=?").bind(id).run();
      const value=saved(size);value.provenance.referenceCode.fetchedAt='2026-01-02T00:00:00.000Z';
      await db.prepare('UPDATE jobs SET metadata=? WHERE id=?').bind(JSON.stringify(value),id).run();
      assert.equal(await queueAvdanyuMetadata(env),0);
      assert.equal(await db.prepare('SELECT attempts FROM metadata_tasks WHERE job_id=?').bind(id).first('attempts'),3);
    }
  });
  await t.test('manual, unavailable, unsynced, conflicting and active work stays untouched',async()=>{
    for(const change of ["status='paused'","status='cancelled'","status='running'","panel_deleted_at=1","media_id=NULL","metadata_status='conflict'","metadata_synced_version=1"]){
      const id=await fixture();await db.prepare('UPDATE jobs SET '+change+' WHERE id=?').bind(id).run();assert.equal(await queueAvdanyuMetadata(env),0,change);
    }
    await fixture({...saved(),automatic:false});assert.equal(await queueAvdanyuMetadata(env),0);
    const id=await fixture();await db.prepare('UPDATE metadata_preferences SET auto_fetch_new=0 WHERE id=1').run();assert.equal(await queueAvdanyuMetadata(env),0);
    await db.prepare('UPDATE metadata_preferences SET auto_fetch_new=1 WHERE id=1').run();
    for(const [status,review] of [['scoped_running',0],['scoped_review',0],['scoped_approved',1]] as const){
      await db.prepare('DELETE FROM metadata_tasks WHERE job_id=?').bind(id).run();
      await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,provider_scope,require_review,created_at) VALUES(?,?,?,'jav321',?,0)").bind(crypto.randomUUID(),id,status,review).run();
      assert.equal(await queueAvdanyuMetadata(env),0,status);
    }
  });
  await t.test('concurrent scans create one generation and roll back stale snapshots',async()=>{
    const id=await fixture();assert.equal((await Promise.all([queueAvdanyuMetadata(env),queueAvdanyuMetadata(env)])).reduce((a,b)=>a+b,0),1);
    assert.equal(await db.prepare('SELECT count(*)::int AS n FROM metadata_tasks WHERE job_id=?').bind(id).first('n'),1);
    await fixture();
    const stale={...env,DB:{...db,async batch(statements:Parameters<typeof db.batch>[0]){
      await db.prepare("UPDATE jobs SET metadata_status='conflict' WHERE panel_deleted_at=0").run();return db.batch(statements);
    }}} as Env;
    assert.equal(await queueAvdanyuMetadata(stale),0);
    assert.equal(await db.prepare('SELECT avdanyu_lookup_hash FROM jobs WHERE panel_deleted_at=0').first('avdanyu_lookup_hash'),null);
  });
  await t.test('fair scans advance past invalid proofs, and a new exact content ID starts one new generation',async()=>{
    const invalid=await fixture({automatic:true,patch:{referenceCode},projectData:{contentId:'guessed'}});
    const id=await fixture();await db.prepare('UPDATE jobs SET panel_deleted_at=0 WHERE id=?').bind(invalid).run();
    await db.prepare('UPDATE jobs SET avdanyu_checked_at=1 WHERE id=?').bind(id).run();
    assert.equal(await queueAvdanyuMetadata(env,1),0);assert.equal(await queueAvdanyuMetadata(env,1),1);
    assert.equal(await db.prepare('SELECT avdanyu_lookup_hash FROM jobs WHERE id=?').bind(invalid).first('avdanyu_lookup_hash'),null);
    await db.prepare("UPDATE metadata_tasks SET status='scoped_no_match',attempts=1 WHERE job_id=?").bind(id).run();
    const value=saved();value.provenance.referenceCode={...proof,sourceUrl:proof.sourceUrl.replace('h_123test00001','h_123test00002')};
    value.provenance.title=value.provenance.referenceCode;value.provenance.performers=value.provenance.referenceCode;
    await db.prepare('UPDATE jobs SET metadata=? WHERE id=?').bind(JSON.stringify(value),id).run();
    assert.equal(await queueAvdanyuMetadata(env,50),1);
    assert.equal(await db.prepare('SELECT attempts FROM metadata_tasks WHERE job_id=?').bind(id).first('attempts'),0);
    assert.equal(await queueAvdanyuMetadata(env,50),0);
  });
  await t.test('old workers cannot claim or callback, 403 is terminal and temporary errors stay bounded',async()=>{
    const id=await fixture();assert.equal(await queueAvdanyuMetadata(env),1);
    for(const scope of ['', 'jav321,saved-text'])assert.equal((await (await call('/metadata/claim',{},scope)).json()).task,null);
    const {task}=await (await call('/metadata/claim')).json();assert.equal(task.jobId,id);assert.deepEqual(task.lookupProviders,['avdanyu']);
    assert.equal(task.contentIdentity.contentId,'h_123test00001');assert.equal(task.contentIdentity.provider,'r18dev');
    const body={claimToken:task.claimToken,candidates:[],errors:[{provider:'avdanyu',error:'HTTP 403'}]};
    assert.equal((await call('/metadata/'+task.id+'/result',body,'jav321,saved-text')).status,409);
    assert.equal((await call('/metadata/'+task.id+'/result',body)).status,200);
    assert.deepEqual(await db.prepare('SELECT status,next_retry_at,attempts FROM metadata_tasks WHERE id=?').bind(task.id).first(),{status:'scoped_lookup_failed',next_retry_at:0,attempts:1});
    assert.equal(await queueAvdanyuMetadata(env),0);await scheduleDeferredMetadata(env);
    assert.equal((await (await call('/metadata/claim')).json()).task,null);
    await fixture();await queueAvdanyuMetadata(env);
    const retry=(await (await call('/metadata/claim')).json()).task;
    assert.equal((await call('/metadata/'+retry.id+'/result',{claimToken:retry.claimToken,candidates:[],errors:[{provider:'avdanyu',error:'HTTP 503'}]})).status,200);
    assert.ok((await db.prepare('SELECT next_retry_at FROM metadata_tasks WHERE id=?').bind(retry.id).first<number>('next_retry_at'))!>now());
    await db.prepare("UPDATE metadata_tasks SET status='scoped_queued',attempts=2,next_retry_at=0 WHERE id=?").bind(retry.id).run();
    const last=(await (await call('/metadata/claim')).json()).task;
    await call('/metadata/'+last.id+'/result',{claimToken:last.claimToken,candidates:[],errors:[{provider:'avdanyu',error:'HTTP 503'}]});
    assert.equal(await db.prepare('SELECT next_retry_at FROM metadata_tasks WHERE id=?').bind(last.id).first('next_retry_at'),0);
  });
  await t.test('supplemental callback preserves fields and cannot rebudget untranslated credits',async()=>{
    const id=await fixture();await queueAvdanyuMetadata(env);const {task}=await (await call('/metadata/claim')).json();
    const response=await call('/metadata/'+task.id+'/result',{claimToken:task.claimToken,candidates:[incoming()]});assert.equal(response.status,200);assert.equal((await response.json()).autoApproved,true);
    const record=JSON.parse((await db.prepare('SELECT metadata FROM jobs WHERE id=?').bind(id).first<string>('metadata'))!);
    assert.equal(record.patch.title,'Current title');assert.equal(record.patch.studio,'Additional studio');
    await db.prepare("UPDATE jobs SET status='completed',metadata_synced_version=metadata_version,metadata_status='partial' WHERE id=?").bind(id).run();
    await scheduleDeferredMetadata(env);assert.equal(await queueAvdanyuMetadata(env),0);
    assert.equal(await db.prepare('SELECT status FROM metadata_tasks WHERE id=?').bind(task.id).first('status'),'scoped_approved');
  });
  await t.test('late pause, manual review and conflicts block callbacks and later reconciliation',async()=>{
    for(const change of ["status='paused'","metadata_status='conflict'","panel_deleted_at=1","metadata=replace(metadata,'\"automatic\":true','\"automatic\":false')"]){
      const id=await fixture();await queueAvdanyuMetadata(env);const {task}=await (await call('/metadata/claim')).json();
      await db.prepare('UPDATE jobs SET '+change+' WHERE id=?').bind(id).run();
      assert.equal((await call('/metadata/'+task.id+'/result',{claimToken:task.claimToken,candidates:[incoming()]})).status,200);
      assert.equal(await db.prepare('SELECT metadata_version FROM jobs WHERE id=?').bind(id).first('metadata_version'),2);
      assert.equal((await reconcileAutomaticMetadata(env)).approved,0);
    }
    const id=await fixture();await queueAvdanyuMetadata(env);const {task}=await (await call('/metadata/claim')).json();
    await db.prepare('UPDATE metadata_tasks SET require_review=1 WHERE id=?').bind(task.id).run();
    await call('/metadata/'+task.id+'/result',{claimToken:task.claimToken,candidates:[incoming()]});
    assert.equal(await db.prepare('SELECT metadata_version FROM jobs WHERE id=?').bind(id).first('metadata_version'),2);
    assert.equal((await reconcileAutomaticMetadata(env)).approved,0);
  });
  await t.test('turning automatic fetch off prevents claiming and late approval',async()=>{
    const id=await fixture();await queueAvdanyuMetadata(env);
    await db.prepare('UPDATE metadata_preferences SET auto_fetch_new=0 WHERE id=1').run();
    assert.equal((await (await call('/metadata/claim')).json()).task,null);
    await db.prepare('UPDATE metadata_preferences SET auto_fetch_new=1 WHERE id=1').run();
    const {task}=await (await call('/metadata/claim')).json();
    await db.prepare('UPDATE metadata_preferences SET auto_fetch_new=0 WHERE id=1').run();
    await call('/metadata/'+task.id+'/result',{claimToken:task.claimToken,candidates:[incoming()]});
    assert.equal(await db.prepare('SELECT metadata_version FROM jobs WHERE id=?').bind(id).first('metadata_version'),2);
    assert.equal((await reconcileAutomaticMetadata(env)).approved,0);
  });
  await t.test('a changed CID before claim settles old work without exposing a lookup and queues the new identity once',async()=>{
    const id=await fixture();await queueAvdanyuMetadata(env);
    const value=JSON.stringify(edition('h_123test00002'));
    await db.prepare('UPDATE jobs SET metadata=?,metadata_version=3,metadata_synced_version=3 WHERE id=?').bind(value,id).run();
    assert.equal((await (await call('/metadata/claim')).json()).task,null);
    assert.equal(await db.prepare('SELECT status FROM metadata_tasks WHERE job_id=?').bind(id).first('status'),'scoped_no_match');
    assert.equal(await queueAvdanyuMetadata(env),1);assert.equal(await queueAvdanyuMetadata(env),0);
    const {task}=await (await call('/metadata/claim')).json();assert.equal(task.contentIdentity.contentId,'h_123test00002');
  });
  await t.test('a changed CID in flight rejects the old candidate and permits exactly one new generation',async()=>{
    const id=await fixture();await queueAvdanyuMetadata(env);const {task}=await (await call('/metadata/claim')).json();
    await db.prepare('UPDATE jobs SET metadata=?,metadata_version=3,metadata_synced_version=3 WHERE id=?').bind(JSON.stringify(edition('h_123test00002')),id).run();
    const response=await call('/metadata/'+task.id+'/result',{claimToken:task.claimToken,candidates:[incoming()],errors:[{provider:'avdanyu',error:'HTTP 503'}]});
    assert.equal(response.status,200);assert.equal((await response.json()).accepted,0);
    assert.equal(await db.prepare('SELECT metadata_version FROM jobs WHERE id=?').bind(id).first('metadata_version'),3);
    assert.deepEqual(await db.prepare('SELECT status,next_retry_at FROM metadata_tasks WHERE id=?').bind(task.id).first(),{status:'scoped_no_match',next_retry_at:0});
    assert.equal(await queueAvdanyuMetadata(env),1);assert.equal(await queueAvdanyuMetadata(env),0);
    const fresh=(await (await call('/metadata/claim')).json()).task;assert.equal(fresh.contentIdentity.contentId,'h_123test00002');
  });
  await t.test('missing or wrong candidate CID cannot approve even with valid reference and source provenance',async()=>{
    for(const contentId of [undefined,'h_123test99999']){
      const id=await fixture();await queueAvdanyuMetadata(env);const {task}=await (await call('/metadata/claim')).json();
      const value=incoming();value.projectData.contentId=contentId;
      const response=await call('/metadata/'+task.id+'/result',{claimToken:task.claimToken,candidates:[value]});
      assert.equal(response.status,200);assert.equal((await response.json()).accepted,0);
      assert.equal(await db.prepare('SELECT metadata_version FROM jobs WHERE id=?').bind(id).first('metadata_version'),2);
      assert.equal(await queueAvdanyuMetadata(env),0);
    }
  });
  await t.test('reconciliation settles stale queued hashes and candidate CIDs without applying old cast',async()=>{
    for(const change of ['source','candidate']){
      const id=await fixture();await queueAvdanyuMetadata(env);const {task}=await (await call('/metadata/claim')).json();
      await db.prepare("UPDATE metadata_tasks SET status='scoped_review' WHERE id=?").bind(task.id).run();
      const value=incoming();if(change==='candidate')value.projectData.contentId='h_123test99999';
      await db.prepare('INSERT INTO metadata_candidates(id,job_id,provider,reference_code,data,provenance,created_at) VALUES(?,?,?,?,?,?,?)')
        .bind(crypto.randomUUID(),id,'avdanyu',referenceCode,JSON.stringify({patch:value.patch,projectData:value.projectData}),JSON.stringify(value.provenance),now()+1).run();
      if(change==='source')await db.prepare('UPDATE jobs SET metadata=? WHERE id=?').bind(JSON.stringify(edition('h_123test00002')),id).run();
      assert.equal((await reconcileAutomaticMetadata(env)).approved,0);
      assert.equal(await db.prepare('SELECT metadata_version FROM jobs WHERE id=?').bind(id).first('metadata_version'),2);
      assert.equal(await db.prepare('SELECT status FROM metadata_tasks WHERE id=?').bind(task.id).first('status'),'scoped_no_match');
      assert.equal(await queueAvdanyuMetadata(env),change==='source'?1:0);
    }
  });
  await t.test('claim settlement compares the exact current metadata snapshot and marker',async()=>{
    const id=await fixture();await queueAvdanyuMetadata(env);
    await db.prepare('UPDATE jobs SET metadata=? WHERE id=?').bind(JSON.stringify(edition('h_123test00002')),id).run();
    const race={...env,DB:{...db,async batch(statements:Parameters<typeof db.batch>[0]){
      const metadata=JSON.stringify(edition('h_123test00003'));
      const hash=await metadataContentIdentityHash(metadataContentIdentity(metadata,referenceCode));
      await db.prepare('UPDATE jobs SET metadata=?,avdanyu_lookup_hash=?,metadata_version=3,metadata_synced_version=3 WHERE id=?').bind(metadata,hash,id).run();
      return db.batch(statements);
    }}} as Env;
    assert.equal((await (await call('/metadata/claim',{},'avdanyu',race)).json()).task,null);
    assert.equal(await db.prepare('SELECT status FROM metadata_tasks WHERE job_id=?').bind(id).first('status'),'scoped_running');
  });
  await t.test('a current CID candidate reconciles once while a racing marker change blocks promotion',async()=>{
    for(const race of [false,true]){
      const id=await fixture();await queueAvdanyuMetadata(env);const {task}=await (await call('/metadata/claim')).json();
      await db.prepare("UPDATE metadata_tasks SET status='scoped_review' WHERE id=?").bind(task.id).run();
      const value=incoming();
      await db.prepare('INSERT INTO metadata_candidates(id,job_id,provider,reference_code,data,provenance,created_at) VALUES(?,?,?,?,?,?,?)')
        .bind(crypto.randomUUID(),id,'avdanyu',referenceCode,JSON.stringify({patch:value.patch,projectData:value.projectData}),JSON.stringify(value.provenance),now()+1).run();
      const currentEnv=race?{...env,DB:{...db,async batch(statements:Parameters<typeof db.batch>[0]){
        await db.prepare('UPDATE jobs SET avdanyu_lookup_hash=? WHERE id=?').bind('f'.repeat(64),id).run();return db.batch(statements);
      }}} as Env:env;
      assert.equal((await reconcileAutomaticMetadata(currentEnv)).approved,race?0:1);
      assert.equal(await db.prepare('SELECT metadata_version FROM jobs WHERE id=?').bind(id).first('metadata_version'),race?2:3);
      if(!race)assert.equal((await reconcileAutomaticMetadata(env)).approved,0);
    }
  });
  await t.test('callback approval and settlement both compare the queued marker under the lock',async()=>{
    const id=await fixture();await queueAvdanyuMetadata(env);const {task}=await (await call('/metadata/claim')).json();
    const race={...env,DB:{...db,async batch(statements:Parameters<typeof db.batch>[0]){
      await db.prepare('UPDATE jobs SET avdanyu_lookup_hash=? WHERE id=?').bind('f'.repeat(64),id).run();return db.batch(statements);
    }}} as Env;
    const response=await call('/metadata/'+task.id+'/result',{claimToken:task.claimToken,candidates:[incoming()]},'avdanyu',race);
    assert.equal(response.status,409);
    assert.equal(await db.prepare('SELECT metadata_version FROM jobs WHERE id=?').bind(id).first('metadata_version'),2);
    assert.equal(await db.prepare('SELECT status FROM metadata_tasks WHERE id=?').bind(task.id).first('status'),'scoped_running');
  });
});
