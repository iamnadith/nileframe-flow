import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {connect,database} from '../src/server/database';
import {exactDeletionReceipt,transferDeletionRoutes} from '../src/server/transfer-deletions';
import {seal,now} from '../src/server/security';
import type {ContextEnv,Env} from '../src/server/types';

test('deletion receipts require every exact binding field',()=>{
  const binding={assetId:'asset',workId:'job',uploadId:'upload',mediaId:'media',generation:2,declaredSha256:'hash',objectKey:'key',panelId:'panel'},remote_binding={installationId:'install',storage:'drive',url:'https://panel.test'};
  const d={request_id:'request',job_id:'job',binding,remote_binding,mode:'panelAndRecords' as const,state:'pending',receipt:null,error:null};
  const receipt={...binding,requestId:'request',installationId:'install',storage:'drive',state:'completed',errorCode:null};
  assert.equal(exactDeletionReceipt(receipt,d),true);
  for(const field of ['assetId','workId','uploadId','mediaId','generation','declaredSha256','objectKey','requestId','installationId','storage','state'])assert.equal(exactDeletionReceipt({...receipt,[field]:'different'},d),false,field);
  assert.equal(exactDeletionReceipt(receipt,{...d,remote_binding:null}),false);
});

test('exact transfer deletion archives, fences, shares and recovers only on terminal Panel proof',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL,'Set TEST_DATABASE_URL to a disposable PostgreSQL database.');
  const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='deletions_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
  const sql=connect(url.href),db=database(url.href,5),oldFetch=globalThis.fetch;
  t.after(async()=>{globalThis.fetch=oldFetch;await db.close();await sql.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await sql`SET client_min_messages='warning'`;
  await sql`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())await sql.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  const env={DB:db,ENCRYPTION_KEY:'a'.repeat(64),PUBLIC_ORIGIN:'https://flow.example.test'} as Env;
  await sql`INSERT INTO settings(id,value,updated_at) VALUES(1,${await seal(env,{dashboard:'https://hub.example.test',instanceId:crypto.randomUUID()},'settings')},0)`;
  await sql`INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('c','https://hub.example.test','s','Fixture',${await seal(env,{access_token:'fixture'},'connection:c')},${now()+3600})`;
  await sql`INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('p','c','Panel','https://panel.example.test','install','superadmin')`;
  for(const id of ['c1','c2'])await sql`INSERT INTO transfer_configurations(id,name,settings,created_at,updated_at) VALUES(${id},${id},'{}',0,0)`;
  const app=new Hono<ContextEnv>();app.onError((error,c)=>c.json({error:error.message},error instanceof HTTPException?error.status:500));app.route('/',transferDeletionRoutes);
  const call=async(path:string,body?:unknown,method=body?'POST':'GET')=>{const response=await app.request('https://flow.example.test'+path,{method,headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined},env);return {status:response.status,data:await response.json()};};
  async function job(status='completed'){
    const id=crypto.randomUUID(),asset=crypto.randomUUID(),upload=crypto.randomUUID();
    await sql`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,panel_id,status,stage,media_id,sha256,object_key,generation,available_at,created_at,updated_at)
      VALUES(${id},${asset},${upload},${id},'https://source.test/file','highest','Exact file','p',${status},'completed','123456789012',${'a'.repeat(64)},${'objects/'+id},3,0,0,0)`;
    return (await sql`SELECT * FROM jobs WHERE id=${id}`)[0];
  }
  let responseState='pending',httpStatus=202,receiptChange:Record<string,unknown>={},remoteError=false,grant=true,posts=0;
  globalThis.fetch=async(input,init)=>{
    const path=new URL(String(input)).pathname;
    if(path.endsWith('/capabilities'))return Response.json({boundMediaDeletion:{version:1,scope:'media:delete',completion:'verified-storage-and-media-cleanup'}});
    const upload=path.split('/uploads/')[1]?.split('/')[0],row=(await sql`SELECT * FROM jobs WHERE upload_id=${upload??''}`)[0];
    assert.ok(row,'Remote request must use the exact upload ID, never job ID/source URL.');
    if(path.endsWith('/deletion')&&init?.method!=='POST')return Response.json({authorized:grant,scope:'media:delete',uploadId:row.upload_id,installationId:'install',generation:row.generation});
    if(init?.method==='POST'){
      posts++;if(remoteError)throw new Error('Fixture timeout');
      const body=JSON.parse(String(init.body));
      assert.deepEqual(body.expected,{assetId:row.asset_id,workId:row.id,mediaId:row.media_id,declaredSha256:row.sha256,storage:'drive',objectKey:row.object_key});
      assert.equal((init.headers as Record<string,string>)['X-Nileframe-Generation'],'3');
      assert.ok((await sql`SELECT request_id FROM transfer_deletion_requests WHERE request_id=${body.requestId}`).length,'Journal must commit before dispatch.');
      return Response.json({...body.expected,requestId:body.requestId,uploadId:row.upload_id,installationId:'install',generation:3,state:responseState,errorCode:responseState==='failed'?'storage_failure':null,...receiptChange},{status:httpStatus});
    }
    return Response.json({status:'registered',mediaState:'present',uploadId:row.upload_id,assetId:row.asset_id,workId:row.id,mediaId:row.media_id,declaredSha256:row.sha256,objectKey:row.object_key,storage:'drive',installationId:'install',generation:3});
  };
  await t.test('configuration-only delete preserves shared and unassigned jobs',async()=>{
    const j=await job();for(const id of ['c1','c2'])await sql`INSERT INTO transfer_configuration_jobs VALUES(${id},${j.id})`;
    assert.equal((await call('/transfer-configurations/c1',{revision:2},'DELETE')).status,409);
    assert.equal((await call('/transfer-configurations/c1',{revision:1},'DELETE')).status,200);
    assert.equal((await sql`SELECT id FROM jobs WHERE id=${j.id}`).length,1);
    assert.equal((await sql`SELECT * FROM transfer_configuration_jobs WHERE job_id=${j.id}`)[0].configuration_id,'c2');
  });
  await t.test('recordsOnly never contacts Panel; archives trace, metadata and memberships',async()=>{
    const j=await job();await sql`UPDATE jobs SET claim_hash='old-completed-hash',lease_until=9999999999 WHERE id=${j.id}`;
    await sql`INSERT INTO transfer_configuration_jobs VALUES('c2',${j.id})`;
    await sql`INSERT INTO events(job_id,kind,data,dedupe,created_at) VALUES(${j.id},'receipt','{}',${j.id},0)`;
    const requestId=crypto.randomUUID(),before=posts;
    assert.equal((await call('/jobs/'+j.id+'/deletion',{requestId,mode:'recordsOnly'})).status,200);
    assert.equal(posts,before);assert.equal((await sql`SELECT id FROM jobs WHERE id=${j.id}`).length,0);
    const [audit]=await sql`SELECT * FROM retired_media_audits WHERE job_id=${j.id}`;
    assert.equal(audit.audit.job.asset_id,j.asset_id);assert.equal(audit.audit.events.length,1);assert.deepEqual(audit.audit.configurations,['c2']);
    assert.equal((await call('/jobs/'+j.id+'/deletion',{requestId,mode:'recordsOnly'})).status,200);
    assert.equal((await call('/jobs/'+j.id+'/deletion',{requestId,mode:'panelAndRecords'})).status,409);
  });
  await t.test('active and stopping work refuses even expired leases; metadata claims refuse',async()=>{
    for(const status of ['running','pause_requested','cancel_requested','manual_upload']){
      const j=await job(status);await sql`UPDATE jobs SET claim_hash='claim',lease_until=1 WHERE id=${j.id}`;
      assert.equal((await call('/jobs/'+j.id+'/deletion',{requestId:crypto.randomUUID(),mode:'recordsOnly'})).status,409);
      assert.equal((await sql`SELECT id FROM jobs WHERE id=${j.id}`).length,1);
    }
    const j=await job();await sql`INSERT INTO metadata_tasks(id,job_id,status,claim_hash,created_at) VALUES(${crypto.randomUUID()},${j.id},'running','claim',0)`;
    assert.equal((await call('/jobs/'+j.id+'/deletion',{requestId:crypto.randomUUID(),mode:'recordsOnly'})).status,409);
  });
  await t.test('public capabilities without a granted scope cannot authorize deletion',async()=>{
    const j=await job();grant=false;
    const plan=await call('/jobs/'+j.id+'/deletion-plan');assert.equal(plan.data.remoteAllowed,false);
    assert.equal((await call('/jobs/'+j.id+'/deletion',{requestId:crypto.randomUUID(),mode:'panelAndRecords'})).status,409);grant=true;
    assert.equal((await sql`SELECT * FROM transfer_deletion_requests WHERE job_id=${j.id}`).length,0);
  });
  await t.test('pending journals fence retries and claims; timeout and wrong identities never purge',async()=>{
    const j=await job(),requestId=crypto.randomUUID();remoteError=true;
    assert.equal((await call('/jobs/'+j.id+'/deletion',{requestId,mode:'panelAndRecords'})).status,202);remoteError=false;
    assert.equal((await sql`SELECT * FROM jobs WHERE id=${j.id}`)[0].status,'paused');
    await assert.rejects(sql`UPDATE jobs SET status='queued' WHERE id=${j.id}`,/unresolved deletion/);
    await assert.rejects(sql`INSERT INTO metadata_tasks(id,job_id,status,claim_hash,created_at) VALUES(${crypto.randomUUID()},${j.id},'running','claim',0)`,/unresolved deletion/);
    responseState='completed';httpStatus=200;receiptChange={mediaId:'other-media'};
    assert.equal((await call('/jobs/'+j.id+'/deletion',{requestId,mode:'panelAndRecords'})).status,202);
    assert.equal((await sql`SELECT id FROM jobs WHERE id=${j.id}`).length,1);
    receiptChange={};httpStatus=202;
    assert.equal((await call('/jobs/'+j.id+'/deletion',{requestId,mode:'panelAndRecords'})).status,202);
    assert.equal((await sql`SELECT state FROM transfer_deletion_requests WHERE request_id=${requestId}`)[0].state,'pending');
    httpStatus=200;
    assert.equal((await call('/jobs/'+j.id+'/deletion/'+requestId)).data.state,'completed');
    assert.equal((await sql`SELECT id FROM jobs WHERE id=${j.id}`).length,0);
    assert.equal((await sql`SELECT audit FROM retired_media_audits WHERE job_id=${j.id}`)[0].audit.reason,'panel_and_flow_deleted');
    const before=posts;assert.equal((await call('/jobs/'+j.id+'/deletion',{requestId,mode:'panelAndRecords'})).status,200);assert.equal(posts,before);
  });
  await t.test('storage failure retains the Flow record and original binding',async()=>{
    const j=await job(),requestId=crypto.randomUUID();responseState='failed';httpStatus=200;
    const result=await call('/jobs/'+j.id+'/deletion',{requestId,mode:'panelAndRecords'});assert.equal(result.data.state,'failed');
    assert.equal((await sql`SELECT id FROM jobs WHERE id=${j.id}`).length,1);
    assert.equal((await sql`SELECT binding FROM transfer_deletion_requests WHERE request_id=${requestId}`)[0].binding.assetId,j.asset_id);
  });
});
