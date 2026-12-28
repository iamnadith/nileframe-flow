import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {boundedJson,digest,now,random} from './security';
import type {ContextEnv} from './types';
import {workerSource} from './worker-source';

const external="EXISTS(SELECT 1 FROM accounts WHERE id='flow:server' AND state IN ('local-only','mixed'))";
const sha=(source:string)=>createHash('sha256').update(source).digest('hex');
async function bootstrap(){
  const text=await readFile('workers/local-hosted.py','utf8');
  return text.replaceAll('\r\n','\n').replace('__FLOW_WORKER__',Buffer.from(workerSource).toString('base64'));
}
export const localAdmin=new Hono<ContextEnv>();
export const localConnect=new Hono<ContextEnv>();
localAdmin.post('/pair',async c=>{
  const origin=new URL(c.env.PUBLIC_ORIGIN);
  if(origin.protocol!=='https:'||origin.origin!==c.env.PUBLIC_ORIGIN||!/^[a-zA-Z0-9.:/-]+$/.test(origin.origin))
    throw new HTTPException(409,{message:'Local hosted requires an HTTPS public origin.'});
  const key=random(),id='local:'+crypto.randomUUID(),expires=now()+1800;
  const fingerprint=sha(await bootstrap());
  const saved=await c.env.DB.prepare(`INSERT INTO accounts(id,login,token,enabled,state,updated_at,sync_key,sync_until)
    SELECT ?,?,'',0,'pairing',?,?,? WHERE ${external} RETURNING id`)
    .bind(id,'Local '+id.slice(6,14),now(),await digest(key),expires).first();
  if(!saved)throw new HTTPException(409,{message:'Enable External workers and Local hosted first.'});
  // Only the digest of the one-time code is retained. Never include it in a URL.
  const program="import sys,hashlib,urllib.request as u;s=u.urlopen('"+origin.origin+"/api/worker/local/bootstrap.py',timeout=30).read();hashlib.sha256(s).hexdigest()=='"+fingerprint+"' or sys.exit('Flow changed. Generate another command.');exec(s)";
  return c.json({expires,id,command:'-I -c "'+program+'" '+origin.origin+' '+key});
});
localAdmin.post('/disconnect',async c=>{
  const {id}=z.object({id:z.string().regex(/^local:[a-f0-9-]{36}$/)}).parse(await boundedJson(c.req.raw));
  await c.env.DB.prepare("UPDATE accounts SET enabled=0,token='',sync_key=NULL,state='offline' WHERE id=?").bind(id).run();
  return c.json({ok:true});
});
localConnect.get('/bootstrap.py',async c=>c.text(await bootstrap()));
localConnect.post('/register',async c=>{
  const {key,version}=z.object({key:z.string().regex(/^[\w-]{43}$/),version:z.string().length(64)}).parse(await boundedJson(c.req.raw));
  if(version!==sha(workerSource))throw new HTTPException(409,{message:'Generate a new command for this release.'});
  const token=random(),session=await digest(token),at=now();
  const workers=await Promise.all((['browse','transfer'] as const).map(async purpose=>{
    const secret=random();
    return {run:'device-'+crypto.randomUUID(),purpose,token:secret,hash:await digest(secret)};
  }));
  const [registered]=await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE accounts SET enabled=1,state='ready',token=?,sync_key=NULL,sync_until=?,checked_at=?,updated_at=?
      WHERE id LIKE 'local:%' AND state='pairing' AND sync_key=? AND sync_until>? AND ${external} RETURNING id`)
      .bind(session,at+21600,at,at,await digest(key),at),
    ...workers.map(w=>c.env.DB.prepare(`INSERT INTO worker_credentials(hash,account_id,run_id,purpose,expires_at,last_seen)
      SELECT ?,id,?,?,?,? FROM accounts WHERE id LIKE 'local:%' AND token=? AND enabled=1`)
      .bind(w.hash,w.run,w.purpose,at+90,at,session)),
  ]);
  if(!registered.meta.changes)throw new HTTPException(401,{message:'Invalid, used or expired pairing code.'});
  return c.json({token,workers:workers.map(w=>({purpose:w.purpose,run:w.run,token:w.token}))});
});
localConnect.post('/presence',async c=>{
  const {stop}=z.object({stop:z.boolean()}).parse(await boundedJson(c.req.raw));
  const secret=c.req.header('authorization')?.match(/^Bearer ([\w-]{43})$/)?.[1];
  if(!secret)throw new HTTPException(401);
  const at=now();
  const row=await c.env.DB.prepare(`WITH live AS (
    UPDATE accounts SET checked_at=?,enabled=?,state=?,token=CASE WHEN ?=1 THEN '' ELSE token END
    WHERE id LIKE 'local:%' AND token=? AND enabled=1 AND sync_until>? AND checked_at>? AND ${external} RETURNING id,sync_until
    ) UPDATE worker_credentials w SET expires_at=least(?,live.sync_until)
      FROM live WHERE w.account_id=live.id AND w.expires_at>? RETURNING w.run_id`)
    .bind(at,stop?0:1,stop?'offline':'ready',Number(stop),await digest(secret),at,at-90,stop?at:at+90,at).all();
  if(!row.results.length)throw new HTTPException(401);
  return c.json({ok:true});
});
