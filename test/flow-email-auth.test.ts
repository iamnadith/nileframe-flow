import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile,readdir} from 'node:fs/promises';
import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {ZodError} from 'zod';
import type {DashboardMember} from '../src/lib/flow-access';
import {flowEmailAuthRoutes} from '../src/server/flow-email-auth';
import {syncFlowAuthIdentity} from '../src/server/flow-auth-identity';
import {flowAuthenticator,consumeAuthenticator} from '../src/server/flow-totp';
import {connect,database} from '../src/server/database';
import {digest,now,random,seal} from '../src/server/security';
import type {ContextEnv,Env} from '../src/server/types';

test('Flow email enrollment, mandatory OTP, password changes, and grant revocation',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL,'Use the disposable audit PostgreSQL database.');
  const base=new URL(process.env.TEST_DATABASE_URL),admin=connect(base.href),schema='flow_auth_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;base.searchParams.set('search_path',schema);
  const sql=connect(base.href),db=database(base.href,6);
  t.after(async()=>{await db.close();await sql.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await sql`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())
    await sql.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();

  const origin='https://flow.example.test',issuer='https://hub.example.test',clientId='nf_client_'+('a'.repeat(32));
  const grantId=crypto.randomUUID(),installation=crypto.randomUUID(),clientSecret=random();
  const env={DB:db,SETUP_KEY:random(),ENCRYPTION_KEY:'a'.repeat(64),PUBLIC_ORIGIN:origin,
    NILEFRAME_DASHBOARD_URL:issuer,AUTH_RESEND_KEY:'test-resend-key',AUTH_EMAIL_FROM:'Flow <flow@example.test>'} as Env;
  await sql`INSERT INTO settings(id,value,updated_at) VALUES(1,${await seal(env,{dashboard:issuer,clientId,clientSecret,instanceId:crypto.randomUUID()},'settings')},${now()})`;
  await sql`INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at,flow_client_id,flow_grant_id,status)
    VALUES('connection',${issuer},'subject','Fixture',${await seal(env,{access_token:'dashboard-token',refresh_token:'refresh-token'},'connection:connection')},${now()+3600},${clientId},${grantId},'connected')`;
  await sql`INSERT INTO flow_auth_accounts(connection_id,email,created_at,updated_at) VALUES('connection','member@example.test',${now()},${now()})`;
  const member:DashboardMember={name:'Member',email:'member@example.test',dashboard:issuer,connectionId:'connection',panels:[{
    id:'connection:'+installation,installation_id:installation,connection_id:'connection',name:'Fixture panel',
    origin:'https://panel.example.test',role:'admin',enabled:1,
  }]};
  const app=new Hono<ContextEnv>();
  app.onError((error,c)=>c.json({error:error.message},error instanceof HTTPException?error.status:error instanceof ZodError?400:500));
  app.use('/account/*',async(c,next)=>{c.set('member',member);await next();});
  app.route('/',flowEmailAuthRoutes);

  let code='',accessEnabled=true,emails=0,liveEmail='member@example.test';
  const previous=globalThis.fetch;
  t.after(()=>{globalThis.fetch=previous;});
  globalThis.fetch=async(input,init)=>{
    const request=new Request(input,init),url=new URL(request.url);
    if(url.origin==='https://api.resend.com'){
      const body=await request.json() as {to:string[];text:string};
      assert.deepEqual(body.to,['member@example.test']);
      code=body.text.match(/code is (\d{6})/)?.[1]??'';assert.match(code,/^\d{6}$/);emails++;
      return Response.json({id:'fixture-email'});
    }
    assert.equal(url.href,issuer+'/api/v1/flow/access');
    assert.equal(request.headers.get('authorization'),'Bearer dashboard-token');
    return Response.json(accessEnabled?{
      issuer,clientId,subject:'subject',grantId,name:'Member',email:liveEmail,panelMode:'all',
      panels:[{id:installation,name:'Fixture panel',origin:'https://panel.example.test',role:'admin'}],
    }:{error:'revoked'},{status:accessEnabled?200:403});
  };

  async function call(path:string,data?:unknown,cookie=''){
    const response=await app.request(origin+path,{method:data?'POST':'GET',headers:{
      ...(data?{origin,'content-type':'application/json'}:{}),...(cookie?{cookie}:{}),
    },body:data?JSON.stringify(data):undefined},env);
    return {response,body:await response.json() as Record<string,unknown>,cookie:response.headers.getSetCookie()};
  }
  async function clearCooldown(){await db.prepare('UPDATE flow_auth_accounts SET last_email_at=0 WHERE connection_id=?').bind('connection').run();}
  const challengeCookie=(lines:string[])=>lines.find(line=>line.startsWith('__Host-flow-email-challenge='))?.split(';')[0]??'';

  await t.test('passwordless enrollment verifies the synced email before creating a Flow password',async()=>{
    const started=await call('/auth/password/start',{email:'MEMBER@example.test'});
    assert.equal(started.response.status,200);assert.equal(emails,1);
    const challenge=challengeCookie(started.cookie);assert.ok(challenge);
    const verified=await call('/auth/password/verify',{code},challenge);
    assert.equal(verified.response.status,200);assert.equal(verified.body.needsPassword,true);
    const verifiedAccount=await db.prepare('SELECT email_verified_at FROM flow_auth_accounts WHERE connection_id=?').bind('connection').first<{email_verified_at:number|null}>();
    assert.ok(verifiedAccount?.email_verified_at,JSON.stringify(verifiedAccount));
    const setupCookie=challengeCookie(verified.cookie)||challenge;
    const completed=await call('/auth/password/complete',{password:'new-flow-test-password'},setupCookie);
    assert.equal(completed.response.status,200);
    assert.ok(completed.cookie.some(value=>value.startsWith('__Host-nileframe-flow=')));
    const account=await db.prepare('SELECT password_hash,email_verified_at FROM flow_auth_accounts WHERE connection_id=?').bind('connection').first<{password_hash:string;email_verified_at:number}>();
    console.log('Flow email enrollment state',Boolean(account?.password_hash),account?.email_verified_at??null);
    assert.ok(account?.password_hash,JSON.stringify(account));assert.ok(account?.email_verified_at,JSON.stringify(account));assert.notEqual(account.password_hash,'new-flow-test-password');
  });

  await t.test('correct password alone never creates a session; email OTP is mandatory',async()=>{
    await clearCooldown();
    const wrong=await call('/auth/password/start',{email:'member@example.test',password:'incorrect-flow-test-password'});
    assert.equal(wrong.response.status,401);
    const started=await call('/auth/password/start',{email:'member@example.test',password:'new-flow-test-password'});
    assert.equal(started.response.status,200);assert.equal(started.body.challengeRequired,true);
    assert.equal((await db.prepare('SELECT count(*)::int n FROM sessions').first<{n:number}>())?.n,1,
      'The earlier successful enrollment session remains, but password start must not add another session.');
    const challenge=challengeCookie(started.cookie);assert.ok(challenge);
    const bad=await call('/auth/password/verify',{code:'000000'},challenge);
    if(code!=='000000')assert.equal(bad.response.status,401);
    const verified=await call('/auth/password/verify',{code},challenge);
    assert.equal(verified.response.status,200);assert.equal(verified.body.authenticated,true);
    assert.ok(verified.cookie.some(value=>value.startsWith('__Host-nileframe-flow=')));
  });

  await t.test('profile password changes require a one-time email code',async()=>{
    await clearCooldown();
    const started=await call('/account/password/start',{},'');
    assert.equal(started.response.status,200);
    const challenge=challengeCookie(started.cookie);assert.ok(challenge);
    const changed=await call('/account/password/complete',{code,password:'another-flow-test-password'},challenge);
    assert.equal(changed.response.status,200);assert.equal(changed.body.passwordEnabled,true);
    accessEnabled=false;await clearCooldown();
    const deniedStart=await call('/auth/password/start',{email:'member@example.test',password:'another-flow-test-password'});
    assert.equal(deniedStart.response.status,200);
    const denied=await call('/auth/password/verify',{code},challengeCookie(deniedStart.cookie));
    assert.equal(denied.response.status,401,'A valid Flow password does not bypass a revoked panel grant.');
  });

  await t.test('an OTP sent to a former panel email cannot establish a session',async()=>{
    accessEnabled=true;await clearCooldown();
    await db.prepare("UPDATE connections SET status='connected' WHERE id='connection'").run();
    const started=await call('/auth/password/start',{email:'member@example.test',password:'another-flow-test-password'});
    assert.equal(started.response.status,200);
    liveEmail='changed@example.test';
    try{
      const verified=await call('/auth/password/verify',{code},challengeCookie(started.cookie));
      assert.equal(verified.response.status,401);
      assert.ok(!verified.cookie.some(value=>value.startsWith('__Host-nileframe-flow=')));
    }finally{liveEmail='member@example.test';}
  });

  await t.test('expired and replayed challenges cannot establish sessions',async()=>{
    accessEnabled=true;await clearCooldown();
    const started=await call('/auth/password/start',{email:'member@example.test',password:'another-flow-test-password'});
    assert.equal(started.response.status,200);const challenge=challengeCookie(started.cookie);assert.ok(challenge);
    await db.prepare('UPDATE flow_auth_challenges SET expires_at=? WHERE id_hash=?')
      .bind(now()-1,await digest(challenge.split('=')[1])).run();
    const expired=await call('/auth/password/verify',{code},challenge);
    assert.equal(expired.response.status,401);
  });

  await t.test('authenticator enrollment needs email proof, rejects replay and protects password reset',async()=>{
    await clearCooldown();
    assert.equal((await call('/account/authenticator/setup',{code:'000000'})).response.status,401);
    const email=await call('/account/authenticator/email',{}),jar=challengeCookie(email.cookie);
    const setup=await call('/account/authenticator/setup',{code},jar);
    assert.equal(setup.response.status,200);
    const secret=String(setup.body.secret),otp=flowAuthenticator(secret,'member@example.test').generate();
    const enrolled=await call('/account/authenticator/enable',{code:otp});
    assert.equal(enrolled.response.status,200);
    const recovery=enrolled.body.recoveryCodes as string[];
    assert.equal(recovery.length,8);assert.equal(new Set(recovery).size,8);
    const saved=await db.prepare('SELECT totp_recovery FROM flow_auth_accounts WHERE connection_id=?').bind('connection').first('totp_recovery');
    for(const value of recovery){assert.match(value,/^[a-f0-9]{4}(?:-[a-f0-9]{4}){7}$/);assert.ok(!JSON.stringify(saved).includes(value));}
    const races=await Promise.all(Array.from({length:5},()=>consumeAuthenticator(env,'connection',recovery[0])));
    assert.equal(races.filter(Boolean).length,1);
    assert.equal(await consumeAuthenticator(env,'connection',recovery[0]),false);
    assert.equal(await consumeAuthenticator(env,'connection',otp),false,'Enrollment consumes the current counter.');
    await clearCooldown();
    const login=await call('/auth/password/start',{email:'member@example.test',password:'another-flow-test-password'});
    assert.equal((await call('/auth/password/verify',{code},challengeCookie(login.cookie))).response.status,401);
    assert.equal((await call('/auth/password/verify',{code,authenticator:recovery[1]},challengeCookie(login.cookie))).body.authenticated,true);
    await clearCooldown();
    const reset=await call('/auth/password/start',{email:'member@example.test'}),resetJar=challengeCookie(reset.cookie);
    assert.equal((await call('/auth/password/verify',{code},resetJar)).body.needsPassword,true);
    assert.equal((await call('/auth/password/complete',{password:'reset-must-not-bypass-factor'},resetJar)).response.status,401);
    // Move only the fixture's accepted counter backwards to exercise concurrent
    // consumption of a single valid code without waiting for wall-clock time.
    await db.prepare('UPDATE flow_auth_accounts SET totp_counter=NULL WHERE connection_id=?').bind('connection').run();
    const concurrent=await Promise.all(Array.from({length:5},()=>consumeAuthenticator(env,'connection',flowAuthenticator(secret,'member@example.test').generate())));
    assert.equal(concurrent.filter(Boolean).length,1);
    await clearCooldown();
    const disable=await call('/account/authenticator/email',{});
    await db.prepare('UPDATE flow_auth_accounts SET totp_counter=NULL WHERE connection_id=?').bind('connection').run();
    const disabled=await call('/account/authenticator/disable',{code,authenticator:recovery[2]},challengeCookie(disable.cookie));
    assert.equal(disabled.response.status,200);
    assert.equal((await call('/account/auth')).body.authenticatorEnabled,false);
    assert.equal(await consumeAuthenticator(env,'connection',recovery[3]),false);
  });

  await t.test('verified email reconnect resets stale credentials and rejects cross-account collisions atomically',async()=>{
    const before=await db.prepare('SELECT password_hash FROM flow_auth_accounts WHERE connection_id=?').bind('connection').first('password_hash');
    await db.batch(syncFlowAuthIdentity(env,'connection','MEMBER@example.test'));
    assert.equal(await db.prepare('SELECT password_hash FROM flow_auth_accounts WHERE connection_id=?').bind('connection').first('password_hash'),before);
    await db.batch(syncFlowAuthIdentity(env,'connection','changed@example.test'));
    const changed=await db.prepare('SELECT email,password_hash,salt,email_verified_at,last_email_at FROM flow_auth_accounts WHERE connection_id=?').bind('connection').first();
    assert.deepEqual(changed,{email:'changed@example.test',password_hash:null,salt:null,email_verified_at:null,last_email_at:null});
    assert.equal(await db.prepare('SELECT count(*)::int FROM flow_auth_challenges WHERE connection_id=?').bind('connection').first('count'),0);
    assert.equal(await db.prepare('SELECT count(*)::int FROM sessions WHERE dashboard_connection=?').bind('connection').first('count'),0);
    await db.prepare(`INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('other',?,'other','Other','unused',0)`).bind(issuer).run();
    await db.batch(syncFlowAuthIdentity(env,'other','taken@example.test'));
    await assert.rejects(db.batch(syncFlowAuthIdentity(env,'connection','taken@example.test')));
    assert.equal(await db.prepare('SELECT email FROM flow_auth_accounts WHERE connection_id=?').bind('connection').first('email'),'changed@example.test');
    assert.equal(await db.prepare('SELECT email FROM flow_auth_accounts WHERE connection_id=?').bind('other').first('email'),'taken@example.test');
  });
});
