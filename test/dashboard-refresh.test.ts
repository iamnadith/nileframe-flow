import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {HTTPException} from 'hono/http-exception';
import {connect,database} from '../src/server/database';
import {dashboardTokens,DashboardAuthorizationError,getSettings,saveSettings} from '../src/server/connections';
import {digest,now,seal} from '../src/server/security';
import {app} from '../src/server/index';
import type {Env} from '../src/server/types';

test('Dashboard rotating grants preserve authorization boundaries through failures',async t=>{
 assert.ok(process.env.TEST_DATABASE_URL);
 const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='refresh_'+crypto.randomUUID().replaceAll('-','');
 await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
 const db=database(url.href,12),migration=connect(url.href);
 t.after(async()=>{await db.close();await migration.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
 await migration`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
 for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())await migration.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
 const env={DB:db,ENCRYPTION_KEY:'a'.repeat(64),PUBLIC_ORIGIN:'https://flow.example.test',NILEFRAME_DASHBOARD_URL:'https://hub.example.test'} as Env;
 await saveSettings(env,{dashboard:env.NILEFRAME_DASHBOARD_URL!,clientId:'nf_client_'+'b'.repeat(32),clientSecret:'s'.repeat(43)});
 async function install(token='old',clientId:string|null=null){
  await db.prepare("INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at,flow_client_id) VALUES('fixture',?,'user','Fixture',?,0,?) ON CONFLICT(id) DO UPDATE SET status='connected',tokens=excluded.tokens,expires_at=0,refresh_lock=NULL,refresh_until=NULL,flow_client_id=excluded.flow_client_id")
   .bind(env.NILEFRAME_DASHBOARD_URL!,await seal(env,{access_token:token,refresh_token:'refresh-'+token},'connection:fixture'),clientId).run();
 }
 const status=()=>db.prepare("SELECT status,refresh_lock FROM connections WHERE id='fixture'").first<{status:string;refresh_lock:string|null}>();
 const fresh=()=>Response.json({access_token:'new',refresh_token:'replacement',expires_in:900});
 function failingEnv(fail:(query:string)=>boolean,afterWrite=false):Env{
  return {...env,DB:{...db,prepare:(query:string)=>{
   const statement=db.prepare(query);
   if(!fail(query))return statement;
   return {...statement,bind:(...values:Parameters<typeof statement.bind>)=>{
    const bound=statement.bind(...values);
    return {run:async()=>{if(afterWrite)await bound.run();throw new Error('Injected database outage');},first:async()=>{throw new Error('Injected database outage');},all:async()=>{throw new Error('Injected database outage');}};
   },first:async()=>{throw new Error('Injected preflight outage');}};
  }} as Env['DB']};
 }
 await t.test('preflight database failure never sends refresh or invalidates connection',async()=>{
  await install();const original=globalThis.fetch;let requests=0;
  globalThis.fetch=async()=>{requests++;return fresh();};
  try{await assert.rejects(dashboardTokens(failingEnv(q=>q==='SELECT value FROM settings WHERE id=1'),'fixture'));assert.equal(requests,0);assert.equal((await status())?.status,'connected');assert.equal((await status())?.refresh_lock,null);}finally{globalThis.fetch=original;}
 });
 await t.test('changed Flow client invalidates stale grant and is visible in the connection list',async()=>{
  await install('old','nf_client_'+'c'.repeat(32));const original=globalThis.fetch;let requests=0;globalThis.fetch=async()=>{requests++;return fresh();};
  try{await assert.rejects(dashboardTokens(env,'fixture'),DashboardAuthorizationError);assert.equal(requests,0);assert.equal((await status())?.status,'reauthorize');}
  finally{globalThis.fetch=original;}
 });
 await t.test('parallel instances rotate once and use the same replacement',async()=>{
  await install();const original=globalThis.fetch;let requests=0;globalThis.fetch=async()=>{requests++;return fresh();};
  try{const results=await Promise.all(Array.from({length:6},()=>dashboardTokens(env,'fixture')));assert.equal(requests,1);assert.ok(results.every(value=>value.token==='new'));}finally{globalThis.fetch=original;}
 });
 await t.test('transient persistence failure retries the write not the rotating POST',async()=>{
  await install();const original=globalThis.fetch;let requests=0,failures=0;globalThis.fetch=async()=>{requests++;return fresh();};
  try{const flaky=failingEnv(q=>q.startsWith('UPDATE connections SET tokens=')&&failures++===0);assert.equal((await dashboardTokens(flaky,'fixture')).token,'new');assert.equal(requests,1);assert.equal((await status())?.status,'connected');}finally{globalThis.fetch=original;}
 });
 await t.test('unknown database write response recognizes its already saved pair',async()=>{
  await install();const original=globalThis.fetch;let requests=0,failures=0;globalThis.fetch=async()=>{requests++;return fresh();};
  try{const flaky=failingEnv(q=>q.startsWith('UPDATE connections SET tokens=')&&failures++===0,true);assert.equal((await dashboardTokens(flaky,'fixture')).token,'new');assert.equal(requests,1);}finally{globalThis.fetch=original;}
 });
 await t.test('ambiguous lost responses and invalid grants require sign-in, while Dashboard 5xx retries safely',async()=>{
  const original=globalThis.fetch;
  try{for(const response of ['network','invalid','server']){
   await install();let requests=0;globalThis.fetch=async()=>{requests++;if(response==='network')throw Error('Lost response');return Response.json({error:response==='invalid'?'invalid_grant':'temporarily_unavailable'},{status:response==='invalid'?400:503});};
   if(response==='server'){
    for(let attempt=0;attempt<2;attempt++)await assert.rejects(dashboardTokens(env,'fixture'),(error:unknown)=>error instanceof HTTPException&&error.status===503);
    assert.equal(requests,2);assert.equal((await status())?.status,'connected');assert.equal((await status())?.refresh_lock,null);
   }else{
    await assert.rejects(dashboardTokens(env,'fixture'),DashboardAuthorizationError);
    await assert.rejects(dashboardTokens(env,'fixture'),DashboardAuthorizationError);assert.equal(requests,1);assert.equal((await status())?.status,'reauthorize');
   }
  }}finally{globalThis.fetch=original;}
 });
 await t.test('invalid Flow client credentials do not disable each user connection',async()=>{
  await install();const original=globalThis.fetch;let requests=0;globalThis.fetch=async()=>{requests++;return Response.json({error:'invalid_client'},{status:401});};
  try{await assert.rejects(dashboardTokens(env,'fixture'),(error:unknown)=>error instanceof HTTPException&&error.status===503&&/application credentials/.test(error.message));
   assert.equal(requests,1);assert.equal((await status())?.status,'connected');assert.equal((await status())?.refresh_lock,null);
  }finally{globalThis.fetch=original;}
 });
 await t.test('unreadable error responses preserve the connected account',async()=>{
  await install();const original=globalThis.fetch;globalThis.fetch=async()=>new Response(new ReadableStream({start(controller){controller.error(new Error('read failed'));}}),{status:503});
  try{await assert.rejects(dashboardTokens(env,'fixture'),(error:unknown)=>error instanceof HTTPException&&error.status===503);
   assert.equal((await status())?.status,'connected');assert.equal((await status())?.refresh_lock,null);
  }finally{globalThis.fetch=original;}
 });
 await t.test('concurrent reconnect wins a successful old refresh',async()=>{
  await install();const original=globalThis.fetch;globalThis.fetch=async()=>{await install('callback');await db.prepare("UPDATE connections SET expires_at=? WHERE id='fixture'").bind(now()+900).run();return fresh();};
  try{assert.equal((await dashboardTokens(env,'fixture')).token,'callback');assert.equal((await status())?.status,'connected');}finally{globalThis.fetch=original;}
 });
 await t.test('concurrent reconnect survives an old rejected refresh',async()=>{
  await install();const original=globalThis.fetch;globalThis.fetch=async()=>{await install('callback');await db.prepare("UPDATE connections SET expires_at=? WHERE id='fixture'").bind(now()+900).run();throw Error('Old request failed');};
  try{assert.equal((await dashboardTokens(env,'fixture')).token,'callback');assert.equal((await status())?.status,'connected');}finally{globalThis.fetch=original;}
 });
 await t.test('optional deletion enrollment binds the client, scope and one-time callback',async t=>{
  const original=globalThis.fetch,hub=env.NILEFRAME_DASHBOARD_URL!,previous=await getSettings(env);
  t.after(()=>{globalThis.fetch=original;});
  assert.ok(previous?.clientId);
  const baseline='profile email panels:read media:upload media:metadata offline_access',elevated=baseline+' media:delete';
  await db.prepare('INSERT INTO sessions(hash,expires_at) VALUES(?,?)').bind(await digest('fixture'),now()+600).run();
  const call=(path:string)=>app.request(env.PUBLIC_ORIGIN+'/api/connect/'+path,{headers:{Cookie:'__Host-nileframe-flow=fixture'}},env);
  const begin=async(extra='')=>{
   const response=await call('start'+extra);
   assert.equal(response.status,302);
   return new URL(response.headers.get('location')!);
  };
  const callback=(target:URL)=>call('callback?'+new URLSearchParams({iss:hub,state:target.searchParams.get('state')!,code:'c'.repeat(43)}));
  let client=previous.clientId,scope=elevated,redemptions=0,identityReads=0;
  const revoked:string[]=[];
  globalThis.fetch=async(input,init)=>{
   const url=String(input);
   if(url===hub+'/.well-known/oauth-authorization-server')return Response.json({issuer:hub,token_endpoint:hub+'/api/v1/oauth/token'});
   if(url===hub+'/api/v1/applications/enrollment'||url===hub+'/api/v1/oauth/token'){
    redemptions++;
    const form=new URLSearchParams(String(init?.body));
    assert.equal(form.get('code_verifier')?.length,43);
    assert.equal(form.has('client_secret'),url.endsWith('/token'));
    return Response.json({clientId:client,clientSecret:'r'.repeat(43),dashboardUrl:hub,scope,access_token:'access-'+redemptions,refresh_token:'refresh-'+redemptions,expires_in:900});
   }
   if(url===hub+'/api/v1/oauth/revoke'){
    revoked.push(new URLSearchParams(String(init?.body)).get('token')??'');
    return new Response(null,{status:200});
   }
   if(url===hub+'/api/v1/me'){identityReads++;return Response.json({sub:'connected-user',name:'Account'});}
   if(url===hub+'/api/v1/panels')return Response.json({panels:[]});
   throw new Error('Unexpected request');
  };
  assert.equal((await call('start?permission=invalid')).status,400);
  assert.equal((await call('start?permission=media-delete&permission=media-delete')).status,400);
  const standard=await begin();
  assert.equal(standard.pathname,'/oauth/authorize');
  assert.equal(standard.searchParams.get('scope'),baseline);
  assert.equal(standard.searchParams.get('client_id'),previous.clientId);
  assert.equal((await callback(standard)).status,409,'reject an unexpected delete grant');
  const upgrade=await begin('?permission=media-delete');
  assert.equal(upgrade.pathname,'/applications/connect');
  assert.equal(upgrade.searchParams.get('instance_id'),previous.instanceId);
  assert.equal(upgrade.searchParams.get('scope'),elevated);
  client='nf_client_'+'d'.repeat(32);
  assert.equal((await callback(upgrade)).status,409);
  assert.deepEqual(await getSettings(env),previous);
  client=previous.clientId;
  assert.equal((await callback(upgrade)).status,400);
  assert.equal(redemptions,2);
  assert.equal(identityReads,0);
  const accepted=await begin('?permission=media-delete');
  assert.equal((await callback(accepted)).status,302);
  assert.deepEqual(await getSettings(env),{...previous,clientSecret:'r'.repeat(43)});
  assert.equal(identityReads,1);
  scope=baseline;
  const reconnect=await begin();
  assert.equal(reconnect.searchParams.get('scope'),baseline);
  assert.equal((await callback(reconnect)).status,302);
  assert.deepEqual(revoked,['refresh-3'],'replacing an operator grant must retire only the previous authorization');
  const stale=await begin('?permission=media-delete');
  await saveSettings(env,{...previous,clientId:'nf_client_'+'f'.repeat(32)});
  assert.equal((await callback(stale)).status,400);
  assert.equal(redemptions,4);
 });
});
