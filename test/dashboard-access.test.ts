import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import test from 'node:test';
import type {DashboardMember,FlowAccessStatus} from '../src/lib/flow-access';
import {app} from '../src/server/index';
import {connect,database} from '../src/server/database';
import {destination,saveSettings} from '../src/server/connections';
import {claimJob} from '../src/server/jobs';
import {digest,now,seal,random} from '../src/server/security';
import type {Env} from '../src/server/types';

const origin='https://flow.example.test',issuer='https://dashboard.example.test';
const clientId='nf_client_'+'b'.repeat(32),installation=randomUUID(),grantId=randomUUID();
const panel={id:installation,name:'Allowed panel',origin:'https://panel.example.test',role:'admin'};
const scope='profile email panels:read media:upload media:metadata offline_access flow:access';
function cookie(response:Response,suffix=''){
  const value=response.headers.getSetCookie().find(line=>line.startsWith('__Host-nileframe-flow'+suffix+'='));
  assert.ok(value);
  assert.match(value,/HttpOnly/i);
  assert.match(value,/SameSite=Lax/i);
  assert.match(value,/Secure/);
  return value.split(';')[0];
}

test('Dashboard sessions require live, panel-specific authority',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL,'Set TEST_DATABASE_URL to a disposable PostgreSQL database.');
  const url=new URL(process.env.TEST_DATABASE_URL);
  const admin=connect(url.href);
  const schema='access_'+randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;
  url.searchParams.set('search_path',schema);
  const sql=connect(url.href),db=database(url.href,6);
  t.after(async()=>{
    await db.close();
    await sql.end();
    await admin`DROP SCHEMA ${admin(schema)} CASCADE`;
    await admin.end();
  });
  await sql`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())
    await sql.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  const env={DB:db,SETUP_KEY:random(),ENCRYPTION_KEY:'a'.repeat(64),PUBLIC_ORIGIN:origin,NILEFRAME_DASHBOARD_URL:issuer} as Env;
  const clientSecret=random(),access='nf_at_'+random(),refresh='nf_rt_'+random();
  let identity={clientId,issuer,grantId,subject:'member',email:'member@example.test',name:'Member',panels:[panel]};
  let installationOwner=false,applicationEnabled=true;
  let availability=200,authorization='',exchanges=0,revocations=0,memberCookie='',member:DashboardMember;
  const endpoints:string[]=[];
  t.mock.method(globalThis,'fetch',async(input:RequestInfo|URL,init?:RequestInit)=>{
    const request=new Request(input,init);
    const address=new URL(request.url);
    endpoints.push(address.pathname);
    assert.equal(address.origin,issuer);
    switch(address.pathname){
      case '/.well-known/oauth-authorization-server':
        return Response.json({issuer,token_endpoint:issuer+'/api/v1/oauth/token'});
      case '/api/v1/flow/options':
        assert.equal(address.searchParams.get('client_id'),clientId);
        assert.equal(address.searchParams.get('redirect_uri'),origin+'/api/connect/callback');
        if(!applicationEnabled)return Response.json({enabled:false,issuer});
        return Response.json({enabled:true,issuer,directSignIn:true,methods:{password:true,google:true,email:false,passkey:true}});
      case '/api/v1/oauth/token':{
        const params=new URLSearchParams(await request.text());
        assert.equal(params.get('client_secret'),clientSecret);
        assert.equal(params.get('grant_type'),'authorization_code');
        assert.equal(createHash('sha256').update(params.get('code_verifier')!).digest('base64url'),authorization);
        exchanges++;
        return Response.json({scope,access_token:access,refresh_token:refresh,token_type:'Bearer',expires_in:900});
      }
      case '/api/v1/flow/access':
        assert.equal(request.headers.get('authorization'),'Bearer '+access);
        return Response.json(availability===200?{...identity,installationOwner}:{error:'unavailable'},{status:availability});
      case '/api/v1/oauth/revoke':
        assert.equal(new URLSearchParams(await request.text()).get('token'),refresh);
        revocations++;
        return new Response(null,{status:200});
      default:throw new Error('Unexpected external request.');
    }
  });
  async function call(path:string,data?:unknown,method=data?'POST':'GET',jar=memberCookie,site=origin){
    return app.request(origin+'/api'+path,{method,headers:{origin:site,...(jar?{cookie:jar}:{}),
      ...(data?{'Content-Type':'application/json'}:{})},body:data?JSON.stringify(data):undefined},env);
  }
  async function read<T>(path:string,jar=memberCookie):Promise<T>{
    const response=await call(path,undefined,'GET',jar);
    assert.equal(response.status,200,path);
    const text=await response.text();
    if(jar===memberCookie)for(const value of [access,refresh,clientSecret,'private-actor','other-panel-secret'])
      assert.ok(!text.includes(value),'Unexpected private data returned by '+path);
    return JSON.parse(text);
  }
  async function start(){
    const response=await call('/auth/dashboard',{method:'passkey'});
    assert.equal(response.status,200);
    const url=new URL((await response.json()).url);
    assert.equal(url.origin,issuer);
    assert.equal(url.searchParams.get('method'),'passkey');
    assert.equal(url.searchParams.has('login_hint'),false);
    assert.equal(url.searchParams.get('scope'),scope);
    assert.equal(url.searchParams.get('code_challenge_method'),'S256');
    assert.ok(!url.href.includes(clientSecret));
    authorization=url.searchParams.get('code_challenge')!;
    const state=url.searchParams.get('state')!;
    const path='/connect/callback?'+new URLSearchParams({iss:issuer,state,code:random()});
    return {path,binding:cookie(response,'-login')};
  }
  async function signIn(){
    const {path,binding}=await start();
    const result=await call(path,undefined,'GET',binding);
    assert.equal(result.headers.get('location'),'/?view=transfers');
    memberCookie=cookie(result);
    member=(await read<FlowAccessStatus>('/auth/status')).member!;
    return {path,binding};
  }
  const credentials={username:'operator',password:random()};
  await saveSettings(env,{dashboard:issuer,clientId,clientSecret});
  assert.deepEqual(await read('/auth/options'),{enabled:false,flowEmailPassword:false});
  const operator=cookie(await call('/setup',{key:env.SETUP_KEY,...credentials}));
  await t.test('limits methods, binds the issuer and consumes each login exactly once',async()=>{
    assert.deepEqual(await read('/auth/options'),{
      enabled:true,dashboard:issuer,directSignIn:true,flowEmailPassword:false,methods:{password:true,google:true,email:false,passkey:true},
    });
    const entry=await (await call('/auth/dashboard',{method:'password'})).json();
    assert.equal(entry.directSignIn,true);
    assert.equal(new URL(entry.url).searchParams.get('method'),'password');
    assert.equal(new URL(entry.url).searchParams.has('login_hint'),false);
    assert.equal((await call('/auth/dashboard',{method:'password',password:'do-not-forward'})).status,400);
    assert.equal((await call('/auth/dashboard',{method:'password',email:'member@example.test'})).status,400);
    assert.equal((await call('/auth/dashboard',{method:'google'},'POST','','https://other.example.test')).status,403);
    assert.equal((await call('/auth/dashboard',{method:'email'})).status,409);
    const {path,binding}=await start();
    for(const request of [
      call(path,undefined,'GET',''),
      call(path+'&state=ambiguous',undefined,'GET',binding),
    ])assert.equal((await request).headers.get('location'),'/?signIn=expired');
    const wrong=path.replace(encodeURIComponent(issuer),encodeURIComponent(origin));
    assert.equal((await call(wrong,undefined,'GET',binding)).headers.get('location'),'/?signIn=expired');
    assert.equal(exchanges,0);
    const completedLogin=await signIn();
    assert.equal((await call(completedLogin.path,undefined,'GET',completedLogin.binding)).headers.get('location'),'/?signIn=expired');
    assert.equal(exchanges,1);
    assert.equal(member.name,'Member');
    assert.equal(member.panels[0].installation_id,installation);
    assert.equal(member.panels[0].methods,undefined);
    const before=identity;
    const updatedAccount={...identity,panelMode:'selected',panels:[{...panel,verificationRequired:true,
      methods:{signIn:['Password','Passkey'],verification:['Email'],privateValue:'must-not-be-returned'}}]};
    try{
      identity=updatedAccount;
      const account=(await read<FlowAccessStatus>('/auth/status')).member!;
      assert.equal(account.panelMode,'selected');
      assert.deepEqual(account.panels[0].methods,{signIn:['Password','Passkey'],verification:['Email']});
      assert.equal(account.panels[0].verificationRequired,true);
    }finally{identity=before;}
  });
  await t.test('Flow-owned discovery stays local while explicit panel linking still validates Dashboard',async()=>{
    const bindings={...env,AUTH_RESEND_KEY:'fixture-resend',AUTH_EMAIL_FROM:'Flow <flow@example.test>'};
    const before=endpoints.length;
    const response=await app.request(origin+'/api/auth/options',{},bindings);
    assert.equal(response.status,200);
    assert.deepEqual(await response.json(),{enabled:true,dashboard:issuer,flowEmailPassword:true,flowPasskeys:true});
    assert.equal(endpoints.length,before,'Normal Flow login discovery must not contact Dashboard');
    const link=await app.request(origin+'/api/auth/dashboard',{method:'POST',headers:{origin,'content-type':'application/json'},
      body:JSON.stringify({method:'dashboard'})},bindings);
    assert.equal(link.status,200);
    const target=new URL((await link.json()).url);
    assert.equal(target.origin,issuer);assert.equal(target.pathname,'/oauth/authorize');
    assert.equal(target.searchParams.get('method'),'dashboard');
    assert.deepEqual(endpoints.slice(before),['/api/v1/flow/options'],'Remote options are checked when linking is explicitly selected');
    assert.ok(link.headers.getSetCookie().some(value=>value.startsWith('__Host-nileframe-flow-login=')));
    assert.ok(!link.headers.getSetCookie().some(value=>value.startsWith('__Host-nileframe-flow=')),'A link request cannot create an authenticated Flow session');
    applicationEnabled=false;
    try{
      const denied=await app.request(origin+'/api/auth/dashboard',{method:'POST',headers:{origin,'content-type':'application/json'},
        body:JSON.stringify({method:'dashboard'})},bindings);
      assert.equal(denied.status,409,'A locally advertised account link cannot override a remotely disabled application');
      assert.equal(denied.headers.getSetCookie().length,0);
    }finally{applicationEnabled=true;}
  });
  await t.test('cleans up rejected grants and rolls back failed logins without losing an active session',async()=>{
    const previous=identity,before=revocations;
    identity={...previous,grantId:randomUUID()};
    availability=403;
    const denied=await start();
    assert.equal((await call(denied.path,undefined,'GET',denied.binding)).headers.get('location'),'/?signIn=denied');
    assert.equal(revocations,before+1);
    availability=200;
    const refused=await start();
    await sql`ALTER TABLE sessions ADD CONSTRAINT fixture_reject_member CHECK (dashboard_connection IS NULL) NOT VALID`;
    try{
      const response=await call(refused.path,undefined,'GET',refused.binding);
      assert.equal(response.headers.get('location'),'/?signIn=unavailable');
      assert.ok(!response.headers.getSetCookie().some(value=>value.startsWith('__Host-nileframe-flow=')));
      assert.equal(revocations,before+2);
    }finally{
      await sql`ALTER TABLE sessions DROP CONSTRAINT fixture_reject_member`;
      identity=previous;
    }
    const remaining=await sql`SELECT flow_grant_id FROM connections WHERE id=${member.connectionId}`;
    assert.equal(remaining[0].flow_grant_id,previous.grantId);
    assert.equal((await read<FlowAccessStatus>('/auth/status')).member?.connectionId,member.connectionId);
  });
  const foreignKey='other-panel-secret',otherMapping=randomUUID(),allowedMapping=randomUUID();
  const localId='private-actor';
  await db.prepare("INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES(?,?,'member',?,?,?)")
    .bind(localId,issuer,localId,await seal(env,{access_token:random()},'connection:'+localId),now()+3600).run();
  // Use the same installation and Dashboard subject under a different grant.
  await sql`INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES(${foreignKey},${localId},${foreignKey},${panel.origin},${installation},'superadmin')`;
  for(const [id,key,mapping] of [['inside',member!.panels[0].id,allowedMapping],['outside',foreignKey,otherMapping]]){
    await sql`INSERT INTO watchers(id,name,provider,category,panel_id,baseline,created_at) VALUES(${id},${key},'JableTV','latest',${key},0,0)`;
    await sql`INSERT INTO watcher_configurations(id,name,settings,created_at,updated_at) VALUES(${id},${key},${sql.json({panelId:key})},0,0)`;
    const definition={name:key,panelId:key,system:'jav',providers:['jav321'],mappings:[{source:'title',target:'title'}],groupCatalogRevision:null};
    await sql`INSERT INTO metadata_mapping_profiles(id,panel_id,name,definition,created_at,updated_at) VALUES(${mapping},${key},${key},${sql.json(definition)},0,0)`;
    await sql`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,panel_id,watcher_id,status,available_at,created_at,updated_at)
      VALUES(${id},${randomUUID()},${randomUUID()},${id},'https://source.example.test/video','highest',${key},${key},${id},'queued',0,0,0)`;
  }
  await t.test('scopes lists, revisions, search, facets, traces and account summaries',async()=>{
    assert.equal((await read<{panels:unknown[]}>('/connections')).panels.length,1);
    const view=await read<{recent:{id:string}[];workers:unknown[];watchers:{total:number};counts:{total:number}[]}>('/overview');
    assert.deepEqual(view.workers,[]);
    assert.equal(view.watchers.total,1);
    assert.deepEqual(view.recent.map(job=>job.id),['inside']);
    assert.equal(view.counts.reduce((sum,row)=>sum+row.total,0),1);
    const jobs=await read<{jobs:unknown[];total:number;counts:{total:number}}>('/jobs?view=transfers&revision=');
    assert.equal(jobs.jobs.length,1);
    assert.equal(jobs.counts.total,1);
    assert.equal(jobs.total,1);
    assert.equal((await read<{total:number}>('/jobs?view=transfers&search=other-panel-secret')).total,0);
    assert.equal((await read<{total:number}>('/library/videos?revision=')).total,1);
    assert.equal((await read<{total:number}>('/library/videos?q=other-panel-secret')).total,0);
    const list=await read<{watchers:Record<string,unknown>[]}>('/watchers');
    assert.equal(list.watchers.length,1);
    assert.ok(!('scan_token' in list.watchers[0]));
    await sql`INSERT INTO watcher_configuration_targets(configuration_id,watcher_id,active) VALUES('inside','outside',0)`;
    type Configurations={configurations:{id:string;targets:unknown[]}[];legacy:Record<string,unknown>[]};
    const watchers=await read<Configurations>('/watcher-configurations');
    assert.equal(watchers.configurations.length,1);
    assert.equal(watchers.legacy.length,1);
    assert.ok(!('scan_account' in watchers.legacy[0]));
    assert.deepEqual(watchers.configurations[0].targets,[]);
    const complete=await read<Configurations>('/watcher-configurations',operator);
    assert.equal(complete.configurations.find(item=>item.id==='inside')?.targets.length,1);
    const mapping=await read<{profiles:unknown[]}>('/metadata-mappings?panelId='+encodeURIComponent(member.panels[0].id));
    assert.equal(mapping.profiles.length,1);
    for(const path of ['/jobs','/jobs/inside?view=trace','/jobs/inside/metadata-mapping','/metadata-mappings/'+allowedMapping])await read(path);
    assert.equal((await read<{jobs:unknown[]}>('/jobs',operator)).jobs.length,2);
  });
  await t.test('rejects other panel IDs, workspace settings and infrastructure calls before any side effect',async()=>{
    const before=endpoints.length;
    for(const path of ['/account/operator','/github/accounts','/server-workers','/metadata/preferences','/settings','/connect/start',
      '/jobs/outside','/jobs/outside/metadata','/jobs/outside/metadata-mapping','/jobs/inside/deletion-plan',
      '/jobs?configurationId='+randomUUID(),'/metadata-mappings','/metadata-mappings/'+otherMapping,
      '/metadata-mappings/options?panelId='+foreignKey,'/metadata-mappings?panelId='+foreignKey,
      '/panels/'+foreignKey+'/metadata-groups','/library/entities/other']){
      assert.equal((await call(path)).status,403,path);
    }
    for(const path of ['/settings/reset','/jobs','/uploads','/browse/transfers','/watchers','/watcher-configurations',
      '/watchers/outside/control','/watcher-configurations/outside/control','/jobs/outside/control',
      '/jobs/outside/metadata/approve','/jobs/inside/deletion','/uploads/outside/parts','/metadata-mappings',
      '/connections/'+localId+'/sync','/panels/'+foreignKey+'/authorize']){
      assert.equal((await call(path,{panelId:foreignKey})).status,403,path);
    }
    for(const path of ['/metadata-mappings/'+otherMapping,'/connections/'+localId])
      assert.equal((await call(path,undefined,'DELETE')).status,403,path);
    for(const path of ['/metadata-mappings/'+otherMapping,'/watcher-configurations/outside',
      '/watchers/outside/metadata-mapping','/jobs/outside/metadata-mapping','/panels/'+foreignKey+'/metadata-groups'])
      assert.equal((await call(path,{panelId:member.panels[0].id},'PUT')).status,403,path);
    assert.equal((await call('/browse/runner',{desktop:true})).status,403);
    assert.equal((await call('/watcher-configurations',{panelId:member.panels[0].id,adoptWatcherId:'outside'})).status,403);
    assert.deepEqual([...new Set(endpoints.slice(before))],['/api/v1/flow/access']);
  });
  await t.test('live application ownership grants worker controls and its revocation immediately removes them',async()=>{
    assert.equal((await call('/server-workers')).status,403);
    installationOwner=true;
    assert.equal((await call('/server-workers')).status,200);
    assert.equal((await read<FlowAccessStatus>('/auth/status')).member?.installationOwner,true);
    assert.equal((await call('/settings')).status,403,'Worker ownership does not unlock installation settings');
    assert.equal((await call('/jobs/outside')).status,403,'Worker ownership preserves panel isolation');
    installationOwner=false;
    assert.equal((await call('/server-workers')).status,403,'Subsequent requests use the live claim, not a cached owner flag');
    assert.equal((await read<FlowAccessStatus>('/auth/status')).member?.installationOwner,false);
  });

  await t.test('workers check grants independently and keep the original job through temporary and scoped denials',async()=>{
    await sql`INSERT INTO accounts(id,login,token,updated_at) VALUES('worker','fixture','mock',0)`;
    await sql`UPDATE jobs SET status='paused' WHERE id='outside'`;
    const selected=member.panels[0].id;
    const readJob=async ()=>(await sql`SELECT status,attempts,error,claim_hash FROM jobs WHERE id='inside'`)[0];
    availability=503;
    assert.equal(await claimJob(env,'worker','first','3'),null);
    assert.deepEqual({...await readJob()},{status:'queued',attempts:0,error:null,claim_hash:null});
    await sql`UPDATE jobs SET available_at=0 WHERE id='inside'`;
    availability=200;
    identity={...identity,panels:[{...panel,id:randomUUID(),name:'Other destination'}]};
    assert.equal(await claimJob(env,'worker','second','3'),null);
    assert.deepEqual({...await readJob()},{status:'blocked',attempts:0,error:'dashboard_authorization_required',claim_hash:null});
    await assert.rejects(destination(env,selected),{code:'dashboard_authorization_required'});
    assert.equal((await sql`SELECT enabled FROM panels WHERE id=${selected}`)[0].enabled,0);
    assert.equal((await sql`SELECT enabled FROM panels WHERE id=${foreignKey}`)[0].enabled,1);
    identity={...identity,panels:[panel]};
    assert.equal((await call('/connections/'+member.connectionId+'/sync',{},'POST',operator)).status,200);
    assert.equal((await readJob()).status,'queued');
    assert.equal((await claimJob(env,'worker','third','3'))?.id,'inside');
    assert.equal((await destination(env,selected)).url,panel.origin);
    assert.equal((await readJob()).attempts,1);
    await sql`UPDATE jobs SET status='blocked',error='dashboard_authorization_required',claim_hash=NULL,lease_until=NULL WHERE id='inside'`;
    assert.equal((await destination(env,selected)).url,panel.origin);
    assert.deepEqual({...await readJob()},{status:'queued',attempts:0,error:null,claim_hash:null});
  });
  await t.test('scheduled lookups and watchers require live access at claim and result time',async()=>{
    const credential=random();
    await sql`INSERT INTO worker_credentials(hash,account_id,expires_at) VALUES(${await digest(credential)},'worker',${now()+3600})`;
    await sql`UPDATE watchers SET enabled=1,metadata_mapping_id=${allowedMapping},next_scan=0 WHERE id='inside'`;
    await sql`INSERT INTO metadata_tasks(id,job_id,created_at) VALUES('lookup','inside',0)`;
    async function worker(path:string,value:object={},status=200){
      const response=await app.request(origin+'/api/worker/'+path,{method:'POST',
        headers:{authorization:'Bearer '+credential,'Content-Type':'application/json','X-Flow-Source-Protocol':'3'},
        body:JSON.stringify(value)},env);
      const result=await response.json();
      assert.equal(response.status,status,path);
      return result;
    }
    async function retryNow(){
      await sql`UPDATE watchers SET next_scan=0 WHERE id='inside'`;
      await sql`UPDATE metadata_tasks SET next_retry_at=0 WHERE id='lookup'`;
    }
    async function checkDeferred(){
      const [watcher]=await sql`SELECT scan_token,scan_account,last_scan,baseline,next_scan FROM watchers WHERE id='inside'`;
      assert.equal(watcher.scan_token,null);
      assert.equal(watcher.scan_account,null);
      assert.equal(watcher.last_scan,null);
      assert.equal(watcher.baseline,0);
      assert.ok(watcher.next_scan>now());
      const [task]=await sql`SELECT status,attempts,claim_hash,next_retry_at FROM metadata_tasks WHERE id='lookup'`;
      assert.equal(task.status,'queued');
      assert.equal(task.attempts,0);
      assert.equal(task.claim_hash,null);
      assert.ok(task.next_retry_at>now());
    }
    availability=503;
    assert.equal((await worker('metadata/claim')).task,null);
    assert.equal((await worker('scans/claim')).scan,null);
    await checkDeferred();
    availability=200;
    await retryNow();
    const {task}=await worker('metadata/claim');
    const {scan}=await worker('scans/claim');
    assert.equal(task?.id,'lookup');
    assert.equal(scan?.id,'inside');
    assert.ok(!('panel_id' in scan));
    identity={...identity,panels:[{...panel,id:randomUUID(),name:'Another destination'}]};
    await worker('scans/inside/result',{claimToken:scan.claimToken,items:[]},409);
    await worker('metadata/lookup/result',{claimToken:task.claimToken,candidates:[]},409);
    await checkDeferred();
    await retryNow();
    const before=endpoints.length;
    assert.equal((await worker('metadata/claim')).task,null);
    assert.equal((await worker('scans/claim')).scan,null);
    assert.equal((await worker('claim',{workerId:'background'})).hasAuxiliary,false);
    assert.equal(endpoints.length,before,'Locally withdrawn destinations must not start new work');
    assert.equal((await sql`SELECT attempts FROM metadata_tasks WHERE id='lookup'`)[0].attempts,0);
    // Source-only local work remains usable without panel credentials.
    await sql`UPDATE connections SET status='disconnected' WHERE id=${localId}`;
    await sql`UPDATE panels SET enabled=0 WHERE id=${foreignKey}`;
    try{
      // The worker claim above runs maintenance, which can already have
      // queued this local job's automatic lookup. Request explicit review.
      const [local]=await sql`INSERT INTO metadata_tasks(id,job_id,created_at,require_review) VALUES('local-lookup','outside',0,1)
        ON CONFLICT(job_id) DO UPDATE SET require_review=1,status='queued',provider_scope=NULL,next_retry_at=0 RETURNING id`;
      assert.equal((await worker('metadata/claim')).task?.id,local.id);
      await assert.rejects(destination(env,foreignKey),{code:'dashboard_authorization_required'});
      assert.equal(endpoints.length,before);
    }finally{
      await sql`UPDATE connections SET status='connected' WHERE id=${localId}`;
      await sql`UPDATE panels SET enabled=1 WHERE id=${foreignKey}`;
    }
    identity={...identity,panels:[panel]};
    assert.equal((await call('/connections/'+member.connectionId+'/sync',{},'POST',operator)).status,200);
    assert.equal((await worker('metadata/claim')).task?.id,'lookup');
    assert.equal((await worker('scans/claim')).scan?.id,'inside');
  });
  await t.test('denies mismatched identities and preserves credentials through temporary unavailability',async()=>{
    const sessionHash=await digest(memberCookie.split('=')[1]);
    const originalSession=await db.prepare('SELECT expires_at FROM sessions WHERE hash=?').bind(sessionHash).first<{expires_at:number}>();
    assert.ok(originalSession&&originalSession.expires_at>now()+29*24*3600,'Flow sessions last thirty days rather than the fifteen-minute Dashboard access token lifetime');
    availability=503;
    assert.equal((await call('/jobs')).status,503);
    const interrupted=await call('/auth/status');
    assert.equal(interrupted.status,503);
    assert.equal(interrupted.headers.get('X-Flow-Session'),null);
    assert.equal(interrupted.headers.getSetCookie().length,0,'A temporary outage cannot clear the browser session');
    assert.deepEqual(await db.prepare('SELECT expires_at FROM sessions WHERE hash=?').bind(sessionHash).first(),originalSession);
    assert.equal((await read<FlowAccessStatus>('/auth/status',operator)).authenticated,true);
    availability=200;
    identity={...identity,panels:[{...panel,role:'superadmin'}]};
    assert.equal((await read<FlowAccessStatus>('/auth/status')).member?.panels[0].role,'superadmin');
    identity={...identity,subject:'unexpected'};
    assert.equal((await call('/jobs')).status,401);
    assert.equal((await call('/jobs')).status,401);
    assert.equal((await sql`SELECT enabled FROM panels WHERE id=${member.panels[0].id}`)[0].enabled,0);
    identity={...identity,subject:'member',grantId:randomUUID()};
    await signIn();
  });
  await t.test('sign-out preserves a connection, revocation and disconnect invalidate sessions',async()=>{
    const signedOut=memberCookie,previousRevocations=revocations;
    assert.equal((await call('/logout',{})).status,200);
    assert.equal(revocations,previousRevocations);
    assert.equal((await call('/connections',undefined,'GET',signedOut)).status,401);
    assert.equal((await sql`SELECT status FROM connections WHERE id=${member.connectionId}`)[0].status,'connected');
    identity={...identity,grantId:randomUUID()};
    await signIn();
    availability=403;
    assert.equal((await call('/jobs')).status,401);
    assert.equal((await read<FlowAccessStatus>('/auth/status')).authenticated,false);
    availability=200;
    identity={...identity,grantId:randomUUID()};
    await signIn();
    await sql`UPDATE connections SET status='reauthorize' WHERE id=${member.connectionId}`;
    assert.equal((await call('/jobs')).status,401,'stale Dashboard sessions cannot continue panel work');
    assert.equal((await call('/settings')).status,200,'stale Dashboard sessions can reach reconnect settings');
    const staleConnections=await read<{connections:{id:string;status:string}[];panels:{connection_id:string}[]}>('/connections');
    assert.deepEqual(staleConnections.connections.map(connection=>[connection.id,connection.status]),[[member.connectionId,'reauthorize']]);
    assert.ok(staleConnections.panels.every(panel=>panel.connection_id===member.connectionId));
    const reconnect=await call('/connect/start');
    assert.equal(reconnect.status,302,'stale Dashboard sessions can start OAuth reconnection');
    assert.equal(new URL(reconnect.headers.get('location')!).origin,issuer);
    assert.equal((await call('/connections/'+randomUUID(),undefined,'DELETE')).status,401,
      'stale Dashboard sessions cannot remove another connection');
    const before=revocations;
    const deleted=await call('/connections/'+member.connectionId,undefined,'DELETE');
    assert.equal((await deleted.json()).revoked,true);
    assert.equal(revocations,before+1);
    assert.equal((await call('/jobs')).status,401);
    const stored=await sql`SELECT tokens,status FROM connections WHERE id=${member.connectionId}`;
    assert.equal(stored[0].tokens,'');
    assert.equal(stored[0].status,'removed');
    const visible=await read<{connections:{id:string}[]}>('/connections',operator);
    assert.equal(visible.connections.some(connection=>connection.id===member.connectionId),false,
      'removed dashboard connections disappear from the Flow connection list');
    assert.equal((await call('/connections/'+member.connectionId,undefined,'DELETE')).status,401,
      'removing a connection also invalidates its stale session');
    assert.equal((await sql`SELECT status FROM connections WHERE id=${localId}`)[0].status,'connected');
    assert.equal((await call('/settings',undefined,'GET',operator)).status,200);
  });
  await t.test('installation profile requires its password and cannot modify panel identities',async()=>{
    assert.deepEqual(await read('/account/operator',operator),{username:credentials.username});
    const replacement=random();
    assert.equal((await call('/account/operator',{username:'installation-owner',password:'incorrect-password'},'POST',operator)).status,401);
    assert.equal((await call('/account/operator',{username:'installation-owner',password:credentials.password,newPassword:replacement},'POST',operator)).status,200);
    assert.deepEqual(await read('/account/operator',operator),{username:'installation-owner'});
    assert.equal((await call('/login',credentials)).status,401);
    assert.equal((await call('/login',{username:'installation-owner',password:replacement})).status,200);
  });
});
