import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {database,connect} from '../src/server/database';
import {resolveWorker,assertWorkerEnrollment,synchronize,workerRepositoryNeedsSync} from '../src/server/github-repository';
import {provision,desiredWorkerVersion,workerWorkflow,workerVersion} from '../src/server/github-provisioning';
import {now,seal} from '../src/server/security';
import type {Env} from '../src/server/types';
import {callback,type Account} from '../src/server/github-oauth';
import {Hono} from 'hono';
import type {ContextEnv} from '../src/server/types';
import {digest} from '../src/server/security';
import {workerSource} from '../src/server/worker-source';

test('worker origin migration follows immutable enrollment without adopting foreign repositories',async t=>{
 assert.ok(process.env.TEST_DATABASE_URL);const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='origin_'+crypto.randomUUID().replaceAll('-','');
 await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);const db=database(url.href,6),migrate=connect(url.href);
 const original=globalThis.fetch;t.after(async()=>{globalThis.fetch=original;await db.close();await migrate.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
 await migrate`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
 for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(n=>n.endsWith('.sql')).sort())await migrate.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
 const env={DB:db,PUBLIC_ORIGIN:'https://new.example.test',ENCRYPTION_KEY:'d'.repeat(64)} as Env,old='https://old.example.test',pin='a'.repeat(40);
 const marker={project:'nileframe-flow',version:1,flowOrigin:old,accountId:'origin'};
 let upstream=false,occupied=false,forkBehind=false,mergeCalls=0;
 let headMarker:Record<string,unknown>|null={...marker},pinMarker:Record<string,unknown>|null={...marker},repoId=42,repoOwner=7,branch='main',tamper=false,trees=0,patches=0,invalidate:''|'expired'|'removed'='',success=false,head='b'.repeat(40);let files:Record<string,string>={},workflowFiles=['.github/workflows/ci.yml'];
 await db.prepare("INSERT INTO accounts(id,login,token,repository,repository_id,github_id,visibility,state,max_workers,workflow_sha,worker_version,updated_at,capacity_protocol,runner_slots,branch) VALUES('origin','fixture',?,'fixture/renamed','42','7','public','ready',4,?,?,?,1,4,'main')")
  .bind(await seal(env,'fixture-access','github:origin'),pin,workerVersion,now()).run();
 await db.prepare("INSERT INTO worker_workflows(account_id,repository_id,branch,sha,verified_at,capacity_protocol,runner_slots) VALUES('origin','42','main',?,?,1,4)").bind(pin,now()).run();
 const account=async()=>{const a=await db.prepare("SELECT * FROM accounts WHERE id='origin'").first<Account>();assert.ok(a);return a;};
 const reset=async()=>{headMarker={...marker};pinMarker={...marker};repoId=42;repoOwner=7;branch='main';tamper=false;invalidate='';success=false;head='b'.repeat(40);files={};workflowFiles=['.github/workflows/ci.yml'];trees=0;patches=0;forkBehind=false;mergeCalls=0;await db.prepare("UPDATE accounts SET state='ready',sync_key=NULL,sync_until=NULL,workflow_sha=?,branch='main' WHERE id='origin'").bind(pin).run();await db.prepare("UPDATE worker_workflows SET expires_at=NULL WHERE account_id='origin'").run();};
 globalThis.fetch=async(input,init)=>{const u=new URL(String(input)),method=init?.method??'GET';assert.equal(u.origin,'https://api.github.com');
  if(u.pathname==='/repos/iamnadith/nileframe-flow')return Response.json({id:1504166396,owner:{id:999,login:'upstream'},default_branch:'main',private:false,fork:false});
  if(u.pathname==='/repos/iamnadith/nileframe-flow/compare/main...fixture:main')return Response.json({status:forkBehind?'diverged':'ahead',base_commit:{sha:'upstream-head'},merge_base_commit:{sha:forkBehind?'older':'upstream-head'}});
  if(u.pathname==='/repositories/42')return Response.json({id:repoId,owner:{id:repoOwner,login:'fixture'},full_name:'fixture/renamed',default_branch:branch,private:false,fork:true,source:{id:1504166396}});
  if(u.pathname==='/repos/fixture/renamed/contents/workers/flow-worker.py')return Response.json({content:Buffer.from(workerSource).toString('base64')});
  if(success&&u.pathname.startsWith('/repos/fixture/renamed/contents/')&&!u.pathname.endsWith('/contents/.github/workflows')&&u.searchParams.get('ref')===head&&head==='c'.repeat(40)){const content=files[u.pathname.split('/contents/')[1]];return content?Response.json({content:Buffer.from(content).toString('base64')}):new Response(null,{status:404});}
  if(u.pathname==='/repos/fixture/renamed/contents/nileframe-flow-worker.json'){const m=u.searchParams.get('ref')===pin?pinMarker:headMarker;return m?Response.json({content:Buffer.from(JSON.stringify(m)).toString('base64')}):Response.json({},{status:404});}
  if(u.pathname==='/repos/fixture/renamed/contents/.github/workflows')return Response.json(workflowFiles.map(path=>({path,type:'file'})));
  if(u.pathname==='/repos/fixture/renamed/git/ref/heads/main')return Response.json({object:{sha:head}});
  if(u.pathname==='/repos/iamnadith/nileframe-flow/compare/'+head+'...main')return Response.json({status:upstream?'ahead':'diverged',merge_base_commit:{sha:upstream?head:pin}});
  if(u.pathname.startsWith('/repos/fixture/renamed/contents/')&&u.searchParams.get('ref')===head)return Response.json({},{status:occupied?200:404});
  if(u.pathname.startsWith('/repos/fixture/renamed/git/commits/')&&method==='GET'){if(invalidate==='expired')await db.prepare("UPDATE accounts SET sync_until=0 WHERE id='origin'").run();if(invalidate==='removed')await db.prepare("UPDATE accounts SET state='removed' WHERE id='origin'").run();return Response.json({tree:{sha:'old-tree'}});}
  if(u.pathname==='/repos/fixture/renamed/merge-upstream'&&method==='POST'){mergeCalls++;forkBehind=false;return Response.json({});}
  if(u.pathname==='/repos/fixture/renamed/git/trees'){trees++;if(success){const body=JSON.parse(String(init?.body));files=Object.fromEntries(body.tree.map((x:{path:string;content?:string;sha?:string|null})=>[x.path,x.content]));workflowFiles=workflowFiles.filter(path=>!body.tree.some((x:{path:string;sha?:string|null})=>x.path===path&&x.sha===null));if(body.tree.some((x:{path:string})=>x.path==='.github/workflows/flow-worker.yml')&&!workflowFiles.includes('.github/workflows/flow-worker.yml'))workflowFiles.push('.github/workflows/flow-worker.yml');}return Response.json({sha:'new-tree'});}
  if(u.pathname==='/repos/fixture/renamed/git/commits')return Response.json({sha:'c'.repeat(40)});
  if(u.pathname==='/repos/fixture/renamed/git/refs/heads/main'){patches++;if(success){head='c'.repeat(40);headMarker=JSON.parse(files['nileframe-flow-worker.json']);return Response.json({});}if(tamper)headMarker={...marker,accountId:'foreign'};return Response.json({message:'fixture CAS conflict'},{status:409});}
  if(u.pathname==='/repos/fixture/renamed/actions/workflows/flow-worker.yml')return Response.json({state:'disabled_manually'});
  if(success&&u.pathname==='/repos/fixture/renamed/actions/permissions')return Response.json({enabled:true});
  if(success&&u.pathname==='/repos/fixture/renamed/actions/workflows/flow-worker.yml/enable')return new Response(null,{status:204});
  throw Error('Unexpected mock request '+method+' '+u.pathname);
 };
 await t.test('exact origin influences desired version but protocol export and literal workflow remain stable',async()=>{
  const a=await account();assert.notEqual(desiredWorkerVersion(env),desiredWorkerVersion({...env,PUBLIC_ORIGIN:old}));assert.notEqual(desiredWorkerVersion(env),desiredWorkerVersion({...env,PUBLIC_ORIGIN:env.PUBLIC_ORIGIN+'/'}));assert.notEqual(workerWorkflow(env,a),workerWorkflow({...env,PUBLIC_ORIGIN:old},a));
 });
 await t.test('verified bound renamed repository can migrate origin without mutations',async()=>{assert.equal((await resolveWorker(env,await account())).id,42);assert.equal(trees,0);});
 await t.test('missing immutable pin, history, changed owner/repo/branch, and unsafe origin reject',async()=>{
  for(const variant of ['pin','history','owner','repo','branch','http','path','credentials','marker','pinned-marker','tampered']){
   await reset();let e=env;
   if(variant==='pin')await db.prepare("UPDATE accounts SET workflow_sha='' WHERE id='origin'").run();
   if(variant==='history')await db.prepare("UPDATE worker_workflows SET expires_at=? WHERE account_id='origin'").bind(now()+60).run();
   if(variant==='owner')repoOwner=8;if(variant==='repo')repoId=43;if(variant==='branch')branch='renamed';
   if(variant==='http')e={...env,PUBLIC_ORIGIN:'http://new.example.test'};
   if(variant==='path')e={...env,PUBLIC_ORIGIN:env.PUBLIC_ORIGIN+'/path'};
   if(variant==='credentials')e={...env,PUBLIC_ORIGIN:'https://user@new.example.test'};
   if(variant==='marker')headMarker=null;if(variant==='pinned-marker')pinMarker=null;if(variant==='tampered')pinMarker={...marker,accountId:'foreign'};
   await assert.rejects(async()=>resolveWorker(e,await account()),(error:unknown)=>(error as {status?:number}).status===409,variant);
  }
 });
 await t.test('unbound marker, removed account and changed current provenance fail closed',async()=>{
  await reset();const a=await account();const repo={id:42,owner:{id:7,login:'fixture'},full_name:'fixture/renamed',default_branch:'main',private:false,fork:true,archived:false,disabled:false,source:{id:1504166396}};
  await assert.rejects(()=>assertWorkerEnrollment(env,{...a,repository_id:null},undefined,repo));
  await db.prepare("UPDATE accounts SET state='removed' WHERE id='origin'").run();await assert.rejects(()=>resolveWorker(env,a));
 });
 await t.test('reset fork recovers only from verified upstream history with vacant paths and prior ownership',async()=>{
  await reset();headMarker=null;pinMarker={...marker,flowOrigin:env.PUBLIC_ORIGIN};
  const a=await account();
  await assert.rejects(()=>resolveWorker(env,a),/independent changes/);
  upstream=true;occupied=true;
  await assert.rejects(()=>resolveWorker(env,a),/existing worker file/);
  occupied=false;success=true;
  await provision(env,a);
  assert.equal(patches,1);assert.equal((await account()).workflow_sha,'c'.repeat(40));
  assert.equal(JSON.parse(files['nileframe-flow-worker.json']).accountId,a.id);
  upstream=false;await reset();
 });
 await t.test('same-origin enrollment remains compatible without a migration pin',async()=>{
  await reset();headMarker={...marker,flowOrigin:env.PUBLIC_ORIGIN};delete headMarker.version;
  await db.prepare("UPDATE accounts SET workflow_sha='' WHERE id='origin'").run();assert.equal((await resolveWorker(env,await account())).id,42);
 });
 await t.test('a changed marker at a CAS retry prevents another publication attempt',async()=>{
  await reset();tamper=true;const a=await account();await assert.rejects(()=>provision(env,a));
  assert.equal(trees,1);assert.equal(patches,1);
  assert.equal(await db.prepare("SELECT expires_at FROM worker_workflows WHERE account_id='origin'").first('expires_at'),null);
 });
 await t.test('expired synchronization and account removal stop remote mutations',async()=>{
  for(const variant of ['expired','removed'] as const){await reset();invalidate=variant;const a=await account();await assert.rejects(()=>provision(env,a));assert.equal(trees,0);assert.equal(patches,0);if(variant==='removed')assert.equal(await db.prepare("SELECT state FROM accounts WHERE id='origin'").first('state'),'removed');}
 });

 await t.test('successful migration publishes and verifies all files and retains prior admission grace',async()=>{
  await reset();success=true;forkBehind=true;await provision(env,await account());
  const current=await account();assert.equal(current.state,'ready');assert.equal(current.worker_version,desiredWorkerVersion(env));assert.equal(current.workflow_sha,'c'.repeat(40));
  assert.equal(JSON.parse(files['nileframe-flow-worker.json']).flowOrigin,env.PUBLIC_ORIGIN);assert.equal(files['.github/workflows/flow-worker.yml'],workerWorkflow(env,current));
  assert.equal(mergeCalls,1,'The full upstream fork is synced before worker publication.');assert.deepEqual(workflowFiles,['.github/workflows/flow-worker.yml'],'Extra workflow files are removed from the managed fork.');
  const history=(await db.prepare("SELECT sha,expires_at,runner_slots,capacity_protocol FROM worker_workflows WHERE account_id='origin' ORDER BY sha").all<{sha:string;expires_at:number|null;runner_slots:number;capacity_protocol:number}>()).results;
  assert.equal(history.length,2);assert.ok(Number(history[0].expires_at)>=now()+21590);assert.equal(history[1].expires_at,null);assert.equal(history[1].runner_slots,4);assert.equal(history[1].capacity_protocol,1);
 });

 await t.test('source owner reuses the canonical Flow repository and clears the old worker pin before publish',async()=>{
  const token=await seal(env,'owner-access','github:owner');
  await db.prepare(`INSERT INTO accounts(id,login,token,repository,repository_id,github_id,visibility,state,max_workers,
    workflow_sha,worker_version,updated_at,capacity_protocol,capacity_checked_at,runner_slots,branch)
    VALUES('owner','iamnadith',?,'iamnadith/old-worker','43','999','private','ready',4,?,'old-version',?,1,?,4,'main')`)
    .bind(token,pin,now(),now()).run();
  await db.prepare("INSERT INTO worker_workflows(account_id,repository_id,branch,sha,verified_at,capacity_protocol,runner_slots) VALUES('owner','43','main',?,?,1,4)")
    .bind(pin,now()).run();
  const priorFetch=globalThis.fetch;
  globalThis.fetch=async input=>{
   const u=new URL(String(input));assert.equal(u.origin,'https://api.github.com');
   if(u.pathname==='/repos/iamnadith/nileframe-flow')return Response.json({id:1504166396,owner:{id:999,login:'iamnadith'},full_name:'iamnadith/nileframe-flow',default_branch:'main',private:false,fork:false});
   if(u.pathname==='/repositories/43')return Response.json({id:43,owner:{id:999,login:'iamnadith'},full_name:'iamnadith/old-worker',default_branch:'main',private:true,fork:false});
   if(u.pathname==='/repos/iamnadith/old-worker/contents/nileframe-flow-worker.json')return Response.json({content:Buffer.from(JSON.stringify({project:'nileframe-flow',version:1,flowOrigin:env.PUBLIC_ORIGIN,accountId:'owner'})).toString('base64')});
   if(u.pathname==='/repos/iamnadith/nileframe-flow/contents/nileframe-flow-worker.json')return Response.json({},{status:404});
   if(u.pathname==='/repos/iamnadith/nileframe-flow/contents/flow-worker.py'||u.pathname==='/repos/iamnadith/nileframe-flow/contents/.github/workflows/flow-worker.yml')return Response.json({},{status:404});
   throw Error('Unexpected source-owner migration request '+u.pathname);
  };
  try{
   const old=await db.prepare("SELECT * FROM accounts WHERE id='owner'").first<Account>();assert.ok(old);
   let published:Account|undefined;
   const result=await synchronize(env,old,async(_env,account)=>{published=account;return 'published-after-verified-sync';});
   assert.equal(result,'published-after-verified-sync');assert.ok(published);
   assert.equal(published.repository,'iamnadith/nileframe-flow');assert.equal(published.repository_id,'1504166396');
   assert.equal(published.workflow_sha,'');assert.equal(published.worker_version,'');assert.equal(published.capacity_protocol,0);
   assert.equal(published.capacity_checked_at,null);
   assert.equal(await db.prepare("SELECT count(*)::int n FROM worker_workflows WHERE account_id='owner' AND repository_id='43'").first('n'),1,
    'Prior repository provenance remains available to the pool drain gate.');
  }finally{globalThis.fetch=priorFetch;}
 });

 await t.test('legacy private non-owner repositories migrate to the existing fork by repository identity',async()=>{
  const token=await seal(env,'legacy-access','github:legacy');
  await db.prepare(`INSERT INTO accounts(id,login,token,repository,repository_id,github_id,visibility,state,max_workers,
    workflow_sha,worker_version,updated_at,capacity_protocol,capacity_checked_at,runner_slots,branch)
    VALUES('legacy','legacy-user',?,'legacy-user/old-worker','43','8','private','ready',4,?,'old-version',?,1,?,4,'main')`)
    .bind(token,pin,now(),now()).run();
  await db.prepare("INSERT INTO worker_workflows(account_id,repository_id,branch,sha,verified_at,capacity_protocol,runner_slots) VALUES('legacy','43','main',?,?,1,4)")
    .bind(pin,now()).run();
  const priorFetch=globalThis.fetch;
  globalThis.fetch=async input=>{
   const u=new URL(String(input));assert.equal(u.origin,'https://api.github.com');
   if(u.pathname==='/repos/iamnadith/nileframe-flow')return Response.json({id:1504166396,owner:{id:999,login:'upstream'},default_branch:'main',private:false,fork:false});
   if(u.pathname==='/repositories/43')return Response.json({id:43,owner:{id:8,login:'legacy-user'},full_name:'legacy-user/old-worker',default_branch:'main',private:true,fork:false});
   if(u.pathname==='/repos/legacy-user/old-worker/contents/nileframe-flow-worker.json')return Response.json({content:Buffer.from(JSON.stringify({project:'nileframe-flow',version:1,flowOrigin:env.PUBLIC_ORIGIN,accountId:'legacy'})).toString('base64')});
   if(u.pathname==='/repos/iamnadith/nileframe-flow/forks')return Response.json([{id:44,owner:{id:8,login:'legacy-user'},full_name:'legacy-user/renamed-fork',default_branch:'main',private:false,fork:true,source:{id:1504166396}}]);
   if(u.pathname==='/repositories/44')return Response.json({id:44,owner:{id:8,login:'legacy-user'},full_name:'legacy-user/renamed-fork',default_branch:'main',private:false,fork:true,source:{id:1504166396}});
   if(u.pathname.startsWith('/repos/legacy-user/renamed-fork/contents/'))return Response.json({},{status:404});
   throw Error('Unexpected legacy repository migration request '+u.pathname);
  };
  try{
   const old=await db.prepare("SELECT * FROM accounts WHERE id='legacy'").first<Account>();assert.ok(old);
   assert.equal(await workerRepositoryNeedsSync(env,old),true,'The pool detects legacy private repositories and migrates them before dispatch.');
   let published:Account|undefined;
   await synchronize(env,old,async(_env,account)=>{published=account;return true;});
   assert.ok(published);assert.equal(published.repository,'legacy-user/renamed-fork');assert.equal(published.repository_id,'44');
   assert.equal(published.workflow_sha,'');assert.equal(published.worker_version,'');assert.equal(published.capacity_protocol,0);
   assert.equal(await db.prepare("SELECT count(*)::int n FROM worker_workflows WHERE account_id='legacy' AND repository_id='43'").first('n'),1,
    'The old private repository remains tracked until the pool reconciles its runs.');
  }finally{globalThis.fetch=priorFetch;}
 });

 for(const mode of ['reuse','create','owner','denied','rate-limited','unauthorized'] as const)await t.test('missing repository recovery: '+mode,async()=>{
  const id='missing-'+mode,owner=mode==='owner',githubId=180+['reuse','create','owner','denied','rate-limited','unauthorized'].indexOf(mode),login=owner?'iamnadith-owner':'recover-'+mode;
  const missingId='909'+githubId,replacementId=910000+githubId;
  await db.prepare(`INSERT INTO accounts(id,login,token,github_id,state,repository,repository_id,visibility,workflow_sha,worker_version,updated_at)
    VALUES(?,?,?,?,'ready',?,?,'public',?,'old-version',?)`)
    .bind(id,login,await seal(env,'recovery-access','github:'+id),String(githubId),login+'/deleted',missingId,pin,now()).run();
  await db.prepare('INSERT INTO worker_workflows(account_id,repository_id,branch,sha,verified_at) VALUES(?,?,?,?,?)').bind(id,missingId,'main',pin,now()).run();
  const a=(await db.prepare('SELECT * FROM accounts WHERE id=?').bind(id).first<Account>())!;
  const priorFetch=globalThis.fetch;let scans=0,creates=0;
  const root={id:1504166396,owner:{id:owner?githubId:999,login},full_name:'iamnadith/nileframe-flow',default_branch:'main',private:false,fork:false};
  const fork={id:replacementId,owner:{id:githubId,login},full_name:login+'/renamed-project',default_branch:'main',private:false,fork:true,source:{id:root.id}};
  globalThis.fetch=async(input,init)=>{
   const u=new URL(String(input));assert.equal(u.origin,'https://api.github.com');
   if(u.pathname==='/repos/iamnadith/nileframe-flow')return Response.json(root);
   if(u.pathname==='/repositories/'+missingId)return new Response(null,{status:mode==='denied'?403:mode==='unauthorized'?401:mode==='rate-limited'?429:404});
   if(u.pathname==='/repos/iamnadith/nileframe-flow/forks'){
    if(init?.method==='POST'){creates++;assert.equal(JSON.parse(String(init.body)).name,'nileframe-flow');return Response.json(fork);}
    scans++;return Response.json(mode==='create'?[]:[fork]);
   }
   if(u.pathname==='/repos/'+login+'/nileframe-flow')return new Response(null,{status:404});
   if(u.pathname==='/repositories/'+replacementId)return Response.json(fork);
   if(u.pathname.includes('/contents/'))return new Response(null,{status:404});
   throw Error('Unexpected recovery request '+u.pathname);
  };
  try{
   if(['denied','rate-limited','unauthorized'].includes(mode)){
    await assert.rejects(()=>workerRepositoryNeedsSync(env,a));await assert.rejects(()=>resolveWorker(env,a));
    assert.equal(scans,0);assert.equal(creates,0);
   }else{
    assert.equal(await workerRepositoryNeedsSync(env,a),true);
    if(owner){assert.equal((await resolveWorker(env,a)).id,root.id);assert.equal(scans,0);return;}
    let published:Account|undefined;
    await synchronize(env,a,async(_env,account)=>{published=account;});
    assert.ok(published);assert.equal(published.repository_id,String(replacementId));
    assert.equal(published.workflow_sha,'');assert.equal(published.worker_version,'');
    assert.equal(scans,owner?0:1);assert.equal(creates,mode==='create'?1:0);
   }
   assert.equal(await db.prepare('SELECT count(*)::int n FROM worker_workflows WHERE account_id=? AND repository_id=?').bind(id,missingId).first('n'),1);
  }finally{globalThis.fetch=priorFetch;}
 });

 await t.test('removed account reconnect clears its active repository pin but retains historical provenance',async()=>{
  const id='reconnect-reset',session='reconnect-session',state='reconnect-state';
  await db.prepare(`INSERT INTO accounts(id,login,github_id,token,state,repository,repository_id,workflow_sha,worker_version,capacity_protocol,capacity_checked_at,updated_at)
    VALUES(?,'reconnected-user','88','','removed','reconnected-user/deleted','808',?,'obsolete',1,?,?)`).bind(id,pin,now(),now()).run();
  await db.prepare('INSERT INTO worker_workflows(account_id,repository_id,branch,sha,verified_at) VALUES(?,?,?,?,?)').bind(id,'808','main',pin,now()).run();
  await db.prepare('INSERT INTO github_states VALUES(?,?,?,?)').bind(await digest(state),session,'verifier',now()+600).run();
  const app=new Hono<ContextEnv>();let selected:Account|undefined;
  app.get('/callback',c=>{c.set('session',session);return callback(c,async(_env,account)=>{selected=account;});});
  const priorFetch=globalThis.fetch;
  globalThis.fetch=async input=>{
   const u=new URL(String(input));
   if(u.href==='https://github.com/login/oauth/access_token')return Response.json({access_token:'fixture-reset-token',scope:'repo,workflow'});
   assert.equal(u.href,'https://api.github.com/user');return Response.json({id:88,login:'reconnected-user'},{headers:{'x-oauth-scopes':'repo,workflow'}});
  };
  try{
   const response=await app.request('/callback?code=fixture&state='+state,{}, {...env,GITHUB_CLIENT_ID:'fixture',GITHUB_CLIENT_SECRET:'fixture'});
   assert.equal(response.status,302);assert.match(response.headers.get('location')!,/github=connected/);
   assert.ok(selected);assert.equal(selected.repository_id,null);assert.equal(selected.repository,null);
   assert.equal(selected.workflow_sha,'');assert.equal(selected.worker_version,'');assert.equal(selected.capacity_protocol,0);
   assert.equal(selected.state,'connected');
   assert.equal(await db.prepare('SELECT count(*)::int n FROM worker_workflows WHERE account_id=?').bind(id).first('n'),1);
  }finally{globalThis.fetch=priorFetch;}
 });

 await t.test('a new account creates a full Flow fork with the canonical repository name',async()=>{
  const token=await seal(env,'new-access','github:new');
  await db.prepare("INSERT INTO accounts(id,login,token,github_id,state,visibility,max_workers,workflow_sha,worker_version,updated_at) VALUES('new','fresh-user',?,'9','connected','public',3,'','',?)")
   .bind(token,now()).run();
  const priorFetch=globalThis.fetch;let createdName='';
  globalThis.fetch=async(input,init)=>{
   const u=new URL(String(input)),method=init?.method??'GET';assert.equal(u.origin,'https://api.github.com');
   if(u.pathname==='/repos/iamnadith/nileframe-flow')return Response.json({id:1504166396,owner:{id:999,login:'upstream'},default_branch:'main',private:false,fork:false});
   if(u.pathname==='/repos/iamnadith/nileframe-flow/forks'&&method==='GET')return Response.json([]);
   if(u.pathname==='/repos/fresh-user/nileframe-flow'&&method==='GET')return Response.json({},{status:404});
   if(u.pathname==='/repos/iamnadith/nileframe-flow/forks'&&method==='POST'){
    createdName=String(JSON.parse(String(init?.body)).name);return Response.json({id:45,owner:{id:9,login:'fresh-user'},full_name:'fresh-user/nileframe-flow',default_branch:'main',private:false,fork:true,source:{id:1504166396}});
   }
   if(u.pathname==='/repositories/45')return Response.json({id:45,owner:{id:9,login:'fresh-user'},full_name:'fresh-user/nileframe-flow',default_branch:'main',private:false,fork:true,source:{id:1504166396}});
   if(u.pathname.startsWith('/repos/fresh-user/nileframe-flow/contents/'))return Response.json({},{status:404});
   throw Error('Unexpected new fork request '+method+' '+u.pathname);
  };
  try{
   const fresh=await db.prepare("SELECT * FROM accounts WHERE id='new'").first<Account>();assert.ok(fresh);
   const repo=await resolveWorker(env,fresh);assert.equal(repo.id,45);assert.equal(repo.full_name,'fresh-user/nileframe-flow');
   assert.equal(createdName,'nileframe-flow');
  }finally{globalThis.fetch=priorFetch;}
 });

});
