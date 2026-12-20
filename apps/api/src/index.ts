import { database } from './database';
import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import { z, ZodError } from 'zod';
import type { ContextEnv, Env } from './types';
import { boundedJson, digest, externalJson, now, origin, random, seal } from './security';
import { dashboardTokens, destination, getSettings, saveSettings, settingsInput, syncPanels } from './connections';
import { appendEvent, checkpoint, checkpointInput, claimJob, controlJob, createJob, jobInput, requireClaim } from './jobs';
import { githubRoutes, exchangeRunner } from './github';
import { uploadRoutes } from './uploads';
import { metadataRoutes, workerTasks } from './tasks';

const app=new Hono<ContextEnv>();
app.use('/api/*',async(c,next)=>{ await next(); c.header('Cache-Control','no-store'); c.header('X-Content-Type-Options','nosniff'); c.header('Referrer-Policy','no-referrer'); });
app.onError((error,c)=>{
  if(error instanceof HTTPException) return c.json({error:error.message},error.status);
  if(error instanceof ZodError) return c.json({error:'Invalid request.',fields:error.issues.map(i=>({path:i.path.join('.'),message:i.message}))},400);
  console.warn('Flow request failed',error.name); return c.json({error:'The operation could not be completed. Retry after checking the connection.'},503);
});
const sessionCookie=(env: Env)=>env.PUBLIC_ORIGIN.startsWith('https:')?'__Host-nileframe-flow':'nileframe-flow';
app.use('/api/*',async(c,next)=>{
  const path=c.req.path;
  if(path==='/api/health') return next();
  if(!['GET','HEAD'].includes(c.req.method) && !path.startsWith('/api/worker/') && c.req.header('origin')!==new URL(c.env.PUBLIC_ORIGIN).origin)
    throw new HTTPException(403,{message:'Use this Flow dashboard to make changes.'});
  if(path==='/api/setup' || path.startsWith('/api/worker/')) return next();
  const session=getCookie(c,sessionCookie(c.env));
  const hash=session ? await digest(session) : '';
  const row=hash ? await c.env.DB.prepare('SELECT hash FROM sessions WHERE hash=? AND expires_at>?').bind(hash,now()).first() : null;
  if(!row) throw new HTTPException(401,{message:'Unlock this Flow installation first.'});
  c.set('session',hash); await next();
});
app.get('/api/health',c=>c.json({name:'Nileframe Flow',version:1,status:'ok'}));
app.route('/api/github',githubRoutes);
app.route('/api',metadataRoutes);
app.route('/api',uploadRoutes);
app.post('/api/worker/exchange',async c=>c.json(await exchangeRunner(c.env,await boundedJson(c.req.raw))));
app.post('/api/setup',async c=>{
  const input=z.object({key:z.string().min(24).max(256)}).parse(await boundedJson(c.req.raw));
  if(!c.env.SETUP_KEY || c.env.SETUP_KEY.length<24 || await digest(input.key)!==await digest(c.env.SETUP_KEY)) throw new HTTPException(401,{message:'The setup key is incorrect.'});
  // Validate encryption configuration before accepting a session.
  await seal(c.env,{},'setup-check');
  const value=random(); await c.env.DB.prepare('INSERT INTO sessions(hash,expires_at) VALUES(?,?)').bind(await digest(value),now()+8*3600).run();
  setCookie(c,sessionCookie(c.env),value,{httpOnly:true,secure:c.env.PUBLIC_ORIGIN.startsWith('https:'),sameSite:'Lax',path:'/',maxAge:8*3600});
  return c.json({ok:true});
});
app.post('/api/logout',async c=>{ await c.env.DB.prepare('DELETE FROM sessions WHERE hash=?').bind(c.get('session')).run(); deleteCookie(c,sessionCookie(c.env),{path:'/'}); return c.json({ok:true}); });
app.get('/api/settings',async c=>{ const settings=await getSettings(c.env); return c.json({dashboard:settings?.dashboard??'',configuredByEnvironment:!!c.env.NILEFRAME_DASHBOARD_URL,clientId:settings?.clientId??'',hasSecret:!!settings?.clientSecret,callbackUrl:c.env.PUBLIC_ORIGIN+'/api/connect/callback'}); });
app.put('/api/settings',async c=>{ await saveSettings(c.env,settingsInput.parse(await boundedJson(c.req.raw))); return c.json({ok:true}); });
app.get('/api/connect/start',async c=>{
  const settings=await getSettings(c.env); if(!settings) throw new HTTPException(409,{message:'Configure the Nileframe client first.'});
  const discovery=await externalJson(settings.dashboard+'/.well-known/oauth-authorization-server');
  if(discovery.issuer!==settings.dashboard || discovery.token_endpoint!==settings.dashboard+'/api/v1/oauth/token') throw new HTTPException(409,{message:'The dashboard discovery issuer does not match.'});
  const state=random(),verifier=random(),enrollment=!settings.clientId||!settings.clientSecret;
  await c.env.DB.prepare('INSERT INTO oauth_states(hash,session_hash,verifier,expires_at,dashboard,enrollment) VALUES(?,?,?,?,?,?)').bind(await digest(state),c.get('session'),verifier,now()+300,settings.dashboard,enrollment?1:0).run();
  const challenge=btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier))))).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
  const url=new URL(settings.dashboard+(enrollment?'/applications/connect':'/oauth/authorize')); url.search=new URLSearchParams({
    ...(enrollment?{name:'Nileframe Flow',instance_id:settings.instanceId,client_type:'confidential'}:{response_type:'code',client_id:settings.clientId!}),
    redirect_uri:c.env.PUBLIC_ORIGIN+'/api/connect/callback',scope:'profile email panels:read media:upload media:metadata offline_access',state,code_challenge:challenge,code_challenge_method:'S256'}).toString();
  return c.redirect(url.href);
});
app.get('/api/connect/callback',async c=>{
  const state=c.req.query('state')??'',code=c.req.query('code')??'';
  const entry=await c.env.DB.prepare('DELETE FROM oauth_states WHERE hash=? AND session_hash=? AND expires_at>? RETURNING verifier,dashboard,enrollment')
    .bind(await digest(state),c.get('session'),now()).first<{verifier:string;dashboard:string;enrollment:number}>();
  const settings=await getSettings(c.env);
  if(!entry || !settings || entry.dashboard!==settings.dashboard || c.req.query('iss')!==settings.dashboard || !/^[A-Za-z0-9_-]{43}$/.test(code)) throw new HTTPException(400,{message:'The connection response expired or did not match. Start again.'});
  const tokens=await externalJson(settings.dashboard+(entry.enrollment?'/api/v1/applications/enrollment':'/api/v1/oauth/token'),{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({
    ...(!entry.enrollment?{grant_type:'authorization_code',client_id:settings.clientId!,client_secret:settings.clientSecret!}:{}),code,code_verifier:entry.verifier,redirect_uri:c.env.PUBLIC_ORIGIN+'/api/connect/callback'})});
  if(entry.enrollment) await saveSettings(c.env,{dashboard:settings.dashboard,instanceId:settings.instanceId,clientId:tokens.clientId,clientSecret:tokens.clientSecret});
  const me=await externalJson(settings.dashboard+'/api/v1/me',{headers:{authorization:'Bearer '+tokens.access_token}});
  if(!me.sub || !tokens.refresh_token) throw new HTTPException(502,{message:'The dashboard returned an incomplete connection.'});
  const id=await digest(settings.dashboard+'\n'+me.sub);
  await c.env.DB.prepare(`INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES(?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET tokens=excluded.tokens,expires_at=excluded.expires_at,name=excluded.name,status='connected',refresh_lock=NULL,refresh_until=NULL`)
    .bind(id,settings.dashboard,me.sub,me.name||me.email||'Nileframe account',await seal(c.env,tokens,'connection:'+id),now()+tokens.expires_in).run();
  await syncPanels(c.env,id); return c.redirect('/?view=connections&connected=1');
});
app.get('/api/connections',async c=>c.json({connections:(await c.env.DB.prepare('SELECT id,dashboard,name,status FROM connections').all()).results,
  panels:(await c.env.DB.prepare('SELECT id,connection_id,name,origin,role,enabled,installation_id FROM panels ORDER BY name').all()).results}));
