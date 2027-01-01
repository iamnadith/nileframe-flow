import {randomInt,scrypt,timingSafeEqual} from 'node:crypto';
import type {Context} from 'hono';
import {deleteCookie,getCookie,setCookie} from 'hono/cookie';
import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import {memberAuthorization} from './dashboard-access';
import {boundedJson,digest,now,random,stableToken} from './security';
import {prepareSession} from './sessions';
import {consumeAuthenticator,prepareAuthenticator,enableAuthenticator} from './flow-totp';
import {beginFlowRegistration,finishFlowRegistration,beginFlowAuthentication,finishFlowAuthentication} from './flow-passkeys';
import type {ContextEnv,Env} from './types';

type Ctx=Context<ContextEnv>;
type Account={connection_id:string;email:string;password_hash:string|null;salt:string|null;email_verified_at:number|null};
type Challenge={connection_id:string;code_hash:string;purpose:'setup'|'login'|'change'|'totp'|'google'|'passkey-manage'|'passkey-login';provider_subject:string|null;expires_at:number;attempts:number;verified_at:number|null;used_at:number|null};
const emailInput=z.string().trim().email().max(254).transform(value=>value.toLowerCase());
const passwordInput=z.string().min(12).max(256);
const resendKey=(env:Env)=>env.AUTH_RESEND_KEY?.trim()||'';
const sender=(env:Env)=>env.AUTH_EMAIL_FROM?.trim()||'';
export const flowEmailAuthEnabled=(env:Env)=>!!resendKey(env)&&!!sender(env)&&sender(env).length<=254&&!/[\r\n]/.test(sender(env));
const challengeCookie=(env:Env)=>env.PUBLIC_ORIGIN.startsWith('https:')?'__Host-flow-email-challenge':'flow-email-challenge';
const cookieOptions=(env:Env)=>({path:'/',secure:env.PUBLIC_ORIGIN.startsWith('https:'),sameSite:'Strict' as const,httpOnly:true});

