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
import {flowGoogleRoutes} from '../src/server/flow-google';
import {generateKeyPair,exportJWK,SignJWT} from 'jose';
import {createHash} from 'node:crypto';
import {virtualPasskey} from './virtual-passkey';
import {passkeyUserHandle} from '../src/server/flow-passkeys';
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
    NILEFRAME_DASHBOARD_URL:issuer,AUTH_RESEND_KEY:'test-resend-key',AUTH_EMAIL_FROM:'Flow <flow@example.test>',
    AUTH_GOOGLE_ID:'flow-google-client',AUTH_GOOGLE_SECRET:'flow-google-secret'} as Env;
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
  app.use('/account/*',async(c,next)=>{c.set('member',member);c.set('session','fixture-session');await next();});
  app.route('/',flowEmailAuthRoutes);
  app.route('/',flowGoogleRoutes);

  let code='',accessEnabled=true,emails=0,liveEmail='member@example.test',mailStatus=200;
  const googleKeys=await generateKeyPair('RS256'),googleJwk=await exportJWK(googleKeys.publicKey);googleJwk.kid='fixture-google';
  let googleNonce='',pkce='',googleSubject='google-member',exchanges=0;
  const previous=globalThis.fetch;
  t.after(()=>{globalThis.fetch=previous;});
  globalThis.fetch=async(input,init)=>{
    const request=new Request(input,init),url=new URL(request.url);
    if(url.href==='https://www.googleapis.com/oauth2/v3/certs')return Response.json({keys:[googleJwk]});
    if(url.href==='https://oauth2.googleapis.com/token'){
      exchanges++;const body=new URLSearchParams(await request.text());
      assert.equal(body.get('client_id'),env.AUTH_GOOGLE_ID);assert.equal(body.get('client_secret'),env.AUTH_GOOGLE_SECRET);
      assert.equal(body.get('redirect_uri'),origin+'/api/auth/callback/google');
      assert.equal(createHash('sha256').update(body.get('code_verifier')!).digest('base64url'),pkce);
      return Response.json({id_token:await new SignJWT({email:'member@example.test',email_verified:true,nonce:googleNonce})
        .setProtectedHeader({alg:'RS256',kid:googleJwk.kid}).setSubject(googleSubject).setAudience(env.AUTH_GOOGLE_ID!)
        .setIssuer('https://accounts.google.com').setIssuedAt().setExpirationTime('5m').sign(googleKeys.privateKey)});
    }
    if(url.origin==='https://api.resend.com'){
      if(mailStatus!==200)return Response.json({error:'fixture rejection'},{status:mailStatus});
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

  await t.test('resend is bound to a live challenge and preserves the previous code on failed delivery',async()=>{
    await clearCooldown();await db.prepare('DELETE FROM flow_login_limit').run();
    const started=await call('/auth/password/start',{email:'member@example.test',password:'new-flow-test-password'});
    const jar=challengeCookie(started.cookie),oldCode=code;
    assert.equal((await call('/auth/password/resend',{})).response.status,401);
    assert.equal((await call('/auth/password/resend',{},jar)).response.status,429);
    await clearCooldown();mailStatus=403;
    try{assert.equal((await call('/auth/password/resend',{},jar)).response.status,503);}finally{mailStatus=200;}
    assert.equal((await call('/auth/password/verify',{code:oldCode},jar)).response.status,200,'A failed resend must not invalidate the prior code');
    await clearCooldown();
    const restart=await call('/auth/password/start',{email:'member@example.test',password:'new-flow-test-password'});
    const previous=challengeCookie(restart.cookie);await clearCooldown();
    const resent=await call('/auth/password/resend',{},previous);
    assert.equal(resent.response.status,200);
    assert.ok(challengeCookie(resent.cookie));
    assert.equal((await call('/auth/password/verify',{code},previous)).response.status,401,'Successful resend replaces the previous challenge');
    assert.equal((await call('/auth/password/verify',{code},challengeCookie(resent.cookie))).response.status,200);
    await db.prepare('DELETE FROM flow_login_limit').run();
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

  await t.test('signed Flow passkey registration, login, counter rejection and removal are account-scoped',async()=>{
    const device=virtualPasskey(origin,(await passkeyUserHandle('connection')).toString('base64url'));
    await clearCooldown();await db.prepare('DELETE FROM flow_login_limit').run();
    const email=await call('/account/passkeys/email',{});
    const registration=await call('/account/passkeys/register/options',{code},challengeCookie(email.cookie));
    assert.equal(registration.response.status,200);
    const options=registration.body.options as {challenge:string};
    const registered=await call('/account/passkeys/register/verify',{challengeId:registration.body.challengeId,name:'Fixture device',response:device.registration(options.challenge)});
    assert.equal(registered.response.status,200);
    const listing=await call('/account/passkeys');
    const keys=listing.body.keys as {id:string;name:string}[];
    assert.equal(keys.length,1);assert.equal(keys[0].name,'Fixture device');
    assert.ok(!JSON.stringify(listing.body).includes('public_key'));
    async function nativeProof(counter:number,wrongOrigin=false){
      await clearCooldown();await db.prepare('DELETE FROM flow_login_limit').run();
      const started=await call('/auth/passkey/options',{}),challenge=(started.body.options as {challenge:string}).challenge;
      const cookie=started.cookie.find(value=>value.startsWith('__Host-flow-passkey='))!.split(';')[0];
      return call('/auth/passkey/verify',{challengeId:started.body.challengeId,response:device.assertion(challenge,counter,wrongOrigin?'https://other.example.test':origin)},cookie);
    }
    const signed=await nativeProof(1);
    assert.equal(signed.response.status,200);assert.equal(signed.body.challengeRequired,true);
    assert.ok(!signed.cookie.some(value=>value.startsWith('__Host-nileframe-flow=')));
    const passkeyFactor='GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    await db.prepare("UPDATE flow_auth_accounts SET totp_secret=?,totp_counter=NULL WHERE connection_id='connection'")
      .bind(await seal(env,{secret:passkeyFactor},'flow-totp:connection')).run();
    assert.equal((await call('/auth/password/verify',{code},challengeCookie(signed.cookie))).response.status,401);
    assert.equal((await call('/auth/password/verify',{code,authenticator:flowAuthenticator(passkeyFactor,'member@example.test').generate()},challengeCookie(signed.cookie))).body.authenticated,true);
    await db.prepare("UPDATE flow_auth_accounts SET totp_secret=NULL,totp_counter=NULL WHERE connection_id='connection'").run();
    assert.notEqual((await nativeProof(1)).response.status,200,'A stale nonzero signature counter cannot sign in.');
    assert.notEqual((await nativeProof(2,true)).response.status,200,'A signed assertion from another origin is rejected.');
    const revoked=await nativeProof(2);accessEnabled=false;
    assert.equal((await call('/auth/password/verify',{code},challengeCookie(revoked.cookie))).response.status,401);
    accessEnabled=true;await db.prepare("UPDATE connections SET status='connected' WHERE id='connection'").run();
    const pending=await nativeProof(3);assert.equal(pending.response.status,200);
    const pendingCode=code;
    await db.prepare("INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('passkey-foreign',?,'foreign','Foreign','unused',0)").bind(issuer).run();
    await db.prepare("INSERT INTO flow_auth_accounts(connection_id,email,created_at,updated_at) VALUES('passkey-foreign','foreign@example.test',0,0)").run();
    const foreignKey=random();
    await db.prepare("INSERT INTO flow_passkeys(id,connection_id,slot,name,rp_id,credential_id,public_key,counter,created_at) VALUES(?,'passkey-foreign',1,'Foreign','flow.example.test','foreign-credential','unused',0,0)").bind(foreignKey).run();
    await clearCooldown();const remove=await call('/account/passkeys/email',{});
    assert.equal((await call('/account/passkeys/remove',{id:foreignKey,code},challengeCookie(remove.cookie))).response.status,404);
    assert.equal(await db.prepare('SELECT count(*)::int AS n FROM flow_passkeys WHERE id=?').bind(foreignKey).first('n'),1);
    assert.equal((await call('/account/passkeys')).body.keys instanceof Array,true);
    await clearCooldown();const own=await call('/account/passkeys/email',{});
    assert.equal((await call('/account/passkeys/remove',{id:keys[0].id,code},challengeCookie(own.cookie))).response.status,200);
    const denied=await call('/auth/password/verify',{code:pendingCode},challengeCookie(pending.cookie));
    assert.notEqual(denied.response.status,200,'Removing a credential invalidates its pending sign-in.');
    assert.ok(!denied.cookie.some(value=>value.startsWith('__Host-nileframe-flow=')));
    assert.deepEqual((await call('/account/passkeys')).body.keys,[]);
  });

  await t.test('Google state is browser-bound, one-use and requires Flow email proof before binding or session creation',async()=>{
    await clearCooldown();await db.prepare('DELETE FROM flow_login_limit').run();
    const started=await call('/auth/google/start',{}),target=new URL(String(started.body.url));
    googleNonce=target.searchParams.get('nonce')!;pkce=target.searchParams.get('code_challenge')!;
    const jar=started.cookie.find(value=>value.startsWith('__Host-flow-google-state='))!.split(';')[0];
    const path='/auth/callback/google?'+new URLSearchParams({state:target.searchParams.get('state')!,code:'fixture-code'});
    const before=exchanges;
    const wrong=await app.request(origin+path,{headers:{cookie:'__Host-flow-google-state=wrong-browser'}},env);
    assert.equal(wrong.headers.get('location'),'/?flowGoogle=failed');assert.equal(exchanges,before);
    const callback=await app.request(origin+path,{headers:{cookie:jar}},env);
    assert.equal(callback.headers.get('location'),'/?flowGoogle=verify');
    assert.ok(!callback.headers.getSetCookie().some(value=>value.startsWith('__Host-nileframe-flow=')));
    assert.equal(await db.prepare("SELECT google_subject FROM flow_auth_accounts WHERE connection_id='connection'").first('google_subject'),null);
    const replay=await app.request(origin+path,{headers:{cookie:jar}},env);
    assert.equal(replay.headers.get('location'),'/?flowGoogle=failed');assert.equal(exchanges,before+1);
    const proof=challengeCookie(callback.headers.getSetCookie());
    const verified=await call('/auth/password/verify',{code},proof);
    assert.equal(verified.body.authenticated,true);
    assert.equal(await db.prepare("SELECT google_subject FROM flow_auth_accounts WHERE connection_id='connection'").first('google_subject'),googleSubject);
    assert.equal((await call('/auth/password/verify',{code},proof)).response.status,401);
    await clearCooldown();googleSubject='different-google-subject';
    const another=await call('/auth/google/start',{}),otherUrl=new URL(String(another.body.url));
    googleNonce=otherUrl.searchParams.get('nonce')!;pkce=otherUrl.searchParams.get('code_challenge')!;
    const otherJar=another.cookie.find(value=>value.startsWith('__Host-flow-google-state='))!.split(';')[0];
    const rejected=await app.request(origin+'/auth/callback/google?'+new URLSearchParams({state:otherUrl.searchParams.get('state')!,code:'fixture-code'}),{headers:{cookie:otherJar}},env);
    assert.equal(rejected.headers.get('location'),'/?flowGoogle=failed');
    assert.equal(await db.prepare("SELECT google_subject FROM flow_auth_accounts WHERE connection_id='connection'").first('google_subject'),'google-member');
    googleSubject='google-member';
    async function nextProof(){
      await clearCooldown();await db.prepare('DELETE FROM flow_login_limit').run();
      const start=await call('/auth/google/start',{}),url=new URL(String(start.body.url));
      googleNonce=url.searchParams.get('nonce')!;pkce=url.searchParams.get('code_challenge')!;
      const cookie=start.cookie.find(value=>value.startsWith('__Host-flow-google-state='))!.split(';')[0];
      const response=await app.request(origin+'/auth/callback/google?'+new URLSearchParams({state:url.searchParams.get('state')!,code:'fixture-code'}),{headers:{cookie}},env);
      assert.equal(response.headers.get('location'),'/?flowGoogle=verify');
      return challengeCookie(response.headers.getSetCookie());
    }
    const factorSecret='GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    await db.prepare("UPDATE flow_auth_accounts SET totp_secret=?,totp_counter=NULL WHERE connection_id='connection'")
      .bind(await seal(env,{secret:factorSecret},'flow-totp:connection')).run();
    const factored=await nextProof();
    assert.equal((await call('/auth/password/verify',{code},factored)).response.status,401);
    assert.equal((await call('/auth/password/verify',{code,authenticator:flowAuthenticator(factorSecret,'member@example.test').generate()},factored)).body.authenticated,true);
    await db.prepare("UPDATE flow_auth_accounts SET totp_secret=NULL,totp_counter=NULL WHERE connection_id='connection'").run();
    const revoked=await nextProof();accessEnabled=false;
    const denied=await call('/auth/password/verify',{code},revoked);
    assert.equal(denied.response.status,401);
    assert.ok(!denied.cookie.some(value=>value.startsWith('__Host-nileframe-flow=')));
    accessEnabled=true;await db.prepare("UPDATE connections SET status='connected' WHERE id='connection'").run();
  });

  await t.test('all email challenges reject provider failure and release failed-send cooldowns',async()=>{
    for(const path of ['/auth/password/start','/account/password/start','/account/authenticator/email','/account/passkeys/email']){
      await clearCooldown();
      const before=await db.prepare('SELECT count(*)::int n FROM flow_auth_challenges').first<number>('n');
      mailStatus=403;
      try{
        const failed=await call(path,path==='/auth/password/start'?{email:'member@example.test'}:{});
        assert.equal(failed.response.status,503,path);
        assert.match(String(failed.body.error),/sender or recipient/);
        assert.equal(challengeCookie(failed.cookie),'');
        assert.equal(await db.prepare('SELECT count(*)::int n FROM flow_auth_challenges').first<number>('n'),before);
        assert.equal(await db.prepare("SELECT last_email_at FROM flow_auth_accounts WHERE connection_id='connection'").first('last_email_at'),null);
      }finally{mailStatus=200;}
      const retried=await call(path,path==='/auth/password/start'?{email:'member@example.test'}:{});
      assert.equal(retried.response.status,200,path);assert.ok(challengeCookie(retried.cookie));
    }
  });
  await t.test('profile names are owned by the signed-in Flow account without altering panel identity',async()=>{
    const before=await db.prepare("SELECT subject,name FROM connections WHERE id='connection'").first();
    const saved=await call('/account/profile',{name:'  Flow Display Name  '});
    assert.equal(saved.response.status,200);assert.deepEqual(saved.body,{name:'Flow Display Name'});
    assert.equal((await call('/account/auth')).body.name,'Flow Display Name');
    assert.deepEqual(await db.prepare("SELECT subject,name FROM connections WHERE id='connection'").first(),before);
    for(const input of [{name:''},{name:'x'.repeat(121)},{name:'unsafe\u0000name'},{name:'Name',connectionId:'other'},{name:'Name',role:'superadmin'}])
      assert.equal((await call('/account/profile',input)).response.status,400);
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
