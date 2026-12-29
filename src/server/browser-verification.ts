import {EventEmitter} from 'node:events';
import {streamSSE} from 'hono/streaming';
import {Hono,type Context} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import {boundedJson,now} from './security';
import type {ContextEnv,Env} from './types';

export const verificationRoutes=new Hono<ContextEnv>();
export const verificationWorkerRoutes=new Hono<ContextEnv>();
const id=z.uuid();
const frame=z.object({delivered:z.number().int().min(0).max(100000).default(0),widgetError:z.string().regex(/^[1-6]\d{5}$/).optional(),image:z.string().min(4).max(350000).regex(/^[A-Za-z0-9+/]+={0,2}$/),width:z.number().int().min(1).max(1920),height:z.number().int().min(1).max(1080),ack:z.number().int().min(0).default(0)});
type Active={id:string;provider:string;width:number;height:number;frame_version:number;state:string;frame:string|null;viewed_at:number};
export async function pendingBrowserVerification(env:Env,account:string,run:string|null){
  return env.DB.prepare("SELECT id,provider,updated_at FROM browser_verifications WHERE account_id=? AND run_id IS NOT DISTINCT FROM ? AND state='waiting' AND expires_at>? AND updated_at>? ORDER BY created_at DESC LIMIT 1")
    .bind(account,run,now(),now()-45).first<{id:string;provider:string;updated_at:number}>();
}
async function expire(c:Context<ContextEnv>){
  await c.env.DB.prepare('DELETE FROM browser_verification_views WHERE viewed_at<=?').bind(now()-15).run();
  await c.env.DB.prepare("UPDATE browser_verifications SET state='expired',frame=NULL WHERE state='waiting' AND (expires_at<=? OR updated_at<?)").bind(now(),now()-45).run();
  await c.env.DB.prepare('DELETE FROM browser_verifications WHERE expires_at<?').bind(now()-86400).run();
}
verificationRoutes.get('/verification',async c=>{
  await expire(c);
  return c.json({sessions:(await c.env.DB.prepare("SELECT id,provider,created_at,expires_at FROM browser_verifications WHERE state='waiting' AND expires_at>? ORDER BY created_at LIMIT 10").bind(now()).all()).results});
});
// Only notify after a worker write commits. No session secrets or pixels in the bus.
const updates=new EventEmitter();
verificationRoutes.get('/verification/:id/desktop',async c=>{
  const key=id.parse(c.req.param('id')),operator=c.get('session');
  c.header('Cache-Control','private, no-store, no-transform');
  c.header('X-Accel-Buffering','no');
  return streamSSE(c,async stream=>{
    let version=0,dirty=true,closed=false;
    let wake:(()=>void)|undefined;
    const changed=()=>{dirty=true;wake?.();};
    stream.onAbort(()=>{closed=true;changed();});
    updates.on(key,changed);
    const end=Date.now()+90000;
    try{
      while(!closed&&Date.now()<end){
        dirty=false;
        // Recheck login and session lifetime on every delivery. Coalesce slow
        // clients to the latest display and periodically check other replicas.
        const stamp=now();
        const row=await c.env.DB.prepare(`WITH viewed AS (
          UPDATE browser_verifications SET viewed_at=? WHERE id=? AND state='waiting' AND expires_at>? AND updated_at>?
            AND EXISTS(SELECT 1 FROM sessions WHERE hash=? AND expires_at>?)
          RETURNING id,provider,width,height,delivered_count,widget_error,frame_version,frame,state),
          receipt AS (INSERT INTO browser_verification_views(verification_id,frame_version,width,height,viewed_at)
            SELECT id,frame_version,width,height,? FROM viewed WHERE frame IS NOT NULL AND frame_version>0
            ON CONFLICT(verification_id,frame_version) DO UPDATE SET viewed_at=excluded.viewed_at)
          SELECT id,provider,width,height,delivered_count,widget_error,frame_version,CASE WHEN frame_version<>? THEN frame END AS frame,state FROM viewed`).bind(stamp,key,stamp,stamp-45,operator,stamp,stamp,version).first<Active>();
        if(!row){
          const state=await c.env.DB.prepare("SELECT state FROM browser_verifications WHERE id=? AND EXISTS(SELECT 1 FROM sessions WHERE hash=? AND expires_at>?)").bind(key,operator,now()).first<string>('state');
          await stream.writeSSE({event:'ended',data:state==='completed'?'completed':state==='cancelled'?'cancelled':'expired'});
          return;
        }
        await stream.writeSSE({event:'display',data:JSON.stringify(row)});
        version=row.frame_version;
        if(!dirty&&!closed)await new Promise<void>(resolve=>{
          const timer=setTimeout(()=>resolve(),2000);
          wake=()=>{clearTimeout(timer);resolve();};
        });
        wake=undefined;
      }
    }finally{updates.off(key,changed);}
  });
});
verificationRoutes.get('/verification/:id',async c=>{
  const seen=z.coerce.number().int().nonnegative().max(2147483647).parse(c.req.query('since')??0);
  const row=await c.env.DB.prepare(`WITH viewed AS (
    UPDATE browser_verifications SET viewed_at=? WHERE id=? AND state='waiting' AND expires_at>? AND updated_at>?
      RETURNING id,provider,width,height,delivered_count,widget_error,frame_version,frame,state),
    receipt AS (INSERT INTO browser_verification_views(verification_id,frame_version,width,height,viewed_at)
      SELECT id,frame_version,width,height,? FROM viewed WHERE frame IS NOT NULL AND frame_version>0
      ON CONFLICT(verification_id,frame_version) DO UPDATE SET viewed_at=excluded.viewed_at)
    SELECT id,provider,width,height,delivered_count,widget_error,frame_version,CASE WHEN frame_version<>? THEN frame END AS frame,state FROM viewed`).bind(now(),id.parse(c.req.param('id')),now(),now()-45,now(),seen).first<Active>();
  if(!row){
    await expire(c);
    const ended=await c.env.DB.prepare('SELECT state FROM browser_verifications WHERE id=?').bind(id.parse(c.req.param('id'))).first<{state:string}>();
    return c.json({session:null,state:ended?.state??'expired'});
  }
  return c.json({session:row});
});
verificationRoutes.post('/verification/:id/input',async c=>{
  const input=z.discriminatedUnion('kind',[
    z.object({kind:z.literal('click'),frameVersion:z.number().int().min(1),x:z.number().int().min(0).max(1919),y:z.number().int().min(0).max(1079)}),
    z.object({kind:z.literal('move'),frameVersion:z.number().int().min(1),x:z.number().int().min(0).max(1919),y:z.number().int().min(0).max(1079)}),
    z.object({kind:z.literal('key'),frameVersion:z.number().int().min(1),key:z.enum(['Tab','Enter','Space','Escape'])}),
  ]).parse(await boundedJson(c.req.raw));
  const saved=await c.env.DB.prepare(`INSERT INTO browser_verification_inputs(verification_id,frame_version,kind,x,y,key,created_at)
    SELECT id,?,?,?, ?,?,? FROM browser_verifications v WHERE id=? AND state='waiting' AND expires_at>? AND updated_at>?
    AND frame_version>=? AND EXISTS(SELECT 1 FROM browser_verification_views receipt
      WHERE receipt.verification_id=v.id AND receipt.frame_version=? AND receipt.viewed_at>?
        AND receipt.width=v.width AND receipt.height=v.height) AND (?<width AND ?<height)
    AND (SELECT count(*) FROM browser_verification_inputs WHERE verification_id=v.id)<? RETURNING id`)
    .bind(input.frameVersion,input.kind,input.kind!=='key'?input.x:null,input.kind!=='key'?input.y:null,input.kind==='key'?input.key:null,now(),id.parse(c.req.param('id')),now(),now()-15,input.frameVersion,input.frameVersion,now()-15,input.kind!=='key'?input.x:0,input.kind!=='key'?input.y:0,input.kind==='move'?12:20).first();
  if(!saved)throw new HTTPException(409,{message:'The verification view changed or expired. Wait for the next image.'});
  return c.json({ok:true});
});
verificationRoutes.post('/verification/:id/cancel',async c=>{
  await boundedJson(c.req.raw);
  await c.env.DB.prepare("UPDATE browser_verifications SET state='cancelled',frame=NULL WHERE id=? AND state='waiting'").bind(id.parse(c.req.param('id'))).run();
  updates.emit(c.req.param('id'));
  return c.json({ok:true});
});
verificationWorkerRoutes.post('/verification/open',async c=>{
  const {provider}=z.object({provider:z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)}).parse(await boundedJson(c.req.raw));
  await expire(c);
  const session=crypto.randomUUID(),stamp=now(),account=c.get('account'),run=c.get('workerRun');
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE browser_verifications SET state='cancelled',frame=NULL WHERE account_id=? AND run_id IS NOT DISTINCT FROM ? AND state='waiting'").bind(account,run),
    c.env.DB.prepare('INSERT INTO browser_verifications(id,account_id,run_id,provider,created_at,updated_at,expires_at) VALUES(?,?,?,?,?,?,?)').bind(session,account,run,provider,stamp,stamp,stamp+300),
    c.env.DB.prepare("UPDATE source_pages SET lease_until=? WHERE status='running' AND account_id=? AND run_id IS NOT DISTINCT FROM ? AND lease_until>?").bind(stamp+540,account,run,stamp),
    c.env.DB.prepare('UPDATE watchers SET scan_until=? WHERE scan_account=? AND scan_run_id IS NOT DISTINCT FROM ? AND scan_until>?').bind(stamp+540,account,run,stamp),
  ]);
  return c.json({id:session,expires:stamp+300,inputPolling:true});
});
verificationWorkerRoutes.post('/verification/:id/events',async c=>{
  const {ack}=z.object({ack:z.number().int().min(0)}).parse(await boundedJson(c.req.raw));
  const row=await c.env.DB.prepare(`WITH owned AS (
    SELECT id,viewed_at,frame_version FROM browser_verifications WHERE id=? AND account_id=? AND run_id IS NOT DISTINCT FROM ?
      AND state='waiting' AND expires_at>? AND updated_at>?),
    drained AS (DELETE FROM browser_verification_inputs WHERE verification_id IN (SELECT id FROM owned) AND id<=?)
    SELECT viewed_at,frame_version,coalesce((SELECT jsonb_agg(action ORDER BY action.id) FROM
      (SELECT id,kind,x,y,key,frame_version,created_at FROM browser_verification_inputs WHERE verification_id IN (SELECT id FROM owned) AND id>? ORDER BY id LIMIT 20) action),'[]'::jsonb) AS inputs FROM owned`)
    .bind(id.parse(c.req.param('id')),c.get('account'),c.get('workerRun'),now(),now()-45,ack,ack)
    .first<{viewed_at:number;frame_version:number;inputs:unknown[]}>();
  return c.json(row?{active:true,serverTime:now(),viewedAt:row.viewed_at,frameVersion:row.frame_version,inputs:row.inputs}:{active:false,inputs:[]});
});
verificationWorkerRoutes.post('/verification/:id/frame',async c=>{
  const input=frame.parse(await boundedJson(c.req.raw,400000));
  if(!Buffer.from(input.image,'base64').subarray(0,3).equals(Buffer.from([255,216,255])))throw new HTTPException(400,{message:'Send a JPEG browser frame.'});
  const session=id.parse(c.req.param('id'));
  const [updated]=await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE browser_verifications SET frame_version=frame_version+CASE WHEN frame IS DISTINCT FROM ? OR width<>? OR height<>? THEN 1 ELSE 0 END,
      frame=?,width=?,height=?,delivered_count=?,widget_error=?,updated_at=? WHERE id=? AND account_id=? AND run_id IS NOT DISTINCT FROM ? AND state='waiting' AND expires_at>? RETURNING id,viewed_at,frame_version`)
      .bind(input.image,input.width,input.height,input.image,input.width,input.height,input.delivered,input.widgetError??null,now(),session,c.get('account'),c.get('workerRun'),now()),
    c.env.DB.prepare('DELETE FROM browser_verification_inputs WHERE verification_id=? AND id<=? AND EXISTS(SELECT 1 FROM browser_verifications WHERE id=? AND account_id=? AND run_id IS NOT DISTINCT FROM ?)').bind(session,input.ack,session,c.get('account'),c.get('workerRun')),
  ]);
  const row=updated.results[0] as {viewed_at:number;frame_version:number}|undefined;
  if(!row)return c.json({active:false,inputs:[]});
  updates.emit(session);
  const inputs=await c.env.DB.prepare('SELECT id,kind,x,y,key,frame_version,created_at FROM browser_verification_inputs WHERE verification_id=? AND id>? ORDER BY id LIMIT 20').bind(session,input.ack).all();
  return c.json({active:true,serverTime:now(),viewedAt:row.viewed_at,frameVersion:row.frame_version,inputs:inputs.results});
});
verificationWorkerRoutes.post('/verification/:id/close',async c=>{
  const {completed}=z.object({completed:z.boolean()}).parse(await boundedJson(c.req.raw));
  await c.env.DB.prepare('UPDATE browser_verifications SET state=?,frame=NULL WHERE id=? AND account_id=? AND run_id IS NOT DISTINCT FROM ?')
    .bind(completed?'completed':'cancelled',id.parse(c.req.param('id')),c.get('account'),c.get('workerRun')).run();
  updates.emit(c.req.param('id'));
  return c.json({ok:true});
});
