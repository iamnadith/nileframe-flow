import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {Hono} from 'hono';
import {connect,database} from '../src/server/database';
import {app} from '../src/server/index';
import {digest,now} from '../src/server/security';
import {workerTasks,metadataRoutes} from '../src/server/tasks';
import {metadataScopes,metadataClaimableSql,metadataClaimableTimes} from '../src/server/metadata-scope';
import type {ContextEnv,Env} from '../src/server/types';

test('scope capabilities are a closed set',()=>{
  assert.deepEqual(metadataScopes("jav321,saved-text,avdanyu,anything,' OR true --,jav321"),['jav321','saved-text','avdanyu']);
  assert.deepEqual(metadataScopes(undefined),[]);assert.deepEqual(metadataScopes('JAV321'),[]);
});

test('old and new worker APIs cannot cross scoped generations',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL);
  const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='text_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
  const migration=connect(url.href),db=database(url.href,8),env={DB:db} as Env;
  t.after(async()=>{await db.close();await migration.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await migration`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())await migration.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  await db.prepare("INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('connection','https://hub.test','s','Sample','unused',0)").run();
  await db.prepare("INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('panel','connection','Panel','https://panel.test',?,'admin')").bind(crypto.randomUUID()).run();

  await db.prepare("INSERT INTO accounts(id,login,token,updated_at) VALUES('account','fixture','unused',0)").run();
  const api=new Hono<ContextEnv>();api.use('*',async(c,next)=>{c.set('account','account');c.set('workerRun',null);await next();});api.route('/',workerTasks);api.route('/',metadataRoutes);
  const call=(path:string,body:unknown={},scope?:string)=>api.request(path,{method:'POST',headers:{'Content-Type':'application/json',...(scope?{'X-Flow-Metadata-Scopes':scope}:{})},body:JSON.stringify(body)},env);
  async function fixture(scope:string|null,status:string){
    const id=crypto.randomUUID(),task=crypto.randomUUID();
    await db.prepare(`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,reference_code,panel_id,status,stage,media_id,metadata,metadata_version,metadata_status,available_at,created_at,updated_at)
      VALUES(?,?,?,?,'https://jable.tv/videos/test/','highest','Source','TEST-001','panel','completed','completed',?,'{"automatic":true,"patch":{"referenceCode":"TEST-001"}}',2,'synced',0,0,0)`)
      .bind(id,crypto.randomUUID(),crypto.randomUUID(),id,'media-'+id).run();
    await db.prepare('INSERT INTO metadata_tasks(id,job_id,status,provider_scope,created_at) VALUES(?,?,?,?,0)').bind(task,id,status,scope).run();return {id,task};
  }
  const scoped=await fixture('jav321','scoped_queued');
  assert.equal((await (await call('/metadata/claim')).json()).task,null);
  assert.equal((await (await call('/metadata/claim',{},'saved-text')).json()).task,null);
  // Exact legacy claim predicate also cannot see private states during rollout.
  assert.equal(await db.prepare("SELECT id FROM metadata_tasks WHERE status='queued' OR status='running' AND lease_until<0").first(),null);
  const claimed=(await (await call('/metadata/claim',{},'jav321')).json()).task;
  assert.equal(claimed.id,scoped.task);assert.deepEqual(claimed.lookupProviders,['jav321']);
  assert.equal(await db.prepare('SELECT status FROM metadata_tasks WHERE id=?').bind(scoped.task).first('status'),'scoped_running');
  assert.equal((await (await api.request('/jobs/'+scoped.id+'/metadata',{},env)).json()).task.status,'running');
  const body={claimToken:claimed.claimToken,candidates:[],errors:[{provider:'jav321',error:'HTTP 404'}]};
  assert.equal((await call('/metadata/'+scoped.task+'/result',body)).status,409);
  assert.equal((await call('/metadata/'+scoped.task+'/result',body,'saved-text')).status,409);
  assert.equal((await call('/metadata/'+scoped.task+'/result',body,'jav321')).status,200);
  assert.equal(await db.prepare('SELECT status FROM metadata_tasks WHERE id=?').bind(scoped.task).first('status'),'scoped_lookup_failed');
  await assert.rejects(db.prepare("UPDATE metadata_tasks SET status='queued' WHERE id=?").bind(scoped.task).run(),/scope_state_check/);
  // Old maintenance cannot see or requeue a scoped terminal state.
  assert.equal((await db.prepare("UPDATE metadata_tasks SET status='queued' WHERE status IN ('lookup_failed','no_match') AND next_retry_at>0").run()).meta.changes,0);
  const legacy=await fixture(null,'queued');assert.equal((await (await call('/metadata/claim')).json()).task.id,legacy.task);
  await db.prepare("UPDATE metadata_tasks SET status=CASE WHEN provider_scope IS NULL THEN 'approved' ELSE 'scoped_approved' END").run();
  const mixed=await fixture('saved-text','scoped_queued');
  const workerToken='w'.repeat(43);
  await db.prepare("INSERT INTO worker_credentials(hash,account_id,expires_at) VALUES(?,'account',?)").bind(await digest(workerToken),now()+3600).run();
  await db.prepare('UPDATE jobs SET metadata_synced_version=metadata_version').run();
  const actual=(path:string,scope?:string,body?:unknown)=>app.request('https://flow.test/api/worker'+path,{method:body?'POST':'GET',headers:{authorization:'Bearer '+workerToken,'Content-Type':'application/json',...(scope?{'X-Flow-Metadata-Scopes':scope}:{})},...(body?{body:JSON.stringify(body)}:{})},env);
  for(const scope of [undefined,'jav321','saved-text']){
    assert.equal((await (await actual('/work-state',scope)).json()).hasWork,scope==='saved-text');
    assert.equal((await (await actual('/claim',scope,{workerId:'fixture'})).json()).hasAuxiliary,scope==='saved-text');
  }

  for(const scope of [undefined,'jav321','saved-text']){
    const header=scope;
    const ready=await db.prepare(`SELECT EXISTS(SELECT 1 FROM metadata_tasks t WHERE ${metadataClaimableSql(header)}) AS ready`).bind(...metadataClaimableTimes(header,9999999999)).first('ready');
    assert.equal(ready,scope==='saved-text');
  }
  assert.equal((await (await api.request('/jobs/'+mixed.id+'/metadata',{},env)).json()).task.status,'queued');
  await db.prepare("UPDATE worker_credentials SET run_id='scoped-run' WHERE hash=?").bind(await digest(workerToken)).run();
  await db.prepare("UPDATE metadata_tasks SET status='scoped_running',account_id='account',run_id='scoped-run',lease_until=?,attempts=1 WHERE id=?").bind(now()+300,mixed.task).run();
  assert.equal((await actual('/retire',undefined,{})).status,200);
  assert.equal(await db.prepare('SELECT status FROM metadata_tasks WHERE id=?').bind(mixed.task).first('status'),'scoped_queued');

});

test('rolling migration fences old callbacks and repairs only unsupported finite Jav321 work',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL);
  const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='text_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
  const migration=connect(url.href),db=database(url.href,8);
  t.after(async()=>{await db.close();await migration.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await migration`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')&&name<'0035').sort())await migration.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  await db.prepare("INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('connection','https://hub.test','s','Sample','unused',0)").run();
  await db.prepare("INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('panel','connection','Panel','https://panel.test',?,'admin')").bind(crypto.randomUUID()).run();


  const fixtures=new Map<string,{id:string;task:string}>();
  async function add(name:string,status='approved',options:{error?:string;manual?:boolean;evidence?:boolean;jobStatus?:string;review?:number}={}){
    const id=crypto.randomUUID(),task=crypto.randomUUID();
    const data={automatic:!options.manual,patch:{referenceCode:'TEST-001',title:'Saved title'},projectData:options.evidence?{providerData:{jav321:{referenceCode:'TEST-001'}}}:{}};
    await db.prepare(`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,reference_code,panel_id,status,stage,media_id,metadata,metadata_version,metadata_status,available_at,created_at,updated_at)
      VALUES(?,?,?,?,'https://jable.tv/videos/test/','highest','Source','TEST-001','panel',?,'completed',?,?,2,'synced',0,0,0)`)
      .bind(id,crypto.randomUUID(),crypto.randomUUID(),id,options.jobStatus??'completed','media-'+id,JSON.stringify(data)).run();
    await db.prepare(`INSERT INTO metadata_tasks(id,job_id,status,provider_scope,attempts,claim_hash,lease_until,error,require_review,created_at) VALUES(?,?,?,'jav321',2,'old-claim',9999999999,?,?,0)`)
      .bind(task,id,status,options.error??null,options.review??0).run();fixtures.set(name,{id,task});
  }
  await add('unsupported','lookup_failed',{error:'[{"provider":"source-identifier","error":"Not verified"}]'});
  await add('real404','lookup_failed',{error:'[{"provider":"jav321","error":"HTTP 404"}]'});
  await add('evidence','approved',{evidence:true});await add('manual','approved',{manual:true});
  await add('paused','approved',{jobStatus:'paused'});await add('review','review',{review:1});await add('active','running');
  const script=await readFile(new URL('../migrations/0035_scoped_metadata_rollout.sql',import.meta.url),'utf8');await migration.unsafe(script).simple();
  for(const [name,{task}] of fixtures){
    const row=await db.prepare('SELECT status,attempts,claim_hash FROM metadata_tasks WHERE id=?').bind(task).first<{status:string;attempts:number;claim_hash:string|null}>();assert.ok(row);
    assert.equal(row.claim_hash,null);
    assert.equal(row.status,name==='unsupported'||name==='active'?'scoped_queued':name==='review'?'scoped_review':name==='real404'?'scoped_lookup_failed':'scoped_approved');
    assert.equal(row.attempts,name==='unsupported'?0:2);
  }
  assert.equal(await db.prepare("SELECT id FROM metadata_tasks WHERE status='queued' OR status='running'").first(),null);
  await assert.rejects(db.prepare("UPDATE metadata_tasks SET status='queued' WHERE id=?").bind(fixtures.get('active')!.task).run(),/scope_state_check/);
  await db.prepare("UPDATE metadata_tasks SET status='scoped_lookup_failed',error='[{\"provider\":\"jav321\",\"error\":\"HTTP 404\"}]',attempts=1 WHERE id=?").bind(fixtures.get('unsupported')!.task).run();
  // New automatic scans cannot renew a completed source generation merely because fields remain absent.
  const oldRequeue=await db.prepare("UPDATE metadata_tasks SET status='queued' WHERE status IN ('lookup_failed','no_match') AND next_retry_at>0").run();assert.equal(oldRequeue.meta.changes,0);
});