function passwordHash(password:string,salt:string){
  return new Promise<Buffer>((resolve,reject)=>scrypt(password,salt,64,{N:65536,r:8,p:2,maxmem:96*1024*1024},(error,value)=>error?reject(error):resolve(value)));
}
export async function authAttemptLimit(env:Env){
  const time=now();
  const allowed=await env.DB.prepare(`INSERT INTO flow_login_limit VALUES(1,1,?)
    ON CONFLICT(id) DO UPDATE SET attempts=CASE WHEN flow_login_limit.expires_at<=? THEN 1 ELSE flow_login_limit.attempts+1 END,
    expires_at=CASE WHEN flow_login_limit.expires_at<=? THEN excluded.expires_at ELSE flow_login_limit.expires_at END
    WHERE flow_login_limit.expires_at<=? OR flow_login_limit.attempts<10 RETURNING id`)
    .bind(time+60,time,time,time).first();
  if(!allowed)throw new HTTPException(429,{message:'Too many sign-in attempts. Wait one minute and try again.'});
}
async function sendCode(env:Env,email:string,code:string){
  if(!flowEmailAuthEnabled(env))throw new HTTPException(503,{message:'Flow email verification is not configured on this server.'});
  let response:Response;
  try{
    response=await fetch('https://api.resend.com/emails',{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
      headers:{authorization:'Bearer '+resendKey(env),'content-type':'application/json'},
      body:JSON.stringify({from:sender(env),to:[email],subject:'Your Nileframe Flow verification code',
        text:`Your Nileframe Flow verification code is ${code}. It expires in 10 minutes. If you did not request it, ignore this email.`})});
  }catch{throw new HTTPException(503,{message:'Flow could not send the verification email. Check the server email configuration and retry.'});}
  if(!response.ok){
    console.warn('Flow verification email rejected',{status:response.status});
    const detail=response.status===401?'The email service rejected the server API key.':response.status===403?'The email service refused the sender or recipient. Check sender-domain verification and testing restrictions.':response.status===429?'The email service rate limit was reached. Retry shortly.':'The email service rejected the verification message.';
    throw new HTTPException(503,{message:detail});
  }
  const receipt=await response.json().catch(()=>null);
  if(!receipt||typeof receipt.id!=='string'||!receipt.id)throw new HTTPException(503,{message:'The email service did not confirm message acceptance. Retry shortly.'});
}
async function reserveEmail(env:Env,connectionId:string){
  const time=now();
  const row=await env.DB.prepare(`UPDATE flow_auth_accounts SET last_email_at=?
    WHERE connection_id=? AND (last_email_at IS NULL OR last_email_at<=?) RETURNING email`)
    .bind(time,connectionId,time-60).first<{email:string}>();
  if(!row)throw new HTTPException(429,{message:'Wait one minute before requesting another Flow verification code.'});
  return {email:row.email,reservedAt:time};
}
async function createChallenge(env:Env,connectionId:string,email:string,purpose:Challenge['purpose']){
  const reservation=await reserveEmail(env,connectionId),token=random(),code=randomInt(0,1_000_000).toString().padStart(6,'0'),time=now();
  const codeHash=await stableToken(env,'flow-email-auth-code',connectionId+':'+code);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM flow_auth_challenges WHERE connection_id=? AND (used_at IS NOT NULL OR expires_at<=?)').bind(connectionId,time),
    env.DB.prepare(`INSERT INTO flow_auth_challenges(id_hash,connection_id,code_hash,purpose,expires_at,created_at)
      VALUES(?,?,?,?,?,?)`).bind(await digest(token),connectionId,codeHash,purpose,time+600,time),
  ]);
  try{await sendCode(env,reservation.email,code);}catch(error){
    await env.DB.batch([
      env.DB.prepare('DELETE FROM flow_auth_challenges WHERE id_hash=?').bind(await digest(token)),
      env.DB.prepare('UPDATE flow_auth_accounts SET last_email_at=NULL WHERE connection_id=? AND last_email_at=?').bind(connectionId,reservation.reservedAt),
    ]);
    throw error;
  }
  return token;
}
function publishChallenge(c:Ctx,token:string){
  setCookie(c,challengeCookie(c.env),token,{...cookieOptions(c.env),maxAge:600});
}
function clearChallenge(c:Ctx){deleteCookie(c,challengeCookie(c.env),cookieOptions(c.env));}
async function currentChallenge(c:Ctx){
  const token=getCookie(c,challengeCookie(c.env));
  if(!token)return null;
  return c.env.DB.prepare(`SELECT connection_id,code_hash,purpose,provider_subject,expires_at,attempts,verified_at,used_at
    FROM flow_auth_challenges WHERE id_hash=? AND expires_at>? AND attempts<5 AND used_at IS NULL`)
    .bind(await digest(token),now()).first<Challenge>();
}
async function checkedCode(c:Ctx,challenge:Challenge,code:string){
  const expected=Buffer.from(challenge.code_hash),actual=Buffer.from(await stableToken(c.env,'flow-email-auth-code',challenge.connection_id+':'+code));
  if(expected.length!==actual.length||!timingSafeEqual(expected,actual)){
    await c.env.DB.prepare(`UPDATE flow_auth_challenges SET attempts=attempts+1,
      used_at=CASE WHEN attempts>=4 THEN ? ELSE used_at END WHERE id_hash=? AND used_at IS NULL AND attempts<5`)
      .bind(now(),await digest(getCookie(c,challengeCookie(c.env))??'')).run();
    return false;
  }
  return true;
}
async function activeGrant(env:Env,connectionId:string){
  const row=await env.DB.prepare(`SELECT c.flow_grant_id,a.email FROM connections c
    JOIN flow_auth_accounts a ON a.connection_id=c.id
    WHERE c.id=? AND c.status='connected' AND c.flow_grant_id IS NOT NULL`)
    .bind(connectionId).first<{flow_grant_id:string;email:string}>();
  if(!row)return null;
  const access=await memberAuthorization(env,connectionId,row.flow_grant_id);
  // An OTP delivered to a former address cannot establish a session for the
  // newly verified identity. Re-enrollment must reconcile that change first.
  if(!access?.member.email||access.member.email.trim().toLowerCase()!==row.email.trim().toLowerCase())return null;
  return {connectionId,grantId:row.flow_grant_id};
}
async function currentMember(c:Ctx){
  const member=c.get('member');
  if(!member)throw new HTTPException(403,{message:'A connected Media Panel administrator account is required.'});
  return member;
}
async function accountForMember(c:Ctx,member:NonNullable<ContextEnv['Variables']['member']>){
  let account=await c.env.DB.prepare(`SELECT connection_id,email,password_hash,salt,email_verified_at FROM flow_auth_accounts WHERE connection_id=?`)
    .bind(member.connectionId).first<Account>();
  if(!account&&member.email){
    account=await c.env.DB.prepare(`INSERT INTO flow_auth_accounts(connection_id,email,created_at,updated_at)
      VALUES(?,?,?,?) ON CONFLICT(connection_id) DO NOTHING RETURNING connection_id,email,password_hash,salt,email_verified_at`)
      .bind(member.connectionId,member.email.trim().toLowerCase(),now(),now()).first<Account>();
    account??=await c.env.DB.prepare(`SELECT connection_id,email,password_hash,salt,email_verified_at FROM flow_auth_accounts WHERE connection_id=?`)
      .bind(member.connectionId).first<Account>();
  }
  if(!account)throw new HTTPException(409,{message:'This connected account does not have an email address. Add one to the Media Panel account, then reconnect Flow.'});
  if(!member.email||member.email.trim().toLowerCase()!==account.email.trim().toLowerCase())
    throw new HTTPException(409,{message:'Your panel email changed. Reconnect this account to synchronize the verified address before changing your Flow password.'});
  return account;
}

