import { scrypt, timingSafeEqual } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { deleteCookie } from 'hono/cookie';
import { cookie,currentSession,issueSession } from './sessions';
import { sessionMember } from './dashboard-access';
import { z } from 'zod';
import { boundedJson, digest, now, random, seal } from './security';
import type { ContextEnv } from './types';

type Ctx = Context<ContextEnv>;
const credentials = z.object({
  username:z.string().trim().min(3).max(64).regex(/^[a-zA-Z0-9_.-]+$/).transform(v=>v.toLowerCase()),
  password:z.string().min(12).max(256),
});
function hash(password:string, salt:string) {
  return new Promise<Buffer>((resolve,reject)=>{
    scrypt(password,salt,64,{N:65536,r:8,p:2,maxmem:96*1024*1024},(error,result)=>error?reject(error):resolve(result));
  });
}

async function signIn(c:Ctx) {
  await issueSession(c);
  return c.json({ok:true});
}
async function limit(c:Ctx) {
  const time=now();
  const allowed=await c.env.DB.prepare(`INSERT INTO flow_login_limit VALUES(1,1,?)
    ON CONFLICT(id) DO UPDATE SET attempts=CASE WHEN flow_login_limit.expires_at<=? THEN 1 ELSE flow_login_limit.attempts+1 END,
    expires_at=CASE WHEN flow_login_limit.expires_at<=? THEN excluded.expires_at ELSE flow_login_limit.expires_at END
    WHERE flow_login_limit.expires_at<=? OR flow_login_limit.attempts<10 RETURNING id`)
    .bind(time+60,time,time,time).first();
  if(!allowed)throw new HTTPException(429,{message:'Too many attempts. Wait one minute and retry.'});
}
export const operator=new Hono<ContextEnv>();
operator.get('/account/operator',async c=>{
  if(c.get('member'))throw new HTTPException(403);
  const row=await c.env.DB.prepare('SELECT username FROM flow_operator WHERE id=1').first<{username:string}>();
  if(!row)throw new HTTPException(404);
  return c.json(row);
});
operator.post('/account/operator',async c=>{
  if(c.get('member'))throw new HTTPException(403);
  const input=credentials.extend({newPassword:z.string().min(12).max(256).optional()}).strict().parse(await boundedJson(c.req.raw,2048));
  await limit(c);
  const row=await c.env.DB.prepare('SELECT password_hash,salt FROM flow_operator WHERE id=1').first<{password_hash:string;salt:string}>();
  if(!row||!timingSafeEqual(await hash(input.password,row.salt),Buffer.from(row.password_hash,'hex')))throw new HTTPException(401,{message:'Incorrect password.'});
  const salt=input.newPassword?random():row.salt;
  const passwordHash=input.newPassword?(await hash(input.newPassword,salt)).toString('hex'):row.password_hash;
  const changed=await c.env.DB.prepare('UPDATE flow_operator SET username=?,password_hash=?,salt=? WHERE id=1 AND password_hash=? RETURNING id').bind(input.username,passwordHash,salt,row.password_hash).first();
  if(!changed)throw new HTTPException(409,{message:'Account changed. Try again.'});
  if(input.newPassword)await c.env.DB.prepare('DELETE FROM sessions WHERE dashboard_connection IS NULL AND hash<>?').bind(c.get('session')).run();
  return c.json({ok:true});
});
operator.get('/auth/status',async c=>{
  const initialized=!!await c.env.DB.prepare('SELECT id FROM flow_operator WHERE id=1').first();
  const session=initialized?await currentSession(c):null;
  if(!session?.dashboard_connection)return c.json({initialized,authenticated:!!session});
  const member=await sessionMember(c.env,session);
  return c.json({initialized,authenticated:!!member,...(member?{member}:{})});
});
operator.post('/setup',async c=>{
  if(await c.env.DB.prepare('SELECT id FROM flow_operator WHERE id=1').first())
    throw new HTTPException(409,{message:'The administrator already exists. Sign in instead.'});
  const input=credentials.extend({key:z.string().min(24).max(256)}).parse(await boundedJson(c.req.raw));
  await limit(c);
  if(!c.env.SETUP_KEY||c.env.SETUP_KEY.length<24||!timingSafeEqual(Buffer.from(await digest(input.key)),Buffer.from(await digest(c.env.SETUP_KEY))))
    throw new HTTPException(401,{message:'The setup key is incorrect.'});
  await seal(c.env,{},'setup-check');
  const salt=random(),derived=await hash(input.password,salt);
  const created=await c.env.DB.prepare('INSERT INTO flow_operator VALUES(1,?,?,?) ON CONFLICT(id) DO NOTHING RETURNING id')
    .bind(input.username,derived.toString('hex'),salt).first();
  if(!created)throw new HTTPException(409,{message:'The administrator already exists. Sign in instead.'});
  return signIn(c);
});
operator.post('/login',async c=>{
  const input=credentials.parse(await boundedJson(c.req.raw));
  await limit(c);
  const row=await c.env.DB.prepare('SELECT username,password_hash,salt FROM flow_operator WHERE id=1')
    .first<{username:string;password_hash:string;salt:string}>();
  if(!row)throw new HTTPException(409,{message:'Complete administrator setup first.'});
  const valid=timingSafeEqual(await hash(input.password,row.salt),Buffer.from(row.password_hash,'hex'));
  if(!valid||input.username!==row.username)throw new HTTPException(401,{message:'Incorrect username or password.'});
  return signIn(c);
});
operator.post('/logout',async c=>{
  await c.env.DB.prepare('DELETE FROM sessions WHERE hash=?').bind(c.get('session')).run();
  deleteCookie(c,cookie(c),{path:'/',secure:c.env.PUBLIC_ORIGIN.startsWith('https:')});
  return c.json({ok:true});
});
operator.post('/settings/reset',async c=>{
  const input=z.object({mode:z.enum(['workspace','factory']),password:z.string().min(12).max(256),confirmation:z.string()}).strict().parse(await boundedJson(c.req.raw));
  if(input.confirmation!==(input.mode==='factory'?'FACTORY RESET FLOW':'CLEAR FLOW DATA'))
    throw new HTTPException(400,{message:'Type the exact confirmation phrase.'});
  if(input.mode==='factory'){
    if(!c.env.SETUP_KEY||c.env.SETUP_KEY.length<24)throw new HTTPException(409,{message:'Configure a valid server setup key before a factory reset so you can set up Flow again.'});
    await seal(c.env,{},'factory-reset-check');
  }
  await limit(c);
  const row=await c.env.DB.prepare('SELECT password_hash,salt FROM flow_operator WHERE id=1').first<{password_hash:string;salt:string}>();
  if(!row||!timingSafeEqual(await hash(input.password,row.salt),Buffer.from(row.password_hash,'hex')))
    throw new HTTPException(401,{message:'The administrator password is incorrect.'});
  try{await c.env.DB.prepare('SELECT flow_reset_workspace(?,?,?)').bind(input.mode,c.get('session'),row.password_hash).run();}
  catch(error){
    const message=(error as Error).message;
    if(message==='reset_busy')throw new HTTPException(409,{message:'Stop or cancel active work and wait for all runners to finish before clearing Flow.'});
    if(message==='reset_session_changed')throw new HTTPException(409,{message:'Your administrator session changed. Sign in again before resetting.'});
    throw error;
  }
  if(input.mode==='factory')deleteCookie(c,cookie(c),{path:'/',secure:c.env.PUBLIC_ORIGIN.startsWith('https:')});
  return c.json({cleared:true,setupRequired:input.mode==='factory'});
});
