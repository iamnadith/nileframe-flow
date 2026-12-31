import test from 'node:test';
import {exportJWK,generateKeyPair,SignJWT} from 'jose';
import assert from 'node:assert/strict';
import { readFile,readdir } from 'node:fs/promises';
import { connect, database } from '../src/server/database';
import { app } from '../src/server/index';
import { digest, now, seal } from '../src/server/security';
import type { Env } from '../src/server/types';
import {desiredWorkerVersion} from '../src/server/github-provisioning';
import {workerSource} from '../src/server/worker-source';
import {metadataProviderIds,metadataSourceFields} from '../src/server/metadata-mappings';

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
  await migrationClient`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())
    await migrationClient.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  await t.test('a failed batch rolls back all writes',async()=>{
    await assert.rejects(db.batch([db.prepare("INSERT INTO sessions VALUES('rollback',1)"),db.prepare("INSERT INTO sessions VALUES('rollback',2)")]));
    assert.equal(await db.prepare("SELECT * FROM sessions WHERE hash='rollback'").first(),null);
  });
  const env={DB:db,SETUP_KEY:'sample-setup-key-which-is-at-least-32-characters',ENCRYPTION_KEY:'a'.repeat(64),PUBLIC_ORIGIN:'https://flow.example.test',ALLOW_LOOPBACK:'true',NILEFRAME_DASHBOARD_URL:'https://dashboard.example.test'} as unknown as Env;
  let cookie='';
  const call=(path:string,data?:unknown,token?:string,method=data?'POST':'GET')=>app.request('https://flow.example.test/api'+path,{method,headers:{origin:env.PUBLIC_ORIGIN,...(cookie?{cookie}:{}),...(data?{'Content-Type':'application/json'}:{}),...(token?{authorization:'Bearer '+token,'X-Flow-Source-Protocol':'3'}:{})},body:data?JSON.stringify(data):undefined},env);
  const expect=async(response:Response,status:number)=>{const body=await response.text();assert.equal(response.status,status,body);return body?JSON.parse(body):null;};
  await t.test('setup, protected routes, secure cookies and environment-only dashboard configuration',async()=>{
    const health=await expect(await call('/health'),200);
    assert.equal(health.release,'source-page-metadata-v1');
    assert.equal(health.workerVersion,desiredWorkerVersion(env));
    assert.deepEqual(Object.keys(health).sort(),['database','name','release','status','version','workerVersion']);
    await expect(await call('/jobs'),401);
    const login={username:'admin',password:'local-test-password-123'};
    assert.deepEqual(await expect(await call('/auth/status'),200),{initialized:false,authenticated:false});
    await expect(await call('/setup',{...login,key:'an-incorrect-key-with-enough-characters'}),401);
    const attempts=await Promise.all([call('/setup',{...login,key:env.SETUP_KEY}),call('/setup',{...login,key:env.SETUP_KEY})]);
    assert.deepEqual(attempts.map(r=>r.status).sort(),[200,409]);
    const created=attempts.find(r=>r.status===200)!;
    const saved=await db.prepare('SELECT * FROM flow_operator').first<any>();
    assert.notEqual(saved.password_hash,login.password);
    assert.ok(!JSON.stringify(saved).includes(login.password));
    await expect(created,200);
    cookie=created.headers.get('set-cookie')!.split(';')[0];
    await expect(await call('/setup',{...login,key:env.SETUP_KEY}),409);
    await expect(await call('/logout',{}),200);
    await expect(await call('/github/accounts/not-authorized',undefined,undefined,'DELETE'),401);
    for(const path of ['/overview','/jobs','/settings','/connections','/watchers','/github/accounts','/github/connect'])await expect(await call(path),401);
    await expect(await call('/login',{...login,password:'wrong-password-123'}),401);
    const response=await call('/login',login);await expect(response,200);
    const header=response.headers.get('set-cookie')!;assert.match(header,/HttpOnly/i);assert.match(header,/Secure/i);cookie=header.split(';')[0];
    const settings=await expect(await call('/settings'),200);assert.equal(settings.dashboard,env.NILEFRAME_DASHBOARD_URL);assert.equal(settings.configuredByEnvironment,true);assert.equal(settings.clientId,'');
    await expect(await app.request(env.PUBLIC_ORIGIN+'/api/jobs',{method:'POST',headers:{cookie,'Content-Type':'application/json'},body:'{}'},env),403);
  });
  await t.test('initial lookup automation is enabled by default with an explicit opt-out',async()=>{
    assert.deepEqual(await expect(await call('/metadata/preferences'),200),{autoFetchNew:true});
    await expect(await call('/metadata/preferences',{autoFetchNew:true},undefined,'PUT'),200);
    assert.deepEqual(await expect(await call('/metadata/preferences'),200),{autoFetchNew:true});
    await expect(await call('/metadata/preferences',{autoFetchNew:false},undefined,'PUT'),200);
  });
  await db.prepare('INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES(?,?,?,?,?,?)').bind('connection',env.NILEFRAME_DASHBOARD_URL!,'sample-subject','Sample account',await seal(env,{access_token:'sample-access',refresh_token:'sample-refresh'},'connection:connection'),now()+3600).run();
  await db.prepare('INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES(?,?,?,?,?,?)').bind('panel','connection','Sample panel','https://panel.example.test',crypto.randomUUID(),'admin').run();
  const metadataMappingId=crypto.randomUUID();
  const releaseField=metadataSourceFields.some(field=>field.id==='release')?'release':'referenceCode';
  const metadataMapping={name:'Explicit sample mapping',panelId:'panel',system:'by-source',providers:[...metadataProviderIds],
    mappings:['title','caption','performers','tags','categories','studio',releaseField].map(source=>({source,target:source})).concat([{source:'description',target:'semanticDescription'}]),groupCatalogRevision:null};
  await db.prepare('INSERT INTO metadata_mapping_profiles(id,panel_id,name,definition,created_at,updated_at) VALUES(?,?,?,?::jsonb,?,?)')
    .bind(metadataMappingId,'panel',metadataMapping.name,JSON.stringify(metadataMapping),now(),now()).run();
  const nativeFetch=globalThis.fetch;
  const mappingPanelResponse=(value:Parameters<typeof fetch>[0],init?:RequestInit)=>{
    const address=String(value);
    if(!['https://panel.example.test/api/v1/integrations/capabilities','https://panel.example.test/api/v1/integrations/groups'].includes(address))return;
    if(address.endsWith('/groups')){assert.match(new Headers(init?.headers).get('authorization')??'',/^Bearer /);assert.ok(new Headers(init?.headers).get('X-Nileframe-Installation'));}
    return address.endsWith('/groups')?Response.json({error:'Custom groups are not configured in this fixture.'},{status:404}):
      Response.json({metadataFields:['title','semanticDescription','caption','performers','tags','categories','studio','referenceCode'],referenceEnabled:true});
  };
  globalThis.fetch=async(value,init)=>mappingPanelResponse(value,init)??nativeFetch(value,init);
  t.after(()=>{globalThis.fetch=nativeFetch;});
  await db.prepare('INSERT INTO accounts(id,login,token,updated_at) VALUES(?,?,?,?)').bind('account','sample-github','not-a-real-token',now()).run();
  const workerToken='w'.repeat(43);await db.prepare('INSERT INTO worker_credentials(hash,account_id,expires_at) VALUES(?,?,?)').bind(await digest(workerToken),'account',now()+3600).run();
  const browseToken='b'.repeat(43);await db.prepare("INSERT INTO worker_credentials(hash,account_id,expires_at,purpose) VALUES(?,?,?,'browse')").bind(await digest(browseToken),'account',now()+21600).run();
  let job:any,claim:any;
  await expect(await call('/metadata/preferences',{autoFetchNew:true},undefined,'PUT'),200);
  await t.test('new jobs, browse selections, uploads and watchers require an explicit saved metadata mapping',async()=>{
    const input={sourceUrl:'https://jable.tv/videos/missing-mapping-fixture/',panelId:'panel',title:'No mapping selected'};
    const missing=await expect(await call('/jobs',input),409);assert.match(missing.error,/mapping_required/);
    await expect(await call('/watchers',{name:'No mapping watcher',provider:'JableTV',category:'latest',panelId:'panel'}),400);
    const browse=await expect(await call('/browse/transfers',{panelId:'panel',quality:'highest',items:[{pageId:crypto.randomUUID(),videoId:'a'.repeat(64)}]}),409);
    assert.match(browse.error,/mapping_required/);
    const upload=await expect(await call('/uploads',{title:'No mapping file',panelId:'panel',name:'unmapped.mp4',mime:'video/mp4',size:128,sha256:'c'.repeat(64)}),409);
    assert.match(upload.error,/mapping_required/);
    await expect(await call('/jobs',{...input,metadataMappingId:crypto.randomUUID()}),409);
    assert.equal(await db.prepare('SELECT count(*) AS n FROM jobs').first('n'),0);
  });
  await t.test('idempotent creation, private URL rejection, and stable identity for same-code assets',async()=>{
    const input={sourceUrl:'https://jable.tv/videos/sample-001/',panelId:'panel',metadataMappingId,title:'Sample video',referenceCode:'SAMPLE-001'};
    job=(await expect(await call('/jobs',input),201)).job;
    const authored=await db.prepare('SELECT metadata_mapping_snapshot AS snapshot FROM jobs WHERE id=?').bind(job.id).first<{snapshot:unknown}>();
    assert.deepEqual(authored!.snapshot,{...metadataMapping,id:metadataMappingId,revision:1});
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
  await t.test('active transfer admission follows all five live transfer-capable workers',async()=>{
    const extraTokens=Array.from({length:4},(_,index)=>'x'.repeat(42)+String(index));
    const extraJobIds:string[]=[];
    try{
      for(let index=0;index<extraTokens.length;index++){
        const token=extraTokens[index];
        await db.prepare('INSERT INTO worker_credentials(hash,account_id,expires_at,purpose,shared_worker) VALUES(?,?,?, ?,?)')
          .bind(await digest(token),'account',now()+3600,index===0?'browse':'transfer',index===0?1:0).run();
      }
      for(let index=0;index<5;index++){
        const response=await expect(await call('/jobs',{sourceUrl:`https://jable.tv/videos/worker-capacity-fixture-${index}/`,panelId:'panel',metadataMappingId,title:`Worker capacity fixture ${index}`}),201);
        extraJobIds.push(response.job.id);
      }
      const responses=await Promise.all(extraTokens.map((token,index)=>call('/worker/claim',{workerId:`capacity-${index}`},token)));
      const acquired=[];for(const response of responses){const value=await expect(response,200);if(value.job)acquired.push(value.job);}
      assert.equal(acquired.length,4,'the shared browse/transfer credential and three transfer credentials should fill the four slots beyond the existing claim');
      assert.equal(await db.prepare("SELECT count(*)::int AS n FROM jobs WHERE media_id IS NULL AND status IN ('running','pause_requested','cancel_requested') AND lease_until>=?").bind(now()).first('n'),5);
      const blocked=await expect(await call('/worker/claim',{workerId:'capacity-at-limit'},extraTokens[1]),200);
      assert.equal(blocked.job,null,'a sixth media claim must wait even when another credential requests it');
    }finally{
      for(const id of extraJobIds)await db.prepare("UPDATE jobs SET status='cancelled',claim_hash=NULL,lease_until=NULL,updated_at=? WHERE id=?").bind(now(),id).run();
      for(const token of extraTokens)await db.prepare('DELETE FROM worker_credentials WHERE hash=?').bind(await digest(token)).run();
    }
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
    const watcher=await expect(await call('/watchers',{name:'Sample latest',provider:'JableTV',category:'latest',panelId:'panel',metadataMappingId}),201);
    assert.equal(watcher.enabled,false);assert.equal(watcher.baseline,now()-now()%86400);
    await expect(await call('/watchers/'+watcher.id+'/control',{operation:'start'}),200);
    await expect(await call('/watchers/'+watcher.id+'/control',{operation:'stop'}),200);
  });
  await t.test('only exact codes reach review and approvals are scoped to one asset and version',async()=>{
    await expect(await call('/jobs',{sourceUrl:'https://jable.tv/videos/metadata-review-fixture/',panelId:'panel',metadataMappingId,title:'Review fixture',referenceCode:'SAMPLE-001'}),201);
    const {task}=await expect(await call('/worker/metadata/claim',{},workerToken),200);
    const path='/worker/metadata/'+task.id+'/result';
    const proof={claimToken:task.claimToken,candidates:['SAMPLE-001','SAMPLE-01'].map(referenceCode=>({provider:'javbus',referenceCode,patch:{title:'Sample',referenceCode},provenance:{}}))};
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
    await expect(await call('/jobs/'+task.jobId+'/control',{operation:'pause'}),200);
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
    const input={title:'File transfer',panelId:'panel',metadataMappingId,name:'sample.mp4',mime:'video/mp4',size:128,sha256:'b'.repeat(64)};
    const installationId=await db.prepare("SELECT installation_id FROM panels WHERE id='panel'").first('installation_id');
    let receipt:any,swap=false;
    globalThis.fetch=async(url,init)=>{
      const mappingResponse=mappingPanelResponse(url,init);if(mappingResponse)return mappingResponse;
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
  await t.test('OAuth, fork discovery, safe sync and automatic five-slot scheduling',async t=>{
    const original=globalThis.fetch;
    env.GITHUB_CLIENT_ID='client';env.GITHUB_CLIENT_SECRET='fixture-secret';
    const {publicKey,privateKey}=await generateKeyPair('RS256');
    const source={id:1504166396,owner:{login:'iamnadith',id:1},default_branch:'main',private:false,fork:false};
    let user={id:2,login:'sample-a'},forks=0,posts=0;
    const repos:any[]=[{id:41,private:false,owner:{id:3,login:'sample-b'},source,fork:true,default_branch:'main',full_name:'sample-b/renamed'}];
    const files:Record<number,Record<string,string>>={},runs:any[]=[],disabled=new Set<number>();
    let cancellations=0;
    globalThis.fetch=async(url,init)=>{
      const mappingResponse=mappingPanelResponse(url,init);if(mappingResponse)return mappingResponse;
      const path=new URL(String(url)).pathname,method=init?.method??'GET';
      const body=init?.body?JSON.parse(String(init.body)):null;
      assert.notEqual(method,'DELETE','Account removal must never delete a GitHub repository.');
      if(path==='/.well-known/jwks')return Response.json({keys:[{...await exportJWK(publicKey),kid:'local-fixture',alg:'RS256'}]});
      if(path==='/login/oauth/access_token'){
        assert.equal(body.client_secret,env.GITHUB_CLIENT_SECRET);
        assert.equal(body.code_verifier.length,43);
        if(body.code==='app')return Response.json({access_token:'ghu_fixture',scope:''});
        return Response.json({access_token:'fixture-token-'+user.id,scope:body.code==='partial'?'repo':'repo,workflow'});
      }
      assert.match(new Headers(init?.headers).get('authorization')!,/^Bearer fixture-token-/);
      if(path==='/user')return Response.json(user);
      if(path==='/repos/iamnadith/nileframe-flow'||path==='/repositories/'+source.id)return Response.json({...source,full_name:'iamnadith/nileframe-flow'});
      if(path.startsWith('/repos/iamnadith/nileframe-flow/compare/main...'))return Response.json({status:'ahead',base_commit:{sha:'upstream'},merge_base_commit:{sha:'upstream'}});
      if(path==='/repos/iamnadith/nileframe-flow/forks'){
        if(method==='GET')return Response.json(repos);
        forks++;
        const repo={id:42,owner:user,fork:true,private:false,source,default_branch:'main',full_name:user.login+'/'+body.name};
        repos.push(repo);return Response.json(repo);
      }
      if(path==='/user/repos'){
        assert.equal(body.private,true);
        const repo={id:43,owner:user,private:true,default_branch:'main',full_name:user.login+'/'+body.name};
        repos.push(repo);return Response.json(repo);
      }
      const repo=path.startsWith('/repos/iamnadith/nileframe-flow/')?{...source,full_name:'iamnadith/nileframe-flow'}:repos.find(r=>path==='/repositories/'+r.id||path.startsWith('/repos/'+r.full_name+'/'));
      if(!repo)return new Response(null,{status:404});
      if(path.startsWith('/repositories/'))return Response.json(repo);
      const relative=path.slice(('/repos/'+repo.full_name).length);
      if(relative==='/git/ref/heads/main')return Response.json({object:{sha:'a'.repeat(40)}});
      if(relative==='/git/commits/'+'a'.repeat(40))return Response.json({tree:{sha:'old'}});
      if(relative==='/git/trees'){
        assert.ok(!body.tree.some((entry:{path:string})=>entry.path==='workers/flow-worker.py'),'The synced source must not be rewritten.');
        files[repo.id]=Object.fromEntries(body.tree.filter((entry:{sha?:string|null})=>entry.sha!==null).map((entry:{path:string;content:string})=>[entry.path,entry.content]));
        return Response.json({sha:'new'});
      }
      if(relative==='/git/commits')return Response.json({sha:'a'.repeat(40)});
      if(relative==='/git/refs/heads/main'){assert.equal(body.force,false);return Response.json({});}
      if(relative==='/actions/permissions')return Response.json({enabled:true});
      if(relative==='/actions/workflows/flow-worker.yml')return Response.json({state:disabled.has(repo.id)?'disabled_manually':'active'});
      if(relative==='/actions/workflows/flow-worker.yml/disable'){disabled.add(repo.id);return new Response(null,{status:204});}
      if(relative==='/actions/workflows/flow-worker.yml/enable'){disabled.delete(repo.id);return new Response(null,{status:204});}
      if(relative==='/contents/.github/workflows')return Response.json(Object.keys(files[repo.id]??{}).filter(path=>path.startsWith('.github/workflows/')).map(path=>({path,type:'file'})));
      if(relative.startsWith('/contents/')){
        const content=relative==='/contents/workers/flow-worker.py'?workerSource:files[repo.id]?.[relative.slice(10)];
        return content?Response.json({content:Buffer.from(content).toString('base64')}):new Response(null,{status:404});
      }
      if(relative.startsWith('/actions/runs/')&&relative.endsWith('/cancel')){
        cancellations++;
        runs.find(r=>String(r.id)===relative.split('/').at(-2)).status='completed';
        return new Response(null,{status:202});
      }
      if(relative.startsWith('/actions/runs/'))return Response.json(runs.find(r=>String(r.id)===relative.split('/').at(-1)));
      if(relative.endsWith('/runs'))return Response.json({workflow_runs:runs.filter(r=>r.repo===repo.id&&!r.hidden)});
      if(relative.endsWith('/dispatches')){
        posts++;
        runs.push({id:posts,repo:repo.id,hidden:true,display_title:'Flow '+body.inputs.dispatch_id+' slot '+body.inputs.slot,head_sha:'a'.repeat(40),head_branch:'main',event:'workflow_dispatch',run_attempt:1,status:'queued',path:'.github/workflows/flow-worker.yml',html_url:'https://github.com/fixture'});
        return new Response(null,{status:204});
      }
      throw Error('Unexpected GitHub request '+relative);
    };
    async function connect(){
      const start=await call('/github/connect');
      assert.equal(start.status,302);
      const link=new URL(start.headers.get('location')!);
      assert.equal(link.searchParams.get('scope'),'repo workflow offline_access');
      assert.equal(link.searchParams.get('code_challenge_method'),'S256');
      const path='/github/callback?code=fixture&state='+link.searchParams.get('state');
      const finish=await call(path);
      assert.equal(finish.headers.get('location'),'/?view=workers&github=connected',await finish.text());
      await expect(await call(path),409);
      const row=await db.prepare('SELECT * FROM accounts WHERE github_id=?').bind(String(user.id)).first<any>();
      assert.equal(row.state,'ready');assert.ok(!row.token.includes('fixture-token'));
      return '/github/accounts/'+row.id;
    }
    try{
      await expect(await call('/github/callback?code=fake&state=wrong'),409);
      for(const code of ['app','partial']){
        const start=await call('/github/connect');
        const state=new URL(start.headers.get('location')!).searchParams.get('state');
        const failure=await call('/github/callback?code='+code+'&state='+state);
        assert.equal(failure.status,302);
        assert.match(failure.headers.get('location')!,code==='app'?/wrong-app/:/scope/);
        assert.equal(await db.prepare('SELECT id FROM accounts WHERE github_id=?').bind('2').first(),null);
      }
      const a=await connect();
      assert.equal(forks,1);
      user={id:3,login:'sample-b'};
      const b=await connect();assert.equal(forks,1);
      assert.equal(await connect(),b);assert.equal(forks,1);
      await db.prepare("UPDATE accounts SET worker_version='outdated-fixture' WHERE id=?").bind(a.split('/').at(-1)!).run();
      await expect(await call('/github/refresh',{}),200);
      assert.match(String(await db.prepare('SELECT worker_version FROM accounts WHERE id=?').bind(a.split('/').at(-1)!).first('worker_version')),/^[a-f0-9]{64}$/);
      assert.match(files[41]['.github/workflows/flow-worker.yml'],/id-token: write/);
      assert.match(files[41]['.github/workflows/flow-worker.yml'],/runs-on: ubuntu-latest/);
      assert.ok(!JSON.stringify(files).includes('fixture-token'));
      assert.equal(files[source.id],undefined);
      await expect(await call(a+'/control',{enabled:true,maxWorkers:6}),400);
      await expect(await call(a+'/control',{enabled:true,maxWorkers:2}),200);
      await expect(await call(b+'/control',{enabled:true,maxWorkers:5}),200);
      for(const res of await Promise.all(Array.from({length:8},()=>call(a+'/dispatch',{}))))await expect(res,200);
      await expect(await call(a+'/dispatch',{}),200);
      await expect(await call(a+'/dispatch',{}),200);
      assert.equal(posts,2);
      await t.test('worker account diagnostics expose exact unresolved reservation evidence',async()=>{
        const accountId=a.split('/').at(-1)!;
        const reservationId=crypto.randomUUID();
        await db.prepare("INSERT INTO dispatches(id,account_id,state,created_at,updated_at,repository_id,slot,capacity_protocol,kind,purpose) VALUES(?,?,'uncertain',?,?,?,5,0,'dispatch','transfer')")
          .bind(reservationId,accountId,now()-3600,now()-120,'42').run();
        const list=await expect(await call('/github/accounts'),200);
        const account=(list.accounts as {id:string;reservationCount:number;reservations:{id:string;state:string;repository_id:string|null;slot:number|null;purpose:string|null;run_id:string|null}[]}[])
          .find(entry=>entry.id===accountId);
        assert.ok(account);
        assert.ok(account.reservationCount>=1);
        assert.ok(account.reservations.some(row=>row.id===reservationId&&row.state==='uncertain'&&row.repository_id==='42'&&row.slot===5&&row.purpose==='transfer'&&row.run_id===null));
        assert.equal(JSON.stringify(account.reservations).includes('fixture-token'),false);
          const retiredId=crypto.randomUUID(),retiredAt=now(),evidence={complete:true,workflowPath:'.github/workflows/flow-worker.yml',
            repositories:[{repositoryId:'42',checkedAt:retiredAt,statusCounts:{queued:0,in_progress:0,completed:0}}]};
          await db.prepare(`INSERT INTO dispatches(id,account_id,state,created_at,updated_at,repository_id,slot,capacity_protocol,kind,purpose,
            absence_count,absence_first_at,absence_last_at,absence_last_evidence,retired_at,retirement_reason)
            VALUES(?,?,'completed',?,?,?,5,0,'dispatch','transfer',2,?,?,?::jsonb,?,'confirmed_absent_after_two_complete_inventories')`)
            .bind(retiredId,accountId,retiredAt-3600,retiredAt,'42',retiredAt-1800,retiredAt-900,JSON.stringify(evidence),retiredAt).run();
          const retiredList=await expect(await call('/github/accounts'),200);
          const retiredAccount=(retiredList.accounts as {id:string;retiredReservationCount:number;retiredReservations:{id:string;
            retirement_reason:string;retirement_evidence:typeof evidence}[]}[]).find(entry=>entry.id===accountId);
          assert.ok(retiredAccount);assert.ok(retiredAccount.retiredReservationCount>=1);
          const diagnostic=retiredAccount.retiredReservations.find(row=>row.id===retiredId);
          assert.equal(diagnostic?.retirement_reason,'confirmed_absent_after_two_complete_inventories');
          assert.deepEqual(diagnostic?.retirement_evidence,evidence);
        await db.prepare('DELETE FROM dispatches WHERE id=?').bind(reservationId).run();
          await db.prepare('DELETE FROM dispatches WHERE id=?').bind(retiredId).run();
      });
      for(let i=0;i<5;i++)await expect(await call('/jobs',{sourceUrl:'https://jable.tv/videos/test-'+i+'/',panelId:'panel',metadataMappingId,title:'Fixture '+i}),201);
      await expect(await call('/github/auto',{}),200);
      assert.equal(posts,5);
      for(const run of runs)run.hidden=false;
      await expect(await call('/github/auto',{}),200);
      assert.equal(posts,5);
      assert.equal(runs.filter(r=>r.repo===42).length,2);
      await t.test('OIDC only accepts the authorized workflow, commit, dispatch and account',async()=>{
        const repository=repos[1].full_name;
        const claims={sub:'repo:'+repository+':ref:refs/heads/main',sha:'a'.repeat(40),repository,repository_id:'42',
          run_attempt:'1',repository_owner_id:'2',repository_visibility:'public',runner_environment:'github-hosted',run_id:'1',event_name:'workflow_dispatch',
          ref:'refs/heads/main',workflow_ref:repository+'/.github/workflows/flow-worker.yml@refs/heads/main'};
        const exchange=async(overrides:Record<string,unknown>)=>{
          const assertion=await new SignJWT({...claims,...overrides}).setProtectedHeader({alg:'RS256',kid:'local-fixture'})
            .setIssuer('https://token.actions.githubusercontent.com').setAudience(env.PUBLIC_ORIGIN).setIssuedAt().setExpirationTime('5m').sign(privateKey);
          return call('/worker/exchange',{accountId:a.split('/').at(-1),assertion});
        };
        runs[0].status='in_progress';runs[0].run_attempt=1;
        await expect(await exchange({sha:'unexpected'}),403);
        await expect(await exchange({repository_id:'41'}),403);
        await expect(await exchange({event_name:'pull_request'}),403);
        await expect(await exchange({run_id:'2',repository_owner_id:'8'}),403);
        await db.prepare("UPDATE dispatches SET run_id=NULL,updated_at=? WHERE id=?").bind(now()-1200,runs[0].display_title.split(' ')[1]).run();
        runs[0].status='queued'; // GitHub's listing can lag the signed running job.
        const auth=await expect(await exchange({}),200);
        runs[0].status='in_progress';
        assert.equal(auth.expiresIn,21600);assert.equal(auth.purpose,'transfer');
        await expect(await call('/worker/work-state',undefined,auth.token),200);
        runs[0].run_attempt=2;
        await expect(await exchange({}),403);
        await expect(await exchange({event_name:'schedule'}),403);
      });
      runs[0].hidden=true;
      await expect(await call('/github/auto',{}),200);assert.equal(posts,5);
      runs[0].status='completed';
      await expect(await call('/github/auto',{}),200);assert.equal(posts,6);
      repos[0].full_name='sample-b/renamed-again';
      await expect(await call('/github/refresh',{}),200);
      assert.equal(await db.prepare('SELECT repository FROM accounts WHERE github_id=?').bind('3').first('repository'),repos[0].full_name);
      repos[0].owner.id=999;
      await expect(await call(b+'/dispatch',{}),409);
      await expect(await call(b+'/provision',{}),409);
      user=source.owner;
      await connect();assert.ok(files[source.id]);assert.equal(forks,1);
      await t.test('removing an account revokes workers, stops its workflow and retains transfer history',async()=>{
        const accountId=a.split('/').at(-1)!;
        const transfer=(await expect(await call('/jobs',{sourceUrl:'https://jable.tv/videos/retained-history/',panelId:'panel',metadataMappingId,title:'Retained transfer'}),201)).job;
        await db.prepare("UPDATE jobs SET account_id=?,status='completed',stage='completed' WHERE id=?").bind(accountId,transfer.id).run();
        const revoked='r'.repeat(43);
        await db.prepare('INSERT INTO worker_credentials(hash,account_id,expires_at) VALUES(?,?,?)')
          .bind(await digest(revoked),accountId,now()+3600).run();
        await expect(await call('/worker/work-state',undefined,revoked),200);
        runs.forEach(run=>{run.hidden=false;}); // Cleanup has a complete GitHub inventory.
        const response=await expect(await call(a,undefined,undefined,'DELETE'),200);
        assert.deepEqual(response,{removed:true});
        assert.ok(disabled.has(42));assert.ok(cancellations>0);
        assert.equal(repos.length,2);
        const list=await expect(await call('/github/accounts'),200);
        assert.ok(!list.accounts.some((entry:any)=>entry.id===accountId));
        assert.ok(!(await expect(await call('/overview'),200)).workers.some((entry:any)=>entry.id===accountId));
        await expect(await call('/worker/work-state',undefined,revoked),401);
        assert.equal(await db.prepare('SELECT count(*) AS n FROM worker_credentials WHERE account_id=?').bind(accountId).first('n'),0);
        const archived=await db.prepare('SELECT * FROM accounts WHERE id=?').bind(accountId).first<any>();
        assert.equal(archived.state,'removed');assert.equal(archived.token,'');assert.equal(archived.enabled,0);
        const kept=await db.prepare('SELECT asset_id,upload_id,account_id FROM jobs WHERE id=?').bind(transfer.id).first<any>();
        assert.deepEqual(kept,{asset_id:transfer.asset_id,upload_id:transfer.upload_id,account_id:accountId});
        await expect(await call(a+'/control',{enabled:true}),404);
        await expect(await call(a+'/provision',{}),404);
        await expect(await call(a+'/dispatch',{}),409);
        const before=cancellations;
        await expect(await call(a,undefined,undefined,'DELETE'),200);
        assert.equal(cancellations,before);
        user={id:2,login:'sample-a'};
        assert.equal(await connect(),a);
        assert.equal(forks,1);await expect(await call('/github/refresh',{}),200);assert.ok(!disabled.has(42));
        assert.equal(await db.prepare('SELECT enabled FROM accounts WHERE id=?').bind(accountId).first('enabled'),1);
      });
      await t.test('a repository ownership mismatch cannot prevent local removal or touch the other repository',async()=>{
        const otherBefore=await db.prepare('SELECT token FROM accounts WHERE github_id=?').bind('2').first('token');
        const result=await expect(await call(b,undefined,undefined,'DELETE'),200);
        assert.equal(result.removed,true);assert.match(result.warning,/shutdown could not/);
        assert.ok(!disabled.has(41));
        assert.equal(await db.prepare('SELECT token FROM accounts WHERE github_id=?').bind('2').first('token'),otherBefore);
        assert.ok((await expect(await call('/github/accounts'),200)).retiring>0);
        runs.filter(run=>run.repo===41).forEach(run=>{run.status='completed';});
        await expect(await call('/github/refresh',{}),200);
        assert.ok((await expect(await call('/github/accounts'),200)).retiring>0); // Ownership mismatch prevents authoritative terminal verification.
      });
    }finally{globalThis.fetch=original;}
  });
  await t.test('concurrent removal is idempotent even for an account that was never provisioned',async()=>{
    const id=crypto.randomUUID();
    await db.prepare('INSERT INTO accounts(id,login,token,updated_at) VALUES(?,?,?,?)').bind(id,'unprovisioned-fixture','invalid-expired-credential',now()).run();
    await db.prepare("INSERT INTO dispatches(id,account_id,state,created_at,updated_at) VALUES(?,?,'uncertain',?,?)")
      .bind(crypto.randomUUID(),id,now()-700,now()-700).run();
    const reservedBefore=(await expect(await call('/github/accounts'),200)).retiring;
    const responses=await Promise.all([call('/github/accounts/'+id,undefined,undefined,'DELETE'),call('/github/accounts/'+id,undefined,undefined,'DELETE')]);
    for(const response of responses)assert.deepEqual(await expect(response,200),{removed:true});
    assert.equal(await db.prepare('SELECT token FROM accounts WHERE id=?').bind(id).first('token'),'');
    assert.equal((await expect(await call('/github/accounts'),200)).retiring,reservedBefore+1); // An ambiguous historical dispatch remains reserved.
    await expect(await call('/github/accounts/missing-account',undefined,undefined,'DELETE'),404);
  });
  await t.test('manual transfers infer and repair codes, fence old lookup results and expose provider errors',async()=>{
    const inferred=(await expect(await call('/jobs',{sourceUrl:'https://jable.tv/videos/fix-100/',panelId:'panel',metadataMappingId,title:'Manual inferred release'}),201)).job;
    assert.equal(inferred.reference_code,'FIX-100');
    const input={sourceUrl:'https://jable.tv/videos/manual-no-code/',panelId:'panel',metadataMappingId,title:'Manual reference fixture'};
    const original=(await expect(await call('/jobs',input),201)).job;
    assert.equal(original.reference_code,'');
    const rescued=(await expect(await call('/jobs',{...input,referenceCode:'FIX-101'}),201)).job;
    assert.equal(rescued.id,original.id);assert.equal(rescued.asset_id,original.asset_id);assert.equal(rescued.upload_id,original.upload_id);
    await db.prepare("UPDATE metadata_tasks SET status='no_match' WHERE job_id<>?").bind(original.id).run();
    assert.equal(await db.prepare('SELECT status FROM metadata_tasks WHERE job_id=?').bind(original.id).first('status'),'not_requested');
    await expect(await call('/jobs/'+original.id+'/metadata/enrich',{}),200);
    const old=(await expect(await call('/worker/metadata/claim',{},workerToken),200)).task;
    assert.equal(old.jobId,original.id);assert.equal(old.referenceCode,'FIX-101');
    const repaired=await expect(await call('/jobs/'+original.id+'/reference-code',{referenceCode:'FIX-102',expectedVersion:rescued.metadata_version}),200);
    await expect(await call('/worker/metadata/'+old.id+'/result',{claimToken:old.claimToken,candidates:[],errors:[]},workerToken),409);
    assert.equal((await expect(await call('/worker/metadata/claim',{},workerToken),200)).task,null);
    await expect(await call('/jobs/'+original.id+'/metadata/enrich',{}),200);
    const task=(await expect(await call('/worker/metadata/claim',{},workerToken),200)).task;
    assert.equal(task.referenceCode,'FIX-102');
    await expect(await call('/worker/metadata/'+task.id+'/result',{claimToken:task.claimToken,candidates:[],errors:[{provider:'javbus',error:'Provider page unavailable'}]},workerToken),200);
    const failed=await expect(await call('/jobs/'+original.id+'/metadata'),200);
    assert.equal(failed.job.metadata_status,'lookup_failed');assert.match(failed.task.error,/Provider page unavailable/);
    await expect(await call('/jobs/'+original.id+'/metadata/enrich',{}),200);
    assert.equal((await expect(await call('/jobs/'+original.id+'/metadata'),200)).job.metadata_status,'pending');
    const retry=(await expect(await call('/worker/metadata/claim',{},workerToken),200)).task;
    await db.prepare('UPDATE metadata_tasks SET require_review=0 WHERE id=?').bind(retry.id).run(); // Explicit automatic-refresh fixture.
    const proof={claimToken:retry.claimToken,candidates:[{provider:'javbus',referenceCode:'FIX-102',patch:{referenceCode:'FIX-102',title:'Verified fixture',studio:'Example studio',performers:['Example performer'],tags:['Example tag']},provenance:{}}]};
    await expect(await call('/worker/metadata/'+retry.id+'/result',proof,workerToken),200);
    const review=await expect(await call('/jobs/'+original.id+'/metadata'),200);
    assert.equal(review.job.metadata_status,'review');
    assert.equal(review.candidates.filter((item:any)=>item.status==='review').length,1);
    await expect(await call('/jobs/'+original.id+'/metadata/approve',{candidateId:review.candidates[0].id,expectedVersion:repaired.metadataVersion,patch:{referenceCode:'FIX-102',title:'Verified fixture',studio:'Example studio',performers:['Example performer'],tags:['Example tag']} }),200);
    const approved=await db.prepare('SELECT id,asset_id,upload_id,metadata_status,metadata FROM jobs WHERE id=?').bind(original.id).first<any>();
    assert.equal(approved.metadata_status,'approved');assert.equal(approved.asset_id,original.asset_id);assert.equal(approved.upload_id,original.upload_id);
    assert.deepEqual(JSON.parse(approved.metadata).patch.performers,['Example performer']);
    await expect(await call('/jobs/'+original.id+'/reference-code',{referenceCode:'FIX-103',expectedVersion:rescued.metadata_version}),409);
  });
  await t.test('verified metadata auto-approves only its exact asset and preserves later manual edits',async()=>{
    const job=(await expect(await call('/jobs',{sourceUrl:'https://jable.tv/videos/verified-auto-release/',panelId:'panel',metadataMappingId,title:'Verified automated fixture',referenceCode:'AUTO-001'}),201)).job;
    await db.prepare("UPDATE metadata_tasks SET status='no_match' WHERE job_id<>?").bind(job.id).run();
    const task=(await expect(await call('/worker/metadata/claim',{},workerToken),200)).task;
    const patch={referenceCode:'AUTO-001',title:'Exact verified fixture',studio:'Example studio',performers:['Example performer'],tags:['Example tag'],categories:['Example category']};
    const provenance=Object.fromEntries(Object.keys(patch).map(field=>[field,{provider:'javdb',referenceCode:'AUTO-001',sourceUrl:'https://javdb.com/v/fixture',fetchedAt:new Date().toISOString()}]));
    const candidate={provider:'javdb',referenceCode:'AUTO-001',patch,provenance,projectData:{presentation:{language:'en',formatVersion:3}}};
    const result=await expect(await call('/worker/metadata/'+task.id+'/result',{claimToken:task.claimToken,candidates:[candidate]},workerToken),200);
    assert.equal(result.autoApproved,true);
    const approved=await db.prepare('SELECT * FROM jobs WHERE id=?').bind(job.id).first<any>();
    assert.equal(approved.metadata_status,'approved');assert.equal(approved.metadata_version,1);
    assert.equal(approved.asset_id,job.asset_id);assert.equal(approved.upload_id,job.upload_id);
    assert.deepEqual(JSON.parse(approved.metadata).patch.performers,['Example performer']);
    assert.deepEqual(JSON.parse(approved.metadata).patch.categories,['Example category']);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM events WHERE job_id=? AND kind='metadata_auto_approved'").bind(job.id).first('n'),1);
    await expect(await call('/jobs/'+job.id+'/metadata/enrich',{}),200);
    const refreshTask=(await expect(await call('/worker/metadata/claim',{},workerToken),200)).task;
    await db.prepare('UPDATE metadata_tasks SET require_review=0 WHERE id=?').bind(refreshTask.id).run(); // Explicit automatic-refresh fixture.
    const newer={...candidate,provider:'multi-source',patch:{...patch,studio:'Verified English studio'},provenance:{...provenance,studio:{...provenance.studio,provider:'r18dev',sourceUrl:'https://r18.dev/videos/vod/movies/detail/-/combined=fixture/json'}}};
    const refreshed=await expect(await call('/worker/metadata/'+refreshTask.id+'/result',{claimToken:refreshTask.claimToken,candidates:[newer]},workerToken),200);
    assert.equal(refreshed.autoApproved,true);
    const current=await db.prepare('SELECT metadata_version,metadata,asset_id,upload_id FROM jobs WHERE id=?').bind(job.id).first<any>();
    assert.equal(current.metadata_version,2);assert.equal(current.asset_id,job.asset_id);assert.equal(current.upload_id,job.upload_id);
    assert.equal(JSON.parse(current.metadata).patch.studio,'Verified English studio');
    await expect(await call('/jobs/'+job.id+'/metadata/enrich',{}),200);
    const partialTask=(await expect(await call('/worker/metadata/claim',{},workerToken),200)).task;
    await db.prepare('UPDATE metadata_tasks SET require_review=0 WHERE id=?').bind(partialTask.id).run(); // Explicit automatic-refresh fixture.
    const partial={...candidate,patch:{referenceCode:'AUTO-001',title:'AUTO-001',tags:['Example tag']},projectData:{completeness:{availableFields:['tags'],missingFields:['title','studio','performers','categories'],englishFields:['tags'],partialEnglishFields:[]},presentation:{language:'en',formatVersion:2,untranslatedFields:['title','studio','performers'],notes:['English title unavailable','A verified English provider title is unavailable. Media Panel retains the original source video title.']}}};
    const retained=await expect(await call('/worker/metadata/'+partialTask.id+'/result',{claimToken:partialTask.claimToken,candidates:[partial]},workerToken),200);
    assert.equal(retained.autoApproved,true);
    const preserved=JSON.parse((await db.prepare('SELECT metadata FROM jobs WHERE id=?').bind(job.id).first<string>('metadata'))!);
    assert.equal(preserved.patch.title,'Exact verified fixture');assert.equal(preserved.patch.studio,'Verified English studio');
    assert.deepEqual(preserved.patch.performers,['Example performer']);
    assert.deepEqual(preserved.projectData.presentation.untranslatedFields,[]);
    assert.deepEqual(preserved.projectData.presentation.notes,[]);
    assert.deepEqual(preserved.projectData.completeness.missingFields,[]);
    assert.ok(preserved.projectData.completeness.englishFields.includes('title'));
    assert.equal(preserved.provenance.studio.provider,'r18dev');
    // Turning off the first lookup does not disable sync on explicit refresh.
    await expect(await call('/metadata/preferences',{autoFetchNew:false},undefined,'PUT'),200);
    const beforeFetch=await db.prepare('SELECT metadata,metadata_version FROM jobs WHERE id=?').bind(job.id).first<{metadata:string;metadata_version:number}>();
    await expect(await call('/jobs/'+job.id+'/metadata/enrich',{}),200);
    await db.prepare("UPDATE jobs SET status='paused' WHERE id=?").bind(job.id).run();
    const manualTask=(await expect(await call('/worker/metadata/claim',{},workerToken),200)).task;
    assert.equal(manualTask.jobId,job.id,'Explicit metadata fetch is independent of paused transfers.');
    const manualResult=await expect(await call('/worker/metadata/'+manualTask.id+'/result',{claimToken:manualTask.claimToken,candidates:[candidate]},workerToken),200);
    assert.equal(manualResult.autoApproved,true);
    const afterFetch=await db.prepare('SELECT metadata,metadata_version FROM jobs WHERE id=?').bind(job.id).first<{metadata_version:number}>();
    assert.equal(afterFetch?.metadata_version,beforeFetch!.metadata_version+1);
    const fetchedReview=await expect(await call('/jobs/'+job.id+'/metadata'),200);
    assert.equal(fetchedReview.task.require_review,0);assert.equal(fetchedReview.task.status,'approved');
    assert.equal(await db.prepare('SELECT require_review FROM metadata_tasks WHERE id=?').bind(manualTask.id).first('require_review'),0);
    await db.prepare("UPDATE jobs SET status='queued' WHERE id=?").bind(job.id).run();
    await expect(await call('/jobs/'+job.id+'/metadata/approve',{expectedVersion:4,patch:{studio:'Manual studio'}}),200);
    await expect(await call('/metadata/preferences',{autoFetchNew:true},undefined,'PUT'),200);
    await expect(await call('/jobs/'+job.id+'/metadata/enrich',{}),200);
    const again=(await expect(await call('/worker/metadata/claim',{},workerToken),200)).task;
    const noOverwrite=await expect(await call('/worker/metadata/'+again.id+'/result',{claimToken:again.claimToken,candidates:[candidate]},workerToken),200);
    assert.equal(noOverwrite.autoApproved,true,'Automatic sync must preserve the manually authored studio.');
    assert.equal(JSON.parse((await db.prepare('SELECT metadata FROM jobs WHERE id=?').bind(job.id).first<string>('metadata'))!).patch.studio,'Manual studio');
    const ambiguous=(await expect(await call('/jobs',{sourceUrl:'https://jable.tv/videos/ambiguous-auto-release/',panelId:'panel',metadataMappingId,title:'Ambiguous fixture',referenceCode:'AUTO-002'}),201)).job;
    await db.prepare("UPDATE metadata_tasks SET status='no_match' WHERE job_id<>?").bind(ambiguous.id).run();
    const multiple=(await expect(await call('/worker/metadata/claim',{},workerToken),200)).task;
    assert.equal(multiple.jobId,ambiguous.id);
    const candidates=[{...candidate,referenceCode:'AUTO-002',patch:{title:'Fixture result'},provenance:{title:{...provenance.title,referenceCode:'AUTO-002'}}},{provider:'javbus',referenceCode:'AUTO-002',patch:{title:'Different fixture'},provenance:{}}];
    const review=await expect(await call('/worker/metadata/'+multiple.id+'/result',{claimToken:multiple.claimToken,candidates},workerToken),200);
    assert.equal(review.autoApproved,undefined);
    assert.equal(await db.prepare('SELECT metadata_status FROM jobs WHERE id=?').bind(ambiguous.id).first('metadata_status'),'review');
  });
  await t.test('verified native names and actual titles survive partial refresh without becoming reference codes',async()=>{
    const job=(await expect(await call('/jobs',{sourceUrl:'https://jable.tv/videos/native-metadata-fixture/',panelId:'panel',metadataMappingId,title:'Source video fixture',referenceCode:'NATIVE-001'}),201)).job;
    await db.prepare("UPDATE metadata_tasks SET status='no_match' WHERE job_id<>?").bind(job.id).run();
    const patch={referenceCode:'NATIVE-001',title:'\u539f\u984c\u306e\u6620\u753b',performers:['\u5c71\u7530\u82b1\u5b50'],categories:['Documentary'],tags:['Documentary']};
    const source={provider:'libredmm',referenceCode:'NATIVE-001',sourceUrl:'https://www.libredmm.com/movies/NATIVE-001',fetchedAt:new Date().toISOString()};
    const candidate={provider:'libredmm',referenceCode:'NATIVE-001',patch,provenance:Object.fromEntries(Object.keys(patch).map(key=>[key,source])),projectData:{presentation:{language:'en',formatVersion:3,untranslatedFields:['title','performers']}}};
    const task=(await expect(await call('/worker/metadata/claim',{},workerToken),200)).task;
    assert.equal(task.jobId,job.id);assert.equal(task.sourceTitle,'Source video fixture');
    assert.equal((await expect(await call('/worker/metadata/'+task.id+'/result',{claimToken:task.claimToken,candidates:[candidate]},workerToken),200)).autoApproved,true);
    await expect(await call('/jobs/'+job.id+'/metadata/enrich',{}),200);
    const retry=(await expect(await call('/worker/metadata/claim',{},workerToken),200)).task;
    await db.prepare('UPDATE metadata_tasks SET require_review=0 WHERE id=?').bind(retry.id).run(); // Explicit automatic-refresh fixture.
    const partial={...candidate,patch:{referenceCode:'NATIVE-001',title:'NATIVE-001',tags:['Documentary']}};
    assert.equal((await expect(await call('/worker/metadata/'+retry.id+'/result',{claimToken:retry.claimToken,candidates:[partial]},workerToken),200)).autoApproved,true);
    const record=await db.prepare('SELECT asset_id,upload_id,metadata FROM jobs WHERE id=?').bind(job.id).first<any>();
    const metadata=JSON.parse(record.metadata);
    assert.equal(record.asset_id,job.asset_id);assert.equal(record.upload_id,job.upload_id);
    assert.equal(metadata.patch.title,patch.title);assert.deepEqual(metadata.patch.performers,patch.performers);
    assert.deepEqual(metadata.patch.categories,['Documentary']);assert.deepEqual(metadata.projectData.presentation.untranslatedFields.sort(),['performers','title']);
    await expect(await call('/jobs/'+job.id+'/metadata/enrich',{}),200);
    const englishTask=(await expect(await call('/worker/metadata/claim',{},workerToken),200)).task;
    await db.prepare('UPDATE metadata_tasks SET require_review=0 WHERE id=?').bind(englishTask.id).run(); // Explicit automatic-refresh fixture.
    const englishPatch={referenceCode:'NATIVE-001',title:'Source published English fixture',performers:['Sample Performer'],tags:['Documentary'],categories:['Documentary']};
    const englishSource={...source,provider:'javtrailers',sourceUrl:'https://javtrailers.com/video/fixture00001'};
    const english={provider:'javtrailers',referenceCode:'NATIVE-001',patch:englishPatch,provenance:Object.fromEntries(Object.keys(englishPatch).map(key=>[key,englishSource])),
      projectData:{presentation:{language:'en',formatVersion:3,untranslatedFields:[]},englishTitleSource:'source-published',titleTranslationStatus:'not-declared',
        performerLookups:[{provider:'javtrailers',sourceId:'a'.repeat(24),name:'Sample Performer',originalName:patch.performers[0],sourceUrl:'https://javtrailers.com/casts/sample-performer',status:'verified',fetchedAt:source.fetchedAt}]}};
    assert.equal((await expect(await call('/worker/metadata/'+englishTask.id+'/result',{claimToken:englishTask.claimToken,candidates:[english]},workerToken),200)).autoApproved,true);
    const final=await db.prepare('SELECT asset_id,upload_id,metadata FROM jobs WHERE id=?').bind(job.id).first<any>();
    assert.equal(final.asset_id,job.asset_id);assert.equal(final.upload_id,job.upload_id);
    assert.equal(JSON.parse(final.metadata).patch.title,englishPatch.title);
    assert.deepEqual(JSON.parse(final.metadata).patch.performers,['Sample Performer']);
    assert.equal(JSON.parse(final.metadata).projectData.performerLookups[0].status,'verified');
  });
  await t.test('source pages are worker-fenced, cached and manually transferred without mixing releases',async()=>{
    await db.prepare("UPDATE accounts SET enabled=0 WHERE id<>'account'").run();
    const value={provider:'JableTV',category:'latest',page:1,query:''};
    await expect(await call('/worker/browse/claim',{},workerToken),403);
    await expect(await call('/worker/claim',{workerId:'wrong-role'},browseToken),403);
    await expect(await call('/worker/metadata/claim',{},browseToken),403);
    const catalog=await expect(await call('/browse/catalog'),200);
    assert.equal(catalog.sites.length,13);
    assert.equal(catalog.sites.find((site:{id:string})=>site.id==='JAVGuru')?.type,'jav');
    assert.ok(!catalog.sites.some((site:{id:string})=>['Hanime1','Huangguo'].includes(site.id)));
    assert.equal(catalog.sites.find((site:{id:string})=>site.id==='JoysPorn')?.available,true);
    assert.equal(catalog.sites.find((site:{id:string})=>site.id==='FullPorn')?.qualityMode,'variants');
    assert.ok(catalog.sites.find((site:{id:string})=>site.id==='FullPorn')?.groups.some((group:{targets:{id:string}[]})=>group.targets.some(target=>target.id==='feed:top-rated')));
    assert.equal(catalog.sites.find((site:{id:string})=>site.id==='JOSPorn')?.available,true);
    assert.equal(catalog.sites.find((site:{id:string})=>site.id==='HQPorner')?.available,true);
    await expect(await call('/browse/pages',{provider:'HQPorner',category:'feed:latest',page:1}),409);
    await expect(await call('/watchers',{name:'JOS fixture',provider:'JOSPorn',category:'feed:latest',panelId:'panel',metadataMappingId}),201);
    assert.equal(catalog.workerReady,false);
    await expect(await call('/browse/pages',value),409);
    await db.prepare("UPDATE accounts SET enabled=1,state='ready',repository_id='listing-fixture' WHERE id='account'").run();
    const started=await expect(await call('/browse/runner',{}),200);
    assert.equal(started.state,'queued');assert.equal(started.idleSeconds,3600);assert.equal(started.canStart,true);
    const runtime=await db.prepare('SELECT * FROM browse_runtime WHERE id=1').first<any>();
    assert.ok(runtime.active_until>=now()+3598);
    const beforePoll=runtime.last_activity;
    await expect(await call('/browse/runner'),200);
    assert.equal(await db.prepare('SELECT last_activity FROM browse_runtime WHERE id=1').first('last_activity'),beforePoll);
    await db.prepare("UPDATE accounts SET workflow_sha='head',worker_version=?,capacity_protocol=1,runner_slots=5 WHERE id='account'").bind(desiredWorkerVersion(env)).run();
    await db.prepare("UPDATE worker_credentials SET run_id='200' WHERE hash=?").bind(await digest(browseToken)).run();
    const stale=await expect(await call('/worker/work-state',undefined,browseToken),200);
    assert.equal(stale.hasWork,false);assert.ok(stale.idleUntil<=now());
    for(let slot=1;slot<=3;slot++)await db.prepare("INSERT INTO dispatches(id,account_id,state,run_id,purpose,created_at,updated_at,repository_id,slot,capacity_protocol,admission_sha,runner_slots) VALUES(?,'account','observed',?,'browse',?,?,'listing-fixture',?,1,'head',5)")
      .bind(crypto.randomUUID(),String(199+slot),now(),now(),slot).run();
    const warm=await expect(await call('/worker/work-state',undefined,browseToken),200);
    assert.equal(warm.hasWork,true);assert.equal(warm.purpose,'browse');assert.equal(warm.idleSeconds,3600);

    const categories=(await expect(await call('/browse/categories',{provider:'JoysPorn'}),200)).page;
    assert.equal(categories.category,'__categories__');
    assert.equal((await expect(await call('/worker/work-state',undefined,browseToken),200)).browserRequired,true);
    const categoryTask=(await expect(await call('/worker/browse/claim',{},browseToken),200)).task;
    assert.equal(categoryTask.id,categories.id);assert.equal(categoryTask.provider,'JoysPorn');
    await expect(await call('/worker/browse/'+categories.id+'/result',{claimToken:categoryTask.claimToken,items:[],categories:[
      {id:'category:sample',name:'Sample category',url:'https://joysporn.com/cat/sample/'},
    ],hasNext:false,nextOffset:null},browseToken),200);
    assert.equal((await expect(await call('/browse/categories',{provider:'JoysPorn'}),200)).page.status,'ready');
    const refreshedCategories=(await expect(await call('/browse/categories',{provider:'JoysPorn',refresh:true}),200)).page;
    assert.equal(refreshedCategories.id,categories.id);assert.equal(refreshedCategories.status,'queued');
    const refreshedCategoryTask=(await expect(await call('/worker/browse/claim',{},browseToken),200)).task;
    assert.equal(refreshedCategoryTask.id,categories.id);
    assert.equal((await expect(await call('/browse/categories',{provider:'JoysPorn',refresh:true}),200)).page.status,'running');
    await expect(await call('/worker/browse/'+categories.id+'/result',{claimToken:refreshedCategoryTask.claimToken,items:[],categories:[
      {id:'category:sample',name:'Sample category',url:'https://joysporn.com/cat/sample/'},
    ],hasNext:false,nextOffset:null},browseToken),200);
    const categoryPage=(await expect(await call('/browse/pages',{provider:'JoysPorn',category:'category:sample',page:1,offset:0,query:''}),200)).page;
    const categoryWatcher=await expect(await call('/watchers',{name:'Joys sample category',provider:'JoysPorn',category:'category:sample',panelId:'panel',metadataMappingId,intervalMinutes:360}),201);
    assert.equal(categoryWatcher.enabled,false);
    await expect(await call('/watchers',{name:'Unknown Joys category',provider:'JoysPorn',category:'category:missing',panelId:'panel',metadataMappingId}),400);
    await db.prepare('DELETE FROM watchers WHERE id=?').bind(categoryWatcher.id).run();
    const listingTask=(await expect(await call('/worker/browse/claim',{},browseToken),200)).task;
    assert.equal(listingTask.id,categoryPage.id);assert.equal(listingTask.query,'https://joysporn.com/cat/sample/');
    const joyVideo={url:'https://joysporn.com/view/90001/',title:'Joys fixture video'};
    await expect(await call('/worker/browse/'+categoryPage.id+'/result',{claimToken:listingTask.claimToken,items:[joyVideo],hasNext:false,nextOffset:null},browseToken),200);
    const joyReady=(await expect(await call('/browse/pages/'+categoryPage.id),200)).page;
    const joyItem=joyReady.items[0];
    await expect(await call('/browse/transfers',{panelId:'panel',metadataMappingId,quality:'highest',items:[{pageId:categoryPage.id,videoId:joyItem.id,quality:'1080'}]}),409);
    const qualityPage=(await expect(await call('/browse/quality',{pageId:categoryPage.id,videoId:joyItem.id}),200)).page;
    assert.equal(qualityPage.items.length,1,'A queued quality check must retain the selected video while the runner starts.');
    assert.equal(qualityPage.items[0].id,joyItem.id);
    assert.equal(qualityPage.items[0].url,joyItem.url);
    assert.equal((await expect(await call('/worker/work-state',undefined,browseToken),200)).browserRequired,true);
    const qualityTask=(await expect(await call('/worker/browse/claim',{},browseToken),200)).task;
    assert.equal(qualityTask.id,qualityPage.id);assert.equal(qualityTask.category,'__quality__');assert.equal(qualityTask.query,joyVideo.url);
    await expect(await call('/worker/browse/'+qualityPage.id+'/result',{claimToken:qualityTask.claimToken,items:[{
      ...joyVideo,quality:{status:'unavailable',options:[]},
    }],hasNext:false,nextOffset:null},browseToken),200);
    const qualityReady=(await expect(await call('/browse/pages/'+qualityPage.id),200)).page;
    assert.deepEqual(qualityReady.items[0].quality,{status:'unavailable',options:[]});
    await expect(await call('/browse/transfers',{panelId:'panel',metadataMappingId,quality:'highest',items:[{pageId:categoryPage.id,videoId:joyItem.id,quality:'1080'}]}),409);
    const joyTransfer=(await expect(await call('/browse/transfers',{panelId:'panel',metadataMappingId,quality:'highest',items:[{pageId:categoryPage.id,videoId:joyItem.id,quality:'provider-default'}]}),201)).jobs;
    assert.equal(joyTransfer.length,1);assert.equal(joyTransfer[0].quality,'provider-default');
    assert.equal((await expect(await call('/worker/work-state',undefined,workerToken),200)).browserRequired,true);
    await db.prepare("UPDATE jobs SET status='completed',stage='completed' WHERE id=?").bind(joyTransfer[0].id).run();
    const fullPage=(await expect(await call('/browse/pages',{provider:'FullPorn',category:'feed:latest',page:1,offset:0,query:''}),200)).page;
    const fullTask=(await expect(await call('/worker/browse/claim',{},browseToken),200)).task;
    const fullVideo={url:'https://fullporn.to/videos/90002/full-fixture/',title:'FullPorn fixture video'};
    await expect(await call('/worker/browse/'+fullPage.id+'/result',{claimToken:fullTask.claimToken,items:[fullVideo],hasNext:false,nextOffset:null},browseToken),200);
    const fullReady=(await expect(await call('/browse/pages/'+fullPage.id),200)).page,fullItem=fullReady.items[0];
    await expect(await call('/browse/transfers',{panelId:'panel',metadataMappingId,quality:'highest',items:[{pageId:fullPage.id,videoId:fullItem.id,quality:'2160'}]}),409);
    const fullQuality=(await expect(await call('/browse/quality',{pageId:fullPage.id,videoId:fullItem.id}),200)).page;
    assert.equal(fullQuality.items[0].id,fullItem.id);
    assert.equal(fullQuality.items[0].url,fullItem.url);
    const fullQualityTask=(await expect(await call('/worker/browse/claim',{},browseToken),200)).task;
    assert.equal(fullQualityTask.id,fullQuality.id);assert.equal(fullQualityTask.query,fullVideo.url);
    await expect(await call('/worker/browse/'+fullQuality.id+'/result',{claimToken:fullQualityTask.claimToken,items:[
      {...fullVideo,quality:{status:'available',options:['480','720','2160']}},
    ],hasNext:false,nextOffset:null},browseToken),200);
    const fullMap=crypto.randomUUID();
    await db.prepare('INSERT INTO metadata_mapping_profiles(id,panel_id,name,definition,created_at,updated_at) VALUES(?,?,?,?::jsonb,?,?)')
      .bind(fullMap,'panel','Full only',JSON.stringify({name:'Full only',panelId:'panel',system:'source',platforms:['FullPorn'],providers:[],mappings:[{platform:'FullPorn',source:'title',target:'title'}],groupCatalogRevision:null}),now(),now()).run();
    const basket={panelId:'panel',quality:'highest',items:[{pageId:fullPage.id,videoId:fullItem.id,quality:'2160'},{pageId:categoryPage.id,videoId:joyItem.id,quality:'provider-default'}]};
    await expect(await call('/browse/transfers',{...basket,siteMappings:{FullPorn:fullMap,JoysPorn:fullMap}}),409);
    const mixed=(await expect(await call('/browse/transfers',{...basket,siteMappings:{FullPorn:fullMap,JoysPorn:metadataMappingId}}),201)).jobs;
    assert.equal(mixed.length,2);
    const fullTransfer=mixed.filter((job:{quality:string})=>job.quality==='2160');
    assert.equal(await db.prepare("SELECT metadata_mapping_snapshot->>'id' AS preset FROM jobs WHERE id=?").bind(fullTransfer[0].id).first('preset'),fullMap);
    assert.equal(await db.prepare("SELECT metadata_mapping_snapshot->>'id' AS preset FROM jobs WHERE id=?").bind(joyTransfer[0].id).first('preset'),metadataMappingId);
    assert.equal(fullTransfer[0].quality,'2160');
    await db.prepare("UPDATE jobs SET status='completed',stage='completed' WHERE id=?").bind(fullTransfer[0].id).run();
    for(const [provider,category] of [['HQPorner','feed:latest'],['FullPorn','__details__'],['JoysPorn','__quality__'],['RexPorn','__quality__']]){
      const oldTask=crypto.randomUUID();
      await db.prepare('INSERT INTO source_pages(id,cache_key,provider,category,search_query,page_number,page_offset,created_at,updated_at) VALUES(?,?,?,?,?,1,0,?,?)')
        .bind(oldTask,oldTask,provider,category,'',now(),now()).run();
      const legacy=await expect(await app.request(env.PUBLIC_ORIGIN+'/api/worker/browse/claim',{method:'POST',headers:{authorization:'Bearer '+browseToken,'Content-Type':'application/json'},body:'{}'},env),200);
      assert.equal(legacy.task,null,'An older browsing runner must not claim '+provider+' '+category);
      assert.ok(legacy.idleUntil<=now(),'An idle old browser retires so the same reserved slot can be replaced.');
      assert.equal(await db.prepare('SELECT attempts FROM source_pages WHERE id=?').bind(oldTask).first('attempts'),0);
      await db.prepare('DELETE FROM source_pages WHERE id=?').bind(oldTask).run();
    }
    const hqCategories=(await expect(await call('/browse/categories',{provider:'HQPorner'}),200)).page;
    assert.equal((await expect(await call('/worker/work-state',undefined,browseToken),200)).browserRequired,true,'HQ browsing must provision the Chrome fallback.');
    const hqCategoryTask=(await expect(await call('/worker/browse/claim',{},browseToken),200)).task;
    assert.equal(hqCategoryTask.id,hqCategories.id);
    await expect(await call('/worker/browse/'+hqCategories.id+'/result',{claimToken:hqCategoryTask.claimToken,items:[],categories:[
      {id:'category:sample',name:'HQ sample category',url:'https://hqporner.com/category/sample'},
    ],hasNext:false,nextOffset:null},browseToken),200);
    const hqWatcher=await expect(await call('/watchers',{name:'HQ category watcher',provider:'HQPorner',category:'category:sample',panelId:'panel',metadataMappingId}),201);
    assert.equal(hqWatcher.enabled,false);assert.equal(hqWatcher.baseline,now()-now()%86400);
    await expect(await call('/watchers',{name:'HQ unknown category',provider:'HQPorner',category:'category:missing',panelId:'panel',metadataMappingId}),400);
    const hqTopWatcher=await expect(await call('/watchers',{name:'HQ weekly watcher',provider:'HQPorner',category:'feed:top-week',panelId:'panel',metadataMappingId}),201);
    const hqActorWatcher=await expect(await call('/watchers',{name:'HQ performer watcher',provider:'HQPorner',category:'performer:Lexi_Luna',panelId:'panel',metadataMappingId}),201);
    assert.equal(hqActorWatcher.enabled,false);assert.equal(hqActorWatcher.baseline,now()-now()%86400);
    await expect(await call('/watchers',{name:'HQ blank performer',provider:'HQPorner',category:'feed:performer',panelId:'panel',metadataMappingId}),400);
    await expect(await call('/watchers',{name:'HQ invalid performer',provider:'HQPorner',category:'performer:bad/route',panelId:'panel',metadataMappingId}),400);
    const hqPage=(await expect(await call('/browse/pages',{provider:'HQPorner',category:'category:sample',page:2}),200)).page;
    const hqTask=(await expect(await call('/worker/browse/claim',{},browseToken),200)).task;
    assert.equal(hqTask.id,hqPage.id);assert.equal(hqTask.query,'https://hqporner.com/category/sample');assert.equal(hqTask.page,2);
    const hqVideo={url:'https://hqporner.com/hdporn/129158-source_fixture_4K_title.html',title:'EPISODE-123 HQ source fixture title',thumbnail:'https://fastporndelivery.hqporner.com/fixture.jpg'};
    await expect(await call('/worker/browse/'+hqPage.id+'/result',{claimToken:hqTask.claimToken,items:[{...hqVideo,url:'https://hqporner.com.evil.test/hdporn/129158-source_fixture_4K_title.html'}],hasNext:false,nextOffset:null},browseToken),400);
    await expect(await call('/worker/browse/'+hqPage.id+'/result',{claimToken:hqTask.claimToken,items:[{...hqVideo,url:'https://hqporner.com/hdporn/not-a-video'}],hasNext:false,nextOffset:null},browseToken),400);
    await expect(await call('/worker/browse/'+hqPage.id+'/result',{claimToken:hqTask.claimToken,items:[hqVideo],hasNext:true,nextOffset:null},browseToken),200);
    const hqItem=(await expect(await call('/browse/pages/'+hqPage.id),200)).page.items[0];
    assert.equal(hqItem.thumbnail,hqVideo.thumbnail);assert.equal(hqItem.referenceCode,'');
    await expect(await call('/browse/transfers',{panelId:'panel',metadataMappingId,quality:'1080',items:[{pageId:hqPage.id,videoId:hqItem.id}]}),409);
    const hqQuality=(await expect(await call('/browse/quality',{pageId:hqPage.id,videoId:hqItem.id}),200)).page;
    const hqQualityTask=(await expect(await call('/worker/browse/claim',{},browseToken),200)).task;
    assert.equal(hqQualityTask.id,hqQuality.id);
    await expect(await call('/worker/browse/'+hqQuality.id+'/result',{claimToken:hqQualityTask.claimToken,items:[{...hqVideo,quality:{status:'available',options:['360','720','1080']}}],hasNext:false,nextOffset:null},browseToken),200);
    const beforeDetails=await db.prepare('SELECT count(*)::int AS n FROM jobs').first('n');
    const detailInput={pageId:hqPage.id,videoId:hqItem.id};
    const hqDetails=(await expect(await call('/browse/details',detailInput),200)).page;
    assert.equal(hqDetails.items[0].id,hqItem.id);assert.equal(hqDetails.category,'__details__');
    assert.equal((await expect(await call('/browse/details',detailInput),200)).page.id,hqDetails.id);
    const hqDetailsTask=(await expect(await call('/worker/browse/claim',{},browseToken),200)).task;
    assert.equal(hqDetailsTask.id,hqDetails.id);assert.equal(hqDetailsTask.query,hqVideo.url);
    const detailProof={provider:'source-hqporner',referenceCode:'',sourceUrl:hqVideo.url,fetchedAt:new Date().toISOString()};
    const detailPatch={title:'Verified source preview',semanticDescription:'A distinct source synopsis.',performers:['Source credit one','Source credit two'],tags:['Documentary'],studio:'Source studio'};
    const detailMetadata={provider:'source-hqporner',referenceCode:'',patch:detailPatch,provenance:Object.fromEntries(Object.keys(detailPatch).map(field=>[field,detailProof])),projectData:{sourceIdentity:{provider:'source-hqporner',sourceUrl:hqVideo.url},duration:'02:00',durationMinutes:2,publishedAt:now(),sourcePublicationLabel:'today',publicationDatePrecision:'day',fieldProvenance:{duration:detailProof,publishedAt:detailProof},downloadUrl:'https://cdn.example.test/do-not-cache.mp4?secret=fixture'}};
    const detailVideo={...hqVideo,duration:'02:00',quality:{status:'available',options:['720','1080','1440','4320']},metadata:detailMetadata};
    await expect(await call('/worker/browse/'+hqDetails.id+'/result',{claimToken:hqDetailsTask.claimToken,items:[{...detailVideo,metadata:{...detailMetadata,projectData:{...detailMetadata.projectData,sourceIdentity:{provider:'source-hqporner',sourceUrl:hqVideo.url.replace('129158-','129159-')}}}}],hasNext:false},browseToken),400);
    await expect(await call('/worker/browse/'+hqDetails.id+'/result',{claimToken:hqDetailsTask.claimToken,items:[detailVideo],hasNext:false},browseToken),200);
    const preview=(await expect(await call('/browse/pages/'+hqDetails.id),200)).page;
    assert.deepEqual(preview.items[0].metadata.patch.performers,['Source credit one','Source credit two']);
    assert.equal(preview.items[0].metadata.patch.title,'Verified source preview');
    assert.equal(preview.items[0].metadata.projectData.downloadUrl,undefined,'Direct media URLs are not preview data.');
    assert.equal(await db.prepare('SELECT count(*)::int AS n FROM jobs').first('n'),beforeDetails,'Preview must not create or update a transfer.');
    assert.equal((await expect(await call('/browse/details',detailInput),200)).page.status,'ready');
    const hqHigh=(await expect(await call('/browse/transfers',{panelId:'panel',metadataMappingId,quality:'4320',items:[{pageId:hqPage.id,videoId:hqItem.id}]}),201)).jobs;
    assert.equal(hqHigh[0].quality,'4320','Actual source resolutions are not reduced to a preset enum.');
    await db.prepare("UPDATE jobs SET status='completed',stage='completed' WHERE id=?").bind(hqHigh[0].id).run();
    const hqTransfer=(await expect(await call('/browse/transfers',{panelId:'panel',metadataMappingId,quality:'1080',items:[{pageId:hqPage.id,videoId:hqItem.id}]}),201)).jobs;
    assert.equal(hqTransfer[0].quality,'1080');assert.equal(hqTransfer[0].source_url,hqVideo.url);assert.equal(hqTransfer[0].reference_code,'');
    await expect(await call('/jobs',{sourceUrl:'https://hqporner.com/category/sample',panelId:'panel',metadataMappingId,title:'Invalid HQ source'}),400);
    const western=(await expect(await call('/jobs',{sourceUrl:'https://hqporner.com/hdporn/129159-western_fixture.html',panelId:'panel',metadataMappingId,title:'EPISODE-123'}),201)).job;
    assert.equal(western.reference_code,'','A western numeric title must not become a JAV release.');
    const authored=(await expect(await call('/jobs',{sourceUrl:'https://hqporner.com/hdporn/129160-authored_fixture.html',panelId:'panel',metadataMappingId,title:'EPISODE-123',referenceCode:'MY-456'}),201)).job;
    assert.equal(authored.reference_code,'MY-456');
    await db.prepare("UPDATE jobs SET status='completed',stage='completed' WHERE id IN (?,?)").bind(western.id,authored.id).run();
    await db.prepare("UPDATE jobs SET status='completed',stage='completed' WHERE id=?").bind(hqTransfer[0].id).run();
    await db.prepare('DELETE FROM watchers WHERE id IN (?,?,?)').bind(hqWatcher.id,hqTopWatcher.id,hqActorWatcher.id).run();
    await expect(await call('/browse/pages',{provider:'HQPorner',category:'feed:performer',query:''}),400);
    await expect(await call('/browse/pages',{provider:'HQPorner',category:'feed:performer',query:'https://evil.example/actress/profile'}),400);
    const hqActorPage=(await expect(await call('/browse/pages',{provider:'HQPorner',category:'feed:performer',query:'https://hqporner.com/actress/Fixture_Actor'}),200)).page;
    const hqActorTask=(await expect(await call('/worker/browse/claim',{},browseToken),200)).task;
    assert.equal(hqActorTask.id,hqActorPage.id);assert.equal(hqActorTask.query,'https://hqporner.com/actress/Fixture_Actor');
    await expect(await call('/worker/browse/'+hqActorTask.id+'/result',{claimToken:hqActorTask.claimToken,items:[],hasNext:false},browseToken),200);
    await db.prepare("DELETE FROM source_pages WHERE provider='HQPorner'").run();
    await db.prepare("DELETE FROM source_pages WHERE provider='JoysPorn'").run();
    await db.prepare("DELETE FROM source_pages WHERE provider='FullPorn'").run();

    await expect(await call('/browse/pages',{...value,category:'not-real'}),400);
    const requests=await Promise.all(Array.from({length:8},()=>call('/browse/pages',value)));
    let page:any;
    for(const response of requests){const next=(await expect(response,200)).page;page??=next;assert.equal(next.id,page.id);}
    assert.equal(await db.prepare('SELECT count(*) AS n FROM source_pages').first('n'),1);
    const claims=await Promise.all(Array.from({length:8},()=>call('/worker/browse/claim',{},browseToken)));
    const tasks=[];
    for(const response of claims){const item=await expect(response,200);if(item.task)tasks.push(item.task);}
    assert.equal(tasks.length,1);const task=tasks[0];assert.equal(task.id,page.id);
    assert.equal(await db.prepare('SELECT count(*) AS n FROM jobs WHERE title LIKE ?').bind('Browse fixture%').first('n'),0);
    const items=[{url:'https://jable.tv/videos/browse-alpha/',title:'Browse fixture Alpha',referenceCode:'BROWSE-001',thumbnail:'https://images.example.test/alpha.jpg'},
      {url:'https://jable.tv/videos/browse-beta/',title:'Browse fixture Beta',referenceCode:'BROWSE-001',thumbnail:'http://127.0.0.1/internal'}];
    const result=(claimToken=task.claimToken)=>call('/worker/browse/'+task.id+'/result',{claimToken,items,hasNext:true,nextOffset:2},browseToken);
    await expect(await call('/worker/browse/'+task.id+'/result',{claimToken:task.claimToken,items:[{url:'https://missav.ai/foreign/',title:'Wrong site'}],hasNext:false},browseToken),400);
    await expect(await result('z'.repeat(43)),409);
    await expect(await result(),200);
    const ready=(await expect(await call('/browse/pages/'+page.id),200)).page as {items:Array<{id:string;url:string;thumbnail:string}>;nextOffset:number|null};
    assert.equal(ready.items.length,2);assert.equal(ready.items[1].thumbnail,'');assert.equal(ready.nextOffset,2);
    assert.equal(ready.items[0].id,await digest(items[0].url));
    assert.equal((await expect(await call('/browse/pages',value),200)).page.status,'ready');
    assert.equal((await expect(await call('/worker/browse/claim',{},browseToken),200)).task,null);
    const selection={panelId:'panel',metadataMappingId,quality:'720',items:ready.items.map(item=>({pageId:page.id,videoId:item.id}))};
    await expect(await call('/browse/transfers',{...selection,panelId:'unselected'}),409);
    await expect(await call('/browse/transfers',{...selection,items:[selection.items[0],{pageId:page.id,videoId:'0'.repeat(64)}]}),409);
    assert.equal(await db.prepare('SELECT count(*) AS n FROM jobs WHERE title LIKE ?').bind('Browse fixture%').first('n'),0);
    const [one,two]=await Promise.all([call('/browse/transfers',selection),call('/browse/transfers',selection)]);
    const first=await expect(one,201) as {jobs:Array<{id:string;quality:string;asset_id:string;upload_id:string}>};
    const second=await expect(two,201) as {jobs:Array<{id:string}>};
    assert.equal(first.jobs.length,2);
    assert.deepEqual(first.jobs.map(job=>job.quality),['720','720']);
    assert.notEqual(first.jobs[0].asset_id,first.jobs[1].asset_id);
    assert.notEqual(first.jobs[0].upload_id,first.jobs[1].upload_id);
    assert.deepEqual(first.jobs.map((job:any)=>job.id).sort(),second.jobs.map((job:any)=>job.id).sort());
    assert.equal(await db.prepare('SELECT count(*) AS n FROM jobs WHERE title LIKE ?').bind('Browse fixture%').first('n'),2);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM events WHERE kind='queued' AND job_id IN (SELECT id FROM jobs WHERE title LIKE ?)").bind('Browse fixture%').first('n'),2);
    await expect(await call('/browse/pages',{...value,refresh:true}),200);
    const refresh=(await expect(await call('/worker/browse/claim',{},browseToken),200)).task;
    await expect(await result(),409);
    await expect(await call('/worker/browse/'+refresh.id+'/result',{claimToken:refresh.claimToken,items:[],hasNext:false,error:'SourceUnavailable'},browseToken),200);
    const failed=(await expect(await call('/browse/pages/'+page.id),200)).page;
    assert.equal(failed.status,'failed');assert.equal(failed.items.length,2);
    await expect(await call('/browse/transfers',selection),201);
    await expect(await call('/browse/pages',{...value,refresh:true}),200);
    const old=(await expect(await call('/worker/browse/claim',{},browseToken),200)).task;
    await db.prepare('UPDATE source_pages SET lease_until=? WHERE id=?').bind(now()-1,page.id).run();
    const replacement=(await expect(await call('/worker/browse/claim',{},browseToken),200)).task;
    await expect(await call('/worker/browse/'+old.id+'/result',{claimToken:old.claimToken,items:[],hasNext:false},browseToken),409);
    await expect(await call('/worker/browse/'+replacement.id+'/result',{claimToken:replacement.claimToken,items:[],hasNext:false},browseToken),200);
    const continuation=(await expect(await call('/browse/pages',{...value,offset:2}),200)).page;
    assert.notEqual(continuation.id,page.id);
  });
  await t.test('login throttling, expiry and server-side session revocation',async()=>{
    const login={username:'admin',password:'local-test-password-123'};
    await db.prepare('INSERT INTO flow_login_limit(id,attempts,expires_at) VALUES(1,10,?)').bind(now()+10).run();
    await expect(await call('/login',login),429);
    await db.prepare('UPDATE flow_login_limit SET expires_at=0').run();
    await db.prepare('UPDATE sessions SET expires_at=0').run();
    assert.equal((await expect(await call('/auth/status'),200)).authenticated,false);
    const expired=await call('/github/accounts');
    assert.equal(expired.headers.get('X-Flow-Session'),'expired');
    await expect(expired,401);
    const loginResponse=await call('/login',login);
    await expect(loginResponse,200);
    cookie=loginResponse.headers.get('set-cookie')!.split(';')[0];
    assert.equal((await expect(await call('/auth/status'),200)).authenticated,true);
  });
  await t.test('metadata failures retry automatically with backoff and stop at the bounded limit',async()=>{
    const retryJob=(await expect(await call('/jobs',{sourceUrl:'https://jable.tv/videos/automatic-metadata-retry/',panelId:'panel',metadataMappingId,title:'Retry fixture',referenceCode:'RETRY-001'}),201)).job;
    // Materialize old direct-insert fixtures before isolating this retry queue.
    await expect(await call('/metadata/preferences',{autoFetchNew:true},undefined,'PUT'),200);
    await db.prepare("UPDATE metadata_tasks SET status='no_match',next_retry_at=0 WHERE job_id<>?").bind(retryJob.id).run();
    await db.prepare("UPDATE metadata_tasks SET status='lookup_failed',attempts=1,next_retry_at=? WHERE job_id=?").bind(now()-1,retryJob.id).run();
    await db.prepare('UPDATE pool_lock SET maintained_at=0 WHERE id=1').run();
    await expect(await call('/worker/work-state',undefined,workerToken),200);
    assert.equal(await db.prepare('SELECT status FROM metadata_tasks WHERE job_id=?').bind(retryJob.id).first('status'),'queued');
    const task=(await expect(await call('/worker/metadata/claim',{},workerToken),200)).task;
    assert.equal(task.jobId,retryJob.id);
    await expect(await call('/worker/metadata/'+task.id+'/result',{claimToken:task.claimToken,candidates:[],errors:[{provider:'r18dev',error:'TimeoutError'}]},workerToken),200);
    const waiting=await db.prepare('SELECT status,attempts,next_retry_at FROM metadata_tasks WHERE job_id=?').bind(retryJob.id).first<any>();
    assert.equal(waiting.status,'lookup_failed');assert.equal(waiting.attempts,2);assert.ok(waiting.next_retry_at>now());
    await db.prepare('UPDATE pool_lock SET maintained_at=0 WHERE id=1').run();
    await expect(await call('/worker/work-state',undefined,workerToken),200);
    assert.equal((await expect(await call('/worker/metadata/claim',{},workerToken),200)).task,null);
    await db.prepare('UPDATE metadata_tasks SET attempts=5,next_retry_at=? WHERE job_id=?').bind(now()-1,retryJob.id).run();
    await db.prepare('UPDATE pool_lock SET maintained_at=0 WHERE id=1').run();
    await expect(await call('/worker/work-state',undefined,workerToken),200);
    assert.equal(await db.prepare('SELECT status FROM metadata_tasks WHERE job_id=?').bind(retryJob.id).first('status'),'lookup_failed');
    await expect(await call('/jobs/'+retryJob.id+'/metadata/enrich',{}),200);
    assert.deepEqual(await db.prepare('SELECT status,attempts,next_retry_at FROM metadata_tasks WHERE job_id=?').bind(retryJob.id).first(),{status:'queued',attempts:0,next_retry_at:0});
    // A review decision remains stopped until an explicit fresh request.
    await db.prepare("UPDATE jobs SET metadata=?,metadata_version=1 WHERE id=?").bind(JSON.stringify({automatic:true,patch:{title:'Legacy fixture'}}),retryJob.id).run();
    await db.prepare("UPDATE metadata_tasks SET status='review',attempts=0,next_retry_at=0 WHERE job_id=?").bind(retryJob.id).run();
    await db.prepare('UPDATE pool_lock SET maintained_at=0 WHERE id=1').run();
    await expect(await call('/worker/work-state',undefined,workerToken),200);
    assert.equal(await db.prepare('SELECT status FROM metadata_tasks WHERE job_id=?').bind(retryJob.id).first('status'),'review');
    await db.prepare('UPDATE jobs SET metadata=? WHERE id=?').bind(JSON.stringify({automatic:true,projectData:{presentation:{language:'en',formatVersion:7,untranslatedFields:{malformed:true}}}}),retryJob.id).run();
    await db.prepare("UPDATE metadata_tasks SET status='approved',attempts=2,next_retry_at=? WHERE job_id=?").bind(now()-1,retryJob.id).run();
    await db.prepare('UPDATE pool_lock SET maintained_at=0 WHERE id=1').run();
    await expect(await call('/worker/work-state',undefined,workerToken),200);
    assert.equal(await db.prepare('SELECT status FROM metadata_tasks WHERE job_id=?').bind(retryJob.id).first('status'),'approved');

  });
  await t.test('panel consent blocks safely and verified access recovers only exact matching transfers',async()=>{
    const input={sourceUrl:'https://jable.tv/videos/approval-recovery/',panelId:'panel',metadataMappingId,title:'Approval fixture',referenceCode:'APPROVAL-001'};
    const target=(await expect(await call('/jobs',input),201)).job;
    await db.prepare('UPDATE jobs SET priority=100000 WHERE id=?').bind(target.id).run();
    const claimed=(await expect(await call('/worker/claim',{workerId:'approval-fixture'},workerToken),200)).job;
    assert.equal(claimed.id,target.id);
    await expect(await call('/worker/jobs/'+target.id+'/release',{claimToken:claimed.claimToken,generation:claimed.generation,outcome:'blocked',reason:'panel_approval_required'},workerToken),200);
    const before=await db.prepare('SELECT * FROM jobs WHERE id=?').bind(target.id).first<any>();
    assert.equal(before.status,'blocked');assert.equal(before.bytes,0);
    await expect(await call('/jobs/'+target.id+'/control',{operation:'retry'}),409);
    const legacy=(await expect(await call('/jobs',{...input,sourceUrl:'https://jable.tv/videos/approval-legacy/'}),201)).job;
    await db.prepare("UPDATE jobs SET status='failed',error='panel_approval_required' WHERE id=?").bind(legacy.id).run();
    const untouched=(await expect(await call('/jobs',{...input,sourceUrl:'https://jable.tv/videos/ordinary-failure/'}),201)).job;
    await db.prepare("UPDATE jobs SET status='failed',error='source_unavailable' WHERE id=?").bind(untouched.id).run();
    const installationId=await db.prepare("SELECT installation_id FROM panels WHERE id='panel'").first<string>('installation_id');
    const originalFetch=globalThis.fetch;
    let mode='approval';
    globalThis.fetch=(async(value)=>{
      assert.equal(String(value),'https://panel.example.test/api/v1/integrations/session');
      return mode==='approval'?Response.json({approvalUrl:'https://panel.example.test/integrations/approve?request=fixture'},{status:428}):Response.json({authorized:true,installationId:mode==='wrong'?'other-installation':installationId});
    }) as typeof fetch;
    try{
      const pending=await expect(await call('/panels/panel/authorize',{}),200);
      assert.equal(pending.authorized,false);assert.match(pending.approvalUrl,/panel\.example\.test/);
      assert.equal(await db.prepare('SELECT status FROM jobs WHERE id=?').bind(target.id).first('status'),'blocked');
      mode='wrong';await expect(await call('/panels/panel/authorize',{}),409);
      mode='authorized';const recovered=await expect(await call('/panels/panel/authorize',{}),200);
      assert.equal(recovered.authorized,true);assert.equal(recovered.recoveredJobs,2);
      const after=await db.prepare('SELECT * FROM jobs WHERE id=?').bind(target.id).first<any>();
      assert.equal(after.status,'queued');assert.equal(after.error,null);assert.equal(after.attempts,0);
      for(const key of ['asset_id','upload_id','media_id','metadata','reference_code','stage','generation'])assert.deepEqual(after[key],before[key],key);
      assert.equal(await db.prepare('SELECT error FROM jobs WHERE id=?').bind(untouched.id).first('error'),'source_unavailable');
      assert.equal((await expect(await call('/panels/panel/authorize',{}),200)).recoveredJobs,0);
    }finally{globalThis.fetch=originalFetch;}
  });
  await t.test('retirement immediately releases only the exact run claims and preserves asset identity',async()=>{
    const tokens={own:'r'.repeat(43),other:'s'.repeat(43),browse:'t'.repeat(43),otherBrowse:'u'.repeat(43),probe:'v'.repeat(43)};
    for(const [token,run,purpose] of [[tokens.own,'101','transfer'],[tokens.other,'102','transfer'],[tokens.browse,'201','browse'],[tokens.otherBrowse,'202','browse'],[tokens.probe,'101','transfer']])
      await db.prepare('INSERT INTO worker_credentials(hash,account_id,expires_at,run_id,purpose) VALUES(?,?,?,?,?)')
        .bind(await digest(token),'account',now()+21600,run,purpose).run();
    const own=(await expect(await call('/jobs',{sourceUrl:'https://jable.tv/videos/retire-own/',panelId:'panel',metadataMappingId,title:'Retirement own fixture',referenceCode:'RETIRE-101'}),201)).job;
    const other=(await expect(await call('/jobs',{sourceUrl:'https://jable.tv/videos/retire-other/',panelId:'panel',metadataMappingId,title:'Retirement other fixture',referenceCode:'RETIRE-102'}),201)).job;
    await db.prepare('UPDATE jobs SET priority=? WHERE id=?').bind(2000000,own.id).run();
    await db.prepare('UPDATE jobs SET priority=? WHERE id=?').bind(1999999,other.id).run();
    await expect(await call('/worker/claim',{workerId:'102'},tokens.own),403);
    assert.equal(await db.prepare('SELECT status FROM jobs WHERE id=?').bind(own.id).first('status'),'queued');
    const ownClaim=(await expect(await call('/worker/claim',{workerId:'101'},tokens.own),200)).job;
    const otherClaim=(await expect(await call('/worker/claim',{workerId:'102'},tokens.other),200)).job;
    assert.equal(ownClaim.id,own.id);assert.equal(otherClaim.id,other.id);
    const metadata=JSON.stringify({requestId:crypto.randomUUID(),patch:{title:'Retained sample metadata',referenceCode:'RETIRE-101'}});
    await db.prepare("UPDATE jobs SET stage='downloading',bytes=512,total_bytes=1024,metadata=?,metadata_version=3,metadata_status='approved' WHERE id=?").bind(metadata,own.id).run();
    // Earlier fixture jobs can still have queued enrichment. These two tasks
    // are made oldest so that real API claims unambiguously select their run.
    await db.prepare('UPDATE metadata_tasks SET created_at=? WHERE job_id=?').bind(-2,own.id).run();
    await db.prepare('UPDATE metadata_tasks SET created_at=? WHERE job_id=?').bind(-1,other.id).run();
    const ownMetadata=(await expect(await call('/worker/metadata/claim',{},tokens.own),200)).task;
    const otherMetadata=(await expect(await call('/worker/metadata/claim',{},tokens.other),200)).task;
    assert.equal(ownMetadata.jobId,own.id);assert.equal(otherMetadata.jobId,other.id);
    const ownWatcher=await expect(await call('/watchers',{name:'Retirement own scan',provider:'JableTV',category:'retirement-own',panelId:'panel',metadataMappingId}),201);
    const otherWatcher=await expect(await call('/watchers',{name:'Retirement other scan',provider:'JableTV',category:'retirement-other',panelId:'panel',metadataMappingId}),201);
    await db.prepare('UPDATE watchers SET enabled=1,next_scan=? WHERE id=?').bind(-2,ownWatcher.id).run();
    await db.prepare('UPDATE watchers SET enabled=1,next_scan=? WHERE id=?').bind(-1,otherWatcher.id).run();
    const ownScan=(await expect(await call('/worker/scans/claim',{},tokens.own),200)).scan;
    const otherScan=(await expect(await call('/worker/scans/claim',{},tokens.other),200)).scan;
    assert.equal(ownScan.id,ownWatcher.id);assert.equal(otherScan.id,otherWatcher.id);
    const ownPage=(await expect(await call('/browse/pages',{provider:'JableTV',category:'latest',page:61}),200)).page;
    const otherPage=(await expect(await call('/browse/pages',{provider:'JableTV',category:'latest',page:62}),200)).page;
    await db.prepare('UPDATE source_pages SET created_at=? WHERE id=?').bind(-2,ownPage.id).run();
    await db.prepare('UPDATE source_pages SET created_at=? WHERE id=?').bind(-1,otherPage.id).run();
    const ownPageClaim=(await expect(await call('/worker/browse/claim',{},tokens.browse),200)).task;
    const otherPageClaim=(await expect(await call('/worker/browse/claim',{},tokens.otherBrowse),200)).task;
    assert.equal(ownPageClaim.id,ownPage.id);assert.equal(otherPageClaim.id,otherPage.id);
    const before=await db.prepare('SELECT * FROM jobs WHERE id=?').bind(own.id).first<any>();
    const otherBefore=await db.prepare('SELECT * FROM jobs WHERE id=?').bind(other.id).first();
    const metadataBefore=await db.prepare('SELECT * FROM metadata_tasks WHERE id=?').bind(otherMetadata.id).first();
    const watcherBefore=await db.prepare('SELECT * FROM watchers WHERE id=?').bind(otherWatcher.id).first();
    const pageBefore=await db.prepare('SELECT * FROM source_pages WHERE id=?').bind(ownPage.id).first();
    const otherPageBefore=await db.prepare('SELECT * FROM source_pages WHERE id=?').bind(otherPage.id).first();
    assert.equal(await db.prepare('SELECT run_id FROM metadata_tasks WHERE id=?').bind(ownMetadata.id).first('run_id'),'101');
    assert.equal(await db.prepare('SELECT scan_run_id FROM watchers WHERE id=?').bind(ownWatcher.id).first('scan_run_id'),'101');
    assert.equal(await db.prepare('SELECT run_id FROM source_pages WHERE id=?').bind(ownPage.id).first('run_id'),'201');
    const retired=await call('/worker/retire',{},tokens.own);
    await expect(retired,200);
    assert.equal(retired.headers.get('X-Flow-Retired-Account'),'account');assert.equal(retired.headers.get('X-Flow-Retired-Run'),'101');
    const after=await db.prepare('SELECT * FROM jobs WHERE id=?').bind(own.id).first<any>();
    assert.equal(after.status,'queued');assert.equal(after.claim_hash,null);assert.equal(after.lease_until,null);assert.ok(after.available_at<=now());
    for(const field of ['id','asset_id','upload_id','generation','stage','bytes','total_bytes','metadata','metadata_version','reference_code','media_id','object_key'])
      assert.deepEqual(after[field],before[field],field);
    assert.deepEqual(await db.prepare('SELECT * FROM jobs WHERE id=?').bind(other.id).first(),otherBefore);
    const releasedMetadata=await db.prepare('SELECT status,claim_hash,lease_until,account_id,run_id FROM metadata_tasks WHERE id=?').bind(ownMetadata.id).first();
    assert.deepEqual(releasedMetadata,{status:'queued',claim_hash:null,lease_until:null,account_id:null,run_id:null});
    assert.deepEqual(await db.prepare('SELECT * FROM metadata_tasks WHERE id=?').bind(otherMetadata.id).first(),metadataBefore);
    assert.deepEqual(await db.prepare('SELECT scan_token,scan_account,scan_until,scan_run_id FROM watchers WHERE id=?').bind(ownWatcher.id).first(),{scan_token:null,scan_account:null,scan_until:null,scan_run_id:null});
    assert.deepEqual(await db.prepare('SELECT * FROM watchers WHERE id=?').bind(otherWatcher.id).first(),watcherBefore);
    assert.deepEqual(await db.prepare('SELECT * FROM source_pages WHERE id=?').bind(ownPage.id).first(),pageBefore);
    assert.deepEqual(await db.prepare('SELECT * FROM source_pages WHERE id=?').bind(otherPage.id).first(),otherPageBefore);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM worker_credentials WHERE account_id='account' AND run_id='101'").first('n'),0);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM worker_credentials WHERE account_id='account' AND run_id='102'").first('n'),1);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM events WHERE job_id=? AND kind='runner_retired'").bind(own.id).first('n'),1);
    await expect(await call('/worker/work-state',undefined,tokens.own),401);
    await expect(await call('/worker/work-state',undefined,tokens.probe),401);
    await expect(await call('/worker/jobs/'+own.id+'/heartbeat',{claimToken:ownClaim.claimToken,generation:ownClaim.generation},tokens.other),409);
    await expect(await call('/worker/metadata/'+ownMetadata.id+'/result',{claimToken:ownMetadata.claimToken,candidates:[],errors:[]},tokens.other),409);
    await expect(await call('/worker/scans/'+ownScan.id+'/result',{claimToken:ownScan.claimToken,items:[],complete:true},tokens.other),409);
    await expect(await call('/worker/retire',{},tokens.browse),200);
    assert.deepEqual(await db.prepare('SELECT status,claim_hash,lease_until,account_id,run_id FROM source_pages WHERE id=?').bind(ownPage.id).first(),{status:'queued',claim_hash:null,lease_until:null,account_id:null,run_id:null});
    assert.deepEqual(await db.prepare('SELECT * FROM source_pages WHERE id=?').bind(otherPage.id).first(),otherPageBefore);
    assert.deepEqual(await db.prepare('SELECT * FROM jobs WHERE id=?').bind(other.id).first(),otherBefore);
    assert.deepEqual(await db.prepare('SELECT * FROM metadata_tasks WHERE id=?').bind(otherMetadata.id).first(),metadataBefore);
    assert.deepEqual(await db.prepare('SELECT * FROM watchers WHERE id=?').bind(otherWatcher.id).first(),watcherBefore);
    await expect(await call('/worker/work-state',undefined,tokens.browse),401);
    await expect(await call('/worker/browse/'+ownPage.id+'/result',{claimToken:ownPageClaim.claimToken,items:[],hasNext:false},tokens.otherBrowse),409);
    await expect(await call('/worker/jobs/'+other.id+'/heartbeat',{claimToken:otherClaim.claimToken,generation:otherClaim.generation},tokens.other),200);
  });
  await t.test('manual Apply retains large cast evidence within its explicit one-megabyte budget',async()=>{
    const job=(await expect(await call('/jobs',{sourceUrl:'https://jable.tv/videos/large-apply-evidence/',panelId:'panel',metadataMappingId,title:'Large cast evidence',referenceCode:'CAST-128'}),201)).job;
    const performers=Array.from({length:128},(_,index)=>'Credited performer '+(index+1));
    const input={expectedVersion:0,patch:{referenceCode:'CAST-128',title:'Distinct fixture title',performers},projectData:{evidence:'x'.repeat(40000)}};
    await expect(await call('/jobs/'+job.id+'/metadata/approve',input),200);
    const saved=await db.prepare('SELECT metadata FROM jobs WHERE id=?').bind(job.id).first<string>('metadata');
    assert.deepEqual(JSON.parse(saved!).patch.performers,performers);
    assert.equal(JSON.parse(saved!).projectData.evidence.length,40000);
    await expect(await call('/jobs/'+job.id+'/metadata/approve',{...input,expectedVersion:1,projectData:{evidence:'x'.repeat(1_000_001)}}),413);
    assert.equal(await db.prepare('SELECT metadata_version FROM jobs WHERE id=?').bind(job.id).first('metadata_version'),1);

  });
  await t.test('source identifier resolution is bound to its metadata claim and preserves transfer identity',async()=>{
    const job=(await expect(await call('/jobs',{sourceUrl:'https://jable.tv/videos/source-id-fixture/',panelId:'panel',metadataMappingId,title:'No title code'}),201)).job;
    await db.prepare("UPDATE metadata_tasks SET status='no_match'").run();
    await expect(await call('/jobs/'+job.id+'/metadata/enrich',{}),200);
    const task=(await expect(await call('/worker/metadata/claim',{},workerToken),200)).task;
    assert.equal(task.jobId,job.id);assert.equal(task.sourceUrl,job.source_url);assert.equal(task.metadataVersion,0);
    const path='/worker/metadata/'+task.id+'/reference';
    const payload={claimToken:task.claimToken,sourceUrl:task.sourceUrl,referenceCode:'FSET-335',expectedReferenceCode:'',expectedVersion:0,evidence:['jsonld.identifier']};
    await expect(await call(path,{...payload,sourceUrl:'https://jable.tv/videos/other/'},workerToken),409);
    await expect(await call(path,payload,workerToken),200);
    const after=await db.prepare('SELECT asset_id,upload_id,generation,status,reference_code,metadata_version FROM jobs WHERE id=?').bind(job.id).first();
    assert.deepEqual(after,{asset_id:job.asset_id,upload_id:job.upload_id,generation:job.generation,status:job.status,reference_code:'FSET-335',metadata_version:1});
    await expect(await call(path,payload,workerToken),409);
    await expect(await call(path,{...payload,expectedReferenceCode:'FSET-335',expectedVersion:1,referenceCode:'IPTD-318'},workerToken),409);
  });
  await t.test('route repair migration corrects routing IDs without changing transfer identity or attempts',async()=>{
    const job=(await expect(await call('/jobs',{sourceUrl:'https://missav.ai/dm80/iptd-318',panelId:'panel',metadataMappingId,title:'No identifying title',referenceCode:'DM-80'}),201)).job;
    await db.prepare("UPDATE metadata_tasks SET status='lookup_failed' WHERE job_id=?").bind(job.id).run();
    const before=await db.prepare('SELECT asset_id,upload_id,generation,status,attempts,stage,bytes,uploaded_bytes FROM jobs WHERE id=?').bind(job.id).first();
    const protectedJobs=[];
    for(const [suffix,kind] of [['319','edited'],['320','active'],['321','explicit']]){
      const other=(await expect(await call('/jobs',{sourceUrl:'https://missav.ai/dm80/iptd-'+suffix,panelId:'panel',metadataMappingId,title:'Unrelated heading',referenceCode:kind==='explicit'?'CUSTOM-001':'DM-80'}),201)).job;
      if(kind!=='active')await db.prepare("UPDATE metadata_tasks SET status='lookup_failed' WHERE job_id=?").bind(other.id).run();
      if(kind==='edited')await db.prepare("UPDATE jobs SET metadata_version=1,metadata=? WHERE id=?").bind(JSON.stringify({patch:{title:'Manual edit'}}),other.id).run();
      protectedJobs.push(await db.prepare('SELECT * FROM jobs WHERE id=?').bind(other.id).first());
    }
    const done=(await expect(await call('/jobs',{sourceUrl:'https://missav.ai/dm80/iptd-322',panelId:'panel',metadataMappingId,title:'Completed fixture',referenceCode:'DM-80'}),201)).job;
    await db.prepare("UPDATE jobs SET status='completed',stage='completed',media_id='fixture-media',attempts=4,bytes=100,uploaded_bytes=100 WHERE id=?").bind(done.id).run();
    await db.prepare("UPDATE metadata_tasks SET status='lookup_failed' WHERE job_id=?").bind(done.id).run();
    const script=await readFile(new URL('../migrations/0024_missav_route_reference_repair.sql',import.meta.url),'utf8');
    await migrationClient.begin(tx=>tx.unsafe(script));
    assert.deepEqual(await db.prepare('SELECT asset_id,upload_id,generation,status,attempts,stage,bytes,uploaded_bytes FROM jobs WHERE id=?').bind(job.id).first(),before);
    assert.equal(await db.prepare('SELECT reference_code FROM jobs WHERE id=?').bind(job.id).first('reference_code'),'IPTD-318');
    assert.equal(await db.prepare('SELECT status FROM metadata_tasks WHERE job_id=?').bind(job.id).first('status'),'not_requested');
    assert.deepEqual(await db.prepare('SELECT status,stage,media_id,asset_id,upload_id,bytes,uploaded_bytes,attempts,reference_code FROM jobs WHERE id=?').bind(done.id).first(),{status:'queued',stage:'completed',media_id:'fixture-media',asset_id:done.asset_id,upload_id:done.upload_id,bytes:100,uploaded_bytes:100,attempts:0,reference_code:'IPTD-322'});
    for(const protectedJob of protectedJobs)assert.deepEqual(await db.prepare('SELECT * FROM jobs WHERE id=?').bind(protectedJob!.id as string).first(),protectedJob);
    await migrationClient.begin(tx=>tx.unsafe(script));
    assert.equal(await db.prepare('SELECT metadata_version FROM jobs WHERE id=?').bind(job.id).first('metadata_version'),1);
    await db.prepare("UPDATE jobs SET status='failed',error='metadata_sync_pending',attempts=5,sha256=?,object_key='fixture-object',metadata_revision=0 WHERE id=?").bind('a'.repeat(64),done.id).run();
    const recovery=await readFile(new URL('../migrations/0025_repaired_reference_sync_recovery.sql',import.meta.url),'utf8');
    await migrationClient.unsafe(recovery);
    assert.deepEqual(await db.prepare('SELECT status,stage,attempts,error,media_id,asset_id,upload_id,bytes,uploaded_bytes FROM jobs WHERE id=?').bind(done.id).first(),{status:'queued',stage:'completed',attempts:0,error:null,media_id:'fixture-media',asset_id:done.asset_id,upload_id:done.upload_id,bytes:100,uploaded_bytes:100});
  });
  await t.test('cleanup failure does not replace a committed mutation response',async()=>{
    const prepare=db.prepare;
    db.prepare=(query:string)=>{
      const statement=prepare(query);
      if(query==='DELETE FROM flow_operations WHERE id=?'){
        const bind=statement.bind.bind(statement);
        statement.bind=(...values)=>{const bound=bind(...values);bound.run=async()=>{throw new Error('Injected cleanup failure');};return bound;};
      }
      return statement;
    };
    try{
      const created=await expect(await call('/jobs',{sourceUrl:'https://jable.tv/videos/cleanup-response/',panelId:'panel',metadataMappingId,title:'Cleanup response fixture'}),201);
      assert.ok(await prepare('SELECT id FROM jobs WHERE id=?').bind(created.job.id).first());
    }finally{db.prepare=prepare;}
  });
  await t.test('watcher stop rolls back its enabled state if pausing a linked job fails',async()=>{
    const watcher=await expect(await call('/watchers',{name:'Atomic fixture',provider:'JableTV',category:'atomic-fixture',panelId:'panel',metadataMappingId}),201);
    const job=(await expect(await call('/jobs',{sourceUrl:'https://jable.tv/videos/atomic-watcher/',panelId:'panel',metadataMappingId,title:'Atomic watcher fixture'}),201)).job;
    await db.prepare('UPDATE jobs SET watcher_id=? WHERE id=?').bind(watcher.id,job.id).run();
    await expect(await call('/watchers/'+watcher.id+'/control',{operation:'start'}),200);
    await migrationClient.unsafe(`CREATE FUNCTION reject_fixture_pause() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.title='Atomic watcher fixture' AND NEW.paused_by_watcher=1 THEN RAISE EXCEPTION 'Injected pause failure'; END IF; RETURN NEW; END $$`);
    await migrationClient.unsafe('CREATE TRIGGER reject_fixture_pause BEFORE UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION reject_fixture_pause()');
    try{
      await expect(await call('/watchers/'+watcher.id+'/control',{operation:'stop'}),503);
      assert.equal(await db.prepare('SELECT enabled FROM watchers WHERE id=?').bind(watcher.id).first('enabled'),1);
      assert.equal(await db.prepare('SELECT status FROM jobs WHERE id=?').bind(job.id).first('status'),'queued');
    }finally{
      await migrationClient.unsafe('DROP TRIGGER reject_fixture_pause ON jobs');
      await migrationClient.unsafe('DROP FUNCTION reject_fixture_pause()');
      await expect(await call('/watchers/'+watcher.id+'/control',{operation:'stop'}),200);
    }
  });
  await t.test('transfer configurations persist preferences, fence edits and link idempotent jobs',async()=>{
    const value={name:'Saved source workflow',settings:{siteMode:'selected',sites:['JoysPorn'],quality:'ask',panelIds:['panel'],metadataMappingIds:{panel:metadataMappingId}}};
    const created=await expect(await call('/transfer-configurations',value),201);
    const snapshot=await expect(await call('/transfer-configurations'),200);
    const config=snapshot.configurations.find((item:any)=>item.id===created.id);
    assert.deepEqual(config.settings,value.settings);assert.deepEqual(config.jobIds,[]);
    const payload={sourceUrl:'https://joysporn.com/view/314159/',panelId:'panel',metadataMappingId,title:'Configuration fixture',quality:'provider-default',configurationId:created.id};
    const first=(await expect(await call('/jobs',payload),201)).job;
    assert.equal(first.quality,'provider-default');
    await expect(await call('/jobs',{...payload,quality:'01080'}),400);
    const retry=(await expect(await call('/jobs',payload),201)).job;assert.equal(first.id,retry.id);
    const linked=await expect(await call('/transfer-configurations'),200);
    assert.deepEqual(linked.configurations.find((item:any)=>item.id===created.id).jobIds,[first.id]);
    const scoped=await expect(await call('/jobs?configurationId='+created.id+'&page=1'),200);
    assert.equal(scoped.total,1);assert.deepEqual(scoped.jobs.map((item:any)=>item.id),[first.id]);
    assert.equal((await expect(await call('/jobs?configurationId='+created.id+'&page=2'),200)).jobs.length,0);
    const unassigned=[];
    for(let index=0;index<27;index++)unassigned.push((await expect(await call('/jobs',{sourceUrl:'https://joysporn.com/view/'+(800000+index)+'/',panelId:'panel',metadataMappingId,title:'Queue pagination fixture '+index}),201)).job.id);
    await db.prepare("UPDATE jobs SET stage='processing',status='running',media_id='queue-fixture-media',error='processing_failed' WHERE id=?").bind(unassigned[0]).run();
    const firstPage=await expect(await call('/jobs?view=transfers&search=Queue%20pagination%20fixture&page=1'),200);
    const nextPage=await expect(await call('/jobs?view=transfers&search=Queue%20pagination%20fixture&page=2'),200);
    for(const path of ['/jobs?view=transfers&search=Queue%20pagination%20fixture&page=1','/jobs?scope=metadata']){
      const snapshot=await expect(await call(path+'&revision='),200);
      assert.match(snapshot.revision,/^[a-f0-9]{64}$/);
      assert.deepEqual(snapshot.jobs,(await expect(await call(path),200)).jobs);
      const same=await expect(await call(path+'&revision='+snapshot.revision),200);
      assert.equal(same.jobs,null);
    }
    const editor='/jobs/'+unassigned[0]+'/metadata?revision=';
    const saved=await expect(await call(editor),200);
    assert.ok(saved.job);
    assert.equal((await expect(await call(editor+saved.revision),200)).unchanged,true);
    await db.prepare("UPDATE jobs SET metadata_version=metadata_version+1 WHERE id=?").bind(unassigned[0]).run();
    const changed=await expect(await call(editor+saved.revision),200);
    assert.equal(changed.job.metadata_version,saved.job.metadata_version+1);
    assert.equal(firstPage.total,27);assert.equal(firstPage.pageSize,25);assert.equal(firstPage.jobs.length,25);assert.equal(nextPage.jobs.length,2);
    assert.equal(new Set([...firstPage.jobs,...nextPage.jobs].map((item:any)=>item.id)).size,27);
    assert.ok(firstPage.counts.total>=28,'Global counts include configured and general Browse/manual transfers.');
    const transferred=await expect(await call('/jobs?view=transfers&search=Queue%20pagination%20fixture&status=completed'),200);
    assert.equal(transferred.total,1);assert.equal(transferred.jobs[0].id,unassigned[0]);
    assert.equal((await expect(await call('/jobs?view=transfers&search=Queue%20pagination%20fixture&status=attention'),200)).total,1,'Processing follow-up attention remains visible after transfer completion.');
    const configurationPage=await expect(await call('/jobs?view=transfers&configurationId='+created.id),200);
    assert.equal(configurationPage.total,1);assert.equal(configurationPage.counts.total,1);assert.deepEqual(configurationPage.jobs.map((item:any)=>item.id),[first.id]);
    assert.equal((await expect(await call('/jobs?view=transfers&configurationId='+created.id+'&search=Queue%20pagination%20fixture'),200)).total,0);
    await expect(await call('/jobs?view=transfers&status=bogus'),400);
    await expect(await call('/transfer-configurations/'+created.id,{...value,name:'Edited',revision:config.revision},undefined,'PUT'),200);
    await expect(await call('/transfer-configurations/'+created.id,{...value,revision:config.revision},undefined,'PUT'),409);
    await expect(await call('/transfer-configurations',{...value,name:'HQ configured workflow',settings:{...value.settings,sites:['HQPorner']}}),201);
    await expect(await call('/transfer-configurations',{...value,settings:{...value.settings,sites:['MissingSource']}}),400);
    await expect(await call('/transfer-configurations',{...value,settings:{...value.settings,panelIds:['missing'],metadataMappingIds:{missing:metadataMappingId}}}),409);
    await expect(await call('/jobs',{...payload,configurationId:crypto.randomUUID()}),409);
  });
  await t.test('explicit mapping assignment preserves editorial identity and snapshots, fences workers and remaps only future watcher jobs',async t=>{
    const firstDefinition={...metadataMapping,name:'Reassignment fixture',system:'jav',providers:['javbus']};
    const firstProfile=(await expect(await call('/metadata-mappings',firstDefinition),201)).profile;
    const secondDefinition={...metadataMapping,name:'Alternative reassignment fixture',system:'jav',providers:['jav321']};
    const secondProfile=(await expect(await call('/metadata-mappings',secondDefinition),201)).profile;
    const otherPanel='mapping-other-panel',otherProfile=crypto.randomUUID();
    await db.prepare('INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES(?,?,?,?,?,?)')
      .bind(otherPanel,'connection','Other mapping destination','https://panel.example.test',crypto.randomUUID(),'admin').run();
    await db.prepare('INSERT INTO metadata_mapping_profiles(id,panel_id,name,definition,created_at,updated_at) VALUES(?,?,?,?::jsonb,?,?)')
      .bind(otherProfile,otherPanel,'Other panel mapping',JSON.stringify({...firstDefinition,panelId:otherPanel}),now(),now()).run();
    const isolatedJobs:string[]=[];
    const createMappedJob=async(suffix:string,profile=firstProfile.id)=>{
      const created=(await expect(await call('/jobs',{sourceUrl:'https://jable.tv/videos/mapping-contract-'+suffix+'/',panelId:'panel',metadataMappingId:profile,title:'Mapping contract '+suffix,referenceCode:'MAPPING-001'}),201)).job;
      isolatedJobs.push(created.id);return created;
    };
    t.after(async()=>{
      for(const id of isolatedJobs)await db.prepare("UPDATE jobs SET status='paused' WHERE id=? AND status NOT IN ('cancelled','completed')").bind(id).run();
    });
    await t.test('profile revisions do not change queued snapshots; explicit assignment preserves manual metadata and uses its version fence',async()=>{
      const job=await createMappedJob('snapshot');
      const route='/jobs/'+job.id+'/metadata-mapping';
      const original=await expect(await call(route),200);
      assert.equal(original.panel_id,'panel');assert.equal(original.metadata_version,0);assert.equal(original.metadata_mapping_revision,0);assert.deepEqual(original.snapshot,firstProfile);
      const revised=(await expect(await call('/metadata-mappings/'+firstProfile.id,{...firstDefinition,providers:['javdb'],revision:1},undefined,'PUT'),200)).profile;
      assert.equal(revised.revision,2);
      assert.deepEqual((await expect(await call(route),200)).snapshot,firstProfile,'Editing a reusable preset does not change an existing job snapshot.');
      const later=await createMappedJob('later-profile');
      assert.deepEqual((await expect(await call('/jobs/'+later.id+'/metadata-mapping'),200)).snapshot,revised,'New jobs capture the newly saved revision.');
      await expect(await call('/jobs/'+job.id+'/metadata/approve',{expectedVersion:0,patch:{title:'Manual title kept',performers:['Manually credited performer'],tags:['Manual tag']},projectData:{manualReview:'preserve this exact editorial record'}}),200);
      await db.prepare("UPDATE jobs SET generation=4,bytes=128,total_bytes=256,uploaded_bytes=64,status='paused',stage='downloading',metadata_mapping_snapshot=NULL,metadata_status='mapping_required' WHERE id=?").bind(job.id).run();
      assert.equal((await expect(await call(route),200)).snapshot,null,'Legacy unmapped media expose their missing snapshot for explicit recovery.');
      const before=await db.prepare('SELECT * FROM jobs WHERE id=?').bind(job.id).first<Record<string,unknown>>();
      await expect(await call(route,{metadataMappingId:'invalid',expectedVersion:1,expectedMappingRevision:0},undefined,'PUT'),400);
      await expect(await call(route,{metadataMappingId:secondProfile.id,expectedVersion:1},undefined,'PUT'),400);
      await expect(await call(route,{metadataMappingId:crypto.randomUUID(),expectedVersion:1,expectedMappingRevision:0},undefined,'PUT'),409);
      await expect(await call(route,{metadataMappingId:otherProfile,expectedVersion:1,expectedMappingRevision:0},undefined,'PUT'),409);
      await expect(await call(route,{metadataMappingId:secondProfile.id,expectedVersion:0,expectedMappingRevision:0},undefined,'PUT'),409);
      const assigned=await expect(await call(route,{metadataMappingId:secondProfile.id,expectedVersion:1,expectedMappingRevision:0},undefined,'PUT'),200);
      assert.deepEqual(assigned.snapshot,secondProfile);
      const after=await db.prepare('SELECT * FROM jobs WHERE id=?').bind(job.id).first<Record<string,unknown>>();
      for(const key of ['id','asset_id','upload_id','generation','source_url','source_key','reference_code','bytes','total_bytes','uploaded_bytes','metadata','stage','status'])assert.deepEqual(after![key],before![key],key);
      assert.equal(after!.metadata_version,2);
      assert.equal(after!.metadata_mapping_revision,1);
      assert.deepEqual((await expect(await call(route),200)).snapshot,secondProfile);
      await expect(await call(route,{metadataMappingId:firstProfile.id,expectedVersion:1,expectedMappingRevision:1},undefined,'PUT'),409);
      await expect(await call('/jobs/'+crypto.randomUUID()+'/metadata-mapping'),404);
      await expect(await call('/jobs/'+crypto.randomUUID()+'/metadata-mapping',{metadataMappingId:firstProfile.id,expectedVersion:0,expectedMappingRevision:0},undefined,'PUT'),404);
    });
    await t.test('concurrent assignments are fenced even before the first metadata lookup',async()=>{
      const job=await createMappedJob('zero-version');
      const route='/jobs/'+job.id+'/metadata-mapping';
      const profiles=[firstProfile.id,secondProfile.id];
      const replies=await Promise.all(profiles.map(metadataMappingId=>call(route,{metadataMappingId,expectedVersion:0,expectedMappingRevision:0},undefined,'PUT')));
      assert.deepEqual(replies.map(reply=>reply.status).sort(),[200,409]);
      const winner=profiles[replies.findIndex(reply=>reply.status===200)];
      for(const reply of replies)await expect(reply,reply.status);
      const current=await expect(await call(route),200);
      assert.equal(current.metadata_version,0);assert.equal(current.metadata_mapping_revision,1);assert.equal(current.snapshot.id,winner);
      await expect(await call(route,{metadataMappingId:profiles.find(id=>id!==winner),expectedVersion:0,expectedMappingRevision:0},undefined,'PUT'),409);
      assert.equal(await db.prepare('SELECT count(*) AS n FROM metadata_tasks WHERE job_id=?').bind(job.id).first('n'),1,'Mapping retries preserve one initial lookup task.');
      assert.equal(await db.prepare('SELECT attempts FROM metadata_tasks WHERE job_id=?').bind(job.id).first('attempts'),0);
    });
    await t.test('protocol two cannot claim mapped metadata; protocol three receives its exact provider snapshot and blocks active reassignment',async()=>{
      const savedRetries=(await db.prepare('SELECT id,next_retry_at FROM metadata_tasks').all<{id:string;next_retry_at:number}>()).results;
      await db.prepare('UPDATE metadata_tasks SET next_retry_at=?').bind(now()+3600).run();
      try{
        const job=await createMappedJob('worker',secondProfile.id);
        const legacy=await app.request('https://flow.example.test/api/worker/metadata/claim',{method:'POST',headers:{authorization:'Bearer '+workerToken,'X-Flow-Source-Protocol':'2','Content-Type':'application/json'},body:'{}'},env);
        assert.equal((await expect(legacy,200)).task,null);
        assert.equal(await db.prepare('SELECT attempts FROM metadata_tasks WHERE job_id=?').bind(job.id).first('attempts'),0,'An incompatible worker does not spend a metadata attempt.');
        const {task}=await expect(await call('/worker/metadata/claim',{},workerToken),200);
        assert.equal(task.jobId,job.id);assert.equal(task.metadataSystem,'jav');assert.deepEqual(task.selectedProviders,['jav321']);assert.equal(task.lookupProviders,undefined);
        const before=await db.prepare('SELECT metadata_mapping_snapshot,metadata_version FROM jobs WHERE id=?').bind(job.id).first();
        await expect(await call('/jobs/'+job.id+'/metadata-mapping',{metadataMappingId:firstProfile.id,expectedVersion:0,expectedMappingRevision:0},undefined,'PUT'),409);
        assert.deepEqual(await db.prepare('SELECT metadata_mapping_snapshot,metadata_version FROM jobs WHERE id=?').bind(job.id).first(),before);
        await expect(await call('/worker/metadata/'+task.id+'/result',{claimToken:task.claimToken,candidates:[],errors:[]},workerToken),200);
        await expect(await call('/jobs/'+job.id+'/metadata-mapping',{metadataMappingId:firstProfile.id,expectedVersion:0,expectedMappingRevision:0},undefined,'PUT'),200);
      }finally{
        for(const row of savedRetries)await db.prepare('UPDATE metadata_tasks SET next_retry_at=? WHERE id=?').bind(row.next_retry_at,row.id).run();
      }
    });
    await t.test('watcher remapping rejects active scans and applies only to later discoveries',async()=>{
      const savedWatchers=(await db.prepare('SELECT id,enabled FROM watchers').all<{id:string;enabled:number}>()).results;
      await db.prepare('UPDATE watchers SET enabled=0').run();
      let watcherId:string|undefined;
      try{
        const watcher=await expect(await call('/watchers',{name:'Explicit mapping scan fixture',provider:'JableTV',category:'mapping-contract',panelId:'panel',metadataMappingId:secondProfile.id}),201);
        watcherId=watcher.id;
        const route='/watchers/'+watcher.id+'/metadata-mapping';
        await expect(await call(route,{metadataMappingId:'invalid'},undefined,'PUT'),400);
        await expect(await call(route,{metadataMappingId:otherProfile},undefined,'PUT'),409);
        await expect(await call(route,{metadataMappingId:crypto.randomUUID()},undefined,'PUT'),409);
        await expect(await call('/watchers/'+watcher.id+'/control',{operation:'start'}),200);
        const {scan}=await expect(await call('/worker/scans/claim',{},workerToken),200);assert.equal(scan.id,watcher.id);
        await expect(await call(route,{metadataMappingId:firstProfile.id},undefined,'PUT'),409);
        assert.equal(await db.prepare('SELECT metadata_mapping_id FROM watchers WHERE id=?').bind(watcher.id).first('metadata_mapping_id'),secondProfile.id);
        const source=(suffix:string)=>'https://jable.tv/videos/mapping-watcher-'+suffix+'/';
        await expect(await call('/worker/scans/'+scan.id+'/result',{claimToken:scan.claimToken,complete:true,items:[{url:source('before'),title:'Mapping watcher before',publishedAt:watcher.baseline}]},workerToken),200);
        const previous=await db.prepare('SELECT id,metadata_mapping_snapshot AS snapshot FROM jobs WHERE watcher_id=? AND source_url=?').bind(watcher.id,source('before')).first<{id:string;snapshot:{id:string}}>();
        assert.equal(previous!.snapshot.id,secondProfile.id);isolatedJobs.push(previous!.id);
        await expect(await call(route,{metadataMappingId:firstProfile.id},undefined,'PUT'),200);
        await expect(await call('/watchers/'+watcher.id+'/control',{operation:'scan'}),200);
        const next=(await expect(await call('/worker/scans/claim',{},workerToken),200)).scan;assert.equal(next.id,watcher.id);
        await expect(await call('/worker/scans/'+next.id+'/result',{claimToken:next.claimToken,complete:true,items:[{url:source('after'),title:'Mapping watcher after',publishedAt:watcher.baseline}]},workerToken),200);
        const current=await db.prepare('SELECT id,metadata_mapping_snapshot AS snapshot FROM jobs WHERE watcher_id=? AND source_url=?').bind(watcher.id,source('after')).first<{id:string;snapshot:{id:string;revision:number}}>();
        assert.equal(current!.snapshot.id,firstProfile.id);assert.equal(current!.snapshot.revision,2);isolatedJobs.push(current!.id);
        assert.deepEqual(await db.prepare('SELECT metadata_mapping_snapshot AS snapshot FROM jobs WHERE id=?').bind(previous!.id).first('snapshot'),previous!.snapshot);
      }finally{
        if(watcherId)await expect(await call('/watchers/'+watcherId+'/control',{operation:'stop'}),200);
        for(const row of savedWatchers)await db.prepare('UPDATE watchers SET enabled=? WHERE id=?').bind(row.enabled,row.id).run();
      }
    });
  });
  await t.test('revoking a runner prevents further claims without affecting browser sessions',async()=>{
    await db.prepare('UPDATE accounts SET enabled=0 WHERE id=?').bind('account').run();
    await expect(await call('/worker/claim',{workerId:'revoked'},workerToken),401);
    await expect(await call('/overview'),200);
  });
});