app.post('/api/connections/:id/sync',async c=>c.json({panels:await syncPanels(c.env,c.req.param('id'))}));
app.delete('/api/connections/:id',async c=>{
  await c.env.DB.batch([c.env.DB.prepare("UPDATE connections SET status='disconnected',tokens='',refresh_lock=NULL,refresh_until=NULL WHERE id=?").bind(c.req.param('id')),
    c.env.DB.prepare('UPDATE panels SET enabled=0 WHERE connection_id=?').bind(c.req.param('id'))]); return c.json({ok:true});
});
app.get('/api/overview',async c=>{
  const [counts,recent,workers,watchers]=await c.env.DB.batch([
    c.env.DB.prepare('SELECT status,count(*) AS total,sum(bytes) AS bytes FROM jobs GROUP BY status'),
    c.env.DB.prepare('SELECT id,title,status,stage,bytes,total_bytes,updated_at,reference_code,asset_id,upload_id,media_id FROM jobs ORDER BY updated_at DESC LIMIT 12'),
    c.env.DB.prepare('SELECT id,login,repository,state,enabled FROM accounts'),
    c.env.DB.prepare('SELECT count(*) AS total,sum(enabled) AS enabled FROM watchers')]);
  return c.json({counts:counts.results,recent:recent.results,workers:workers.results,watchers:watchers.results[0]});
});
app.get('/api/jobs',async c=>{
  const cursor=Number(c.req.query('before')??Number.MAX_SAFE_INTEGER); if(!Number.isSafeInteger(cursor)) throw new HTTPException(400,{message:'Invalid cursor.'});
  return c.json({jobs:(await c.env.DB.prepare(`SELECT id,asset_id,upload_id,title,source_url,quality,reference_code,panel_id,status,stage,bytes,total_bytes,media_id,error,updated_at,created_at FROM jobs WHERE created_at<=? ORDER BY created_at DESC,id LIMIT 100`).bind(cursor).all()).results});
});
app.post('/api/jobs',async c=>{ const job=await createJob(c.env,jobInput.parse(await boundedJson(c.req.raw))); return c.json({job},201); });
app.get('/api/jobs/:id',async c=>{
  const job=await c.env.DB.prepare('SELECT * FROM jobs WHERE id=?').bind(c.req.param('id')).first(); if(!job) throw new HTTPException(404,{message:'Job not found.'});
  delete job.claim_hash;
  const after=Number(c.req.query('after')??0); if(!Number.isSafeInteger(after)||after<0) throw new HTTPException(400,{message:'Invalid event cursor.'});
  const events=await c.env.DB.prepare('SELECT id,kind,data,created_at FROM events WHERE job_id=? AND id>? ORDER BY id LIMIT 200').bind(c.req.param('id'),after).all();
  return c.json({job,events:events.results});
});
app.post('/api/jobs/:id/control',async c=>{ const {operation}=z.object({operation:z.enum(['pause','retry','cancel'])}).parse(await boundedJson(c.req.raw)); await controlJob(c.env,c.req.param('id'),operation); return c.json({ok:true}); });
const watcherInput=z.object({name:z.string().trim().min(1).max(100),provider:z.enum(['JableTV','MissAV','SupJav','Hanime1','Huangguo']),category:z.string().min(1).max(100),panelId:z.string().min(1).max(200),intervalMinutes:z.number().int().min(15).max(10080).default(1440)});
app.get('/api/watchers',async c=>c.json({watchers:(await c.env.DB.prepare('SELECT * FROM watchers ORDER BY created_at DESC').all()).results}));
app.post('/api/watchers',async c=>{
  const input=watcherInput.parse(await boundedJson(c.req.raw));
  if(!await c.env.DB.prepare('SELECT id FROM panels WHERE id=? AND enabled=1').bind(input.panelId).first()) throw new HTTPException(409,{message:'Choose an accessible panel.'});
  const id=crypto.randomUUID(),baseline=now()-now()%86400;
  await c.env.DB.prepare('INSERT INTO watchers(id,name,provider,category,panel_id,baseline,interval_minutes,created_at) VALUES(?,?,?,?,?,?,?,?)')
    .bind(id,input.name,input.provider,input.category,input.panelId,baseline,input.intervalMinutes,now()).run();
  return c.json({id,baseline,enabled:false},201);
});
app.post('/api/watchers/:id/control',async c=>{
  const {operation}=z.object({operation:z.enum(['start','stop','scan'])}).parse(await boundedJson(c.req.raw));
  const result=await c.env.DB.prepare(`UPDATE watchers SET enabled=CASE WHEN ?='start' THEN 1 WHEN ?='stop' THEN 0 ELSE enabled END,
    scan_token=CASE WHEN ?='stop' THEN NULL ELSE scan_token END,scan_until=CASE WHEN ?='stop' THEN NULL ELSE scan_until END,
    next_scan=CASE WHEN ? IN ('start','scan') THEN ? ELSE next_scan END WHERE id=? RETURNING *`)
    .bind(operation,operation,operation,operation,operation,now(),c.req.param('id')).first();
  if(!result) throw new HTTPException(404,{message:'Watcher not found.'});
  if(operation==='stop')await c.env.DB.prepare("UPDATE jobs SET status=CASE WHEN status='running' THEN 'pause_requested' ELSE 'paused' END,paused_by_watcher=1 WHERE watcher_id=? AND status IN ('queued','running')").bind(c.req.param('id')).run();
  if(operation==='start')await c.env.DB.prepare("UPDATE jobs SET status=CASE WHEN status='pause_requested' THEN 'running' ELSE 'queued' END,paused_by_watcher=0,available_at=? WHERE watcher_id=? AND status IN ('paused','pause_requested') AND paused_by_watcher=1").bind(now(),c.req.param('id')).run();
  return c.json({watcher:result});
});