export async function startGoogleEmailProof(c:Ctx,identity:{subject:string;email:string}){
  const account=await c.env.DB.prepare(`SELECT a.connection_id,a.email,a.google_subject FROM flow_auth_accounts a
    JOIN connections c ON c.id=a.connection_id WHERE lower(a.email)=? AND c.status='connected'`)
    .bind(identity.email).first<{connection_id:string;email:string;google_subject:string|null}>();
  if(!account||account.google_subject&&account.google_subject!==identity.subject||!await activeGrant(c.env,account.connection_id))
    throw new HTTPException(403,{message:'This Google identity has no eligible connected Flow account.'});
  const token=await createChallenge(c.env,account.connection_id,account.email,'google');
  await c.env.DB.prepare('UPDATE flow_auth_challenges SET provider_subject=? WHERE id_hash=?')
    .bind(identity.subject,await digest(token)).run();
  publishChallenge(c,token);
}

export const flowEmailAuthRoutes=new Hono<ContextEnv>();
flowEmailAuthRoutes.post('/account/profile',async c=>{
  const member=await currentMember(c);
  await accountForMember(c,member);
  const {name}=z.object({name:z.string().trim().min(1).max(120).refine(value=>!/[\u0000-\u001f\u007f]/.test(value),'Use a name without control characters.')}).strict().parse(await boundedJson(c.req.raw,2048));
  await c.env.DB.prepare('UPDATE flow_auth_accounts SET display_name=?,updated_at=? WHERE connection_id=?').bind(name,now(),member.connectionId).run();
  return c.json({name});
});
flowEmailAuthRoutes.get('/account/passkeys',async c=>{
  const member=await currentMember(c);
  const keys=await c.env.DB.prepare('SELECT id,name,created_at,last_used_at FROM flow_passkeys WHERE connection_id=? ORDER BY created_at,id')
    .bind(member.connectionId).all();
  return c.json({keys:keys.results});
});
flowEmailAuthRoutes.post('/account/passkeys/email',async c=>{
  const member=await currentMember(c),account=await accountForMember(c,member);
  publishChallenge(c,await createChallenge(c.env,member.connectionId,account.email,'passkey-manage'));
  return c.json({challengeRequired:true});
});
flowEmailAuthRoutes.post('/account/passkeys/register/options',async c=>{
  const member=await currentMember(c),account=await accountForMember(c,member);
  const {code,authenticator}=z.object({code:z.string().regex(/^\d{6}$/),authenticator:factorInput}).strict().parse(await boundedJson(c.req.raw,1024));
  await requireAuthenticator(c,member.connectionId,authenticator);
  await consumeFactorEmail(c,member.connectionId,code,'passkey-manage');
  return c.json(await beginFlowRegistration(c.env,member.connectionId,account.email,c.get('session')));
});
flowEmailAuthRoutes.post('/account/passkeys/register/verify',async c=>{
  const member=await currentMember(c);
  const input=z.object({challengeId:z.string().regex(/^[-\w]{43}$/),name:z.string().trim().min(1).max(80),
    response:z.custom<Parameters<typeof finishFlowRegistration>[3]['response']>(value=>!!value&&typeof value==='object')})
    .strict().parse(await boundedJson(c.req.raw,65536));
  await finishFlowRegistration(c.env,member.connectionId,c.get('session'),input);
  return c.json({ok:true});
});
flowEmailAuthRoutes.post('/account/passkeys/remove',async c=>{
  const member=await currentMember(c);await accountForMember(c,member);
  const {id,code,authenticator}=z.object({id:z.string().regex(/^[-\w]{43}$/),code:z.string().regex(/^\d{6}$/),authenticator:factorInput})
    .strict().parse(await boundedJson(c.req.raw,1024));
  await requireAuthenticator(c,member.connectionId,authenticator);
  await consumeFactorEmail(c,member.connectionId,code,'passkey-manage');
  const removed=await c.env.DB.prepare('DELETE FROM flow_passkeys WHERE id=? AND connection_id=?').bind(id,member.connectionId).run();
  if(!removed.meta.changes)throw new HTTPException(404,{message:'Passkey not found.'});
  return c.json({ok:true});
});
const passkeyCookie=(env:Env)=>env.PUBLIC_ORIGIN.startsWith('https:')?'__Host-flow-passkey':'flow-passkey';
flowEmailAuthRoutes.post('/auth/passkey/options',async c=>{
  if(!flowEmailAuthEnabled(c.env))throw new HTTPException(503,{message:'Flow email verification must be configured.'});
  await authAttemptLimit(c.env);
  const binding=random();
  const options=await beginFlowAuthentication(c.env,binding);
  setCookie(c,passkeyCookie(c.env),binding,{...cookieOptions(c.env),maxAge:300});
  return c.json(options);
});
flowEmailAuthRoutes.post('/auth/passkey/verify',async c=>{
  const binding=getCookie(c,passkeyCookie(c.env));
  deleteCookie(c,passkeyCookie(c.env),cookieOptions(c.env));
  if(!binding)throw new HTTPException(401,{message:'Restart passkey sign-in in this browser.'});
  const input=z.object({challengeId:z.string().regex(/^[-\w]{43}$/),
    response:z.custom<Parameters<typeof finishFlowAuthentication>[2]['response']>(value=>!!value&&typeof value==='object')})
    .strict().parse(await boundedJson(c.req.raw,65536));
  const verified=await finishFlowAuthentication(c.env,binding,input);
  const grant=await activeGrant(c.env,verified.connectionId);
  if(!grant)throw new HTTPException(401,{message:'This Flow account no longer has connected panel access.'});
  const email=await c.env.DB.prepare('SELECT email FROM flow_auth_accounts WHERE connection_id=?').bind(verified.connectionId).first<string>('email');
  if(!email)throw new HTTPException(401,{message:'Flow account is unavailable.'});
  const token=await createChallenge(c.env,verified.connectionId,email,'passkey-login');
  await c.env.DB.prepare('UPDATE flow_auth_challenges SET provider_subject=? WHERE id_hash=?').bind(verified.passkeyId,await digest(token)).run();
  publishChallenge(c,token);
  return c.json({challengeRequired:true});
});
flowEmailAuthRoutes.post('/account/authenticator/email',async c=>{
  const member=await currentMember(c),account=await accountForMember(c,member);
  publishChallenge(c,await createChallenge(c.env,member.connectionId,account.email,'totp'));
  return c.json({challengeRequired:true});
});
async function consumeFactorEmail(c:Ctx,id:string,code:string,purpose:Challenge['purpose']='totp'){
  const challenge=await currentChallenge(c);
  if(!challenge||challenge.connection_id!==id||challenge.purpose!==purpose||!await checkedCode(c,challenge,code))
    throw new HTTPException(401,{message:'The verification code is invalid or expired.'});
  const used=await c.env.DB.prepare(`UPDATE flow_auth_challenges SET used_at=? WHERE id_hash=? AND used_at IS NULL
    AND expires_at>? AND attempts<5 RETURNING id_hash`).bind(now(),await digest(getCookie(c,challengeCookie(c.env))??''),now()).run();
  if(!used.meta.changes)throw new HTTPException(401,{message:'This verification code was already used.'});
  clearChallenge(c);
}
flowEmailAuthRoutes.post('/account/authenticator/setup',async c=>{
  const member=await currentMember(c),account=await accountForMember(c,member);
  const {code}=z.object({code:z.string().regex(/^\d{6}$/)}).strict().parse(await boundedJson(c.req.raw,1024));
  await consumeFactorEmail(c,member.connectionId,code);
  return c.json(await prepareAuthenticator(c.env,member.connectionId,account.email));
});
flowEmailAuthRoutes.post('/account/authenticator/enable',async c=>{
  const member=await currentMember(c);await authAttemptLimit(c.env);
  const {code}=z.object({code:z.string().regex(/^\d{6}$/)}).strict().parse(await boundedJson(c.req.raw,1024));
  const recoveryCodes=await enableAuthenticator(c.env,member.connectionId,code);
  if(!recoveryCodes)throw new HTTPException(401,{message:'Authenticator code is invalid or setup expired.'});
  await c.env.DB.prepare('DELETE FROM flow_auth_challenges WHERE connection_id=?').bind(member.connectionId).run();
  c.header('Cache-Control','no-store');
  return c.json({enabled:true,recoveryCodes});
});
flowEmailAuthRoutes.post('/account/authenticator/disable',async c=>{
  const member=await currentMember(c);await authAttemptLimit(c.env);
  await accountForMember(c,member);
  const {code,authenticator}=z.object({code:z.string().regex(/^\d{6}$/),authenticator:factorInput.unwrap()}).strict().parse(await boundedJson(c.req.raw,1024));
  const secret=await c.env.DB.prepare('SELECT totp_secret FROM flow_auth_accounts WHERE connection_id=?').bind(member.connectionId).first<string>('totp_secret');
  if(!secret)throw new HTTPException(409,{message:'No authenticator is enabled.'});
  await requireAuthenticator(c,member.connectionId,authenticator);
  await consumeFactorEmail(c,member.connectionId,code);
  const disabled=await c.env.DB.prepare(`UPDATE flow_auth_accounts SET totp_secret=NULL,totp_counter=NULL,totp_pending=NULL,totp_pending_until=NULL,totp_recovery='[]'::jsonb
    WHERE connection_id=? AND totp_secret=?`).bind(member.connectionId,secret).run();
  if(!disabled.meta.changes)throw new HTTPException(409,{message:'Authenticator settings changed. Verify again.'});
  return c.json({enabled:false});
});
const factorInput=z.string().regex(/^(?:\d{6}|[a-f0-9]{4}(?:-[a-f0-9]{4}){7})$/i).optional();
async function requireAuthenticator(c:Ctx,id:string,code:string|undefined){
  const enabled=await c.env.DB.prepare('SELECT totp_secret IS NOT NULL AS enabled FROM flow_auth_accounts WHERE connection_id=?').bind(id).first<boolean>('enabled');
  if(!enabled)return;
  if(!code||!await consumeAuthenticator(c.env,id,code)){
    const token=getCookie(c,challengeCookie(c.env));
    if(token)await c.env.DB.prepare('UPDATE flow_auth_challenges SET attempts=least(attempts+1,5) WHERE id_hash=? AND used_at IS NULL').bind(await digest(token)).run();
    throw new HTTPException(401,{message:'Enter a fresh code from your Flow authenticator app.'});
  }
}
flowEmailAuthRoutes.post('/auth/password/options',async c=>{
  const {email}=z.object({email:emailInput}).strict().parse(await boundedJson(c.req.raw,1024));
  await authAttemptLimit(c.env);
  const account=await c.env.DB.prepare(`SELECT a.password_hash FROM flow_auth_accounts a JOIN connections c ON c.id=a.connection_id
    WHERE lower(a.email)=? AND c.status='connected'`).bind(email).first<{password_hash:string|null}>();
  if(!account)throw new HTTPException(401,{message:'Sign-in is unavailable for this email.'});
  return c.json({passwordRequired:!!account.password_hash});
});
flowEmailAuthRoutes.post('/auth/password/resend',async c=>{
  await authAttemptLimit(c.env);
  const previous=await currentChallenge(c);
  if(!previous||!['setup','login','google','passkey-login'].includes(previous.purpose))throw new HTTPException(401,{message:'Start sign-in again.'});
  if(!await activeGrant(c.env,previous.connection_id))throw new HTTPException(403,{message:'Sign-in is unavailable for this account.'});
  const email=await c.env.DB.prepare('SELECT email FROM flow_auth_accounts WHERE connection_id=?').bind(previous.connection_id).first<string>('email');
  if(!email)throw new HTTPException(403,{message:'Sign-in is unavailable for this account.'});
  const oldHash=await digest(getCookie(c,challengeCookie(c.env))??'');
  const token=await createChallenge(c.env,previous.connection_id,email,previous.purpose);
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE flow_auth_challenges SET provider_subject=? WHERE id_hash=?').bind(previous.provider_subject,await digest(token)),
    c.env.DB.prepare('DELETE FROM flow_auth_challenges WHERE id_hash=?').bind(oldHash),
  ]);
  publishChallenge(c,token);
  return c.json({challengeRequired:true});
});
flowEmailAuthRoutes.post('/auth/password/start',async c=>{
  if(!flowEmailAuthEnabled(c.env))throw new HTTPException(503,{message:'Flow email verification is not configured on this server.'});
  const input=z.object({email:emailInput,password:z.string().max(256).optional()}).strict().parse(await boundedJson(c.req.raw,2048));
  await authAttemptLimit(c.env);
  const account=await c.env.DB.prepare(`SELECT a.connection_id,a.email,a.password_hash,a.salt,a.email_verified_at
    FROM flow_auth_accounts a JOIN connections c ON c.id=a.connection_id
    WHERE lower(a.email)=? AND c.status='connected'`).bind(input.email).first<Account>();
  if(!account){
    if(input.password)await passwordHash(input.password,'flow-unknown-account-salt');
    throw new HTTPException(401,{message:'Sign-in is unavailable for this email or password.'});
  }
  let purpose:Challenge['purpose']='setup';
  if(input.password){
    if(!account.password_hash||!account.salt){await passwordHash(input.password,'flow-unknown-account-salt');throw new HTTPException(401,{message:'Email or password is incorrect.'});}
    const actual=await passwordHash(input.password,account.salt),expected=Buffer.from(account.password_hash,'hex');
    if(actual.length!==expected.length||!timingSafeEqual(actual,expected))throw new HTTPException(401,{message:'Email or password is incorrect.'});
    purpose='login';
  }
  const token=await createChallenge(c.env,account.connection_id,account.email,purpose);
  publishChallenge(c,token);
  return c.json({challengeRequired:true});
});

