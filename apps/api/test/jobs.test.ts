import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare } from 'miniflare';
import { app } from '../src/index';
import { digest, now, seal } from '../src/security';
import type { Env } from '../src/types';

test('durable queue, authorization and recovery with isolated D1 sample data',async t=>{
  const mf=new Miniflare({modules:true,script:'export default {fetch(){return new Response("fixture")}}',compatibilityDate:'2026-08-06',d1Databases:['DB']});
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB');
  const migration=await readFile(new URL('../migrations/0001_initial.sql',import.meta.url),'utf8');
  for(const sql of migration.split(';').map(s=>s.trim()).filter(Boolean)) await db.prepare(sql).run();
  const env={DB:db,SETUP_KEY:'sample-setup-key-which-is-at-least-32-characters',ENCRYPTION_KEY:'a'.repeat(64),PUBLIC_ORIGIN:'https://flow.example.test',ALLOW_LOOPBACK:'true',NILEFRAME_DASHBOARD_URL:'https://dashboard.example.test'} as unknown as Env;
  let cookie='';
  const call=(path:string,data?:unknown,token?:string,method=data?'POST':'GET')=>app.request('https://flow.example.test/api'+path,{method,headers:{origin:env.PUBLIC_ORIGIN,...(cookie?{cookie}:{}),...(data?{'Content-Type':'application/json'}:{}),...(token?{authorization:'Bearer '+token}:{})},body:data?JSON.stringify(data):undefined},env);
  const expect=async(response:Response,status:number)=>{const body=await response.text();assert.equal(response.status,status,body);return body?JSON.parse(body):null;};
  await t.test('setup, protected routes, secure cookies and environment-only dashboard configuration',async()=>{
    await expect(await call('/jobs'),401);
    await expect(await call('/setup',{key:'an-incorrect-key-with-enough-characters'}),401);
    const response=await call('/setup',{key:env.SETUP_KEY});await expect(response,200);
    const header=response.headers.get('set-cookie')!;assert.match(header,/HttpOnly/i);assert.match(header,/Secure/i);cookie=header.split(';')[0];
    const settings=await expect(await call('/settings'),200);assert.equal(settings.dashboard,env.NILEFRAME_DASHBOARD_URL);assert.equal(settings.configuredByEnvironment,true);assert.equal(settings.clientId,'');
    await expect(await app.request(env.PUBLIC_ORIGIN+'/api/jobs',{method:'POST',headers:{cookie,'Content-Type':'application/json'},body:'{}'},env),403);
  });
  await db.prepare('INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES(?,?,?,?,?,?)').bind('connection',env.NILEFRAME_DASHBOARD_URL,'sample-subject','Sample account',await seal(env,{access_token:'sample-access',refresh_token:'sample-refresh'},'connection:connection'),now()+3600).run();
  await db.prepare('INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES(?,?,?,?,?,?)').bind('panel','connection','Sample panel','https://panel.example.test',crypto.randomUUID(),'admin').run();
  await db.prepare('INSERT INTO accounts(id,login,token,updated_at) VALUES(?,?,?,?)').bind('account','sample-github','not-a-real-token',now()).run();
  const workerToken='w'.repeat(43);await db.prepare('INSERT INTO worker_credentials(hash,account_id,expires_at) VALUES(?,?,?)').bind(await digest(workerToken),'account',now()+3600).run();
  let job:any,claim:any;
  await t.test('idempotent creation, private URL rejection, and stable identity for same-code assets',async()=>{
    const input={sourceUrl:'https://jable.tv/videos/sample-001/',panelId:'panel',title:'Sample video',referenceCode:'SAMPLE-001'};
    job=(await expect(await call('/jobs',input),201)).job;
    const duplicates=await Promise.all(Array.from({length:8},()=>call('/jobs',input)));
    for(const response of duplicates) assert.equal((await expect(response,201)).job.id,job.id);
    assert.notEqual(job.asset_id,job.upload_id);
    await expect(await call('/jobs',{...input,sourceUrl:'http://169.254.169.254/latest/meta-data'}),400);
    await expect(await call('/jobs',{...input,panelId:'not-selected'}),409);
    const alternate=(await expect(await call('/jobs',{...input,sourceUrl:'https://jable.tv/videos/sample-001-version-b/'}),201)).job;
    assert.notEqual(alternate.asset_id,job.asset_id);assert.notEqual(alternate.upload_id,job.upload_id);
    await expect(await call('/jobs/'+alternate.id+'/control',{operation:'pause'}),200);
  });
  await t.test('competing workers cannot claim the same job; browser credentials cannot act as workers',async()=>{
    await expect(await call('/worker/claim',{workerId:'unauthorized'}),401);
    const responses=await Promise.all(Array.from({length:12},(_,i)=>call('/worker/claim',{workerId:'runner-'+i},workerToken)));
    const claimed=[];for(const response of responses){const value=await expect(response,200);if(value.job) claimed.push(value.job);}
    assert.equal(claimed.length,1);claim=claimed[0];assert.equal(claim.id,job.id);assert.equal(claim.generation,1);assert.equal(claim.claim_hash,undefined);
  });
  const checkpoint=(values:Record<string,unknown>,current=claim)=>call('/worker/jobs/'+job.id+'/checkpoint',{claimToken:current.claimToken,generation:current.generation,eventId:crypto.randomUUID(),...values},workerToken);
  await t.test('progress validation, expired-claim takeover and stale-worker fencing',async()=>{
    await expect(await checkpoint({stage:'downloading',bytes:100,totalBytes:1000}),200);
    await expect(await checkpoint({stage:'downloaded',bytes:1001,totalBytes:1000}),400);
    await db.prepare('UPDATE jobs SET lease_until=? WHERE id=?').bind(now()-1,job.id).run();
    const old=claim;claim=(await expect(await call('/worker/claim',{workerId:'replacement'},workerToken),200)).job;
    assert.equal(claim.generation,2);assert.equal(claim.upload_id,old.upload_id);
    await expect(await checkpoint({stage:'downloaded'},old),409);
    await expect(await checkpoint({stage:'downloaded',bytes:1000,totalBytes:1000,sha256:'a'.repeat(64)}),200);
    await expect(await checkpoint({stage:'uploading',sha256:'b'.repeat(64)}),409);
    await expect(await checkpoint({stage:'downloading'}),409);
    await expect(await checkpoint({stage:'registered'}),409);
  });
  await t.test('pause and cancel commands are observed on the next heartbeat',async()=>{
    await expect(await call('/jobs/'+job.id+'/control',{operation:'pause'}),200);
    const heartbeat=await expect(await call('/worker/jobs/'+job.id+'/heartbeat',{claimToken:claim.claimToken,generation:claim.generation},workerToken),200);
    assert.equal(heartbeat.status,'pause_requested');
    await expect(await checkpoint({stage:'uploading'}),409);
    await expect(await call('/worker/jobs/'+job.id+'/release',{claimToken:claim.claimToken,generation:claim.generation,outcome:'retry'},workerToken),200);
    const trace=await expect(await call('/jobs/'+job.id),200);assert.equal(trace.job.status,'paused');assert.equal(trace.job.upload_id,job.upload_id);
    await expect(await call('/jobs/'+job.id+'/control',{operation:'retry'}),200);
    await expect(await call('/jobs/'+job.id+'/control',{operation:'cancel'}),200);
    assert.equal((await expect(await call('/jobs/'+job.id),200)).job.status,'cancelled');
    assert.equal((await expect(await call('/worker/claim',{workerId:'idle'},workerToken),200)).job,null);
  });
  await t.test('watchers start stopped and use today UTC onward; history is manual',async()=>{
    const watcher=await expect(await call('/watchers',{name:'Sample latest',provider:'JableTV',category:'latest',panelId:'panel'}),201);
    assert.equal(watcher.enabled,false);assert.equal(watcher.baseline,now()-now()%86400);
    await expect(await call('/watchers/'+watcher.id+'/control',{operation:'start'}),200);
    await expect(await call('/watchers/'+watcher.id+'/control',{operation:'stop'}),200);
  });
  await t.test('only exact codes reach review and approvals are scoped to one asset and version',async()=>{
    const {task}=await expect(await call('/worker/metadata/claim',{},workerToken),200);
    const path='/worker/metadata/'+task.id+'/result';
    const proof={claimToken:task.claimToken,candidates:['SAMPLE-001','SAMPLE-01'].map(referenceCode=>({provider:'fixture',referenceCode,patch:{title:'Sample',referenceCode},provenance:{}}))};
    assert.deepEqual(await expect(await call(path,proof,workerToken),200),{accepted:1,rejected:1});
    await expect(await call(path,proof,workerToken),409);
    const review='/jobs/'+task.jobId+'/metadata';
    const {candidates}=await expect(await call(review),200);
    assert.equal(candidates.length,1);
    const approval={candidateId:candidates[0].id,patch:{title:'Approved'},expectedVersion:0};
    const other=await db.prepare("SELECT id FROM jobs WHERE id!=? AND reference_code='SAMPLE-001'").bind(task.jobId).first<{id:string}>();
    await expect(await call('/jobs/'+other!.id+'/metadata/approve',approval),404);
    await expect(await call(review+'/approve',approval),200);
    await expect(await call(review+'/approve',approval),409);
    await expect(await call(review+'/approve',{patch:{referenceCode:'SAMPLE-01'}}),409);
  });
  await t.test('scanner separates history, unknown dates and current entries and rejects stopped scans',async()=>{
    const watcher=await db.prepare('SELECT id,baseline FROM watchers LIMIT 1').first<{id:string;baseline:number}>();
    const control='/watchers/'+watcher!.id+'/control';
    await expect(await call(control,{operation:'start'}),200);
    const {scan}=await expect(await call('/worker/scans/claim',{},workerToken),200);
    const payload={claimToken:scan.claimToken,complete:false,items:[watcher!.baseline-1,null,watcher!.baseline].map((publishedAt,index)=>({url:'https://jable.tv/videos/test-'+index+'/',title:'Sample '+index,publishedAt}))};
    const route='/worker/scans/'+scan.id+'/result';
    assert.deepEqual(await expect(await call(route,payload,workerToken),200),{queued:1,review:1});
    await expect(await call(route,payload,workerToken),200);
    assert.equal(await db.prepare('SELECT count(*) AS n FROM jobs WHERE watcher_id=?').bind(scan.id).first('n'),1);
    await expect(await call(control,{operation:'stop'}),200);
    await expect(await call(route,payload,workerToken),409);
    assert.equal(await db.prepare('SELECT status FROM jobs WHERE watcher_id=?').bind(scan.id).first('status'),'paused');
  });
  await t.test('revoking a runner prevents further claims without affecting browser sessions',async()=>{
    await db.prepare('UPDATE accounts SET enabled=0 WHERE id=?').bind('account').run();
    await expect(await call('/worker/claim',{workerId:'revoked'},workerToken),401);
    await expect(await call('/overview'),200);
  });
});