// Worker runtime credentials are separate from browser sessions and never
// authorize dashboard administration or GitHub provisioning.
app.use('/api/worker/*',async(c,next)=>{
  if(c.req.path==='/api/worker/exchange') return next();
  const token=c.req.header('authorization')?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
  const account=token?await c.env.DB.prepare(`SELECT a.id FROM worker_credentials w JOIN accounts a ON a.id=w.account_id
    WHERE w.hash=? AND w.expires_at>? AND a.enabled=1`).bind(await digest(token),now()).first<{id:string}>():null;
  if(!account) throw new HTTPException(401,{message:'The worker credential expired or was revoked.'});
  c.set('account',account.id); await next();
});
app.route('/api/worker',workerTasks);
app.get('/api/worker/work-state',async c=>{
  const ready=await c.env.DB.prepare(`SELECT
    EXISTS(SELECT 1 FROM jobs WHERE ((status='queued' AND available_at<=?) OR (status='running' AND lease_until<?)) AND attempts<max_attempts) OR
    EXISTS(SELECT 1 FROM metadata_tasks WHERE status='queued' OR (status='running' AND lease_until<?)) OR
    EXISTS(SELECT 1 FROM watchers WHERE enabled=1 AND coalesce(next_scan,0)<=? AND (scan_until IS NULL OR scan_until<?)) AS ready`)
    .bind(now(),now(),now(),now(),now()).first<{ready:boolean}>();return c.json({hasWork:!!ready?.ready});
});
const claimInput=z.object({claimToken:z.string().length(43),generation:z.number().int().positive()});
app.post('/api/worker/claim',async c=>{
  const {workerId}=z.object({workerId:z.string().min(1).max(150)}).parse(await boundedJson(c.req.raw));
  await maintain(c.env); return c.json({job:await claimJob(c.env,c.get('account'),workerId)});
});
app.post('/api/worker/jobs/:id/heartbeat',async c=>{
  const input=claimInput.parse(await boundedJson(c.req.raw)); const job=await requireClaim(c.env,c.req.param('id'),c.get('account'),input.claimToken,input.generation);
  const result=await c.env.DB.prepare('UPDATE jobs SET lease_until=?,updated_at=? WHERE id=? AND generation=? AND claim_hash=? AND lease_until>?')
    .bind(now()+90,now(),job.id,job.generation,job.claim_hash,now()).run();
  if(!result.meta.changes) throw new HTTPException(409,{message:'The claim expired.'}); return c.json({status:job.status,leaseUntil:now()+90});
});
app.post('/api/worker/jobs/:id/checkpoint',async c=>{ await checkpoint(c.env,c.req.param('id'),c.get('account'),checkpointInput.parse(await boundedJson(c.req.raw))); return c.json({ok:true}); });
app.post('/api/worker/jobs/:id/destination',async c=>{
  const input=claimInput.parse(await boundedJson(c.req.raw)); const job=await requireClaim(c.env,c.req.param('id'),c.get('account'),input.claimToken,input.generation);
  if(job.status!=='running') throw new HTTPException(409,{message:'The job has a stop request.'}); return c.json(await destination(c.env,job.panel_id));
});
app.post('/api/worker/jobs/:id/release',async c=>{
  const input=claimInput.extend({outcome:z.enum(['processing','retry','failed','cancelled','paused']),reason:z.string().max(500).default('')}).parse(await boundedJson(c.req.raw));
  const job=await requireClaim(c.env,c.req.param('id'),c.get('account'),input.claimToken,input.generation);
  const waiting=input.outcome==='processing';
  if(waiting && (job.stage!=='processing'||!job.media_id)) throw new HTTPException(409,{message:'Processing requires a registered media receipt.'});
  const state=job.status==='cancel_requested'?'cancelled':job.status==='pause_requested'?'paused':waiting?'queued':input.outcome==='retry'?(job.attempts>=job.max_attempts?'failed':'queued'):input.outcome;
  const released=await c.env.DB.prepare(`UPDATE jobs SET status=?,error=?,available_at=?,claim_hash=NULL,lease_until=NULL,updated_at=?,attempts=CASE WHEN ?=1 THEN 0 ELSE attempts END WHERE id=? AND generation=? AND claim_hash=? AND lease_until>? AND status=?`)
     .bind(state,waiting?null:input.reason,now()+(waiting?60:Math.min(900,2**job.attempts*5)),now(),Number(waiting),job.id,job.generation,job.claim_hash,now(),job.status).run();
  if(!released.meta.changes) throw new HTTPException(409,{message:'The job changed before release.'});
  await appendEvent(c.env,job.id,state,{reason:input.reason,generation:job.generation},crypto.randomUUID()); return c.json({ok:true});
});