flowEmailAuthRoutes.post('/auth/password/verify',async c=>{
  const {code,authenticator}=z.object({code:z.string().regex(/^\d{6}$/),authenticator:factorInput}).strict().parse(await boundedJson(c.req.raw,1024));
  const challenge=await currentChallenge(c);
  if(!challenge||!await checkedCode(c,challenge,code))throw new HTTPException(401,{message:'The verification code is invalid or expired. Request a new code and try again.'});
  if(challenge.purpose==='setup'){
    const time=now();
    const verified=await c.env.DB.prepare('UPDATE flow_auth_challenges SET verified_at=? WHERE id_hash=? AND used_at IS NULL AND verified_at IS NULL RETURNING connection_id')
      .bind(time,await digest(getCookie(c,challengeCookie(c.env))??'')).first<{connection_id:string}>();
    if(!verified)throw new HTTPException(401,{message:'This verification request was already used. Start sign-in again.'});
    await c.env.DB.prepare('UPDATE flow_auth_accounts SET email_verified_at=coalesce(email_verified_at,?),updated_at=? WHERE connection_id=?')
      .bind(time,time,challenge.connection_id).run();
    return c.json({needsPassword:true});
  }
  if(!['login','google','passkey-login'].includes(challenge.purpose))throw new HTTPException(401,{message:'Request a new verification code and try again.'});
  if(challenge.purpose!=='login'&&!challenge.provider_subject)throw new HTTPException(401,{message:'Restart provider sign-in.'});
  await requireAuthenticator(c,challenge.connection_id,authenticator);
  const grant=await activeGrant(c.env,challenge.connection_id);
  if(!grant)throw new HTTPException(401,{message:'Flow access is no longer active for this account. Connect an eligible Media Panel account again.'});
  const session=await prepareSession(c,grant);
  const consumed=await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE flow_auth_challenges SET used_at=? WHERE id_hash=? AND expires_at>? AND attempts<5 AND used_at IS NULL RETURNING id_hash`)
      .bind(now(),await digest(getCookie(c,challengeCookie(c.env))??''),now()),
    ...(challenge.purpose==='google'?[
      c.env.DB.prepare('SELECT connection_id FROM flow_auth_accounts WHERE connection_id=? FOR UPDATE').bind(challenge.connection_id),
      c.env.DB.prepare(`UPDATE flow_auth_accounts SET google_subject=?,email_verified_at=coalesce(email_verified_at,?),updated_at=?
        WHERE connection_id=? AND (google_subject IS NULL OR google_subject=?)`)
        .bind(challenge.provider_subject,now(),now(),challenge.connection_id,challenge.provider_subject),
      c.env.DB.prepare('SELECT 1/count(*)::int FROM flow_auth_accounts WHERE connection_id=? AND google_subject=?')
        .bind(challenge.connection_id,challenge.provider_subject),
    ]:challenge.purpose==='passkey-login'?[
      c.env.DB.prepare('SELECT 1/count(*)::int FROM flow_passkeys WHERE id=? AND connection_id=?')
        .bind(challenge.provider_subject,challenge.connection_id),
    ]:[]),
    ...session.statements,
  ]);
  if(!consumed[0]?.meta.changes)throw new HTTPException(401,{message:'This verification request was already used. Start sign-in again.'});
  clearChallenge(c);session.publish();
  return c.json({authenticated:true});
});

flowEmailAuthRoutes.post('/auth/password/complete',async c=>{
  const {password,authenticator}=z.object({password:passwordInput,authenticator:factorInput}).strict().parse(await boundedJson(c.req.raw,2048));
  const challenge=await currentChallenge(c);
  if(!challenge||challenge.purpose!=='setup'||!challenge.verified_at)throw new HTTPException(401,{message:'Verify the email code before setting a Flow password.'});
  await requireAuthenticator(c,challenge.connection_id,authenticator);
  const grant=await activeGrant(c.env,challenge.connection_id);
  if(!grant)throw new HTTPException(401,{message:'Flow access is no longer active for this account. Connect an eligible Media Panel account again.'});
  const salt=random(),hash=(await passwordHash(password,salt)).toString('hex'),token=getCookie(c,challengeCookie(c.env))!;
  const used=await c.env.DB.prepare(`UPDATE flow_auth_challenges SET used_at=? WHERE id_hash=? AND purpose='setup' AND verified_at IS NOT NULL
    AND expires_at>? AND used_at IS NULL RETURNING connection_id`).bind(now(),await digest(token),now()).first<{connection_id:string}>();
  if(!used||used.connection_id!==challenge.connection_id)throw new HTTPException(401,{message:'This password setup expired or was already used. Request a new code.'});
  const updated=await c.env.DB.prepare(`UPDATE flow_auth_accounts SET password_hash=?,salt=?,email_verified_at=coalesce(email_verified_at,?),updated_at=?
    WHERE connection_id=? AND email_verified_at IS NOT NULL`).bind(hash,salt,now(),now(),challenge.connection_id).run();
  if(!updated.meta.changes)throw new HTTPException(409,{message:'The Flow account changed. Request a new verification code.'});
  const session=await prepareSession(c,grant);
  await c.env.DB.batch(session.statements);
  clearChallenge(c);session.publish();
  return c.json({authenticated:true});
});

flowEmailAuthRoutes.get('/account/auth',async c=>{
  const member=await currentMember(c);
  const account=await c.env.DB.prepare('SELECT email,display_name,password_hash,email_verified_at,totp_secret IS NOT NULL AS authenticator FROM flow_auth_accounts WHERE connection_id=?')
    .bind(member.connectionId).first<{email:string;display_name:string|null;password_hash:string|null;email_verified_at:number|null;authenticator:boolean}>();
  return c.json({name:account?.display_name??member.name,email:account?.email??member.email,emailVerified:!!account?.email_verified_at,passwordEnabled:!!account?.password_hash,
    authenticatorEnabled:!!account?.authenticator,emailPasswordEnabled:flowEmailAuthEnabled(c.env)});
});
flowEmailAuthRoutes.post('/account/password/start',async c=>{
  const member=await currentMember(c);
  if(!flowEmailAuthEnabled(c.env))throw new HTTPException(503,{message:'Flow email verification is not configured on this server.'});
  const account=await accountForMember(c,member);
  const token=await createChallenge(c.env,account.connection_id,account.email,'change');
  publishChallenge(c,token);
  return c.json({challengeRequired:true});
});
flowEmailAuthRoutes.post('/account/password/complete',async c=>{
  const member=await currentMember(c),{code,password,authenticator}=z.object({code:z.string().regex(/^\d{6}$/),password:passwordInput,authenticator:factorInput}).strict().parse(await boundedJson(c.req.raw,2048));
  const challenge=await currentChallenge(c);
  if(!challenge||challenge.connection_id!==member.connectionId||challenge.purpose!=='change'||!await checkedCode(c,challenge,code))
    throw new HTTPException(401,{message:'The verification code is invalid or expired. Request a new code and try again.'});
  await requireAuthenticator(c,member.connectionId,authenticator);
  const salt=random(),hash=(await passwordHash(password,salt)).toString('hex');
  const consumed=await c.env.DB.prepare(`UPDATE flow_auth_challenges SET used_at=? WHERE id_hash=? AND connection_id=? AND purpose='change'
    AND expires_at>? AND attempts<5 AND used_at IS NULL RETURNING connection_id`)
    .bind(now(),await digest(getCookie(c,challengeCookie(c.env))??''),member.connectionId,now()).first();
  if(!consumed)throw new HTTPException(401,{message:'This password update expired or was already used. Request a new code.'});
  const updated=await c.env.DB.prepare('UPDATE flow_auth_accounts SET password_hash=?,salt=?,email_verified_at=coalesce(email_verified_at,?),updated_at=? WHERE connection_id=?')
    .bind(hash,salt,now(),now(),member.connectionId).run();
  if(!updated.meta.changes)throw new HTTPException(409,{message:'The Flow account changed. Request a new verification code.'});
  clearChallenge(c);
  return c.json({passwordEnabled:true,emailVerified:true});
});
