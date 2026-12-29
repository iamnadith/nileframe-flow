import {createServer} from 'node:http';
import {createHash} from 'node:crypto';
import {serverWorkerRoutes} from '../src/server/server-workers';
import {localAdmin} from '../src/server/local-hosted';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {connect,database} from '../src/server/database';
import {pool} from '../src/server/github-pool';
import {replaceRetiredRunner} from '../src/server/runner-retirement';
import {provision,desiredWorkerVersion,workerWorkflow} from '../src/server/github-provisioning';
import {removeAccount,reconcileRemoved,removedRuns} from '../src/server/github-removal';
import {workerSource} from '../src/server/worker-source';
import {digest,now,seal} from '../src/server/security';
import {app} from '../src/server/index';
import {Hono} from 'hono';
import {browseWorkerRoutes} from '../src/server/browse';
import type {ContextEnv,Env} from '../src/server/types';
import type {Account} from '../src/server/github-oauth';
import {setWorkerWorkflowState} from '../src/server/github-workflow-state';
import {browseRunnerState,browseRuntimeRoutes} from '../src/server/browse-runtime';
import {observeWorkerRun,runnerOwners,slotOccupancy} from '../src/server/github-capacity';
import {githubRoutes} from '../src/server/github';

test('purpose-aware GitHub pool with real PostgreSQL and delayed GitHub listings',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL,'Set TEST_DATABASE_URL to an isolated PostgreSQL database.');
  const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href);
  const schema='pool_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;
  url.searchParams.set('search_path',schema);
  const db=database(url.href,12),migrate=connect(url.href);
  const original=globalThis.fetch;
  t.after(async()=>{
    globalThis.fetch=original;
    await db.close();await migrate.end();
    await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();
  });
  await migrate`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())
    await migrate.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  const env={DB:db,ENCRYPTION_KEY:'c'.repeat(64),PUBLIC_ORIGIN:'https://flow.example.test'} as Env;
  type FixtureRun={id:number;account:number;display_title:string;status:string;html_url:string;hidden:boolean;purpose:string;
    slot:number;event:string;path:string;head_sha:string;run_attempt:number;repository_id?:number;created_at?:string;jobCount?:number};
  const runs:FixtureRun[]=[],workflowEvents:string[]=[],repositoryLifecycle:string[]=[];
  const repositoryNames:Record<number,string>={1:'worker',2:'worker'},disabled=new Set<number>();
  const workflowDisabledState=new Map<number,string>();
  const actionsPermissionsEnabled=new Map<number,boolean>();
  let allowedActions='selected';
  let cancellations=0,delayedCancellation=false,rejectCancellation=false,previousMarkerMismatch=false,extraWorkflows:string[]=[],forkNeedsSync=false;
  const legacyRoots=new Set<number>();let wrongCanonical=false,editedLegacy=false;
  let posts=0,rejectDispatch=false,rejectAccountDispatch=0,uncertainDispatch=false,mismatchedLookup=false,failedLookup=false,runLookups=0,failedAccount=0,failedStatus=401,provisions=0;
  let beforeSource:(()=>Promise<void>)|undefined;
  let returnRunDetails=false;
  globalThis.fetch=async(input,options)=>{
    const url=new URL(String(input));
    assert.equal(url.origin,'https://api.github.com','The test must never reach a live service.');
    if(url.pathname==='/repos/iamnadith/nileframe-flow'){
      if(beforeSource)await beforeSource();
      return Response.json({id:1504166396,owner:{id:999,login:'upstream'},default_branch:'main',private:false,fork:false});
    }
    if(url.pathname==='/repos/iamnadith/nileframe-flow/compare/main...sample-1:main'||url.pathname==='/repos/iamnadith/nileframe-flow/compare/main...sample-2:main')
      return Response.json({status:forkNeedsSync?'behind':'ahead',base_commit:{sha:'upstream-head'},merge_base_commit:{sha:forkNeedsSync?'old-upstream':'upstream-head'}});
    const repo=/^\/repositories\/([123])$/.exec(url.pathname);
    if(repo){const id=Number(repo[1]),owner=id===3?1:id;if(id===failedAccount)return Response.json({},{status:failedStatus});
      return Response.json({id,owner:{id:owner,login:'sample-'+owner},full_name:'sample-'+owner+'/'+(id===3?'previous':repositoryNames[id]),default_branch:'main',private:false,fork:true,source:{id:1504166396}});}
    const path=/^\/repos\/sample-([12])\/(?:worker|renamed|previous)(.*)$/.exec(url.pathname);
    assert.ok(path,'Unexpected GitHub fixture route');
    const account=Number(path[1]);
    const repositoryId=url.pathname.startsWith('/repos/sample-1/previous/')?3:account;
    if(path[2].startsWith('/contents/')){
      const file=path[2].slice('/contents/'.length);
      if(file==='flow-worker.py'&&!legacyRoots.has(repositoryId))return Response.json({},{status:404});
      const content=file==='nileframe-flow-worker.json'
        ?JSON.stringify({project:'nileframe-flow',version:1,flowOrigin:env.PUBLIC_ORIGIN,accountId:repositoryId===3&&previousMarkerMismatch?'unrelated':String(account)},null,2)
        :file==='workers/flow-worker.py'?(wrongCanonical?'different upstream code':workerSource):file==='flow-worker.py'?(editedLegacy&&url.searchParams.get('ref')!=='old-pin'?'authored root script':workerSource):workerWorkflow(env,(await db.prepare('SELECT * FROM accounts WHERE id=?').bind(String(account)).first<Account>())!);
      if(file==='.github/workflows')return Response.json([{path:'.github/workflows/flow-worker.yml',type:'file'},...extraWorkflows.map(path=>({path,type:'file'}))]);
      return Response.json({content:Buffer.from(content).toString('base64')});
    }
    if(path[2]==='/git/ref/heads/main')return Response.json({object:{sha:'head'}});
    if(path[2]==='/git/commits/head')return Response.json({tree:{sha:'tree'}});
    if(path[2]==='/git/trees'){
      provisions++;workflowEvents.push('publish:'+account);repositoryLifecycle.push('publish:'+account);
      const body=options?.body?JSON.parse(String(options.body)) as {tree?:{path:string;sha:string|null}[]}:null;
      if(body?.tree?.some(entry=>entry.path==='flow-worker.py'&&entry.sha===null))legacyRoots.delete(repositoryId);
      assert.ok(!body?.tree?.some(entry=>entry.path==='workers/flow-worker.py'),'Provisioning must never rewrite canonical worker code.');
      if(body?.tree)extraWorkflows=extraWorkflows.filter(path=>!body.tree?.some(entry=>entry.path===path&&entry.sha===null));
      return Response.json({sha:'tree'});
    }
    if(path[2]==='/merge-upstream'){repositoryLifecycle.push('full-repository-sync:'+repositoryId);forkNeedsSync=false;return Response.json({});}
    if(path[2]==='/actions/permissions'){
      if(options?.method==='PUT'){
        const body=JSON.parse(String(options.body));assert.equal(body.allowed_actions,allowedActions);
        actionsPermissionsEnabled.set(repositoryId,body.enabled);workflowEvents.push('actions-enable:'+repositoryId);
      }
      return Response.json({enabled:actionsPermissionsEnabled.get(repositoryId)??true,allowed_actions:allowedActions});
    }
    if(path[2]==='/actions/workflows/flow-worker.yml')return Response.json({state:disabled.has(repositoryId)?workflowDisabledState.get(repositoryId)??'disabled_manually':'active'});
    if(path[2]==='/actions/workflows/flow-worker.yml/enable'){workflowEvents.push('enable:'+repositoryId);disabled.delete(repositoryId);workflowDisabledState.delete(repositoryId);return new Response(null,{status:204});}
    if(path[2]==='/actions/workflows/flow-worker.yml/disable'){workflowEvents.push('disable:'+repositoryId);disabled.add(repositoryId);workflowDisabledState.set(repositoryId,'disabled_manually');return new Response(null,{status:204});}
    if(path[2]==='/actions/workflows/flow-worker.yml/runs'){
      const matching=runs.filter(run=>(run.repository_id??run.account)===repositoryId&&!run.hidden&&(!url.searchParams.has('event')||run.event===url.searchParams.get('event'))
        &&(!url.searchParams.has('status')||run.status===url.searchParams.get('status')));
      const page=Number(url.searchParams.get('page')||1);return Response.json({total_count:matching.length,workflow_runs:matching.slice((page-1)*100,page*100)});
    }
    if(path[2].startsWith('/actions/runs/')){
      if(path[2].endsWith('/jobs')){
        const run=runs.find(run=>run.id===Number(path[2].split('/').at(-2)));
        assert.ok(run);return Response.json({total_count:run.jobCount??0,jobs:run.jobCount?[{id:1}]:[]});
      }
      if(path[2].endsWith('/cancel')){
        cancellations++;const run=runs.find(run=>run.id===Number(path[2].split('/').at(-2))&&(run.repository_id??run.account)===repositoryId);assert.ok(run);
        if(rejectCancellation)return Response.json({},{status:409});
        if(!delayedCancellation)run.status='completed';return new Response(null,{status:202});
      }
      runLookups++;
      if(failedLookup)return Response.json({},{status:503});
      const run=runs.find(run=>run.id===Number(path[2].split('/').at(-1)));
      return Response.json(mismatchedLookup&&run?{...run,id:run.id+10000}:run);
    }
    assert.equal(path[2],'/actions/workflows/flow-worker.yml/dispatches');repositoryLifecycle.push('dispatch:'+account);
    if(disabled.has(repositoryId))return new Response('{}',{status:422});
    if(account===rejectAccountDispatch)return new Response('{}',{status:401});
    if(rejectDispatch)return new Response('{}',{status:403});
    if(uncertainDispatch)throw new TypeError('Fixture connection lost after dispatch');
    const body=JSON.parse(String(options?.body));
    assert.equal(body.return_run_details,true,'Dispatch must request its authoritative run receipt');
    assert.ok(['browse','transfer'].includes(body.inputs.purpose));
    posts++;
    assert.ok(['1','2','3','4','5'].includes(body.inputs.slot));
    runs.push({id:posts,account,display_title:'Flow '+body.inputs.dispatch_id+' slot '+body.inputs.slot,status:'queued',html_url:'https://github.com/fixture',hidden:true,purpose:body.inputs.purpose,
      slot:Number(body.inputs.slot),event:'workflow_dispatch',path:'.github/workflows/flow-worker.yml',head_sha:'head',run_attempt:1});
    return returnRunDetails?Response.json({workflow_run_id:posts}):new Response(null,{status:204});
  };
  for(let i=1;i<=2;i++)await db.prepare(`INSERT INTO accounts(id,login,token,repository,repository_id,github_id,visibility,state,max_workers,workflow_sha,worker_version,updated_at)
    VALUES(?,?,?,?,?,?,'public','ready',?,'head',?,?)`).bind(String(i),'sample-'+i,await seal(env,'fixture-access','github:'+i),'sample-'+i+'/worker',String(i),String(i),i===1?2:5,desiredWorkerVersion(env),now()).run();
  await db.prepare("INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('connection','https://hub.example.test','subject','Sample','unused',?)").bind(now()+3600).run();
  await db.prepare("INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('panel','connection','Sample','https://panel.example.test','installation','admin')").run();
  async function reset(){
    returnRunDetails=false;
    legacyRoots.clear();legacyRoots.add(1);legacyRoots.add(2);legacyRoots.add(3);wrongCanonical=false;editedLegacy=false;
    disabled.clear();workflowDisabledState.clear();actionsPermissionsEnabled.clear();allowedActions='selected';repositoryNames[1]='worker';repositoryNames[2]='worker';cancellations=0;delayedCancellation=false;rejectCancellation=false;previousMarkerMismatch=false;extraWorkflows=[];forkNeedsSync=false;
    runs.splice(0);workflowEvents.splice(0);repositoryLifecycle.splice(0);posts=0;rejectDispatch=false;rejectAccountDispatch=0;uncertainDispatch=false;mismatchedLookup=false;failedLookup=false;runLookups=0;failedAccount=0;failedStatus=401;provisions=0;beforeSource=undefined;
    await db.prepare('DELETE FROM source_pages').run();await db.prepare('DELETE FROM metadata_tasks').run();
    await db.prepare('DELETE FROM dispatches').run();await db.prepare('DELETE FROM jobs').run();await db.prepare('DELETE FROM worker_workflows').run();
    await db.prepare('UPDATE browse_runtime SET last_activity=0,active_until=0,manual_start_pending=0 WHERE id=1').run();
    for(let i=1;i<=2;i++){
      await db.prepare("UPDATE accounts SET repository='sample-'||id||'/worker',enabled=1,state='ready',capacity_protocol=1,capacity_checked_at=NULL,last_error=NULL,runs='[]',sync_key=NULL,sync_until=NULL,workflow_sha='head',worker_version=?,max_workers=CASE WHEN id='1' THEN 2 ELSE 5 END,runner_slots=CASE WHEN id='1' THEN 2 ELSE 5 END,token=? WHERE id=?")
      .bind(desiredWorkerVersion(env),await seal(env,'fixture-access','github:'+i),String(i)).run();
      await db.prepare("INSERT INTO worker_workflows(account_id,repository_id,branch,sha,verified_at,capacity_protocol,runner_slots) VALUES(?,?,'main','head',?,1,?)")
        .bind(String(i),String(i),now(),i===1?2:5).run();
    }
  }
  async function listing(page:number){
    await db.prepare("INSERT INTO source_pages(id,cache_key,provider,category,page_number,created_at,updated_at) VALUES(?,?,'jable','latest',?,?,?)")
      .bind('page-'+page,'key-'+page,page,now(),now()).run();
  }
  async function transfer(index:number){
    const id='job-'+index;
    await db.prepare(`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,panel_id,available_at,created_at,updated_at)
      VALUES(?,?,?,?,?,'highest','Sample transfer','panel',?,?,?)`)
      .bind(id,'asset-'+index,'upload-'+index,'source-'+index,'https://jable.tv/videos/sample-'+index+'/',now(),now(),now()).run();
    await db.prepare('UPDATE jobs SET metadata_mapping_snapshot=?::jsonb WHERE id=?').bind(JSON.stringify({id:crypto.randomUUID(),name:'Authored pool fixture',panelId:'panel',revision:1,system:'jav',providers:['libredmm'],mappings:[{source:'title',target:'title'}],groupCatalogRevision:null}),id).run();
  }
  async function oneSlot(){
    await db.prepare("UPDATE accounts SET max_workers=1 WHERE id='1'").run();
    await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();
    await db.prepare('UPDATE browse_runtime SET last_activity=?,active_until=? WHERE id=1').bind(now(),now()+3600).run();
  }
  const admitBrowser=async()=>{
    await db.prepare("INSERT INTO dispatches(id,account_id,state,run_id,purpose,created_at,updated_at,repository_id,slot,capacity_protocol,admission_sha,runner_slots) VALUES(?,'1','observed','101','browse',?,?,'1',1,1,'head',2)")
      .bind(crypto.randomUUID(),now(),now()).run();
  };
  const browseApp=new Hono<ContextEnv>();
  browseApp.use('*',async(c,next)=>{
    c.set('workerShared',c.req.header('x-shared')==='1');
    c.set('account','1');c.set('workerRun','101');c.set('workerPurpose','browse');c.set('credential','pool-browse-fixture');
    await next();
  });
  browseApp.route('/',browseWorkerRoutes);
  const browseCall=async(path='/browse/claim',data:unknown={},retiring=false)=>{
    const response=await browseApp.request('https://flow.example.test'+path,
      {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)},env);
    assert.equal(response.headers.get('X-Flow-Retired-Run'),retiring?'101':null);
    const body=await response.text();assert.equal(response.status,200,body);return JSON.parse(body);
  };
  await t.test('shared workers prioritize a page at the one-slot limit and keep only one idle owner',async()=>{
    await reset();await oneSlot();await admitBrowser();await transfer(1);await listing(1);
    await db.prepare("UPDATE dispatches SET shared_worker=1,purpose='transfer' WHERE run_id='101'").run();
    const claim=async()=>await (await browseApp.request('https://flow.example.test/browse/claim',{method:'POST',headers:{'x-shared':'1'}},env)).json() as {task:{id:string}|null;idleUntil:number};
    assert.equal((await claim()).task?.id,'page-1');
    assert.ok((await claim()).idleUntil>now());
    await db.prepare("UPDATE browse_runtime SET browser_hash='another' WHERE id=1").run();
    assert.ok((await claim()).idleUntil<=now());
    await db.prepare('UPDATE browse_runtime SET browser_until=0 WHERE id=1').run();
    assert.ok((await claim()).idleUntil>now());
  });
  await t.test('many listing pages and concurrent requests reserve exactly one browser across accounts',async()=>{
    await reset();for(let i=1;i<=8;i++)await listing(i);
    await pool(env,'inspect','1');
    await Promise.all(Array.from({length:12},()=>pool(env,'auto')));
    assert.equal(posts,1);assert.equal(runs[0].purpose,'browse');
    for(let i=0;i<3;i++)await pool(env,'auto');
    assert.equal(posts,1,'GitHub eventual consistency cannot create another browse worker');
    await db.prepare('UPDATE dispatches SET updated_at=?').bind(now()-1200).run();
    await pool(env,'auto');assert.equal(posts,1,'A delayed browse run stays reserved beyond the old ten minute window');
    runs[0].hidden=false;runs[0].status='in_progress';
    await pool(env,'auto');assert.equal(posts,1,'An in-progress browser serves later pages');
    runs[0].hidden=true;await pool(env,'auto');assert.equal(posts,1,'A known run omitted from the list is checked by ID');
    runs[0].hidden=false;runs[0].status='completed';
    await pool(env,'auto');assert.equal(posts,2,'A finished browser may be replaced for queued work');
    assert.ok(runs.every(run=>run.purpose==='browse'));
  });
  await t.test('manual browser start works before a page request and reuses an idle running browser',async()=>{
    await reset();
    assert.equal((await pool(env,'auto')).submitted.length,0);
    const control=new Hono<ContextEnv>();control.route('/',browseRuntimeRoutes);
    const start=await control.request('/browse/runner',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'},env);
    assert.equal(start.status,200);assert.equal(await db.prepare('SELECT manual_start_pending FROM browse_runtime WHERE id=1').first('manual_start_pending'),1);
    assert.equal((await pool(env,'auto')).submitted.length,1);
    assert.equal((await pool(env,'browse')).submitted.length,0);
    runs[0].hidden=false;runs[0].status='in_progress';
    assert.equal((await pool(env,'browse')).submitted.length,0);
    await listing(1);await pool(env,'auto');assert.equal(posts,1);
  });
  await t.test('only an admitted browser acknowledges a manual start request',async()=>{
    await reset();await db.prepare('UPDATE browse_runtime SET manual_start_pending=1,active_until=? WHERE id=1').bind(now()+3600).run();
    await browseCall('/browse/claim',{},true);
    assert.equal(await db.prepare('SELECT manual_start_pending FROM browse_runtime WHERE id=1').first('manual_start_pending'),1);
    await admitBrowser();await browseCall();
    assert.equal(await db.prepare('SELECT manual_start_pending FROM browse_runtime WHERE id=1').first('manual_start_pending'),0);
  });
  await t.test('a browser reservation on a missing old repository cannot strand browsing or pending transfers',async()=>{
    await reset();await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();
    await db.prepare("UPDATE accounts SET max_workers=5,runner_slots=4 WHERE id='1'").run();
    await db.prepare("UPDATE worker_workflows SET runner_slots=4 WHERE account_id='1'").run();
    await db.prepare("INSERT INTO worker_workflows(account_id,repository_id,branch,sha,verified_at,capacity_protocol,runner_slots) VALUES('1','3','main','old-browse-source',?,1,5)").bind(now()).run();
    const old=await legacyReservation('1',{repositoryId:'3',sha:'old-browse-source',budget:5,slot:1});
    await db.prepare("UPDATE dispatches SET purpose='browse',state='observed',run_id='old-browse-run' WHERE id=?").bind(old).run();
    const held=await db.prepare('SELECT state,run_id,repository_id FROM dispatches WHERE id=?').bind(old).first();
    failedAccount=3;failedStatus=404;
    const offline=await browseRunnerState(env);assert.equal(offline.state,'offline');assert.equal(offline.canStart,true);assert.equal(offline.runUrl,undefined);
    await db.prepare('UPDATE browse_runtime SET last_activity=?,active_until=? WHERE id=1').bind(now(),now()+3600).run();
    assert.equal((await browseRunnerState(env)).state,'offline','A warm activity window alone is not a pending dispatch');
    await listing(1);assert.equal((await browseRunnerState(env)).state,'queued');
    await transfer(1);await pool(env,'auto');
    assert.equal(posts,1);assert.equal(runs.filter(r=>r.purpose==='browse').length,1);assert.equal(runs.filter(r=>r.purpose==='transfer').length,0);
    assert.deepEqual(await db.prepare('SELECT state,run_id,repository_id FROM dispatches WHERE id=?').bind(old).first(),held);
    assert.equal((await browseRunnerState(env)).state,'starting');
    await db.prepare("UPDATE dispatches SET created_at=? WHERE repository_id='1' AND purpose='browse'").bind(now()-7200).run();
    assert.equal((await browseRunnerState(env)).state,'stalled');
    const current=runs.find(r=>r.purpose==='browse')!;
    await db.prepare("UPDATE dispatches SET run_id=? WHERE repository_id='1' AND purpose='browse'").bind(String(current.id)).run();
    await db.prepare("INSERT INTO worker_credentials(hash,account_id,expires_at,run_id,purpose,last_seen,last_activity) VALUES('browse-live','1',?,?,'browse',?,?)")
      .bind(now()+600,String(current.id),now(),now()).run();
    const live=await browseRunnerState(env);assert.equal(live.state,'running');assert.match(live.runUrl!,/sample-1\/worker\/actions\/runs\//);
    const verification=crypto.randomUUID();
    await db.prepare("UPDATE worker_credentials SET last_seen=? WHERE hash='browse-live'").bind(now()-120).run();
    await db.prepare("INSERT INTO browser_verifications(id,account_id,run_id,provider,created_at,updated_at,expires_at) VALUES(?,'1',?,'HQPorner',?,?,?)")
      .bind(verification,String(current.id),now(),now(),now()+300).run();
    const waiting=await browseRunnerState(env);assert.equal(waiting.state,'verification');assert.equal(waiting.verificationId,verification);
    assert.equal(waiting.canStart,false);assert.match(waiting.message,/verify HQPorner/);
    await pool(env,'auto');assert.equal(posts,1);
    await db.prepare('UPDATE browser_verifications SET updated_at=? WHERE id=?').bind(now()-60,verification).run();
    assert.notEqual((await browseRunnerState(env)).state,'verification');
    await db.prepare('DELETE FROM browser_verifications WHERE id=?').bind(verification).run();
    await db.prepare("DELETE FROM worker_credentials WHERE hash='browse-live'").run();
  });
  await t.test('GitHub network failures retain capacity and expose a safe operation-specific error',async()=>{
    await reset();await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();
    const priorFetch=globalThis.fetch;
    globalThis.fetch=async(input,init)=>String(input).includes('/actions/workflows/flow-worker.yml/runs')
      ?Promise.reject(new TypeError('private proxy URL must not escape')):priorFetch(input,init);
    try{
      await pool(env,'inspect');assert.equal(posts,0);
      const blocked=await browseRunnerState(env);assert.equal(blocked.state,'blocked');
      assert.match(blocked.message,/GitHub connection interrupted while trying to check Actions runs/);
      assert.equal(blocked.message.includes('private proxy'),false);
    }finally{globalThis.fetch=priorFetch;}
  });
  await t.test('recent browsing activity does not start or replace an unused browser',async()=>{
    await reset();
    await db.prepare('UPDATE browse_runtime SET last_activity=?,active_until=? WHERE id=1').bind(now(),now()+3600).run();
    await pool(env,'auto');assert.equal(posts,0,'Idle keepalive is not cold-start demand');
    await pool(env,'browse');assert.equal(posts,1);
    runs[0].hidden=false;runs[0].status='completed';
    await pool(env,'auto');assert.equal(posts,1,'A completed idle browser is not relaunched');
    await listing(1);await pool(env,'auto');assert.equal(posts,2,'A fresh page request starts one browser');
  });
  await t.test('browser and transfers fill each account limit independently without losing demand',async()=>{
    await reset();await listing(1);for(let i=1;i<=8;i++)await transfer(i);
    await pool(env,'auto');assert.equal(posts,7);
    assert.equal(runs.filter(run=>run.purpose==='browse').length,1);
    assert.equal(runs.filter(run=>run.purpose==='transfer').length,6);
    assert.ok(runs.filter(run=>run.account===1).length<=2);
    assert.ok(runs.filter(run=>run.account===2).length<=5);
    await pool(env,'auto');assert.equal(posts,7,'Pending browser and transfer reservations consume capacity');
    for(const run of runs){run.hidden=false;run.status='in_progress';}
    await pool(env,'auto');assert.equal(posts,7);
    const completed=runs.find(run=>run.purpose==='transfer')!;completed.status='completed';
    await pool(env,'auto');assert.equal(posts,8,'Only the released transfer slot is replenished');
    assert.equal(runs.filter(run=>run.status!=='completed').length,7);
    assert.equal(runs.filter(run=>run.purpose==='browse').length,1);
  });
  await t.test('transfer-only demand uses both accounts beyond five total workers',async()=>{
    await reset();for(let i=1;i<=7;i++)await transfer(i);
    await pool(env,'auto');assert.equal(posts,7);assert.ok(runs.every(run=>run.purpose==='transfer'));
  });
  await t.test('enabled needs_sync and outdated accounts recover before automatic dispatch',async()=>{
    await reset();await transfer(1);await transfer(2);await transfer(3);
    await db.prepare("UPDATE accounts SET state='needs_sync',worker_version='outdated',last_error='Previous GitHub 401' WHERE id='1'").run();
    await db.prepare("UPDATE accounts SET worker_version='outdated' WHERE id='2'").run();
    await pool(env,'auto');assert.equal(posts,3);assert.equal(provisions,2);
    assert.deepEqual(await db.prepare("SELECT state,worker_version,last_error FROM accounts WHERE id='1'").first(),
      {state:'ready',worker_version:desiredWorkerVersion(env),last_error:null});
  });
  await t.test('an abandoned provisioning lease recovers while an active synchronization is respected',async()=>{
    await reset();await transfer(1);await transfer(2);await transfer(3);
    await db.prepare("UPDATE accounts SET state='provisioning',sync_key='abandoned',sync_until=? WHERE id='1'").bind(now()-1).run();
    await db.prepare("UPDATE accounts SET state='provisioning',sync_key='active',sync_until=? WHERE id='2'").bind(now()+120).run();
    await pool(env,'auto');assert.equal(posts,2);assert.equal(provisions,1);
    assert.ok(runs.every(run=>run.account===1));
    assert.deepEqual(await db.prepare("SELECT state,sync_key FROM accounts WHERE id='2'").first(),{state:'provisioning',sync_key:'active'});
  });
  await t.test('an invalid account is isolated while its unconfirmed transfer still consumes demand',async()=>{
    await reset();for(let i=1;i<=3;i++)await transfer(i);
    const id=crypto.randomUUID();
    await db.prepare("INSERT INTO dispatches(id,account_id,state,purpose,created_at,updated_at) VALUES(?,'1','uncertain','transfer',?,?)")
      .bind(id,now(),now()).run();
    failedAccount=1;await pool(env,'auto');assert.equal(posts,2);
    assert.ok(runs.every(run=>run.account===2));
    assert.equal(await db.prepare("SELECT state FROM accounts WHERE id='1'").first('state'),'reconnect');
    await pool(env,'auto');assert.equal(posts,2,'The uncertain predecessor cannot generate duplicate transfer demand');
  });
  await t.test('automatic provisioning distinguishes revoked credentials from a retryable GitHub failure',async()=>{
    await reset();await transfer(1);failedAccount=1;
    await db.prepare("UPDATE accounts SET state='needs_sync',worker_version='old' WHERE id='1'").run();
    await pool(env,'auto');assert.equal(posts,1);assert.equal(runs[0].account,2);
    assert.equal(await db.prepare("SELECT state FROM accounts WHERE id='1'").first('state'),'reconnect');
    await reset();await transfer(1);failedAccount=1;failedStatus=503;
    await db.prepare("UPDATE accounts SET state='needs_sync',worker_version='old' WHERE id='1'").run();
    await pool(env,'auto');assert.equal(posts,1);assert.equal(runs[0].account,2);
    assert.equal(await db.prepare("SELECT state FROM accounts WHERE id='1'").first('state'),'needs_sync');
    failedAccount=0;await pool(env,'auto');
    assert.equal(await db.prepare("SELECT state FROM accounts WHERE id='1'").first('state'),'ready');
    assert.equal(posts,1,'Recovery reuses the healthy worker already draining the queue');
  });
  await t.test('metadata dispatch ignores future, exhausted, review, and live claims but wakes one due task',async()=>{
    for(const variant of ['future','exhausted','review','approved','running','paused','cancelled','due','expired']){
      await reset();await transfer(1);await db.prepare('UPDATE jobs SET status=?').bind(['paused','cancelled'].includes(variant)?variant:'completed').run();
      await db.prepare(`INSERT INTO metadata_tasks(id,job_id,status,attempts,next_retry_at,lease_until,created_at) VALUES('metadata-1','job-1',?,?,?,?,?)`)
        .bind(['review','approved'].includes(variant)?variant:['running','expired'].includes(variant)?'running':'queued',variant==='exhausted'?3:0,variant==='future'?now()+600:0,variant==='running'?now()+600:now()-1,now()).run();
      const token='m'.repeat(43);
      await db.prepare("INSERT INTO worker_credentials(hash,account_id,expires_at) VALUES(?,'1',?) ON CONFLICT(hash) DO UPDATE SET expires_at=excluded.expires_at")
        .bind(await digest(token),now()+3600).run();
      const work=await app.request(env.PUBLIC_ORIGIN+'/api/worker/work-state',{headers:{authorization:'Bearer '+token,'X-Flow-Source-Protocol':'3'}},env);
      assert.equal(work.status,200);assert.equal((await work.json()).hasWork,['due','expired'].includes(variant),'work-state '+variant);
      const claim=await app.request(env.PUBLIC_ORIGIN+'/api/worker/claim',{method:'POST',headers:{authorization:'Bearer '+token,'Content-Type':'application/json','X-Flow-Source-Protocol':'3'},body:JSON.stringify({workerId:'metadata-demand-fixture'})},env);
      assert.equal(claim.status,200);assert.equal((await claim.json()).hasAuxiliary,['due','expired'].includes(variant),'auxiliary '+variant);
      await pool(env,'auto');assert.equal(posts,['due','expired'].includes(variant)?1:0,variant);
      if(posts){await pool(env,'auto');assert.equal(posts,1,'An unobserved existing worker already consumes metadata demand');}
    }
  });
  await t.test('scoped metadata demand dispatches current workers while legacy probes stay idle',async()=>{
    for(const provider of ['jav321','saved-text']){
      await reset();await transfer(1);await db.prepare("UPDATE jobs SET status='completed'").run();
      await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,provider_scope,created_at) VALUES('metadata-1','job-1','scoped_queued',?,?)").bind(provider,now()).run();
      const token='m'.repeat(43);await db.prepare("INSERT INTO worker_credentials(hash,account_id,expires_at) VALUES(?,'1',?) ON CONFLICT(hash) DO UPDATE SET expires_at=excluded.expires_at").bind(await digest(token),now()+3600).run();
      const probe=await app.request(env.PUBLIC_ORIGIN+'/api/worker/work-state',{headers:{authorization:'Bearer '+token}},env);
      assert.equal((await probe.json()).hasWork,false);
      const capable=await app.request(env.PUBLIC_ORIGIN+'/api/worker/work-state',{headers:{authorization:'Bearer '+token,'X-Flow-Metadata-Scopes':provider,'X-Flow-Source-Protocol':'3'}},env);
      assert.equal((await capable.json()).hasWork,true);
      await pool(env,'auto');assert.equal(posts,1);await pool(env,'auto');assert.equal(posts,1,'Existing reservations still consume demand');
    }
  });
  await t.test('disabled invalid account does not prevent a healthy account from draining metadata',async()=>{
    await reset();await transfer(1);await db.prepare("UPDATE jobs SET status='completed'").run();
    await db.prepare("INSERT INTO metadata_tasks(id,job_id,created_at) VALUES('metadata-1','job-1',?)").bind(now()).run();
    await db.prepare("UPDATE accounts SET enabled=0 WHERE id='1'").run();failedAccount=1;
    await pool(env,'auto');assert.equal(posts,1);assert.equal(runs[0].account,2);
  });
  await t.test('transiently unavailable browsers remain reserved while revoked accounts allow a healthy browser replacement',async()=>{
    for(const status of [503,401]){
      await reset();await listing(1);await transfer(1);
      const id=crypto.randomUUID();
      await db.prepare("INSERT INTO dispatches(id,account_id,state,run_id,purpose,created_at,updated_at,repository_id,slot,capacity_protocol,admission_sha,runner_slots) VALUES(?,'1','observed','101','browse',?,?,'1',1,1,'head',2)")
        .bind(id,now()-22000,now()-22000).run();
      failedAccount=1;failedStatus=status;await pool(env,'auto');assert.equal(posts,1);
      assert.equal(runs.filter(run=>run.purpose==='transfer').length,status===401?0:1);assert.ok(runs.every(run=>run.account===2));
      assert.equal(runs.filter(run=>run.purpose==='browse').length,status===401?1:0);
      assert.equal(await db.prepare('SELECT state FROM dispatches WHERE id=?').bind(id).first('state'),'observed');
    }
  });
  await t.test('stale synchronization failure cannot overwrite a reconnected credential generation',async()=>{
    await reset();
    const account=await db.prepare("SELECT * FROM accounts WHERE id='1'").first<Account>();assert.ok(account);
    const replacement=await seal(env,'new-fixture-access','github:1');
    beforeSource=async()=>{
      await db.prepare("UPDATE accounts SET token=?,sync_key=NULL,sync_until=NULL,state='ready',last_error=NULL WHERE id='1'")
        .bind(replacement).run();
      throw new Error('Old synchronization failed after reconnect');
    };
    await assert.rejects(provision(env,account));
    assert.deepEqual(await db.prepare("SELECT state,last_error,token FROM accounts WHERE id='1'").first(),
      {state:'ready',last_error:null,token:replacement});
  });
  await t.test('a one-slot pool prioritizes browsing and can replace a retired shared worker',async()=>{
    await reset();await oneSlot();await listing(1);await transfer(1);await transfer(2);
    await pool(env,'auto');assert.equal(posts,1);assert.equal(runs[0].purpose,'browse');
    await pool(env,'auto');assert.equal(posts,1,'The single pending reservation consumes the only slot');
    const retiring=runs[0];retiring.hidden=false;retiring.status='in_progress';
    await pool(env,'inspect');
    await db.prepare("UPDATE jobs SET status='completed'").run();
    await replaceRetiredRunner(env,'1',String(retiring.id),{waitMs:500,pause:async()=>{retiring.status='completed';}});
    assert.equal(posts,2);assert.equal(runs[1].purpose,'browse');
    assert.equal(runs.filter(run=>run.status!=='completed').length,1);
    const idleUntil=await db.prepare('SELECT active_until FROM browse_runtime WHERE id=1').first<number>('active_until');
    assert.ok(idleUntil!==null&&idleUntil>now());
    assert.equal(await db.prepare("SELECT status FROM source_pages WHERE id='page-1'").first('status'),'queued');
  });
  await t.test('old browser hands off after finishing its page without taking new work or duplicating a runner',async()=>{
    await reset();await oneSlot();await listing(1);await admitBrowser();
    const first=await browseCall();assert.equal(first.task.id,'page-1');
    const original=await db.prepare('SELECT * FROM browse_runtime WHERE id=1').first();
    await listing(2);
    await db.prepare("UPDATE accounts SET worker_version='previous' WHERE id='1'").run();
    const active=await browseCall();assert.equal(active.task,null);assert.ok(active.idleUntil>now());
    await browseCall('/browse/page-1/result',{claimToken:first.task.claimToken,items:[],hasNext:false});
    const oldVersion=await browseCall('/browse/claim',{},true);assert.equal(oldVersion.task,null);assert.ok(oldVersion.idleUntil<=now());
    await db.prepare("UPDATE accounts SET worker_version=? WHERE id='1'").bind(desiredWorkerVersion(env)).run();
    await db.prepare("UPDATE dispatches SET admission_sha='old' WHERE run_id='101'").run();
    const oldCommit=await browseCall('/browse/claim',{},true);assert.equal(oldCommit.task,null);assert.ok(oldCommit.idleUntil<=now());
    const state=await browseRunnerState(env);
    assert.equal(state.state,'starting');assert.match(state.message,/previous browser/);
    assert.deepEqual(await db.prepare('SELECT * FROM browse_runtime WHERE id=1').first(),original);
    assert.equal(await db.prepare("SELECT attempts FROM source_pages WHERE id='page-2'").first('attempts'),0);
    const id=await db.prepare("SELECT id FROM dispatches WHERE run_id='101'").first<string>('id');
    runs.push({id:101,account:1,display_title:'Flow '+id+' slot 1',status:'in_progress',html_url:'https://github.com/fixture',hidden:false,purpose:'browse',
      slot:1,event:'workflow_dispatch',path:'.github/workflows/flow-worker.yml',head_sha:'old',run_attempt:1});
    await pool(env,'auto');assert.equal(posts,0,'old browser still owns its one slot');
    await replaceRetiredRunner(env,'1','101',{waitMs:500,pause:async()=>{runs[0].status='completed';}});
    assert.equal(posts,1);assert.equal(runs[1].purpose,'browse');
    await pool(env,'auto');assert.equal(posts,1,'new run remains exclusively reserved');
    assert.equal((await browseCall('/browse/claim',{},true)).task,null,'retired run cannot claim the pending listing');
  });
  await t.test('idle one-slot browser yields without consuming a pending page or clearing activity',async()=>{
    await reset();await oneSlot();await listing(1);await transfer(1);
    const before=await db.prepare('SELECT * FROM browse_runtime WHERE id=1').first();
    await admitBrowser();
    const start=now(),result=await browseCall('/browse/claim',{},true);
    assert.equal(result.task,null);assert.ok(result.idleUntil>=start&&result.idleUntil<=now());
    assert.deepEqual(await db.prepare('SELECT * FROM browse_runtime WHERE id=1').first(),before);
    assert.deepEqual(await db.prepare("SELECT status,attempts,claim_hash FROM source_pages WHERE id='page-1'").first(),
      {status:'queued',attempts:0,claim_hash:null});
    await db.prepare("UPDATE jobs SET status='completed'").run();
    const resumed=await browseCall();assert.equal(resumed.task.id,'page-1');assert.ok(resumed.idleUntil>now());
  });
  await t.test('one-slot priority lets an active page finish and yields at the next idle claim',async()=>{
    await reset();await oneSlot();await listing(1);
    await admitBrowser();
    const first=await browseCall();assert.equal(first.task.id,'page-1');
    const active=await db.prepare("SELECT * FROM source_pages WHERE id='page-1'").first();
    await listing(2);await transfer(1);
    const occupied=await browseCall();assert.equal(occupied.task,null);assert.ok(occupied.idleUntil>now());
    assert.deepEqual(await db.prepare("SELECT * FROM source_pages WHERE id='page-1'").first(),active);
    await browseCall('/browse/page-1/result',{claimToken:first.task.claimToken,items:[],hasNext:false});
    const idle=await browseCall('/browse/claim',{},true);assert.equal(idle.task,null);assert.ok(idle.idleUntil<=now());
    assert.equal(await db.prepare("SELECT attempts FROM source_pages WHERE id='page-2'").first('attempts'),0);
  });
  await t.test('one-slot policy preserves explicit starts and ignores long transfer backoff',async()=>{
    await reset();await oneSlot();await transfer(1);
    await pool(env,'browse');assert.equal(posts,1);assert.equal(runs[0].purpose,'browse','An explicit browser start remains explicit');
    await reset();await oneSlot();await listing(1);await transfer(1);
    await db.prepare("UPDATE jobs SET available_at=? WHERE id='job-1'").bind(now()+600).run();
    await pool(env,'auto');assert.equal(posts,1);assert.equal(runs[0].purpose,'browse');
    await db.prepare("UPDATE dispatches SET state='observed',run_id='101' WHERE purpose='browse'").run();
    assert.equal((await browseCall()).task.id,'page-1','Source failure backoff cannot starve browsing');
    await reset();await oneSlot();await listing(1);await transfer(1);
    await pool(env,'manual','1');assert.equal(posts,1);assert.equal(runs[0].purpose,'transfer');
  });
  await t.test('two files and their metadata use two runners including workers already in progress',async()=>{
    await reset();for(let i=1;i<=2;i++){
      await transfer(i);
      await db.prepare("INSERT INTO metadata_tasks(id,job_id,created_at) VALUES(?,?,?)").bind('metadata-'+i,'job-'+i,now()).run();
    }
    await pool(env,'auto');assert.equal(posts,2);
    for(const run of runs){run.hidden=false;run.status='in_progress';}
    await pool(env,'auto');assert.equal(posts,2,'Running workers are still counted against the two-file demand');
    await db.prepare("UPDATE jobs SET status='running',lease_until=?,attempts=max_attempts").bind(now()+90).run();
    await pool(env,'auto');assert.equal(posts,2,'An active final-attempt transfer remains demand, not a free slot');
    runs[0].status='completed';await pool(env,'auto');assert.equal(posts,3,'Only one retired runner is replaced');
  });
  await t.test('five completed files needing metadata sync use one reusable auxiliary runner',async()=>{
    await reset();for(let i=1;i<=5;i++){
      await transfer(i);
      await db.prepare("UPDATE jobs SET stage='completed',media_id=?,metadata_version=2,metadata_synced_version=1 WHERE id=?").bind('media-'+i,'job-'+i).run();
    }
    await pool(env,'auto');assert.equal(posts,1,'Metadata-only sync is not five file transfers');
    await pool(env,'auto');assert.equal(posts,1,'Acknowledged dispatch counts before GitHub lists its runner');
    runs[0].hidden=false;runs[0].status='in_progress';
    await db.prepare("UPDATE jobs SET status='running',lease_until=? WHERE id='job-1'").bind(now()+90).run();
    await pool(env,'auto');assert.equal(posts,1,'A running sync worker drains the remaining metadata queue');
    await reset();await transfer(1);await transfer(2);
    for(let i=3;i<=7;i++){
      await transfer(i);
      await db.prepare("UPDATE jobs SET stage='completed',media_id=?,metadata_version=2,metadata_synced_version=1 WHERE id=?").bind('media-'+i,'job-'+i).run();
    }
    await pool(env,'auto');assert.equal(posts,2,'Two file workers also drain metadata synchronization');
  });
  await t.test('metadata-only sync demand excludes future exhausted review and already processed media',async()=>{
    for(const variant of ['future','exhausted','review','processed','unmapped']){
      await reset();await transfer(1);
      await db.prepare("UPDATE jobs SET stage='completed',media_id='media-1',metadata_version=2,metadata_synced_version=1 WHERE id='job-1'").run();
      if(variant==='unmapped')await db.prepare("UPDATE jobs SET metadata_mapping_snapshot=NULL WHERE id='job-1'").run();
      if(variant==='future')await db.prepare("UPDATE jobs SET available_at=? WHERE id='job-1'").bind(now()+600).run();
      if(variant==='exhausted')await db.prepare("UPDATE jobs SET attempts=max_attempts WHERE id='job-1'").run();
      if(variant==='review')await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,require_review,created_at) VALUES('review','job-1','review',1,?)").bind(now()).run();
      if(variant==='processed')await db.prepare("UPDATE jobs SET stage='processing',metadata_synced_version=metadata_version WHERE id='job-1'").run();
      await pool(env,'auto');assert.equal(posts,0,variant+' does not create runner demand');
    }
  });
  await t.test('metadata without transfer demand only wakes one auxiliary runner',async()=>{
    await reset();for(let i=1;i<=4;i++){
      await transfer(i);
      await db.prepare("UPDATE jobs SET status='completed' WHERE id=?").bind('job-'+i).run();
      await db.prepare("INSERT INTO metadata_tasks(id,job_id,created_at) VALUES(?,?,?)").bind('metadata-'+i,'job-'+i,now()).run();
    }
    await pool(env,'auto');assert.equal(posts,1);
    runs[0].hidden=false;runs[0].status='in_progress';
    await pool(env,'auto');assert.equal(posts,1);
  });
  await t.test('removed account runners preserve browse reservations without blocking another account capacity',async()=>{
    await reset();await listing(1);for(let i=1;i<=8;i++)await transfer(i);
    const id=crypto.randomUUID();
    await db.prepare("INSERT INTO dispatches(id,account_id,state,run_id,purpose,created_at,updated_at,repository_id,slot,capacity_protocol,admission_sha,runner_slots) VALUES(?,'1','observed','101','browse',?,?,'1',1,1,'head',2)")
      .bind(id,now()-14400,now()-14400).run();
    runs.push({id:101,account:1,display_title:'Flow '+id+' slot 1',status:'in_progress',html_url:'https://github.com/fixture',hidden:false,purpose:'browse',
      slot:1,event:'workflow_dispatch',path:'.github/workflows/flow-worker.yml',head_sha:'head',run_attempt:1});
    await db.prepare("UPDATE accounts SET state='removed',enabled=0,token='' WHERE id='1'").run();
    await pool(env,'auto');assert.equal(posts,5);
    assert.equal(runs.filter(run=>run.purpose==='browse').length,2,'The revoked predecessor is retained while one authorized browser replaces it');
    assert.equal(runs.filter(run=>run.purpose==='browse'&&run.account===2).length,1);
    assert.equal(runs.filter(run=>run.status!=='completed').length,6);
  });
  await t.test('rejected dispatch frees its reservation while an uncertain response fails closed',async()=>{
    await reset();await listing(1);rejectDispatch=true;
    await assert.rejects(pool(env,'auto'));
    assert.equal(await db.prepare("SELECT count(*) AS n FROM dispatches WHERE state<>'completed'").first('n'),0);
    rejectDispatch=false;await pool(env,'auto');assert.equal(posts,1);
    await reset();await listing(1);uncertainDispatch=true;
    await assert.rejects(pool(env,'auto'));uncertainDispatch=false;
    assert.equal(await db.prepare("SELECT count(*) AS n FROM dispatches WHERE state='uncertain'").first('n'),1,
      'An ambiguous POST cannot fail over to another account');
    await pool(env,'auto');assert.equal(posts,0,'An ambiguous accepted dispatch cannot cause a duplicate browser');
  });
  await t.test('a definitively rejected dispatch can use a healthy account without duplicating its intent',async()=>{
    await reset();await listing(1);await transfer(1);rejectAccountDispatch=1;
    await db.prepare("UPDATE accounts SET updated_at=0 WHERE id='1'").run();
    await pool(env,'auto');assert.equal(posts,1);assert.ok(runs.every(run=>run.account===2));
    assert.equal(await db.prepare("SELECT count(*) AS n FROM dispatches WHERE shared_worker=1 AND state<>'completed'").first('n'),1);
    assert.equal(runs.filter(run=>run.purpose==='browse').length,1);
    assert.equal(await db.prepare("SELECT state FROM accounts WHERE id='1'").first('state'),'reconnect');
    assert.equal(await db.prepare("SELECT count(*) AS n FROM dispatches WHERE account_id='1' AND state<>'completed'").first('n'),0);
    await pool(env,'auto');assert.equal(posts,1);
    await reset();await transfer(1);rejectAccountDispatch=1;
    await assert.rejects(pool(env,'manual','1'),'An explicit account selection cannot silently use another identity');
    assert.equal(posts,0);
  });
  await t.test('retirement cannot replace an active GitHub run or exceed account capacity',async()=>{
    await reset();for(let i=1;i<=7;i++)await transfer(i);
    await pool(env,'auto');assert.equal(posts,7);
    for(const run of runs){run.hidden=false;run.status='in_progress';}
    await pool(env,'inspect');
    const retiring=runs[0];
    await replaceRetiredRunner(env,String(retiring.account),String(retiring.id),{waitMs:0});
    assert.equal(posts,7);
    assert.equal(await db.prepare('SELECT state FROM dispatches WHERE run_id=?').bind(String(retiring.id)).first('state'),'observed');
    assert.equal(runs.filter(run=>run.status!=='completed').length,7);
    let pauses=0;
    await replaceRetiredRunner(env,String(retiring.account),String(retiring.id),{waitMs:500,pause:async()=>{
      pauses++;assert.equal(posts,7,'A live predecessor still consumes its slot');retiring.status='completed';
    }});
    assert.equal(pauses,1);assert.equal(posts,8);
    assert.equal(runs.filter(run=>run.status!=='completed').length,7,'Completion releases only its account slot');
    assert.equal(await db.prepare('SELECT state FROM dispatches WHERE run_id=?').bind(String(retiring.id)).first('state'),'completed');
  });
  await t.test('two-file handoff replaces only its retiring worker and an empty queue stops replacements',async()=>{
    await reset();await transfer(1);await transfer(2);
    await pool(env,'auto');assert.equal(posts,2);
    for(const run of runs){run.hidden=false;run.status='in_progress';}
    await pool(env,'inspect');
    const retiring=runs[0];
    await replaceRetiredRunner(env,String(retiring.account),String(retiring.id),{waitMs:500,pause:async()=>{retiring.status='completed';}});
    assert.equal(posts,3);assert.equal(runs.filter(run=>run.status!=='completed').length,2);
    await db.prepare("UPDATE jobs SET status='completed'").run();
    const next=runs.find(run=>run.status!=='completed')!;next.status='completed';
    await replaceRetiredRunner(env,String(next.account),String(next.id),{waitMs:0});
    assert.equal(posts,3,'A completed transfer queue cannot keep replacing runners');
    assert.ok(runs.every(run=>run.purpose==='transfer'));
  });
  await t.test('browser retirement does not replace an unused session inside its old activity window',async()=>{
    await reset();
    await db.prepare('UPDATE browse_runtime SET last_activity=?,active_until=? WHERE id=1').bind(now(),now()+3600).run();
    await pool(env,'browse');assert.equal(posts,1);
    const retiring=runs[0];retiring.hidden=false;retiring.status='in_progress';
    await pool(env,'inspect');
    await replaceRetiredRunner(env,String(retiring.account),String(retiring.id),{waitMs:500,pause:async()=>{retiring.status='completed';}});
    assert.equal(posts,1,'Idle time alone cannot replace a retired browser');
  });
  await t.test('retirement replaces a processing poll due shortly without waiting for a scheduled probe',async()=>{
    await reset();await transfer(1);await pool(env,'auto');assert.equal(posts,1);
    const retiring=runs[0];retiring.hidden=false;retiring.status='in_progress';
    await pool(env,'inspect');
    await db.prepare("UPDATE jobs SET stage='processing',available_at=? WHERE id='job-1'").bind(now()+60).run();
    retiring.status='completed';
    await replaceRetiredRunner(env,String(retiring.account),String(retiring.id),{waitMs:0});
    assert.equal(posts,2,'A replacement can remain alive until the existing processing poll is due');
    assert.equal(runs.filter(run=>run.status!=='completed').length,1);
    const waiting=runs[1];waiting.hidden=false;waiting.status='completed';
    await db.prepare("UPDATE jobs SET stage='queued',available_at=? WHERE id='job-1'").bind(now()+600).run();
    await replaceRetiredRunner(env,String(waiting.account),String(waiting.id),{waitMs:0});
    assert.equal(posts,2,'A long source failure backoff is not mistaken for a short processing wait');
  });
  await t.test('retirement ignores mismatched run responses, lookup failures and removed accounts',async()=>{
    await reset();await transfer(1);await pool(env,'auto');
    const retiring=runs[0];retiring.hidden=false;retiring.status='in_progress';
    await pool(env,'inspect');
    const before=await db.prepare('SELECT state,updated_at FROM dispatches WHERE run_id=?').bind(String(retiring.id)).first();
    mismatchedLookup=true;
    await replaceRetiredRunner(env,String(retiring.account),String(retiring.id),{waitMs:0});
    assert.deepEqual(await db.prepare('SELECT state,updated_at FROM dispatches WHERE run_id=?').bind(String(retiring.id)).first(),before);
    mismatchedLookup=false;failedLookup=true;
    await replaceRetiredRunner(env,String(retiring.account),String(retiring.id),{waitMs:0});
    assert.deepEqual(await db.prepare('SELECT state,updated_at FROM dispatches WHERE run_id=?').bind(String(retiring.id)).first(),before);
    failedLookup=false;
    await db.prepare("UPDATE accounts SET state='removed',enabled=0,token='' WHERE id=?").bind(String(retiring.account)).run();
    const requests=runLookups;
    await replaceRetiredRunner(env,String(retiring.account),String(retiring.id),{waitMs:0});
    await replaceRetiredRunner(env,String(retiring.account),'invalid-run-id',{waitMs:0});
    assert.equal(runLookups,requests,'Removed accounts and malformed IDs cannot call GitHub');
    assert.equal(posts,1);
    assert.deepEqual(await db.prepare('SELECT state,updated_at FROM dispatches WHERE run_id=?').bind(String(retiring.id)).first(),before);
  });
  await t.test('registered processing-only media and manual review do not create transfer demand',async()=>{
    await reset();await transfer(1);
    await db.prepare("UPDATE jobs SET stage='processing',media_id='exact-media',metadata_version=1,metadata_synced_version=1 WHERE id='job-1'").run();
    await pool(env,'auto');assert.equal(posts,0);
    await db.prepare("UPDATE jobs SET metadata_synced_version=-1,stage='completed' WHERE id='job-1'").run();
    await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,require_review,created_at) VALUES('manual-review','job-1','review',1,?)").bind(now()).run();
    await pool(env,'auto');assert.equal(posts,0);
    await db.prepare("UPDATE metadata_tasks SET status='queued' WHERE id='manual-review'").run();
    await db.prepare("UPDATE jobs SET status='paused' WHERE id='job-1'").run();
    await pool(env,'auto');assert.equal(posts,1,'Explicit paused-transfer metadata fetch needs one auxiliary worker.');
  });
  await t.test('generated workflow gives browser a one-hour idle window within the six-hour runner limit',async()=>{
    const workflow=workerWorkflow(env,{id:'1'} as Account);
    assert.match(workflow,/FLOW_WORKER_PURPOSE:/);
    assert.match(workflow,/FLOW_BROWSE_IDLE_SECONDS: '3600'/);
    assert.match(workflow,/timeout-minutes: 360/);
    assert.match(workflow,/FLOW_MAX_SECONDS: '21000'/);
    assert.match(workflow,/options:\n\s+- transfer\n\s+- browse/);
  });
  await t.test('verified source publication retires only replaced commits and does not extend old trust',async()=>{
    await reset();await db.prepare('DELETE FROM worker_workflows').run();
    await db.prepare("INSERT INTO worker_workflows(account_id,repository_id,branch,sha,verified_at) VALUES('1','1','main','previous',?)").bind(now()-86400).run();
    await db.prepare("INSERT INTO worker_workflows(account_id,repository_id,branch,sha,verified_at,expires_at) VALUES('1','1','main','expired',?,?)").bind(now()-86400,now()-1).run();
    const start=now(),account=(await db.prepare("SELECT * FROM accounts WHERE id='1'").first<Account>())!;
    await provision(env,account);
    const previous=(await db.prepare("SELECT expires_at FROM worker_workflows WHERE sha='previous'").first<number>('expires_at'))!;
    assert.ok(previous>=start+21600&&previous<=now()+21600);
    assert.equal(await db.prepare("SELECT expires_at FROM worker_workflows WHERE sha='head'").first('expires_at'),null);
    assert.equal(await db.prepare("SELECT count(*)::int n FROM worker_workflows WHERE sha='expired'").first('n'),0);
    await provision(env,(await db.prepare("SELECT * FROM accounts WHERE id='1'").first<Account>())!);
    assert.equal(await db.prepare("SELECT expires_at FROM worker_workflows WHERE sha='previous'").first('expires_at'),previous);
  });
  await t.test('a live current-repository runner retains expired provenance without extending authorization',async()=>{
    await reset();const expires=now()-1;
    await db.prepare("INSERT INTO worker_workflows(account_id,repository_id,branch,sha,verified_at,expires_at,capacity_protocol,runner_slots) VALUES('1','1','main','slow-queued',?,?,1,2)").bind(now()-86400,expires).run();
    const id=await legacyReservation('1',{sha:'slow-queued',budget:2,slot:1});
    await provision(env,(await db.prepare("SELECT * FROM accounts WHERE id='1'").first<Account>())!);
    assert.equal(await db.prepare("SELECT expires_at FROM worker_workflows WHERE sha='slow-queued'").first('expires_at'),expires);
    await db.prepare("UPDATE dispatches SET state='completed' WHERE id=?").bind(id).run();
    await provision(env,(await db.prepare("SELECT * FROM accounts WHERE id='1'").first<Account>())!);
    assert.equal(await db.prepare("SELECT count(*)::int n FROM worker_workflows WHERE sha='slow-queued'").first('n'),0);
  });
  await t.test('an unconfirmed old transfer intent cannot strand auxiliary metadata in spare capacity',async()=>{
    await reset();await transfer(1);
    await db.prepare("UPDATE jobs SET status='completed',stage='completed',media_id='bound-media',metadata_version=0,metadata_synced_version=0").run();
    await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,require_review,created_at) VALUES('due-metadata','job-1','queued',1,?)").bind(now()).run();
    await db.prepare("INSERT INTO dispatches(id,account_id,state,purpose,created_at,updated_at,repository_id,slot,capacity_protocol,admission_sha,runner_slots) VALUES(?,'1','uncertain','transfer',?,?,'1',1,1,'head',2)").bind(crypto.randomUUID(),now()-3600,now()-3600).run();
    await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();
    await Promise.all(Array.from({length:8},()=>pool(env,'auto')));
    assert.equal(posts,1,'One acknowledged auxiliary dispatch uses the spare slot');
    await pool(env,'auto');assert.equal(posts,1,'Acknowledged pending work prevents repeated auxiliary dispatch');
    assert.equal(await db.prepare("SELECT count(*)::int n FROM dispatches WHERE state<>'completed'").first('n'),2,'The uncertain predecessor still occupies its slot');
    await db.prepare("UPDATE accounts SET max_workers=1 WHERE id='1'").run();
    runs[0].status='completed';runs[0].hidden=false;await pool(env,'auto');assert.equal(posts,1,'No spare slot means no replacement beyond the limit');
  });
  function addRun(extra:Partial<FixtureRun>={}){
    const run:FixtureRun={id:900+runs.length,account:1,display_title:'Flow '+crypto.randomUUID()+' slot 1',status:'in_progress',
      html_url:'https://github.com/fixture',hidden:false,purpose:'transfer',slot:1,event:'workflow_dispatch',path:'.github/workflows/flow-worker.yml',head_sha:'head',run_attempt:1,...extra};
    runs.push(run);return run;
  }
  await t.test('a mismatched deployment still refreshes active and completed runs without dispatching',async()=>{
    await reset();await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();
    const old=addRun(),active=addRun({status:'queued',slot:2,display_title:'Flow '+crypto.randomUUID()+' slot 2'});
    await pool(env,'inspect');old.status='completed';active.status='in_progress';
    wrongCanonical=true;await db.prepare("UPDATE accounts SET worker_version='older' WHERE id='1'").run();
    await pool(env,'auto');
    const row=await db.prepare("SELECT runs,last_error FROM accounts WHERE id='1'").first<Account>();
    assert.match(row!.last_error!,/synced Flow source differs/);
    assert.deepEqual(JSON.parse(row!.runs).map((r:FixtureRun)=>[String(r.id),r.status]),[[String(active.id),'in_progress']]);
    assert.equal(posts,0);assert.equal(cancellations,0);
  });
  await t.test('manual stop verifies run ownership and retains capacity until completion',async()=>{
    await reset();const run=addRun();await pool(env,'inspect');
    const stop=(account:string)=>githubRoutes.request('/accounts/'+account+'/runs/'+run.id+'/stop',{method:'POST'},env);
    assert.equal((await stop('2')).status,409);
    mismatchedLookup=true;assert.equal((await stop('1')).status,409);mismatchedLookup=false;
    assert.equal(cancellations,0);delayedCancellation=true;
    assert.deepEqual(await (await stop('1')).json(),{state:'stopping'});
    assert.equal((await runnerOwners(env,'1')).length,1);
    run.status='completed';
    assert.deepEqual(await (await stop('1')).json(),{state:'stopped'});
    assert.equal(cancellations,1);assert.equal((await runnerOwners(env,'1')).length,0);
    assert.deepEqual(JSON.parse(String(await db.prepare("SELECT runs FROM accounts WHERE id='1'").first('runs'))),[]);
  });
  function admitQueued(account:number){
    const occupied=new Set<number>();
    for(const run of runs.filter(run=>run.account===account&&run.status!=='completed')){
      run.status=occupied.has(run.slot)?'pending':'in_progress';occupied.add(run.slot);
    }
    return runs.filter(run=>run.account===account&&run.status==='in_progress').length;
  }
  await t.test('a superseded queued run with no jobs is cancelled and released only on a terminal receipt',async()=>{
    await reset();await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();
    await db.prepare("INSERT INTO worker_workflows(account_id,repository_id,branch,sha,verified_at,capacity_protocol,runner_slots) VALUES('1','1','main','obsolete',?,1,5)").bind(now()-7200).run();
    const old=addRun({status:'queued',display_title:'Nileframe Flow worker',head_sha:'obsolete',created_at:new Date((now()-7200)*1000).toISOString()});
    delayedCancellation=true;await pool(env,'inspect','1');
    assert.equal(cancellations,1);assert.equal((await runnerOwners(env,'1')).length,1,'Accepted cancellation alone must retain the hold');
    delayedCancellation=false;await pool(env,'inspect','1');
    assert.equal(old.status,'completed');assert.equal((await runnerOwners(env,'1')).length,0);
    assert.equal(await db.prepare('SELECT retirement_reason FROM dispatches WHERE run_id=?').bind(String(old.id)).first('retirement_reason'),'superseded_queued_run');
  });
  await t.test('current, recently queued, unverified and job-assigned runs are never auto-cancelled',async()=>{
    for(const variant of ['current','recent','unverified','job-assigned','authenticated'] as const){
      await reset();await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();
      if(variant!=='unverified')await db.prepare("INSERT INTO worker_workflows(account_id,repository_id,branch,sha,verified_at,capacity_protocol,runner_slots) VALUES('1','1','main','obsolete',?,1,5)").bind(now()-7200).run();
      const run=addRun({status:'queued',head_sha:variant==='current'?'head':'obsolete',jobCount:variant==='job-assigned'?1:0,
        created_at:new Date((now()-(variant==='recent'?60:7200))*1000).toISOString()});
      if(variant==='authenticated')await db.prepare("INSERT INTO worker_credentials(hash,account_id,run_id,expires_at) VALUES('queued-admission-test','1',?,?)")
        .bind(String(run.id),now()+3600).run();
      await pool(env,'inspect','1');assert.equal(cancellations,0,variant);assert.equal((await runnerOwners(env,'1')).length,1,variant);
      await db.prepare("DELETE FROM worker_credentials WHERE hash='queued-admission-test'").run();
    }
  });
  await t.test('a rejected queued-run cancellation retains its hold without blocking verified spare capacity',async()=>{
    await reset();await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();
    await db.prepare("INSERT INTO worker_workflows(account_id,repository_id,branch,sha,verified_at,capacity_protocol,runner_slots) VALUES('1','1','main','obsolete',?,1,5)").bind(now()-7200).run();
    addRun({status:'queued',display_title:'Nileframe Flow worker',head_sha:'obsolete',created_at:new Date((now()-7200)*1000).toISOString()});
    rejectCancellation=true;await transfer(1);await pool(env,'auto');
    assert.equal(posts,1);assert.equal((await runnerOwners(env,'1')).length,2);
    assert.equal(await db.prepare("SELECT last_error FROM accounts WHERE id='1'").first('last_error'),null);
    assert.match(String(await db.prepare("SELECT runs FROM accounts WHERE id='1'").first('runs')),/"cancellationFailed":true/);
    await listing(1);
    const status=await browseRunnerState(env);
    assert.notEqual(status.state,'blocked');
    assert.doesNotMatch(status.message,/cancelled/);
    await pool(env,'auto');
    assert.equal(cancellations,1,'Polling must not repeatedly cancel the same queued run');
    assert.equal(posts,1,'The shared transfer worker can serve browsing');
    runs.find(r=>r.head_sha==='obsolete')!.status='completed';
    await pool(env,'inspect');
    assert.equal((await runnerOwners(env,'1')).length,1,'Completion releases the old hold even during cancellation backoff');
  });
  await t.test('a replaced unconfirmed dispatch reserves capacity without hiding a queued file behind a warm browser',async()=>{
    await reset();await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();
    await db.prepare("UPDATE accounts SET max_workers=5,runner_slots=3 WHERE id='1'").run();
    await db.prepare("UPDATE worker_workflows SET runner_slots=3 WHERE account_id='1' AND sha='head'").run();
    await db.prepare("INSERT INTO worker_workflows(account_id,repository_id,branch,sha,verified_at,capacity_protocol,runner_slots) VALUES('1','1','main','obsolete',?,1,5)").bind(now()-7200).run();
    const lost=await legacyReservation('1',{sha:'obsolete',budget:5,slot:1});
    addRun({status:'queued',display_title:'Nileframe Flow worker',head_sha:'obsolete'});
    const browserId=crypto.randomUUID(),browser=addRun({purpose:'browse',slot:2,display_title:'Flow '+browserId+' slot 2'});
    await db.prepare(`INSERT INTO dispatches(id,account_id,state,run_id,purpose,created_at,updated_at,repository_id,slot,capacity_protocol,admission_sha,runner_slots)
      VALUES(?,'1','observed',?,'browse',?,?,'1',2,1,'head',3)`).bind(browserId,String(browser.id),now(),now()).run();
    await transfer(1);await pool(env,'auto');
    assert.equal(posts,1,'A real queued file needs a transfer worker despite the missing old receipt');
    assert.equal(runs.at(-1)?.slot,3);assert.equal(runs.at(-1)?.purpose,'transfer');
    assert.notEqual(await db.prepare('SELECT state FROM dispatches WHERE id=?').bind(lost).first('state'),'completed');
    await pool(env,'auto');assert.equal(posts,1,'The new current reservation prevents duplicate starts');
    assert.ok(slotOccupancy(await runnerOwners(env,'1'),'1',5,3).used<=5);
  });
  await t.test('capacity diagnostics retain all active holds and show at most five recent releases',async()=>{
    await reset();
    for(let index=0;index<7;index++){
      await db.prepare(`INSERT INTO dispatches(id,account_id,state,created_at,updated_at,retired_at,retirement_reason)
        VALUES(?,'1','completed',?,?,?,'superseded_queued_run')`).bind('finished-'+index,now()-100-index,now()-index,now()-index).run();
      await legacyReservation();
    }
    const response=await githubRoutes.request('/accounts',{},env),body=await response.json();
    assert.equal(response.status,200);const account=body.accounts.find((a:{id:string})=>a.id==='1');
    assert.equal(account.reservationCount,7);assert.equal(account.reservations.length,7);
    assert.equal(account.retiredReservationCount,5);assert.equal(account.retiredReservations.length,5);
    assert.deepEqual(account.retiredReservations.map((r:{id:string})=>r.id),Array.from({length:5},(_,i)=>'finished-'+i));
  });
  await t.test('a scheduled probe and five reservations share five actual runner groups including browsing',async()=>{
    await reset();await db.prepare("UPDATE accounts SET max_workers=5 WHERE id='1'").run();await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();
    addRun({event:'schedule',purpose:'probe',display_title:'Flow 900 slot 1'});
    await listing(1);for(let index=1;index<=8;index++)await transfer(index);
    const result=await pool(env,'auto');assert.equal(posts,5);assert.equal(result.total,5,'A scheduled probe and its queued slot-1 successor count one slot');
    assert.equal(admitQueued(1),5);assert.equal(runs.filter(run=>run.status==='pending').length,1);
    assert.equal(runs.filter(run=>run.purpose==='browse').length,1);assert.equal(runs.filter(run=>run.purpose==='transfer').length,4);
    for(const run of runs)run.hidden=false;await pool(env,'auto');assert.equal(posts,5);assert.equal(admitQueued(1),5);
  });
  await t.test('an ambiguous dispatch reserves its slot beyond six hours and cannot be replayed',async()=>{
    await reset();await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();uncertainDispatch=true;
    await assert.rejects(pool(env,'manual','1'));uncertainDispatch=false;
    await db.prepare("UPDATE dispatches SET created_at=?,updated_at=? WHERE account_id='1'").bind(now()-172800,now()-172800).run();
    await pool(env,'manual','1');assert.equal(posts,1);assert.equal(runs[0].slot,2);
    await pool(env,'manual','1');assert.equal(posts,1);
    assert.equal(await db.prepare("SELECT count(*)::int n FROM dispatches WHERE state<>'completed' AND account_id='1'").first('n'),2);
  });
  async function legacyReservation(account='1',extra:{sha?:string;budget?:number;slot?:number;repositoryId?:string|null}={}){
    const id=crypto.randomUUID(),created=now()-172800;
    const repositoryId=extra.repositoryId===undefined?account:extra.repositoryId;
    await db.prepare(`INSERT INTO dispatches(id,account_id,state,purpose,created_at,updated_at,repository_id,slot,capacity_protocol,admission_sha,runner_slots)
      VALUES(?,?,'uncertain','transfer',?,?,?,?,?,?,?)`)
      .bind(id,account,created,created,repositoryId,extra.slot??null,extra.sha?1:0,extra.sha??null,extra.budget??null).run();
    return id;
  }
  await t.test('an unresolved reservation is released only after two complete inventories separated by the grace period',async()=>{
    await reset();await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();
    const id=await legacyReservation();await transfer(1);
    await pool(env,'inspect','1');
    const first=await db.prepare('SELECT state,absence_count,absence_first_at,absence_last_at,retired_at FROM dispatches WHERE id=?').bind(id).first<{
      state:string;absence_count:number;absence_first_at:number|null;absence_last_at:number|null;retired_at:number|null;
    }>();
    assert.equal(first?.state,'uncertain');assert.equal(first?.absence_count,1);
    assert.ok(first?.absence_first_at&&first.absence_last_at);assert.equal(first?.retired_at,null);
    await db.prepare('UPDATE dispatches SET absence_first_at=?,absence_last_at=? WHERE id=?').bind(now()-30*60,now()-30*60,id).run();
    await pool(env,'inspect','1');
    const retired=await db.prepare('SELECT state,absence_count,absence_first_at,absence_last_at,retired_at,retirement_reason,absence_first_evidence,absence_last_evidence FROM dispatches WHERE id=?').bind(id).first<{
      state:string;absence_count:number;absence_first_at:number;absence_last_at:number;retired_at:number;retirement_reason:string;
      absence_first_evidence:{complete:boolean;workflowPath:string;repositories:{repositoryId:string;statusCounts:Record<string,number>}[]};
      absence_last_evidence:{complete:boolean;checkedAt:number};
    }>();
    assert.equal(retired?.state,'completed');assert.equal(retired?.absence_count,2);
    assert.equal(retired?.retirement_reason,'confirmed_absent_after_two_complete_inventories');
    assert.ok(retired?.retired_at&&retired.absence_first_at<retired.absence_last_at);
    assert.equal(retired?.absence_first_evidence.complete,true);
    assert.equal(retired?.absence_first_evidence.workflowPath,'.github/workflows/flow-worker.yml');
    assert.deepEqual(retired?.absence_first_evidence.repositories.map(row=>row.repositoryId),['1']);
    assert.equal(retired?.absence_last_evidence.complete,true);
    assert.deepEqual(await db.prepare("SELECT status,stage FROM jobs WHERE id='job-1'").first(),{status:'queued',stage:'queued'});
  });
  await t.test('a late completed run receipt clears absence evidence and wins over retirement',async()=>{
    await reset();await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();
    const id=await legacyReservation();await pool(env,'inspect','1');
    await db.prepare('UPDATE dispatches SET absence_first_at=?,absence_last_at=? WHERE id=?').bind(now()-30*60,now()-30*60,id).run();
    const late=addRun({display_title:'Flow '+id+' slot 1',status:'completed'});
    await pool(env,'inspect','1');
    const row=await db.prepare('SELECT state,run_id,absence_count,absence_first_at,absence_last_at,retired_at,retirement_reason FROM dispatches WHERE id=?').bind(id).first();
    assert.deepEqual(row,{state:'completed',run_id:String(late.id),absence_count:0,absence_first_at:null,absence_last_at:null,retired_at:null,retirement_reason:null});
  });
  await t.test('GitHub workflow run paths with a branch suffix still match the exact worker workflow',async()=>{
    await reset();await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();
    const id=await legacyReservation();
    const run=addRun({display_title:'Flow '+id+' slot 1',path:'.github/workflows/flow-worker.yml@main'});
    await pool(env,'inspect','1');
    const row=await db.prepare('SELECT state,run_id,absence_count FROM dispatches WHERE id=?').bind(id).first();
    assert.deepEqual(row,{state:'observed',run_id:String(run.id),absence_count:0});
  });
  await t.test('an incomplete capped GitHub run inventory cannot retire an unresolved reservation',async()=>{
    await reset();await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();
    const id=await legacyReservation();for(let index=0;index<1001;index++)addRun({status:'completed'});
    await assert.rejects(pool(env,'inspect','1'),/Too many worker runs to verify capacity safely/);
    const row=await db.prepare('SELECT state,absence_count,retired_at FROM dispatches WHERE id=?').bind(id).first();
    assert.deepEqual(row,{state:'uncertain',absence_count:0,retired_at:null});
  });
  await t.test('a null-repository legacy reservation requires complete evidence from current and prior repositories',async()=>{
    await reset();await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();
    await db.prepare("INSERT INTO worker_workflows(account_id,repository_id,branch,sha,verified_at) VALUES('1','3','main','previous-source',?)").bind(now()).run();
    const id=await legacyReservation('1',{repositoryId:null});
    await pool(env,'inspect','1');
    const row=await db.prepare('SELECT absence_count,absence_first_evidence FROM dispatches WHERE id=?').bind(id).first<{
      absence_count:number;absence_first_evidence:{repositories:{repositoryId:string}[]};
    }>();
    assert.equal(row?.absence_count,1);
    assert.deepEqual(row?.absence_first_evidence.repositories.map(repository=>repository.repositoryId),['1','3']);
  });
  async function recoverBudget(){
    // A second inventory is allowed; elapsed time never releases a reservation.
    for(let pass=0;pass<3;pass++){
      await db.prepare('UPDATE accounts SET capacity_checked_at=?').bind(now()-31).run();
      await pool(env,'auto');
    }
  }
  await t.test('an unresolved legacy POST reserves capacity without stranding one new file or importing unrelated history',async()=>{
    await reset();await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();
    const id=await legacyReservation();
    for(let i=0;i<101;i++)addRun({status:'completed'});
    await recoverBudget();
    assert.equal(posts,0);
    assert.equal(await db.prepare('SELECT count(*)::int n FROM dispatches').first('n'),1);
    await transfer(1);
    await Promise.all(Array.from({length:6},()=>pool(env,'auto')));
    await pool(env,'auto');
    assert.equal(posts,1);
    assert.equal(await db.prepare('SELECT state FROM dispatches WHERE id=?').bind(id).first('state'),'uncertain');
    assert.equal(await db.prepare("SELECT count(*)::int n FROM dispatches WHERE state<>'completed'").first('n'),2);
    addRun({status:'completed',display_title:'Flow '+id});
    await pool(env,'auto');
    assert.equal(await db.prepare('SELECT state FROM dispatches WHERE id=?').bind(id).first('state'),'completed');
    assert.equal(posts,1);
  });
  await t.test('recent uncertain file dispatches still suppress duplicate demand',async()=>{
    await reset();await transfer(1);
    const id=await legacyReservation('1',{sha:'head',budget:2,slot:1});
    await db.prepare('UPDATE dispatches SET created_at=? WHERE id=?').bind(now()-15,id).run();
    await pool(env,'auto');assert.equal(posts,0);
  });
  await t.test('a migrated paused account republishes four verified slots while retaining its unknown legacy row',async()=>{
    await reset();await db.prepare("UPDATE accounts SET max_workers=5 WHERE id='1'").run();await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();
    await db.prepare("UPDATE accounts SET capacity_protocol=0,runner_slots=5 WHERE id='1'").run();disabled.add(1);
    const id=await legacyReservation(),original=await db.prepare('SELECT state,admission_sha,created_at FROM dispatches WHERE id=?').bind(id).first();for(let index=1;index<=10;index++)await transfer(index);
    await recoverBudget();await Promise.all(Array.from({length:8},()=>pool(env,'auto')));
    assert.equal(posts,4);assert.deepEqual(runs.map(run=>run.slot).sort(),[1,2,3,4]);
    assert.ok(workflowEvents.indexOf('disable:1')<workflowEvents.indexOf('publish:1'));
    assert.ok(workflowEvents.indexOf('publish:1')<workflowEvents.indexOf('enable:1'));
    assert.ok(!disabled.has(1));assert.equal(await db.prepare("SELECT capacity_protocol FROM accounts WHERE id='1'").first('capacity_protocol'),1);
    assert.equal(await db.prepare("SELECT runner_slots FROM accounts WHERE id='1'").first('runner_slots'),4);
    assert.deepEqual(await db.prepare('SELECT state,admission_sha,created_at FROM dispatches WHERE id=?').bind(id).first(),
      original);
    const authored=await db.prepare("SELECT admission_sha,runner_slots,slot FROM dispatches WHERE id<>? AND account_id='1'").bind(id).all<{admission_sha:string;runner_slots:number;slot:number}>();
    assert.equal(authored.results.length,4);assert.ok(authored.results.every(row=>row.admission_sha==='head'&&row.runner_slots===4&&row.slot<=4));
    await db.prepare('UPDATE dispatches SET created_at=?,updated_at=? WHERE id=?').bind(now()-8640000,now()-8640000,id).run();
    await recoverBudget();assert.equal(posts,4);assert.equal(await db.prepare('SELECT state FROM dispatches WHERE id=?').bind(id).first('state'),'uncertain');
  });
  await t.test('five unknown legacy dispatches persist with zero budget and no new allocation',async()=>{
    await reset();await db.prepare("UPDATE accounts SET max_workers=5 WHERE id='1'").run();await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();
    for(let index=0;index<5;index++)await legacyReservation();await transfer(1);await recoverBudget();
    assert.equal(posts,0);assert.ok(disabled.has(1));
    assert.equal(await db.prepare("SELECT runner_slots FROM accounts WHERE id='1'").first('runner_slots'),0);
    assert.equal(await db.prepare("SELECT count(*)::int n FROM dispatches WHERE admission_sha IS NULL AND state='uncertain'").first('n'),5);
    await db.prepare('UPDATE dispatches SET created_at=1,updated_at=1').run();await recoverBudget();
    assert.equal(posts,0);assert.equal(await db.prepare('SELECT count(*)::int n FROM dispatches').first('n'),5);
  });
  await t.test('a live owner from a larger authored budget is charged outside the reduced admitted groups',async()=>{
    await reset();await db.prepare("UPDATE accounts SET max_workers=5 WHERE id='1'").run();await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();
    const unknown=await legacyReservation();const larger=await legacyReservation('1',{sha:'old-five',budget:5,slot:5});
    for(let index=1;index<=10;index++)await transfer(index);await recoverBudget();
    assert.equal(posts,3);assert.deepEqual(runs.map(run=>run.slot).sort(),[1,2,3]);
    assert.equal(await db.prepare("SELECT runner_slots FROM accounts WHERE id='1'").first('runner_slots'),3);
    assert.equal(await db.prepare("SELECT count(*)::int n FROM dispatches WHERE id IN (?,?) AND state='uncertain'").bind(unknown,larger).first('n'),2);
  });
  await t.test('concurrent accounts keep separate reduced budgets while a verified probe shares slot one',async()=>{
    await reset();await db.prepare('UPDATE accounts SET max_workers=5').run();
    await legacyReservation('1');await legacyReservation('2');await legacyReservation('2');
    // Probe is created only after the four-slot workflow is verified.
    for(let index=1;index<=20;index++)await transfer(index);await recoverBudget();
    assert.equal(posts,7);assert.deepEqual(runs.filter(run=>run.account===1).map(run=>run.slot).sort(),[1,2,3,4]);
    assert.deepEqual(runs.filter(run=>run.account===2).map(run=>run.slot).sort(),[1,2,3]);
    addRun({event:'schedule',purpose:'probe',display_title:'Flow 990 slot 1',slot:1});
    for(const run of runs)run.hidden=false;
    await Promise.all(Array.from({length:10},()=>pool(env,'auto')));
    assert.equal(posts,7);assert.equal(admitQueued(1),4);assert.equal(admitQueued(2),3);
    assert.equal(await db.prepare("SELECT count(*)::int n FROM dispatches WHERE admission_sha IS NULL AND state='uncertain'").first('n'),3);
  });
  await t.test('an unverified external probe keeps admission fenced instead of borrowing a quarantine allowance',async()=>{
    await reset();await db.prepare("UPDATE accounts SET max_workers=5 WHERE id='1'").run();await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();
    addRun({event:'schedule',purpose:'probe',display_title:'Flow 991 slot 1',head_sha:'unverified-source'});
    await transfer(1);await recoverBudget();
    assert.equal(posts,0);assert.ok(disabled.has(1));assert.equal(cancellations,0);
    assert.equal(await db.prepare("SELECT count(*)::int n FROM dispatches WHERE kind='probe' AND state<>'completed'").first('n'),1);
  });
  await t.test('dispatch receipts bind a generic queued run without waiting for its computed title',async()=>{
    await reset();returnRunDetails=true;await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();
    await listing(1);await pool(env,'auto');assert.equal(posts,1);
    assert.equal(await db.prepare("SELECT run_id FROM dispatches WHERE kind='dispatch'").first('run_id'),'1');
    runs[0].display_title='Nileframe Flow worker';runs[0].hidden=false;
    await pool(env,'auto');assert.equal(posts,1);
    assert.equal((await runnerOwners(env,'1')).length,1,'The exact receipt prevents a duplicate external owner');
    runs[0].status='completed';await pool(env,'inspect');
    assert.equal((await runnerOwners(env,'1')).length,0);
  });
  await t.test('a verified queued run without its computed title consumes bounded capacity without fencing the account',async()=>{
    await reset();await db.prepare("UPDATE accounts SET max_workers=5 WHERE id='1'").run();await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();
    addRun({display_title:'Nileframe Flow worker',slot:0,status:'queued'});
    for(let i=1;i<=8;i++)await transfer(i);
    await recoverBudget();
    assert.equal(posts,4);assert.equal(cancellations,0);
    const owners=await runnerOwners(env,'1');
    const external=owners.find(owner=>owner.kind==='external')!;
    assert.equal(external.admission_sha,'head');assert.equal(external.slot,null);
    assert.ok(slotOccupancy(owners,'1',5,4).used<=5);
  });
  await t.test('a late computed title joins the durable dispatch and retires its duplicate observation',async()=>{
    await reset();
    const id=await legacyReservation('1',{sha:'head',budget:2,slot:1});
    const account=(await db.prepare("SELECT * FROM accounts WHERE id='1'").first<Account>())!;
    const run=addRun({display_title:'Nileframe Flow worker',slot:0,status:'queued'});
    await observeWorkerRun(env,account,'1',run);
    assert.equal((await runnerOwners(env,'1')).length,2,'An unknown title cannot be guessed from timing');
    run.display_title='Flow '+id+' slot 1';
    await observeWorkerRun(env,account,'1',run);
    const owners=await runnerOwners(env,'1');assert.equal(owners.length,1);assert.equal(owners[0].id,id);assert.equal(owners[0].run_id,String(run.id));
  });
  await t.test('later verified source evidence repairs an existing external observation',async()=>{
    await reset();const account=(await db.prepare("SELECT * FROM accounts WHERE id='1'").first<Account>())!;
    const run=addRun({head_sha:'later-pin'});await observeWorkerRun(env,account,'1',run);
    assert.equal((await runnerOwners(env,'1'))[0].admission_sha,null);
    await db.prepare("INSERT INTO worker_workflows(account_id,repository_id,branch,sha,verified_at,capacity_protocol,runner_slots) VALUES('1','1','main','later-pin',?,1,2)").bind(now()).run();
    await observeWorkerRun(env,account,'1',run);
    const owner=(await runnerOwners(env,'1'))[0];assert.equal(owner.admission_sha,'later-pin');assert.equal(owner.capacity_protocol,1);
  });
  await t.test('matching a dispatch title and slot cannot attach a different source commit',async()=>{
    await reset();const id=await legacyReservation('1',{sha:'head',budget:2,slot:1});
    const account=(await db.prepare("SELECT * FROM accounts WHERE id='1'").first<Account>())!;
    await observeWorkerRun(env,account,'1',addRun({head_sha:'unverified-source',display_title:'Flow '+id+' slot 1'}));
    assert.equal(await db.prepare('SELECT run_id FROM dispatches WHERE id=?').bind(id).first('run_id'),null);
    assert.equal((await runnerOwners(env,'1')).length,2);
  });
  async function scopedMetadataFixture(){
    await reset();await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();
    await db.prepare("UPDATE accounts SET max_workers=5,runner_slots=4 WHERE id='1'").run();
    await db.prepare("UPDATE worker_workflows SET runner_slots=4 WHERE account_id='1'").run();
    await transfer(1);await db.prepare(`UPDATE jobs SET status='completed',stage='completed',media_id='bound-media',
      metadata='{"automatic":true}',metadata_status='synced',metadata_version=1,metadata_synced_version=1 WHERE id='job-1'`).run();
    await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,provider_scope,created_at) VALUES('scoped-demand','job-1','scoped_queued','avdanyu',?)").bind(now()).run();
    await transfer(2);await db.prepare("UPDATE jobs SET status='running',lease_until=? WHERE id='job-2'").bind(now()+600).run();
    await db.prepare("INSERT INTO worker_workflows(account_id,repository_id,branch,sha,verified_at,capacity_protocol,runner_slots) VALUES('1','1','main','old-worker',?,1,4)").bind(now()).run();
    async function oldRun(slot:number){
      const id=crypto.randomUUID(),runId=51805889000+slot;
      await db.prepare(`INSERT INTO dispatches(id,account_id,state,run_id,purpose,created_at,updated_at,repository_id,slot,capacity_protocol,admission_sha,runner_slots)
        VALUES(?,'1','observed',?,'transfer',?,?,'1',?,1,'old-worker',4)`).bind(id,String(runId),now(),now(),slot).run();
      addRun({id:runId,display_title:'Flow '+id+' slot '+slot,slot,head_sha:'old-worker'});
      return id;
    }
    await oldRun(4);return {oldRun};
  }
  await t.test('scoped metadata wakes one verified current worker beside an old active upload and uncertain reservation',async()=>{
    await scopedMetadataFixture();const uncertain=await legacyReservation();
    const held=await db.prepare('SELECT state,created_at,admission_sha FROM dispatches WHERE id=?').bind(uncertain).first();
    await Promise.all(Array.from({length:8},()=>pool(env,'auto')));
    assert.equal(posts,1,'One compatible dispatch covers all scoped demand despite active file demand');
    assert.equal(runs.at(-1)!.head_sha,'head');assert.equal(runs.at(-1)!.slot,1);
    await pool(env,'auto');assert.equal(posts,1,'Acknowledged current-pin dispatch counts while GitHub listing is delayed');
    assert.deepEqual(await db.prepare('SELECT state,created_at,admission_sha FROM dispatches WHERE id=?').bind(uncertain).first(),held);
    assert.equal(await db.prepare("SELECT count(*)::int n FROM dispatches WHERE state<>'completed'").first('n'),3);
    assert.equal(cancellations,0);
  });
  await t.test('a current-pin uncertain POST reserves capacity but does not drain scoped work',async()=>{
    await scopedMetadataFixture();const uncertain=await legacyReservation('1',{sha:'head',budget:4,slot:2});
    await pool(env,'auto');assert.equal(posts,1);assert.equal(runs.at(-1)!.slot,1);
    await pool(env,'auto');assert.equal(posts,1);
    assert.equal(await db.prepare('SELECT state FROM dispatches WHERE id=?').bind(uncertain).first('state'),'uncertain');
  });
  await t.test('scoped recovery respects five total owners including unknown capacity and four admitted slots',async()=>{
    const {oldRun}=await scopedMetadataFixture();const uncertain=await legacyReservation();
    for(const slot of [1,2,3])await oldRun(slot);
    const result=await pool(env,'auto');assert.equal(posts,0);assert.equal(result.total,5);
    assert.equal(await db.prepare("SELECT count(*)::int n FROM dispatches WHERE state<>'completed'").first('n'),5);
    assert.equal(await db.prepare('SELECT state FROM dispatches WHERE id=?').bind(uncertain).first('state'),'uncertain');
    assert.equal(cancellations,0);
  });
  await t.test('scoped recovery requires verified current source and an enabled ready account',async()=>{
    for(const variant of ['unverified','disabled','reconnect']){
      await scopedMetadataFixture();await legacyReservation();
      if(variant==='unverified')await db.prepare("DELETE FROM worker_workflows WHERE account_id='1' AND sha='head'").run();
      if(variant==='disabled')await db.prepare("UPDATE accounts SET enabled=0 WHERE id='1'").run();
      if(variant==='reconnect')await db.prepare("UPDATE accounts SET state='reconnect' WHERE id='1'").run();
      await pool(env,'auto');assert.equal(posts,0,variant);assert.equal(cancellations,0);
    }
  });
  await t.test('scoped metadata fetching is independent of Panel enabling and dashboard authorization',async()=>{
    for(const variant of ['panel-disabled','reauthorize','disconnected']){
      await scopedMetadataFixture();await legacyReservation();
      if(variant==='panel-disabled')await db.prepare("UPDATE panels SET enabled=0 WHERE id='panel'").run();
      else await db.prepare("UPDATE connections SET status=? WHERE id='connection'").bind(variant).run();
      await pool(env,'auto');assert.equal(posts,1,variant);
      await pool(env,'auto');assert.equal(posts,1,'The acknowledged compatible runner still covers metadata demand');
      await db.prepare("UPDATE panels SET enabled=1 WHERE id='panel'").run();
      await db.prepare("UPDATE connections SET status='connected' WHERE id='connection'").run();
    }
  });
  await t.test('scoped recovery excludes future terminal paused review deleted and ineligible metadata',async()=>{
    for(const variant of ['future','exhausted','terminal','paused','review','deleted','blocked','automatic-disabled','manual']){
      await scopedMetadataFixture();
      if(variant==='unmapped')await db.prepare("UPDATE jobs SET metadata_mapping_snapshot=NULL WHERE id='job-1'").run();
      if(variant==='future')await db.prepare("UPDATE metadata_tasks SET next_retry_at=? WHERE id='scoped-demand'").bind(now()+600).run();
      if(variant==='exhausted')await db.prepare("UPDATE metadata_tasks SET attempts=3 WHERE id='scoped-demand'").run();
      if(variant==='terminal')await db.prepare("UPDATE metadata_tasks SET status='scoped_no_match' WHERE id='scoped-demand'").run();
      if(variant==='paused')await db.prepare("UPDATE jobs SET status='paused' WHERE id='job-1'").run();
      if(variant==='review')await db.prepare("UPDATE metadata_tasks SET require_review=1 WHERE id='scoped-demand'").run();
      if(variant==='deleted')await db.prepare("UPDATE jobs SET panel_deleted_at=? WHERE id='job-1'").bind(now()).run();
      if(variant==='blocked')await db.prepare("UPDATE jobs SET status='blocked',error='panel_approval_required' WHERE id='job-1'").run();
      if(variant==='automatic-disabled')await db.prepare('UPDATE metadata_preferences SET auto_fetch_new=0 WHERE id=1').run();
      if(variant==='manual')await db.prepare("UPDATE jobs SET metadata='{}' WHERE id='job-1'").run();
      await pool(env,'auto');assert.equal(posts,0,variant);
      await db.prepare("UPDATE panels SET enabled=1 WHERE id='panel'").run();
      await db.prepare("UPDATE connections SET status='connected' WHERE id='connection'").run();
      await db.prepare('UPDATE metadata_preferences SET auto_fetch_new=1 WHERE id=1').run();
    }
  });
  await t.test('removal cancels all owned pending/running workers including the sixth scheduled run after a rename',async()=>{
    await reset();repositoryNames[1]='renamed';
    for(let slot=1;slot<=5;slot++)addRun({display_title:'Flow '+crypto.randomUUID()+' slot '+slot,slot});
    addRun({event:'schedule',purpose:'probe',display_title:'Flow 905 slot 1',status:'pending'});
    const result=await removeAccount(env,'1');assert.deepEqual(result,{removed:true});assert.equal(cancellations,6);assert.ok(disabled.has(1));
    assert.equal((await removedRuns(env)).length,0);
    assert.equal(await db.prepare("SELECT repository FROM accounts WHERE id='1'").first('repository'),'sample-1/renamed');
  });
  await t.test('unconfirmed removal keeps durable numeric run ownership across rename and elapsed time',async()=>{
    await reset();const run=addRun();delayedCancellation=true;
    const result=await removeAccount(env,'1');assert.ok(result.warning);assert.equal((await removedRuns(env)).length,1);
    await db.prepare("UPDATE dispatches SET updated_at=? WHERE account_id='1'").bind(now()-172800).run();
    repositoryNames[1]='renamed';const reader=(await db.prepare("SELECT * FROM accounts WHERE id='2'").first<Account>())!;
    assert.equal(await reconcileRemoved(env,reader),1,'An old observation or accepted cancellation cannot release a live run');
    run.status='completed';assert.equal(await reconcileRemoved(env,reader),0);
  });
  await t.test('warm browser recovers a disabled pinned workflow before dispatch, once',async()=>{
    await reset();await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();
    await db.prepare('UPDATE browse_runtime SET active_until=?,manual_start_pending=1 WHERE id=1').bind(now()+600).run();
    disabled.add(1);
    await pool(env,'auto');await pool(env,'auto');
    assert.deepEqual(workflowEvents,['enable:1']);assert.equal(posts,1);
    assert.equal(runs[0].purpose,'browse');
  });
  await t.test('denied workflow recovery creates no phantom reservations',async()=>{
    await reset();disabled.add(1);await listing(1);
    const prior=globalThis.fetch;
    globalThis.fetch=async(input,init)=>String(input).endsWith('/flow-worker.yml/enable')
      ?new Response(null,{status:403}):prior(input,init);
    try{
      await assert.rejects(()=>pool(env,'browse','1'),/denied permission to enable/);
      assert.equal(posts,0);
      assert.equal(await db.prepare('SELECT count(*)::int n FROM dispatches').first('n'),0);
    }finally{globalThis.fetch=prior;}
  });
  await t.test('a transient count mismatch recovers but a persistently partial inventory cannot dispatch',async()=>{
    const prior=globalThis.fetch;
    for(const persistent of [true,false]){
      await reset();let checks=0;
      globalThis.fetch=async(input,init)=>{
        const url=new URL(String(input));
        if(url.pathname.includes('sample-1/')&&url.searchParams.get('status')==='queued'){
          checks++;
          if(persistent||checks===1)return Response.json({total_count:1,workflow_runs:[]});
        }
        return prior(input,init);
      };
      try{
        if(persistent)await assert.rejects(()=>pool(env,'browse','1'),/truncated/);
        else await pool(env,'browse','1');
        assert.equal(checks,2);assert.equal(posts,persistent?0:1);
      }finally{globalThis.fetch=prior;}
    }
  });
  await t.test('activation tolerates stale GitHub verification without a second PUT',async()=>{
    await reset();disabled.add(1);const prior=globalThis.fetch;let stale=true;
    globalThis.fetch=async(input,init)=>{
      if(!disabled.has(1)&&stale&&String(input).endsWith('/flow-worker.yml')){
        stale=false;return Response.json({state:'disabled_manually'});
      }
      return prior(input,init);
    };
    try{
      await pool(env,'browse','1');assert.equal(posts,1);assert.deepEqual(workflowEvents,['enable:1']);assert.equal(stale,false);
    }finally{globalThis.fetch=prior;}
  });
  await t.test('expired observed old fork slots need two 404 checks and no usable credentials',async()=>{
    await reset();failedAccount=3;failedStatus=404;
    const id=await legacyReservation('1',{repositoryId:'3',sha:'expired-pin',budget:2,slot:1});
    await db.prepare("UPDATE dispatches SET state='observed',run_id='8822',purpose='browse' WHERE id=?").bind(id).run();
    await db.prepare("INSERT INTO worker_workflows(account_id,repository_id,branch,sha,verified_at,expires_at) VALUES('1','3','main','expired-pin',?,?)").bind(now()-99999,now()-1).run();
    await db.prepare("INSERT INTO worker_credentials(hash,account_id,expires_at,run_id,purpose) VALUES('old-check','1',?,'8822','browse')").bind(now()+90).run();
    const count=()=>db.prepare('SELECT absence_count FROM dispatches WHERE id=?').bind(id).first('absence_count');
    await pool(env,'inspect','1');assert.equal(await count(),0);
    await db.prepare("DELETE FROM worker_credentials WHERE hash='old-check'").run();
    await pool(env,'inspect','1');await pool(env,'inspect','1');assert.equal(await count(),1);
    await db.prepare('UPDATE dispatches SET absence_last_at=? WHERE id=?').bind(now()-61,id).run();
    await pool(env,'inspect','1');assert.equal(await count(),2);
    assert.equal(await db.prepare('SELECT retirement_reason FROM dispatches WHERE id=?').bind(id).first('retirement_reason'),'expired_previous_repository');
    await recoverBudget();
    assert.equal(await db.prepare("SELECT runner_slots FROM accounts WHERE id='1'").first('runner_slots'),2);
  });
  await t.test('workflow state changes skip redundant mutations and verify real transitions',async()=>{
    await reset();const a=(await db.prepare("SELECT * FROM accounts WHERE id='1'").first<Account>())!;
    disabled.add(1);
    await setWorkerWorkflowState(env,a,'sample-1/worker',false);
    assert.deepEqual(workflowEvents,[]);
    await setWorkerWorkflowState(env,a,'sample-1/worker',true);
    await setWorkerWorkflowState(env,a,'sample-1/worker',true);
    assert.deepEqual(workflowEvents,['enable:1']);
    await setWorkerWorkflowState(env,a,'sample-1/worker',false);
    assert.deepEqual(workflowEvents,['enable:1','disable:1']);
    const priorFetch=globalThis.fetch;
    globalThis.fetch=async(input,init)=>String(input).endsWith('/flow-worker.yml/enable')
      ?new Response(null,{status:403}):priorFetch(input,init);
    try{
      await assert.rejects(()=>setWorkerWorkflowState(env,a,'sample-1/worker',true),/denied permission to enable the worker workflow \(403\)/);
      assert.ok(disabled.has(1),'A denied activation is never treated as success');
    }finally{globalThis.fetch=priorFetch;}
  });
  await t.test('background reconciliation restores a fork-disabled workflow without queued work',async()=>{
    await reset();disabled.add(1);workflowDisabledState.set(1,'disabled_fork');actionsPermissionsEnabled.set(1,false);
    await pool(env,'auto');
    assert.deepEqual(workflowEvents,['actions-enable:1','enable:1']);
    assert.equal(actionsPermissionsEnabled.get(1),true);
    assert.equal(posts,0,'automatic repair must not dispatch work');
  });
  await t.test('automatic repair does not re-enable an account disabled in Flow',async()=>{
    await reset();disabled.add(1);workflowDisabledState.set(1,'disabled_fork');actionsPermissionsEnabled.set(1,false);
    await db.prepare("UPDATE accounts SET enabled=0 WHERE id='1'").run();
    await pool(env,'auto');
    assert.deepEqual(workflowEvents,[]);
    assert.equal(actionsPermissionsEnabled.get(1),false);
  });
  await t.test('missing historical repository does not strand the current fork or erase unresolved owners',async()=>{
    for(const unresolved of [false,true]){
      await reset();await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();
      await db.prepare("INSERT INTO worker_workflows(account_id,repository_id,branch,sha,verified_at) VALUES('1','3','main','missing-source',?)").bind(now()).run();
      const reservation=unresolved?await legacyReservation('1',{repositoryId:'3'}):null;
      failedAccount=3;failedStatus=404;
      await transfer(1);await pool(env,'auto');await recoverBudget();
      assert.equal(posts,1,JSON.stringify({unresolved,account:await db.prepare("SELECT state,last_error,runner_slots,capacity_protocol FROM accounts WHERE id='1'").first(),workflowEvents}));
      assert.equal(await db.prepare("SELECT last_error FROM accounts WHERE id='1'").first('last_error'),null);
      assert.equal(await db.prepare("SELECT count(*)::int n FROM worker_workflows WHERE repository_id='3'").first('n'),1);
      assert.ok(!workflowEvents.includes('disable:3'));
      if(reservation){
        assert.equal(await db.prepare('SELECT state FROM dispatches WHERE id=?').bind(reservation).first('state'),'uncertain');
        assert.equal(await db.prepare("SELECT runner_slots FROM accounts WHERE id='1'").first('runner_slots'),1);
      }
    }
  });
  await t.test('a previous enrolled repository has its own runner groups and must drain before current activation',async()=>{
    await reset();await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();
    await db.prepare("INSERT INTO worker_workflows(account_id,repository_id,branch,sha,verified_at,expires_at) VALUES('1','3','main','previous-source',?,?)").bind(now()-86400,now()-1).run();
    const previous=addRun({repository_id:3,head_sha:'previous-source',display_title:'Flow '+crypto.randomUUID(),slot:0});
    await transfer(1);await pool(env,'auto');assert.equal(posts,0);assert.equal(cancellations,0);assert.ok(disabled.has(1)&&disabled.has(3));
    assert.equal(await db.prepare("SELECT capacity_protocol FROM accounts WHERE id='1'").first('capacity_protocol'),0);
    previous.status='completed';await pool(env,'auto');assert.equal(posts,0);
    await db.prepare("UPDATE accounts SET capacity_checked_at=? WHERE id='1'").bind(now()-31).run();await pool(env,'auto');assert.equal(posts,1);
    assert.ok(disabled.has(3));assert.ok(!disabled.has(1));
    await provision(env,(await db.prepare("SELECT * FROM accounts WHERE id='1'").first<Account>())!);
    assert.equal(await db.prepare("SELECT count(*)::int n FROM worker_workflows WHERE repository_id='3'").first('n'),1,'Expired authorization must not erase previous-repository capacity provenance');
  });
  await t.test('a stale fork receives a full upstream sync before worker files publish or any run dispatches',async()=>{
    await reset();await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();await transfer(1);forkNeedsSync=true;
    await pool(env,'auto');
    assert.equal(posts,1);
    assert.deepEqual(repositoryLifecycle,['full-repository-sync:1','publish:1','dispatch:1']);
    assert.equal(forkNeedsSync,false,'The fixture merge-upstream operation represents a complete repository sync.');
    assert.equal(legacyRoots.has(1),false,'The duplicate script is removed from the enrolled fork.');
    assert.equal(await db.prepare("SELECT state FROM accounts WHERE id='1'").first('state'),'ready');
  });
  await t.test('canonical source mismatch stops provisioning instead of rewriting the fork code',async()=>{
    await reset();wrongCanonical=true;
    const account=await db.prepare("SELECT * FROM accounts WHERE id='1'").first<Account>();assert.ok(account);
    await assert.rejects(()=>provision(env,account),/synced Flow source differs/);
    assert.equal(provisions,0);assert.equal(legacyRoots.has(1),true);
  });
  await t.test('an edited root worker is not deleted without matching its previous verified pin',async()=>{
    await reset();editedLegacy=true;
    const account=await db.prepare("SELECT * FROM accounts WHERE id='1'").first<Account>();assert.ok(account);
    // Current root differs from the script recorded at the old verified pin.
    account.workflow_sha='old-pin';
    await db.prepare("UPDATE accounts SET workflow_sha='old-pin' WHERE id='1'").run();
    await assert.rejects(()=>provision(env,account),/legacy root worker script changed/);
    assert.equal(provisions,0);assert.equal(legacyRoots.has(1),true);
  });
  await t.test('an unrelated previous repository enrollment is never disabled and current activation fails closed',async()=>{
    await reset();previousMarkerMismatch=true;await db.prepare("UPDATE accounts SET enabled=0 WHERE id='2'").run();
    await db.prepare("INSERT INTO worker_workflows(account_id,repository_id,branch,sha,verified_at) VALUES('1','3','main','previous-source',?)").bind(now()).run();
    await transfer(1);await pool(env,'auto');assert.equal(posts,0);assert.ok(disabled.has(1));assert.ok(!disabled.has(3));assert.equal(cancellations,0);
    assert.equal(await db.prepare("SELECT capacity_protocol FROM accounts WHERE id='1'").first('capacity_protocol'),0);
  });
  await t.test('Local hosted registration is single-use and respects the external switch',async()=>{
    await reset();
    const admin=new Hono<ContextEnv>().route('/settings',serverWorkerRoutes).route('/settings',localAdmin);
    const post=(url:string,data:unknown,token?:string)=>({url,init:{method:'POST',headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},body:JSON.stringify(data)}});
    const save=async(mode:string)=>{
      const {url,init}=post('/settings',{mode,limit:1});
      const response=await admin.request(url,init,env);assert.equal(response.status,200,await response.text());
    };
    const connect=async(path:string,data:unknown,token?:string)=>{
      const {url,init}=post('/api/worker/'+path,data,token);return app.request(url,init,env);
    };
    await save('local-only');
    const issue=await admin.request('/settings/pair',post('',{}).init,env);
    const {command,launcher,windowsCommand}=await issue.json() as {command:string;launcher:string;windowsCommand:string};
    assert.match(command,/NileframeFlow\/0\.1/);
    assert.ok(launcher.includes('py -3.12 '+command+'\r\n'));
    assert.match(launcher,/Python\.Python\.3\.12/);
    assert.match(launcher,/Google\.Chrome/);
    assert.ok(launcher.includes('choice /C YN /N /T 15 /D N'));
    assert.ok(launcher.includes('if "%ERRORLEVEL%"=="1" set "FLOW_LOCAL_VISIBLE=1"'));
    assert.ok(windowsCommand.includes(Buffer.from(launcher,'utf8').toString('base64')));
    assert.match(windowsCommand,/\$env:ComSpec \/d \/c/);
    assert.equal(issue.headers.get('cache-control'),'no-store');
    const key=command.split(' ').at(-1);
    const version=createHash('sha256').update(workerSource).digest('hex');
    const script=await (await app.request('/api/worker/local/bootstrap.py',{},env)).text();
    assert.ok(command.includes(createHash('sha256').update(script).digest('hex')));
    assert.equal((await connect('local/register',{key,version:'0'.repeat(64)})).status,409);
    const response=await connect('local/register',{key,version});
    const result=await response.json() as {token:string;workers:{token:string;run:string}[]};
    assert.equal(response.status,200,JSON.stringify(result).slice(0,50));
    assert.equal((await connect('local/register',{key,version})).status,401);
    assert.equal((await connect('local/presence',{stop:false},result.token)).status,200);
    await listing(1);await transfer(1);
    await pool(env,'auto');assert.equal(posts,0);
    assert.equal((await browseRunnerState(env)).state,'running');
    assert.equal((await connect('browse/claim',{},result.workers[1].token)).status,403);
    const claim=await connect('browse/claim',{},result.workers[0].token);
    assert.equal((await claim.json() as {task:{id:string}}).task.id,'page-1');
    await save('mixed');await pool(env,'auto');assert.equal(posts,0);
    await transfer(2);await pool(env,'auto');assert.equal(posts,1);
    await save('paused');
    assert.equal((await connect('local/presence',{stop:false},result.token)).status,401);
    assert.equal((await connect('browse/claim',{},result.workers[0].token)).status,401);
    assert.equal((await pool(env,'auto')).state,'paused');
    await save('github');
    assert.equal((await (await admin.request('/settings',{},env)).json() as {mode:string}).mode,'github');
  });
  if(process.env.FLOW_TEST_EMBEDDED==='1')await t.test('server starts one real Python browser through the HTTP worker API',async()=>{
    await reset();
    const server=createServer(async(req,res)=>{
      const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(chunk);
      const r=await app.request(env.PUBLIC_ORIGIN+req.url,{method:req.method,headers:req.headers as Record<string,string>,body:chunks.length?Buffer.concat(chunks):undefined},env);
      res.writeHead(r.status);res.end(await r.text());
    });
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const port=(server.address() as {port:number}).port;
    const origin=env.PUBLIC_ORIGIN;
    env.PUBLIC_ORIGIN='http://127.0.0.1:'+port;env.ALLOW_LOOPBACK='true';
    try{
      const admin=new Hono<ContextEnv>().route('/settings',serverWorkerRoutes);
      const set=(mode:string)=>admin.request('/settings',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({mode,limit:1})},env);
      const resp=await set('server');assert.equal(resp.status,200,await resp.text());
      await listing(1);await db.prepare("UPDATE source_pages SET provider='FullPorn',category='feed:latest'").run();
      await db.prepare('UPDATE browse_runtime SET active_until=?,manual_start_pending=1').bind(now()+90).run();
      const first=await pool(env,'auto');assert.equal(first.submitted.length,1,JSON.stringify({state:first.state,total:first.total}));
      assert.equal((await pool(env,'auto')).submitted.length,0);
      for(let i=0;i<45;i++){
        const page=await db.prepare("SELECT status,error,items FROM source_pages WHERE id='page-1'").first<{status:string;error:string;items:string}>();
        if(page?.status==='failed')assert.fail(page.error);
        if(page?.status==='ready'){assert.ok(JSON.parse(page.items).length);break;}
        await new Promise(r=>setTimeout(r,1000));
      }
      assert.equal(await db.prepare("SELECT status FROM source_pages WHERE id='page-1'").first('status'),'ready');
      await set('paused');
      for(let i=0;i<8;i++){
        if(!await db.prepare("SELECT 1 FROM worker_credentials WHERE account_id='flow:server'").first())break;
        await new Promise(r=>setTimeout(r,1000));
      }
      assert.equal(await db.prepare("SELECT 1 FROM worker_credentials WHERE account_id='flow:server'").first(),null);
    }finally{server.close();env.PUBLIC_ORIGIN=origin;}
  });
});