export async function maintain(env: Env) {
  await env.DB.batch([
    env.DB.prepare("UPDATE jobs SET status='failed',error='The retry limit was reached.' WHERE status='queued' AND attempts>=max_attempts"),
    env.DB.prepare("UPDATE jobs SET status=CASE status WHEN 'cancel_requested' THEN 'cancelled' WHEN 'pause_requested' THEN 'paused' ELSE 'failed' END,error='The worker lease expired.',claim_hash=NULL WHERE lease_until<? AND (status IN ('cancel_requested','pause_requested') OR (status='running' AND attempts>=max_attempts))").bind(now()),
    env.DB.prepare('DELETE FROM sessions WHERE expires_at<?').bind(now()),env.DB.prepare('DELETE FROM oauth_states WHERE expires_at<?').bind(now()),
    env.DB.prepare('DELETE FROM worker_credentials WHERE expires_at<?').bind(now()),
  ]);
}
app.notFound(async c=>{ if(c.req.path.startsWith('/api/')) return c.json({error:'Endpoint not found.'},404); if(c.env.ASSETS) return c.env.ASSETS.fetch(c.req.raw); return c.text('Nileframe Flow API. Start the web app on port 3000.',200); });
export { app };

type RuntimeEnv=Omit<Env,'DB'> & {DATABASE_URL:string};
async function withDatabase<T>(env:RuntimeEnv,ctx:ExecutionContext,run:(bindings:Env)=>T|Promise<T>){
  const DB=database(env.DATABASE_URL);
  try{return await run({...env,DB});}
  finally{ctx.waitUntil(DB.close());}
}
export default {
  fetch(request:Request,env:RuntimeEnv,ctx:ExecutionContext){
    if(!new URL(request.url).pathname.startsWith('/api/') && env.ASSETS)return env.ASSETS.fetch(request);
    if(!env.DATABASE_URL)return Response.json({error:'DATABASE_URL is missing.'},{status:503});
    return withDatabase(env,ctx,bindings=>app.fetch(request,bindings,ctx));
  },
  scheduled(_event:ScheduledEvent,env:RuntimeEnv,ctx:ExecutionContext){
    ctx.waitUntil(withDatabase(env,ctx,maintain));
  }
};
