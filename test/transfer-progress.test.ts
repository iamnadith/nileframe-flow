import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {connect,database} from '../src/server/database';
import {app} from '../src/server/index';
import {digest,now,seal} from '../src/server/security';
import {transferProgress} from '../src/components/transfer-table';
import type {Env,Job} from '../src/server/types';
import {reconcileProcessing} from '../src/server/processing';
import {transferGroup,isTransferPending,hasTransferAttention} from '../src/lib/transfer-state';

test('upload telemetry is distinct from downloaded bytes and never certifies media readiness',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL,'Use a disposable PostgreSQL database.');
  const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='progress_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;
  url.searchParams.set('search_path',schema);
  const db=database(url.href,12),migrate=connect(url.href);
  t.after(async()=>{await db.close();await migrate.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await migrate`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())
    await migrate.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  const env={DB:db,ENCRYPTION_KEY:'a'.repeat(64),PUBLIC_ORIGIN:'https://flow.example.test',NILEFRAME_DASHBOARD_URL:'https://hub.example.test'} as Env;
  const session='s'.repeat(43),token='w'.repeat(43),installationId=crypto.randomUUID();
  await db.prepare('INSERT INTO sessions VALUES(?,?)').bind(await digest(session),now()+3600).run();
  await db.prepare('INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES(?,?,?,?,?,?)')
    .bind('connection',env.NILEFRAME_DASHBOARD_URL!,'fixture','Fixture',await seal(env,{access_token:'fixture-access'},'connection:connection'),now()+3600).run();
  await db.prepare("INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('panel','connection','Panel','https://panel.example.test',?,'admin')").bind(installationId).run();
  await db.prepare("INSERT INTO accounts(id,login,token,updated_at) VALUES('account','fixture','fixture',?)").bind(now()).run();
  await db.prepare("INSERT INTO worker_credentials(hash,account_id,expires_at) VALUES(?,'account',?)").bind(await digest(token),now()+3600).run();
  const call=(path:string,data?:unknown,worker=false,authenticated=true)=>app.request(env.PUBLIC_ORIGIN+'/api'+path,{method:data?'POST':'GET',headers:{origin:env.PUBLIC_ORIGIN,...(data?{'Content-Type':'application/json'}:{}),...(worker?{authorization:'Bearer '+token}:authenticated?{cookie:'__Host-nileframe-flow='+session}:{})},body:data?JSON.stringify(data):undefined},env);
  const expect=async(response:Response,status:number)=>{const text=await response.text();assert.equal(response.status,status,text);return text?JSON.parse(text):null;};
  const read=async(id:string)=>{const value=await db.prepare('SELECT * FROM jobs WHERE id=?').bind(id).first<Job>();assert.ok(value);return value;};
  const metadataMappingId=crypto.randomUUID(),definition={name:'Progress fixture',panelId:'panel',system:'by-source',providers:['libredmm'],mappings:[{source:'title',target:'title'}],groupCatalogRevision:null};
  await db.prepare('INSERT INTO metadata_mapping_profiles(id,panel_id,name,definition,created_at,updated_at) VALUES(?,?,?,?::jsonb,?,?)').bind(metadataMappingId,'panel',definition.name,JSON.stringify(definition),now(),now()).run();
  const nativeFetch=globalThis.fetch;
  function capabilities(value:Parameters<typeof fetch>[0]){return String(value)==='https://panel.example.test/api/v1/integrations/capabilities'?Response.json({metadataFields:['title']}):null;}
  globalThis.fetch=async(value,init)=>capabilities(value)??nativeFetch(value,init);
  t.after(()=>{globalThis.fetch=nativeFetch;});
  let job:Job,claim:Job&{claimToken:string};
  const checkpoint=(input:Record<string,unknown>,current=claim)=>call('/worker/jobs/'+job.id+'/checkpoint',{claimToken:current.claimToken,generation:current.generation,eventId:crypto.randomUUID(),...input},true);
  await t.test('worker progress is monotonic, bounded, and fenced to one upload generation',async()=>{
    job=(await expect(await call('/jobs',{sourceUrl:'https://jable.tv/videos/progress-fixture/',panelId:'panel',metadataMappingId,title:'Progress fixture'}),201)).job;
    claim=(await expect(await call('/worker/claim',{workerId:'fixture'},true),200)).job;
    await expect(await checkpoint({stage:'downloading',bytes:500,totalBytes:1000,uploadedBytes:1}),400);
    await expect(await checkpoint({stage:'downloading'}),200);
    await expect(await checkpoint({stage:'downloading',segmentsDone:8,segmentsTotal:20}),200);
    await expect(await checkpoint({stage:'downloading',segmentsDone:3,segmentsTotal:20}),200);
    await expect(await checkpoint({stage:'downloading',segmentsDone:30,segmentsTotal:20}),400);
    await expect(await checkpoint({stage:'downloading',segmentsDone:8,segmentsTotal:20,bytes:100}),400);
    const counter=await db.prepare('SELECT segments_done,segments_total,bytes,uploaded_bytes FROM jobs WHERE id=?').bind(job.id).first();
    assert.deepEqual(counter,{segments_done:8,segments_total:20,bytes:0,uploaded_bytes:0});
    assert.equal(await db.prepare("SELECT count(*) AS n FROM events WHERE job_id=? AND kind='downloading'").bind(job.id).first('n'),1);
    await expect(await checkpoint({stage:'downloaded',bytes:1000,totalBytes:1000,sha256:'a'.repeat(64)}),200);
    assert.equal((await read(job.id)).uploaded_bytes,0);
    await expect(await checkpoint({stage:'uploading',uploadedBytes:250}),200);
    await expect(await checkpoint({stage:'uploading',uploadedBytes:100}),200);
    assert.equal((await read(job.id)).uploaded_bytes,250);assert.equal((await read(job.id)).bytes,1000);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM events WHERE job_id=? AND kind='uploading'").bind(job.id).first('n'),1);
    await expect(await checkpoint({stage:'uploading',uploadedBytes:1001}),400);
    await expect(await checkpoint({stage:'uploading',totalBytes:200}),400);
    const old=claim;
    await db.prepare('UPDATE jobs SET lease_until=? WHERE id=?').bind(now()-1,job.id).run();
    claim=(await expect(await call('/worker/claim',{workerId:'replacement'},true),200)).job;
    assert.equal(claim.generation,2);assert.equal(claim.asset_id,old.asset_id);assert.equal(claim.upload_id,old.upload_id);
    assert.equal(await db.prepare('SELECT segments_done FROM jobs WHERE id=?').bind(job.id).first('segments_done'),null);
    await expect(await checkpoint({stage:'downloading',segmentsDone:10,segmentsTotal:20},old),409);
    assert.equal((await read(job.id)).uploaded_bytes,0);
    await expect(await checkpoint({stage:'uploading',uploadedBytes:800},old),409);
    assert.equal((await read(job.id)).uploaded_bytes,0);
    await expect(await checkpoint({stage:'uploading',uploadedBytes:500}),200);
    assert.equal((await read(job.id)).uploaded_bytes,500);
  });
  await t.test('full bytes and media completion require separate authoritative receipts',async()=>{
    const original=globalThis.fetch;
    let swap=true,remoteStatus='uploaded',processorStatus='processing';
    globalThis.fetch=async(url,init)=>{
      assert.equal(String(url),'https://panel.example.test/api/v1/integrations/uploads/'+job.upload_id);
      assert.equal(new Headers(init?.headers).get('X-Nileframe-Generation'),'2');
      return Response.json({assetId:swap?crypto.randomUUID():job.asset_id,workId:job.id,uploadId:job.upload_id,installationId,generation:2,declaredSha256:'a'.repeat(64),objectKey:'fixture.mp4',status:remoteStatus,mediaId:'media-fixture',processorStatus});
    };
    try{
      await expect(await checkpoint({stage:'uploaded',objectKey:'fixture.mp4'}),409);
      assert.equal((await read(job.id)).uploaded_bytes,500);assert.equal((await read(job.id)).stage,'uploading');
      swap=false;
      await expect(await checkpoint({stage:'uploaded',objectKey:'fixture.mp4'}),200);
      let current=await read(job.id);assert.equal(current.uploaded_bytes,1000);assert.equal(current.stage,'uploaded');assert.equal(current.status,'running');assert.equal(current.media_id,null);
      await expect(await checkpoint({stage:'registered',mediaId:'media-fixture'}),409);
      remoteStatus='registered';
      await expect(await checkpoint({stage:'processing',mediaId:'media-fixture'}),200);
      await expect(await checkpoint({stage:'completed',mediaId:'media-fixture'}),409);
      processorStatus='ready';
      await db.prepare('UPDATE jobs SET metadata_version=1,metadata_synced_version=-1 WHERE id=?').bind(job.id).run();
      await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,require_review,created_at) VALUES(?,?,'review',1,?) ON CONFLICT(job_id) DO UPDATE SET status='review',provider_scope=NULL,require_review=1").bind(crypto.randomUUID(),job.id,now()).run();
      await expect(await checkpoint({stage:'completed',mediaId:'media-fixture'}),200);
      current=await read(job.id);assert.equal(current.status,'completed');assert.equal(current.uploaded_bytes,1000);
      assert.equal(current.metadata_synced_version,-1,'Authoritative file completion does not apply metadata awaiting review.');
      await db.prepare('DELETE FROM metadata_tasks WHERE job_id=?').bind(job.id).run();
    }finally{globalThis.fetch=original;}
  });
  await t.test('processing observer verifies identity, preserves metadata work and fences concurrent claims',async()=>{
    const original=globalThis.fetch;
    let status='ready',swap=false,race=false;
    const reset=()=>db.prepare("UPDATE jobs SET status='queued',stage='processing',processing_checked_at=0,claim_hash=NULL,lease_until=NULL,error=NULL,metadata_version=0,metadata_synced_version=-1 WHERE id=?").bind(job.id).run();
    globalThis.fetch=async()=>{
      if(race)await db.prepare("UPDATE jobs SET status='running',generation=generation+1 WHERE id=?").bind(job.id).run();
      return Response.json({status:'registered',processorStatus:status,assetId:swap?'wrong':job.asset_id,workId:job.id,uploadId:job.upload_id,installationId,generation:2,declaredSha256:'a'.repeat(64),objectKey:'fixture.mp4',mediaId:'media-fixture'});
    };
    try{
      await reset();swap=true;await reconcileProcessing(env);assert.equal((await read(job.id)).stage,'processing');
      swap=false;await reset();await reconcileProcessing(env);assert.equal((await read(job.id)).status,'completed');
      assert.equal(await db.prepare("SELECT count(*) AS n FROM events WHERE job_id=? AND kind='processing_reconciled'").bind(job.id).first('n'),1);
      await db.prepare('UPDATE jobs SET processing_checked_at=0 WHERE id=?').bind(job.id).run();
      await reconcileProcessing(env);
      assert.equal(await db.prepare("SELECT count(*) AS n FROM events WHERE job_id=? AND kind='processing_reconciled'").bind(job.id).first('n'),1,'Unchanged completed-media checks do not append repeated audit events');
      await reset();await db.prepare("UPDATE jobs SET status='failed',error='request_failed' WHERE id=?").bind(job.id).run();
      await reconcileProcessing(env);assert.equal((await read(job.id)).status,'completed');
      await reset();await db.prepare('UPDATE jobs SET metadata_version=1 WHERE id=?').bind(job.id).run();
      await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,require_review,created_at) VALUES(?,?,'review',1,?) ON CONFLICT(job_id) DO UPDATE SET status='review',provider_scope=NULL,require_review=1").bind(crypto.randomUUID(),job.id,now()).run();
      await reconcileProcessing(env);assert.equal((await read(job.id)).stage,'completed');assert.equal((await read(job.id)).status,'queued');
      const awaitingReview=await read(job.id);assert.equal(transferGroup(awaitingReview),'completed');assert.equal(isTransferPending(awaitingReview),false);assert.equal(transferProgress(awaitingReview).label,'Media processed');
      await db.prepare('DELETE FROM metadata_tasks WHERE job_id=?').bind(job.id).run();
      await reset();status='failed';await reconcileProcessing(env);assert.equal((await read(job.id)).status,'failed');
      await reset();status='ready';race=true;await reconcileProcessing(env);assert.equal((await read(job.id)).status,'running');assert.equal((await read(job.id)).stage,'processing');
      race=false;await reset();globalThis.fetch=async()=>{throw Error('Remote unavailable');};
      await reconcileProcessing(env);assert.equal((await read(job.id)).status,'queued');
      const current=await read(job.id);assert.equal(transferGroup({...current,error:null}),'completed');assert.equal(isTransferPending({...current,error:null}),false);
      assert.equal(isTransferPending({...current,status:'failed',error:'processing_failed'}),false);
      assert.equal(hasTransferAttention({...current,status:'failed',error:'processing_failed'}),true);
      await db.prepare("UPDATE jobs SET status='completed' WHERE id=?").bind(job.id).run();
    }finally{globalThis.fetch=original;}
  });
  await t.test('confirmed Panel deletion purges only the exact bound media and normal lists exclude it',async()=>{
    const original=globalThis.fetch;
    await db.prepare("UPDATE jobs SET status='completed',stage='completed',processing_checked_at=0 WHERE id=?").bind(job.id).run();
    const bound=await read(job.id);
    const pending=(await expect(await call('/jobs',{sourceUrl:'https://jable.tv/videos/not-registered-yet/',panelId:'panel',metadataMappingId,title:'Not registered yet'}),201)).job;
    const visibleBefore=(await expect(await call('/jobs?scope=metadata'),200)).jobs;
    assert.equal(visibleBefore.some((row:{id:string})=>row.id===bound.id),true);assert.equal(visibleBefore.some((row:{id:string})=>row.id===pending.id),false);
    await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,created_at) VALUES(?,?,'queued',?) ON CONFLICT(job_id) DO UPDATE SET status='queued'").bind(crypto.randomUUID(),job.id,now()).run();
    await db.prepare("INSERT INTO metadata_candidates(id,job_id,provider,reference_code,data,provenance,created_at) VALUES(?,?,'fixture','SAMPLE-001','{}','{}',?)").bind(crypto.randomUUID(),job.id,now()).run();
    const receipt={status:'registered',assetId:bound.asset_id,workId:bound.id,uploadId:bound.upload_id,installationId,generation:bound.generation,declaredSha256:bound.sha256,objectKey:bound.object_key,mediaId:bound.media_id,processorStatus:null};
    try{
      for(const mode of ['unavailable','unknown','wrong-media']){
        await db.prepare('UPDATE jobs SET processing_checked_at=0 WHERE id=?').bind(job.id).run();
        globalThis.fetch=async()=>mode==='unavailable'?Response.json({error:'Unavailable'},{status:503}):Response.json({...receipt,mediaState:mode==='unknown'?null:'deleted',...(mode==='wrong-media'?{mediaId:'other-media'}:{})});
        await reconcileProcessing(env);
        assert.ok(await db.prepare('SELECT id FROM jobs WHERE id=?').bind(job.id).first(),mode);
      }
      await db.prepare('UPDATE jobs SET processing_checked_at=0 WHERE id=?').bind(job.id).run();
      globalThis.fetch=async()=>Response.json({...receipt,mediaState:'deleted'});
      await reconcileProcessing(env);
      assert.equal(await db.prepare('SELECT id FROM jobs WHERE id=?').bind(job.id).first(),null);
      const archive=await db.prepare('SELECT audit FROM retired_media_audits WHERE job_id=?').bind(job.id).first<{reason:string;job:Record<string,unknown>;events:unknown[];candidates:unknown[]}>('audit');
      assert.equal(archive?.reason,'panel_media_deleted');assert.equal(archive?.job.asset_id,bound.asset_id);assert.equal(archive?.job.claim_hash,undefined);assert.ok(archive!.events.length>0);assert.equal(archive?.candidates.length,1);
      assert.equal(await db.prepare('SELECT count(*) AS n FROM events WHERE job_id=?').bind(job.id).first('n'),0);
      assert.equal(await db.prepare('SELECT count(*) AS n FROM metadata_tasks WHERE job_id=?').bind(job.id).first('n'),0);
      assert.equal((await expect(await call('/jobs?scope=metadata'),200)).jobs.some((row:{id:string})=>row.id===job.id),false);
      const archivedTrace=await expect(await call('/jobs/'+job.id),200);assert.equal(archivedTrace.archived,true);assert.equal(archivedTrace.job.status,'deleted');
    }finally{globalThis.fetch=original;}
  });
  await t.test('browser part acknowledgments are protected, monotonic, and cannot register media',async()=>{
    const id=crypto.randomUUID(),assetId=crypto.randomUUID(),uploadId=crypto.randomUUID();
    await db.prepare("INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,panel_id,kind,status,stage,generation,total_bytes,available_at,created_at,updated_at) VALUES(?,?,?,?,'','original','Browser fixture','panel','file','manual_upload','uploading',2,128,?,?,?)")
      .bind(id,assetId,uploadId,id,now(),now(),now()).run();
    const path='/uploads/'+id+'/progress';
    await expect(await call(path,{generation:2,uploadedBytes:32},false,false),401);
    await expect(await call(path,{generation:2,uploadedBytes:32}),200);
    await expect(await call(path,{generation:2,uploadedBytes:16}),200);
    await expect(await call(path,{generation:1,uploadedBytes:128}),409);
    await expect(await call(path,{generation:2,uploadedBytes:129}),400);
    await expect(await call(path,{generation:2,uploadedBytes:-1}),400);
    await expect(await call(path,{generation:2,uploadedBytes:128}),200);
    const current=await read(id);
    assert.equal(current.uploaded_bytes,128);assert.equal(current.bytes,0);assert.equal(current.stage,'uploading');assert.equal(current.status,'manual_upload');assert.equal(current.media_id,null);
    assert.equal(current.asset_id,assetId);assert.equal(current.upload_id,uploadId);
    await db.prepare("UPDATE jobs SET stage='uploaded',status='queued' WHERE id=?").bind(id).run();
    await expect(await call(path,{generation:2,uploadedBytes:128}),409);
  });
  await t.test('restarting a browser upload clears prior-attempt telemetry and fences the old tab',async()=>{
    const original=globalThis.fetch;
    globalThis.fetch=async(url,init)=>{
      const discovery=capabilities(url);if(discovery)return discovery;
      assert.equal(String(url),'https://panel.example.test/api/v1/integrations/uploads');
      const body=JSON.parse(String(init?.body));
      return Response.json({assetId:body.assetId,workId:body.workId,uploadId:body.upload.id,declaredSha256:body.sha256,generation:body.generation,installationId,status:'pending',assets:[{parts:1,partSize:128}]});
    };
    try{
      const input={title:'Restart fixture',panelId:'panel',metadataMappingId,name:'restart.mp4',mime:'video/mp4',size:128,sha256:'b'.repeat(64)};
      const first=await expect(await call('/uploads',input),200),path='/uploads/'+first.id+'/progress';
      await expect(await call(path,{generation:first.generation,uploadedBytes:96}),200);
      const originalJob=await read(first.id),replacement=await expect(await call('/uploads',input),200);
      assert.equal(replacement.id,first.id);assert.equal(replacement.generation,first.generation+1);
      const restarted=await read(first.id);assert.equal(restarted.uploaded_bytes,0);assert.equal(restarted.asset_id,originalJob.asset_id);assert.equal(restarted.upload_id,originalJob.upload_id);
      await expect(await call(path,{generation:first.generation,uploadedBytes:128}),409);
      assert.equal((await read(first.id)).uploaded_bytes,0);
    }finally{globalThis.fetch=original;}
  });
  await t.test('UI distinguishes each phase instead of showing download bytes as upload success',()=>{
    const fixture={status:'running',stage:'uploading',bytes:1000,uploaded_bytes:200,total_bytes:1000};
    const segmentJob={...fixture,stage:'downloading',bytes:0,total_bytes:null,segments_done:8,segments_total:20};
    assert.equal(transferProgress({...segmentJob,status:'queued',error:'source_not_video'}).label,'Retry queued');
    assert.equal(transferProgress({...segmentJob,status:'failed',error:'source_resolve_403'}).label,'Download failed');
    assert.deepEqual(transferProgress(segmentJob),{label:'Downloading',detail:'8 / 20 segments - 40%',value:40});
    assert.equal(transferProgress({...segmentJob,segments_done:20}).label,'Preparing file');
    assert.equal(transferProgress({...segmentJob,segments_done:null}).value,null);
    assert.deepEqual(transferProgress(fixture),{label:'Uploading',detail:'200 B / 1000 B - 20%',value:20});
    assert.equal(transferProgress({...fixture,uploaded_bytes:1000}).label,'Confirming upload');
    assert.equal(transferProgress({...fixture,stage:'processing'}).value,null);
    assert.equal(transferProgress({...fixture,status:'failed',stage:'downloading',bytes:0,total_bytes:null}).label,'Download failed');
    assert.equal(transferProgress({...fixture,status:'failed',stage:'downloading'}).value,null);
    assert.equal(transferProgress({...fixture,stage:'completed'}).label,'Media processed');
    assert.equal(transferProgress({...fixture,status:'completed',stage:'completed'}).label,'Media ready');
  });
  await t.test('legacy workers cannot claim new source protocols and delayed downloads reuse a waiting runner',async()=>{
    await db.prepare("UPDATE jobs SET status='paused'").run();
    const hq=(await expect(await call('/jobs',{sourceUrl:'https://hqporner.com/hdporn/123-source_4K_fixture.html',panelId:'panel',metadataMappingId,title:'Source fixture',quality:'1440'}),201)).job;
    const joy=(await expect(await call('/jobs',{sourceUrl:'https://joysporn.com/view/123',panelId:'panel',metadataMappingId,title:'Source fixture',quality:'720'}),201)).job;
    const legacy=await expect(await call('/worker/claim',{workerId:'old-worker'},true),200);
    assert.equal(legacy.job,null);assert.equal(legacy.hasAuxiliary,false);
    assert.equal((await read(hq.id)).attempts,0);assert.equal((await read(joy.id)).attempts,0);
    const modern=()=>app.request(env.PUBLIC_ORIGIN+'/api/worker/claim',{method:'POST',headers:{authorization:'Bearer '+token,'Content-Type':'application/json','X-Flow-Source-Protocol':'2'},body:JSON.stringify({workerId:'current-worker'})},env);
    const first=(await expect(await modern(),200)).job,second=(await expect(await modern(),200)).job;
    assert.deepEqual(new Set([first.id,second.id]),new Set([hq.id,joy.id]));
    assert.equal((await read(hq.id)).quality,'1440');assert.equal((await read(joy.id)).quality,'720');
    await db.prepare("UPDATE jobs SET status='paused'").run();
    const retry=(await expect(await call('/jobs',{sourceUrl:'https://jable.tv/videos/delayed-download-fixture/',panelId:'panel',metadataMappingId,title:'Delayed retry fixture'}),201)).job;
    const wake=now()+120;
    await db.prepare("UPDATE jobs SET stage='downloading',available_at=?,attempts=1,error='source_timeout' WHERE id=?").bind(wake,retry.id).run();
    const waiting=await expect(await call('/worker/claim',{workerId:'waiting-worker'},true),200);
    assert.equal(waiting.job,null);assert.equal(waiting.nextWakeAt,wake);assert.equal((await read(retry.id)).attempts,1);
    await db.prepare("UPDATE jobs SET bytes=950,total_bytes=1000,available_at=0 WHERE id=?").bind(retry.id).run();
    job=retry;
    claim=(await expect(await call('/worker/claim',{workerId:'waiting-worker'},true),200)).job;
    assert.equal(claim.id,retry.id);
    assert.equal(claim.bytes,0);
    assert.equal(claim.total_bytes,null);
    await expect(await checkpoint({stage:'downloading',bytes:200}),200);
    await expect(await checkpoint({stage:'downloading',bytes:100,totalBytes:150}),400);
    await expect(await checkpoint({stage:'downloading',bytes:400,totalBytes:400}),200);
    await expect(await checkpoint({stage:'downloading',bytes:401}),400);
    const fresh=await read(retry.id);
    assert.equal(fresh.bytes,400);
    assert.equal(fresh.total_bytes,400);
  });

});
