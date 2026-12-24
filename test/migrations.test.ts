import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import test from 'node:test';
import {connect} from '../src/server/database';
import {migrate,MigrationError} from '../scripts/migration-runner';

test('build migrations tolerate inherited timeouts and contention without changing pooled session settings',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL,'Set TEST_DATABASE_URL to a disposable PostgreSQL database.');
  const admin=connect(process.env.TEST_DATABASE_URL);
  await admin`SET client_min_messages='warning'`;
  const cleanup:Array<()=>Promise<void>>=[];
  t.after(async()=>{
    try{for(const close of cleanup)await close();}
    finally{await admin.end();}
  });
  async function fixture(){
    const schema='migration_'+crypto.randomUUID().replaceAll('-','');
    await admin`CREATE SCHEMA ${admin(schema)}`;
    const url=new URL(process.env.TEST_DATABASE_URL!);
    url.searchParams.set('search_path',schema);
    const sql=connect(url.href);
    const other=connect(url.href);
    cleanup.push(async()=>{
      await Promise.all([sql.end(),other.end()]);
      await admin`DROP SCHEMA ${admin(schema)} CASCADE`;
    });
    return {sql,other,url};
  }
  await t.test('English pipeline migration queues legacy automatic metadata without changing manual approvals or identity',async()=>{
    const {sql}=await fixture();
    const names=(await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort();
    const files=await Promise.all(names.map(async name=>({name,sql:await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')})));
    const refreshIndex=files.findIndex(file=>file.name==='0006_english_metadata_refresh.sql');
    assert.ok(refreshIndex>0);await migrate(sql,files.slice(0,refreshIndex));
    await sql`INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('c','https://hub.example.test','u','Sample','',0)`;
    await sql`INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('p','c','Sample','https://panel.example.test','installation','admin')`;
    for(const [id,metadata,status] of [['automatic',{automatic:true,patch:{title:'Original sample'}},'failed'],['manual',{patch:{title:'Manual sample'}},'completed'],['english',{automatic:true,projectData:{presentation:{language:'en',formatVersion:2}}},'completed'],['cancelled',{automatic:true},'cancelled']] as const){
      await sql`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,reference_code,panel_id,metadata,metadata_version,status,available_at,created_at,updated_at)
        VALUES(${id},${'asset-'+id},${'upload-'+id},${id},'https://jable.tv/videos/fixture','highest','Sample','SAMPLE-001','p',${JSON.stringify(metadata)},1,${status},0,0,0)`;
      await sql`INSERT INTO metadata_tasks(id,job_id,status,claim_hash,created_at) VALUES(${'task-'+id},${id},'review','stale',0)`;
    }
    await migrate(sql,files.slice(refreshIndex,refreshIndex+1));
    const rows=await sql`SELECT j.id,j.asset_id,j.upload_id,j.metadata,t.status,t.claim_hash FROM jobs j JOIN metadata_tasks t ON t.job_id=j.id ORDER BY j.id`;
    assert.equal(rows.find(row=>row.id==='automatic')!.status,'queued');assert.equal(rows.find(row=>row.id==='automatic')!.claim_hash,null);
    for(const id of ['manual','english','cancelled'])assert.equal(rows.find(row=>row.id===id)!.status,'review');
    for(const row of rows){assert.equal(row.asset_id,'asset-'+row.id);assert.equal(row.upload_id,'upload-'+row.id);}
    assert.equal(JSON.parse(rows.find(row=>row.id==='manual')!.metadata).patch.title,'Manual sample');
    await migrate(sql,files.slice(refreshIndex+1));
    const refreshed=await sql`SELECT j.id,j.asset_id,j.upload_id,j.metadata,t.status,t.claim_hash,t.run_id FROM jobs j JOIN metadata_tasks t ON t.job_id=j.id ORDER BY j.id`;
    for(const id of ['automatic','english']){
      assert.equal(refreshed.find(row=>row.id===id)!.status,'queued');
      assert.equal(refreshed.find(row=>row.id===id)!.claim_hash,null);
      assert.equal(refreshed.find(row=>row.id===id)!.run_id,null);
    }
    for(const id of ['manual','cancelled'])assert.equal(refreshed.find(row=>row.id===id)!.status,'review');
    for(const row of refreshed){assert.equal(row.asset_id,'asset-'+row.id);assert.equal(row.upload_id,'upload-'+row.id);}
    assert.equal(JSON.parse(refreshed.find(row=>row.id==='manual')!.metadata).patch.title,'Manual sample');
  });
  await t.test('full-cast refresh queues only eligible older automatic records and fences old task claims',async()=>{
    const {sql}=await fixture();
    const names=(await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort();
    const files=await Promise.all(names.map(async name=>({name,sql:await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')})));
    const target=files.findIndex(file=>file.name==='0010_full_cast_metadata_refresh.sql');assert.ok(target>0);
    await migrate(sql,files.slice(0,target));
    await sql`INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('c','https://hub.example.test','u','Sample','',0)`;
    await sql`INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('p','c','Sample','https://panel.example.test','installation','admin')`;
    for(const [id,metadata,version,status] of [
      ['old',{automatic:true,projectData:{presentation:{formatVersion:3}}},2,'completed'],
      ['current',{automatic:true,projectData:{presentation:{formatVersion:4}}},3,'completed'],
      ['manual',{patch:{title:'Manual title'},projectData:{presentation:{formatVersion:3}}},2,'completed'],
      ['reference',{referenceOnly:true},0,'queued'],['cancelled',{automatic:true},1,'cancelled'],
    ] as const){
      await sql`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,reference_code,panel_id,metadata,metadata_version,status,generation,available_at,created_at,updated_at)
        VALUES(${id},${'asset-'+id},${'upload-'+id},${id},'https://jable.tv/videos/sample','highest','Sample','SAMPLE-001','p',${JSON.stringify(metadata)},${version},${status},3,0,0,0)`;
      await sql`INSERT INTO metadata_tasks(id,job_id,status,claim_hash,account_id,run_id,attempts,lease_until,next_retry_at,created_at)
        VALUES(${'task-'+id},${id},'running','old-claim','old-account','old-run',4,9999999999,9999999999,0)`;
    }
    await migrate(sql,files.slice(target));
    const rows=await sql`SELECT j.id,j.asset_id,j.upload_id,j.generation,j.status AS job_status,j.metadata,t.status,t.claim_hash,t.account_id,t.run_id,t.attempts,t.lease_until,t.next_retry_at
      FROM jobs j JOIN metadata_tasks t ON t.job_id=j.id`;
    for(const id of ['old','reference']){
      const row=rows.find(row=>row.id===id)!;assert.equal(row.status,'queued');assert.equal(row.claim_hash,null);assert.equal(row.account_id,null);assert.equal(row.run_id,null);
      assert.equal(Number(row.attempts),0);assert.equal(row.lease_until,null);assert.equal(Number(row.next_retry_at),0);
    }
    for(const id of ['current','manual','cancelled']){const row=rows.find(row=>row.id===id)!;assert.equal(row.status,'running');assert.equal(row.claim_hash,'old-claim');}
    for(const row of rows){assert.equal(row.asset_id,'asset-'+row.id);assert.equal(row.upload_id,'upload-'+row.id);assert.equal(Number(row.generation),3);}
    assert.equal(rows.find(row=>row.id==='cancelled')!.job_status,'cancelled');assert.equal(JSON.parse(rows.find(row=>row.id==='manual')!.metadata).patch.title,'Manual title');
    assert.deepEqual(await migrate(sql,files.slice(target)),[]);
  });
  await t.test('translation budget repair retries only incomplete automatic records and preserves live claims',async()=>{
    const {sql}=await fixture();
    const names=(await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort();
    const files=await Promise.all(names.map(async name=>({name,sql:await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')})));
    const target=files.findIndex(file=>file.name==='0020_metadata_translation_budget.sql');assert.ok(target>0);await migrate(sql,files.slice(0,target));
    await sql`INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('c','https://hub.example.test','u','Sample','',0)`;
    await sql`INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('p','c','Sample','https://panel.example.test','installation','admin')`;
    for(const id of ['automatic','manual','live','complete','cancelled']){
      const metadata={automatic:id!=='manual',patch:{title:'Preserved title'},projectData:{presentation:{formatVersion:7,untranslatedFields:id==='complete'?[]:['semanticDescription']}}};
      await sql`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,reference_code,panel_id,metadata,metadata_version,status,generation,available_at,created_at,updated_at)
        VALUES(${id},${'asset-'+id},${'upload-'+id},${id},'https://source.example.test/video','highest','Sample','SAMPLE-001','p',${JSON.stringify(metadata)},4,${id==='cancelled'?'cancelled':'completed'},7,0,0,0)`;
      await sql`INSERT INTO metadata_tasks(id,job_id,status,claim_hash,attempts,lease_until,created_at) VALUES(${'task-'+id},${id},${id==='live'?'running':'approved'},'original-claim',5,9999999999,0)`;
    }
    await migrate(sql,files.slice(target));
    const rows=await sql`SELECT j.id,j.asset_id,j.upload_id,j.generation,j.metadata,t.status,t.attempts,t.claim_hash FROM jobs j JOIN metadata_tasks t ON t.job_id=j.id`;
    assert.equal(rows.find(row=>row.id==='automatic')!.status,'queued');assert.equal(Number(rows.find(row=>row.id==='automatic')!.attempts),0);
    for(const id of ['manual','live','complete','cancelled']){const row=rows.find(row=>row.id===id)!;assert.equal(row.status,id==='live'?'running':'approved');assert.equal(row.claim_hash,'original-claim');}
    for(const row of rows){assert.equal(row.asset_id,'asset-'+row.id);assert.equal(row.upload_id,'upload-'+row.id);assert.equal(Number(row.generation),7);assert.equal(JSON.parse(row.metadata).patch.title,'Preserved title');}
    assert.deepEqual(await migrate(sql,files.slice(target)),[]);
  });
  await t.test('migration succeeds under a role-like 20ms timeout and restores it on commit',async()=>{
    const {sql}=await fixture();
    await sql`SET statement_timeout='20ms'`;
    await assert.rejects(sql`SELECT pg_sleep(0.1)`,{code:'57014'});
    const applied=await migrate(sql,[{name:'test.sql',sql:'SELECT pg_sleep(0.1); CREATE TABLE migrated(id int);'}]);
    assert.deepEqual(applied,['test.sql']);
    assert.equal((await sql`SHOW statement_timeout`)[0].statement_timeout,'20ms');
    assert.deepEqual(await migrate(sql,[{name:'test.sql',sql:'SELECT 1/0;'}]),[]);
  });
  await t.test('another build releases its advisory lock before retry commits once',async()=>{
    const {sql,other}=await fixture();
    let acquired!:()=>void,release!:()=>void;
    const ready=new Promise<void>(resolve=>{acquired=resolve;});
    const unlock=new Promise<void>(resolve=>{release=resolve;});
    const holder=other.begin(async tx=>{await tx`SELECT pg_advisory_xact_lock(217500354)`;acquired();await unlock;});
    await ready;
    let retries=0;
    try{
      const result=await migrate(sql,[{name:'test.sql',sql:'CREATE TABLE once_only(id int);'}],{
        retryDelayMs:20,
        log:message=>{if(message.includes('retry')){retries++;release();}},
      });
      assert.deepEqual(result,['test.sql']);
      assert.ok(retries>0);
      await holder;
      assert.equal((await sql`SELECT count(*)::int AS n FROM flow_migrations`)[0].n,1);
    }finally{release();await holder;}
  });
  await t.test('a table lock rolls back partial changes and safely retries the entire migration',async()=>{
    const {sql,other}=await fixture();
    await sql`CREATE TABLE blocked(id int)`;
    await sql`SET statement_timeout='20ms'`;
    let acquired!:()=>void,release!:()=>void;
    const ready=new Promise<void>(resolve=>{acquired=resolve;});
    const unlock=new Promise<void>(resolve=>{release=resolve;});
    const holder=other.begin(async tx=>{await tx`LOCK TABLE blocked IN ACCESS SHARE MODE`;acquired();await unlock;});
    await ready;
    let retried=false;
    try{
      await migrate(sql,[{name:'locked.sql',sql:'CREATE TABLE rolled_back_first(id int); ALTER TABLE blocked ADD COLUMN complete boolean;'}],{
        lockTimeoutMs:30,statementTimeoutMs:1000,retryDelayMs:20,
        log:message=>{if(message.includes('[55P03]')){retried=true;release();}},
      });
      assert.ok(retried);
      await holder;
      assert.equal((await sql`SHOW statement_timeout`)[0].statement_timeout,'20ms');
      assert.ok(await sql`SELECT complete FROM blocked`);
      assert.ok(await sql`SELECT * FROM rolled_back_first`);
    }finally{release();await holder;}
  });
  await t.test('permanent SQL errors fail with the filename and rollback without exposing SQL',async()=>{
    const {sql}=await fixture();
    await assert.rejects(migrate(sql,[{name:'invalid.sql',sql:'CREATE TABLE must_rollback(id int); SELECT private_error_value FROM missing_table;'}]),error=>{
      assert.ok(error instanceof MigrationError);
      assert.equal(error.code,'42P01');
      assert.match(error.message,/invalid.sql/);
      assert.doesNotMatch(error.message,/private_error_value/);
      return true;
    });
    assert.equal((await sql`SELECT to_regclass('must_rollback') AS value`)[0].value,null);
    assert.equal((await sql`SELECT to_regclass('flow_migrations') AS value`)[0].value,null);
  });
  await t.test('permanent advisory contention fails within its retry budget and holds no open transaction',async()=>{
    const {sql,other}=await fixture();
    let acquired!:()=>void,release!:()=>void;
    const ready=new Promise<void>(resolve=>{acquired=resolve;});
    const unlock=new Promise<void>(resolve=>{release=resolve;});
    const holder=other.begin(async tx=>{await tx`SELECT pg_advisory_xact_lock(217500354)`;acquired();await unlock;});
    await ready;
    try{
      await assert.rejects(migrate(sql,[],{retryWindowMs:150,retryDelayMs:30}),error=>{
        assert.ok(error instanceof MigrationError);
        assert.equal(error.code,'migration_busy');
        return true;
      });
      assert.equal((await sql`SELECT 1 AS n`)[0].n,1);
    }finally{release();await holder;}
  });
  await t.test('two build processes apply all real migrations and a later build preserves sessions',async()=>{
    const {sql,url}=await fixture();
    async function cli(){
      const child=spawn(process.execPath,['--import','tsx','scripts/migrate.ts'],{
        cwd:process.cwd(),env:{...process.env,DATABASE_URL:url.href},windowsHide:true,stdio:['ignore','pipe','pipe'],
      });
      let log='';
      child.stdout.on('data',chunk=>{log+=chunk;});
      child.stderr.on('data',chunk=>{log+=chunk;});
      const exit=await new Promise<number|null>((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
      assert.equal(exit,0,log);
      assert.match(log,/schema is current/);
    }
    await Promise.all([cli(),cli()]);
    const names=(await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort();
    assert.deepEqual((await sql`SELECT name FROM flow_migrations ORDER BY name`).map(row=>row.name),names);
    await sql`INSERT INTO sessions(hash,expires_at) VALUES('keep-session',1)`;
    await cli();
    assert.equal((await sql`SELECT count(*)::int AS n FROM sessions`)[0].n,1);
  });
});
