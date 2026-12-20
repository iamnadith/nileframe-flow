import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { connect, database } from '../src/database';
import { app } from '../src/index';
import { digest, now, seal } from '../src/security';
import type { Env } from '../src/types';

test('durable queue, authorization and recovery with isolated PostgreSQL sample data',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL,'Set TEST_DATABASE_URL to a disposable PostgreSQL database.');
  const url=new URL(process.env.TEST_DATABASE_URL);
  const admin=connect(url.href);
  const schema='test_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;
  url.searchParams.set('search_path',schema);
  const db=database(url.href,12);
  const migrationClient=connect(url.href);
  t.after(async()=>{
    await db.close();
    await migrationClient.end();
    await admin`DROP SCHEMA ${admin(schema)} CASCADE`;
    await admin.end();
  });
  assert.equal(await db.prepare('SELECT current_schema() AS name').first('name'),schema);
  await migrationClient.unsafe(await readFile(new URL('../migrations/0001_initial.sql',import.meta.url),'utf8')).simple();
  await t.test('a failed batch rolls back all writes',async()=>{
    await assert.rejects(db.batch([db.prepare("INSERT INTO sessions VALUES('rollback',1)"),db.prepare("INSERT INTO sessions VALUES('rollback',2)")]));
    assert.equal(await db.prepare("SELECT * FROM sessions WHERE hash='rollback'").first(),null);
  });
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
  await db.prepare('INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES(?,?,?,?,?,?)').bind('connection',env.NILEFRAME_DASHBOARD_URL!,'sample-subject','Sample account',await seal(env,{access_token:'sample-access',refresh_token:'sample-refresh'},'connection:connection'),now()+3600).run();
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
  await t.test('new connections recover exact upload identity and 8 GiB counters',async()=>{
    const bytes=8*1024**3;
    const writer=database(url.href);
    try{
      await writer.prepare('UPDATE jobs SET bytes=?,total_bytes=? WHERE id=?').bind(bytes,bytes,job.id).run();
    }finally{await writer.close();}
    const reader=database(url.href);
    try{
      const row=await reader.prepare('SELECT asset_id,upload_id,total_bytes FROM jobs WHERE id=?').bind(job.id).first();
      assert.deepEqual(row,{asset_id:job.asset_id,upload_id:job.upload_id,total_bytes:bytes});
      const overview=await expect(await call('/overview'),200);
      assert.equal(overview.counts.find((item:{status:string})=>item.status==='queued').bytes,bytes);
    }finally{
      await reader.close();
      await db.prepare('UPDATE jobs SET bytes=0,total_bytes=NULL WHERE id=?').bind(job.id).run();
    }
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
  await t.test('manual uploads retain identity across retries and reject swapped receipts and stale tabs',async()=>{
    const original=globalThis.fetch;
    const input={title:'File transfer',panelId:'panel',name:'sample.mp4',mime:'video/mp4',size:128,sha256:'b'.repeat(64)};
    const installationId=await db.prepare("SELECT installation_id FROM panels WHERE id='panel'").first('installation_id');
    let receipt:any,swap=false;
    globalThis.fetch=async(url,init)=>{
      if(!String(url).startsWith('https://panel.example.test/'))return original(url,init);
      const body=JSON.parse(String(init!.body));
      if(String(url).endsWith('/uploads')){
        receipt={assetId:body.assetId,workId:body.workId,uploadId:body.upload.id,declaredSha256:body.sha256,generation:body.generation,installationId,status:'pending',assets:[{parts:1,partSize:128}]};
        return Response.json(receipt);
      }
      assert.equal(String(url),'https://panel.example.test/api/v1/integrations/uploads/'+receipt.uploadId+'/completion');
      return Response.json({...receipt,assetId:swap?crypto.randomUUID():receipt.assetId,status:'uploaded',objectKey:'fixture/sample.mp4'});
    };
    try {
      const first=await expect(await call('/uploads',input),200),asset=receipt.assetId;
      const second=await expect(await call('/uploads',input),200);
      assert.equal(first.id,second.id);assert.equal(receipt.assetId,asset);
      const complete=(generation:number)=>call('/uploads/'+first.id+'/completion',{generation,data:{source:[]}});
      await expect(await complete(first.generation),409);
      swap=true;await expect(await complete(second.generation),409);
      swap=false;await expect(await complete(second.generation),200);
      const trace=await expect(await call('/jobs/'+first.id),200);
      assert.equal(trace.job.status,'queued');assert.equal(trace.job.stage,'uploaded');assert.equal(trace.job.bytes,128);
      await expect(await call('/uploads',input),409);
    }finally{globalThis.fetch=original;}
  });
  await t.test('dedicated GitHub repository provisioning, dispatch race and repository identity checks',async()=>{
    const original=globalThis.fetch;
    let repo:any=null,attempts=0,files:Record<string,string>={},head='start',accountId='';
    const token='sample-github-api-credential-only';
    globalThis.fetch=async(url,init)=>{
      if(!String(url).startsWith('https://api.github.com/'))return original(url,init);
      const path=new URL(String(url)).pathname;
      const body=init?.body?JSON.parse(String(init.body)):null;
      assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+token);
      if(path==='/user')return Response.json({login:'fixture-user'});
      if(path==='/user/repos'){
        assert.equal(body.private,true);assert.match(body.name,/^nileframe-flow-worker-[a-f0-9]{8}$/);
        repo={private:true,owner:{login:'fixture-user'},id:41,default_branch:'main',full_name:'fixture-user/'+body.name};
        return Response.json(repo);
      }
      if(!repo)return new Response(null,{status:404});
      assert.ok(path.startsWith('/repos/'+repo.full_name));
      const relative=path.slice(('/repos/'+repo.full_name).length);
      if(!relative)return Response.json(repo);
      if(relative==='/git/ref/heads/main')return Response.json({object:{sha:head}});
      if(relative==='/git/commits/'+head)return Response.json({tree:{sha:'old'}});
      if(relative==='/git/trees'){
        files=Object.fromEntries(body.tree.map((entry:any)=>[entry.path,entry.content]));
        return Response.json({sha:'new'});
      }
      if(relative==='/git/commits')return Response.json({sha:'commit'});
      if(relative==='/git/refs/heads/main'){assert.equal(body.force,false);head=body.sha;return Response.json({});}
      if(relative==='/actions/permissions')return Response.json({enabled:true});
      if(relative==='/actions/workflows/flow-worker.yml')return Response.json({state:'active'});
      if(relative.startsWith('/contents/'))return Response.json({content:Buffer.from(files[relative.slice(10)]).toString('base64')});
      if(relative.endsWith('/runs'))return Response.json({workflow_runs:[]});
      if(relative.endsWith('/dispatches')){attempts++;assert.equal(body.ref,'main');return new Response(null,{status:204});}
      throw Error('Unexpected GitHub request '+relative);
    };
    try{
      accountId=(await expect(await call('/github/accounts',{token}),201)).id;
      const account='/github/accounts/'+accountId;
      await expect(await call(account+'/provision',{}),200);
      assert.equal(head,'commit');
      assert.deepEqual(Object.keys(files).sort(),['.github/workflows/flow-worker.yml','flow-worker.py','nileframe-flow-worker.json']);
      assert.ok(!JSON.stringify(files).includes(token));
      assert.match(files['.github/workflows/flow-worker.yml'],/id-token: write/);
      const submissions=await Promise.all([call(account+'/dispatch',{}),call(account+'/dispatch',{})]);
      for(const response of submissions)await expect(response,200);
      assert.equal(attempts,1);
      repo.id=42;
      await expect(await call(account+'/dispatch',{}),409);
      await expect(await call(account+'/provision',{}),409);
      assert.equal(attempts,1);
    }finally{globalThis.fetch=original;}
  });
  await t.test('revoking a runner prevents further claims without affecting browser sessions',async()=>{
    await db.prepare('UPDATE accounts SET enabled=0 WHERE id=?').bind('account').run();
    await expect(await call('/worker/claim',{workerId:'revoked'},workerToken),401);
    await expect(await call('/overview'),200);
  });
});
