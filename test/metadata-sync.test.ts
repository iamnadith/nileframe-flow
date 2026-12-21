import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {app} from '../src/server/index';
import {connect,database,DatabaseTimeoutError} from '../src/server/database';
import {digest,now,seal} from '../src/server/security';
import type {Env,Job} from '../src/server/types';

test('registered metadata recovers uncertain acknowledgements without crossing asset or edit versions',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL,'Use a disposable PostgreSQL database.');
  const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='sync_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;
  url.searchParams.set('search_path',schema);
  const db=database(url.href,12),migration=connect(url.href);
  t.after(async()=>{await db.close();await migration.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await migration`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())
    await migration.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  const env={DB:db,ENCRYPTION_KEY:'a'.repeat(64),PUBLIC_ORIGIN:'https://flow.example.test',NILEFRAME_DASHBOARD_URL:'https://hub.example.test'} as Env;
  const installation=crypto.randomUUID(),workerToken='w'.repeat(43);
  await db.prepare('INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES(?,?,?,?,?,?)')
    .bind('connection',env.NILEFRAME_DASHBOARD_URL!,'fixture','Fixture',await seal(env,{access_token:'fixture-access'},'connection:connection'),now()+3600).run();
  await db.prepare("INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('panel','connection','Panel','https://panel.example.test',?,'admin')").bind(installation).run();
  await db.prepare("INSERT INTO accounts(id,login,token,updated_at) VALUES('account','fixture','fixture',?)").bind(now()).run();
  await db.prepare("INSERT INTO worker_credentials(hash,account_id,expires_at) VALUES(?,'account',?)").bind(await digest(workerToken),now()+3600).run();
  const expect=async(response:Response,status:number)=>{const text=await response.text();assert.equal(response.status,status,text);return text?JSON.parse(text):null;};
  const call=(path:string,data:unknown,currentEnv=env)=>app.request(env.PUBLIC_ORIGIN+'/api/worker'+path,{method:'POST',headers:{authorization:'Bearer '+workerToken,'Content-Type':'application/json'},body:JSON.stringify(data)},currentEnv);
  const read=async(id:string)=>{const job=await db.prepare('SELECT * FROM jobs WHERE id=?').bind(id).first<Job&{metadata_receipt:string|null}>();assert.ok(job);return job;};
  async function fixture(){
    const id=crypto.randomUUID(),asset=crypto.randomUUID(),upload=crypto.randomUUID(),requestId=crypto.randomUUID();
    const projectData={presentation:{language:'en',formatVersion:3},releaseDate:'2026-12-20',entities:[{kind:'performer',provider:'r18dev',sourceId:'fixture-actor',name:'Example Performer'}]};
    const metadata={requestId,automatic:true,patch:{referenceCode:'SYNC-001',title:'Example release',studio:'Example Studio',performers:['Example Performer'],categories:['Example Category'],tags:['Example Tag']},provenance:{},projectData};
    await db.prepare("INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,reference_code,panel_id,status,stage,total_bytes,bytes,uploaded_bytes,sha256,object_key,media_id,metadata_revision,metadata,metadata_version,metadata_status,available_at,created_at,updated_at) VALUES(?,?,?,?,'https://jable.tv/videos/sync-fixture/','highest','Fixture','SYNC-001','panel','queued','registered',1000,1000,1000,?,'fixture-key',?,1,?,1,'approved',0,?,?)")
      .bind(id,asset,upload,id,'a'.repeat(64),'media-'+id,JSON.stringify(metadata),now(),now()).run();
    const claim=(await expect(await call('/claim',{workerId:'fixture'}),200)).job as Job&{claimToken:string};
    assert.equal(claim.id,id);
    const sync=(currentEnv=env)=>call('/jobs/'+id+'/sync-metadata',{claimToken:claim.claimToken,generation:claim.generation},currentEnv);
    const receipt={assetId:asset,uploadId:upload,mediaId:claim.media_id!,revision:2,applied:Object.keys(metadata.patch),ignored:[],conflicts:{}};
    return {id,claim,metadata,projectData,receipt,sync};
  }
  await t.test('a Flow503 after the panel applies metadata retries the same request once and records its exact receipt',async()=>{
    const f=await fixture(),original=globalThis.fetch;
    let requests=0,applied=0,failed=false;
    const requestIds=new Set<string>();
    globalThis.fetch=async(url,init)=>{
      assert.equal(String(url),'https://panel.example.test/api/v1/integrations/uploads/'+f.claim.upload_id+'/metadata');
      assert.equal(init?.method,'PATCH');
      const headers=new Headers(init?.headers);assert.equal(headers.get('X-Nileframe-Generation'),String(f.claim.generation));assert.equal(headers.get('X-Nileframe-Installation'),installation);
      const body=JSON.parse(String(init?.body));requests++;
      assert.equal(body.requestId,f.metadata.requestId);assert.equal(body.revision,1);assert.deepEqual(body.patch,f.metadata.patch);assert.deepEqual(body.projectData,f.projectData);
      if(!requestIds.has(body.requestId)){applied++;requestIds.add(body.requestId);}
      return Response.json(f.receipt);
    };
    const failingEnv={...env,DB:{...db,prepare(query:string){
      const statement=db.prepare(query);
      if(query.startsWith('UPDATE jobs SET metadata_receipt=')){
        const bind=statement.bind.bind(statement);
        statement.bind=(...values:Parameters<typeof statement.bind>)=>{
          const bound=bind(...values),run=bound.run.bind(bound);
          bound.run=async()=>{if(!failed){failed=true;throw new DatabaseTimeoutError();}return run();};
          return bound;
        };
      }
      return statement;
    }}} as Env;
    try{
      await expect(await f.sync(failingEnv),503);
      let row=await read(f.id);assert.equal(row.metadata_synced_version,-1);assert.equal(row.metadata_revision,1);assert.equal(row.metadata_receipt,null);
      assert.equal(row.asset_id,f.claim.asset_id);assert.equal(row.upload_id,f.claim.upload_id);assert.equal(row.media_id,f.claim.media_id);assert.equal(row.stage,'registered');
      assert.equal(applied,1);
      assert.deepEqual(await expect(await f.sync(),200),{status:'synced',revision:2});
      row=await read(f.id);assert.equal(row.metadata_synced_version,1);assert.equal(row.metadata_revision,2);assert.deepEqual(JSON.parse(row.metadata_receipt!),f.receipt);
      assert.equal(row.asset_id,f.claim.asset_id);assert.equal(row.upload_id,f.claim.upload_id);assert.equal(row.media_id,f.claim.media_id);assert.equal(row.uploaded_bytes,1000);
      assert.deepEqual(await expect(await f.sync(),200),{synced:true});
      assert.equal(requests,2);assert.equal(applied,1);
      assert.equal(await db.prepare("SELECT count(*) AS n FROM events WHERE job_id=? AND kind='metadata_synced'").bind(f.id).first('n'),1);
    }finally{globalThis.fetch=original;}
  });
  await t.test('wrong asset, upload, media and revision acknowledgments leave the registration unchanged',async()=>{
    const f=await fixture(),original=globalThis.fetch;
    try{
      for(const override of [{assetId:crypto.randomUUID()},{uploadId:crypto.randomUUID()},{mediaId:'another-media'},{revision:0},{revision:3}]){
        globalThis.fetch=async()=>Response.json({...f.receipt,...override});
        await expect(await f.sync(),override.revision===0?400:409);
        const row=await read(f.id);assert.equal(row.metadata_synced_version,-1);assert.equal(row.metadata_receipt,null);assert.equal(row.metadata_revision,1);assert.equal(row.media_id,f.claim.media_id);
      }
    }finally{globalThis.fetch=original;}
  });
  await t.test('an acknowledgement racing a newer Flow edit cannot mark that newer metadata synchronized',async()=>{
    const f=await fixture(),original=globalThis.fetch;
    globalThis.fetch=async()=>{
      await db.prepare('UPDATE jobs SET metadata=?,metadata_version=2 WHERE id=?').bind(JSON.stringify({...f.metadata,requestId:crypto.randomUUID(),patch:{...f.metadata.patch,title:'Later approved title'}}),f.id).run();
      return Response.json(f.receipt);
    };
    try{
      await expect(await f.sync(),409);
      const row=await read(f.id);assert.equal(row.metadata_version,2);assert.equal(row.metadata_synced_version,-1);assert.equal(row.metadata_revision,1);assert.equal(row.metadata_receipt,null);
      assert.equal(JSON.parse(row.metadata).patch.title,'Later approved title');assert.equal(row.asset_id,f.claim.asset_id);assert.equal(row.media_id,f.claim.media_id);
    }finally{globalThis.fetch=original;}
  });
});
