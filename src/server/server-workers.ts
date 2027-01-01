import {spawn,type ChildProcess} from 'node:child_process';
import {resolve,isAbsolute} from 'node:path';
import {createHash} from 'node:crypto';
import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import type {Env,ContextEnv} from './types';
import {now,random,digest,boundedJson} from './security';
import {workerSource} from './worker-source';

// Reserved system account. GitHub enrollment never uses a colon in an ID.
// enabled controls the embedded process, state selects the external policy.
const id='flow:server';
const script=resolve(process.cwd(),'workers','server-worker.py');
const checksum=createHash('sha256').update(workerSource).digest('hex');
const config=z.object({mode:z.enum(['github','server','paused','mixed','local-only']),limit:z.number().int().min(1).max(5)});
type Local={devices:number;enabled:number;max_workers:number;state:string;last_error:string|null};
export const serverAccount=(env:Env)=>env.DB.prepare("SELECT enabled,max_workers,state,last_error,(SELECT count(*)::int FROM accounts WHERE id LIKE 'local:%' AND enabled=1 AND checked_at>?) AS devices FROM accounts WHERE id='flow:server'").bind(now()-90).first<Local>();
function python(){
  const binary=process.env.FLOW_SERVER_PYTHON;
  return binary&&isAbsolute(binary)&&!process.env.VERCEL?binary:null;
}
export function serverWorkerInvocation(binary:string,check=false,platform:NodeJS.Platform=process.platform,virtual=process.env.FLOW_BROWSER_VIRTUAL_DISPLAY==='1'){
  const args=['-I',script,checksum,...(check?['--check']:[])];
  const privateDisplay=platform==='linux'&&virtual;
  return {command:privateDisplay?'/usr/bin/xvfb-run':binary,args:privateDisplay?['-a','-s','-screen 0 1920x1080x24 -nolisten tcp',binary,...args]:args,privateDisplay};
}
export function shouldLaunchDedicatedBrowse(browse:boolean,browsers:number,sharedWorkers:number){
  return browse&&browsers===0&&sharedWorkers===0;
}
function childEnvironment(privateDisplay=false){
  const result:NodeJS.ProcessEnv={NODE_ENV:process.env.NODE_ENV,PYTHONUTF8:'1',PYTHONDONTWRITEBYTECODE:'1'};
  for(const name of ['PATH','HOME','TEMP','TMP','TMPDIR','SystemRoot','USERPROFILE','LOCALAPPDATA','PROGRAMFILES','PROGRAMFILES(X86)','LANG','SSL_CERT_FILE'])
    if(process.env[name])result[name]=process.env[name];
  if(privateDisplay)result.FLOW_BROWSER_VIRTUAL_DISPLAY='1';
  return result;
}
function stopProcess(child:ChildProcess,privateDisplay:boolean){
  if(child.exitCode!==null||child.signalCode!==null)return;
  if(privateDisplay&&child.pid){try{process.kill(-child.pid,'SIGTERM');return;}catch{}}
  child.kill();
}
export async function checkServerRuntime(invocation:ReturnType<typeof serverWorkerInvocation>,timeout=30000){
  await new Promise<void>((resolve,reject)=>{
    const child=spawn(invocation.command,invocation.args,{env:childEnvironment(invocation.privateDisplay),stdio:'ignore',windowsHide:true,detached:invocation.privateDisplay});
    const timer=setTimeout(()=>{stopProcess(child,invocation.privateDisplay);reject(new Error('Server runtime check timed out'));},timeout);
    child.once('error',error=>{clearTimeout(timer);reject(error);});
    child.once('close',code=>{clearTimeout(timer);if(code===0)resolve();else reject(new Error('Server runtime check failed'));});
  });
}
export const serverWorkerRoutes=new Hono<ContextEnv>();
serverWorkerRoutes.get('/',async c=>{
  const row=await serverAccount(c.env);
  const runs=row?await c.env.DB.prepare("SELECT purpose,run_id,last_seen FROM worker_credentials WHERE account_id=? AND expires_at>?").bind(id,now()).all():null;
  const devices=await c.env.DB.prepare("SELECT id,login,checked_at FROM accounts WHERE id LIKE 'local:%' AND enabled=1 AND checked_at>?").bind(now()-90).all();
  return c.json({available:!!python(),devices:devices.results,mode:row?.enabled?'server':row?.state==='standby'||!row?'github':row.state,
    limit:row?.max_workers??1,error:row?.last_error,runs:runs?.results??[]});
});
export const memberWorkerStatusRoutes=new Hono<ContextEnv>();
memberWorkerStatusRoutes.get('/member/workers/status',async c=>{
  const member=c.get('member');
  if(!member)throw new HTTPException(401);
  const ids=JSON.stringify(member.panels.map(panel=>panel.id));
  const counts=await c.env.DB.prepare(`SELECT count(*) FILTER(WHERE status='queued')::int AS queued,
    count(*) FILTER(WHERE status IN ('running','pause_requested','cancel_requested'))::int AS running,
    count(*) FILTER(WHERE status IN ('failed','blocked'))::int AS failed
    FROM jobs WHERE panel_deleted_at=0 AND panel_id IN (SELECT jsonb_array_elements_text(?::jsonb))`).bind(ids)
    .first<{queued:number;running:number;failed:number}>();
  return c.json({memberScoped:true,panelCount:member.panels.length,queued:counts?.queued??0,running:counts?.running??0,failed:counts?.failed??0});
});
serverWorkerRoutes.post('/',async c=>{
  const {mode,limit}=config.parse(await boundedJson(c.req.raw));
  if(mode==='server'){
    const binary=python();
    if(!binary)throw new HTTPException(409,{message:'Deploy Flow with the server worker runtime first.'});
    const invocation=serverWorkerInvocation(binary,true);
    try{await checkServerRuntime(invocation);}
    catch{
      throw new HTTPException(409,{message:'Server check failed. Verify Python 3.12, worker dependencies, Chrome and FFmpeg before enabling.'});
    }
  }
  await c.env.DB.batch([c.env.DB.prepare(`INSERT INTO accounts(id,login,token,enabled,max_workers,state,updated_at)
    VALUES(?,'This server','',?,?,?,?) ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,
    max_workers=excluded.max_workers,state=excluded.state,last_error=NULL,updated_at=excluded.updated_at`)
    .bind(id,mode==='server'?1:0,limit,mode==='server'?'ready':mode==='github'?'standby':mode,now()),
    c.env.DB.prepare("UPDATE accounts SET enabled=0,token='',sync_key=NULL WHERE id LIKE 'local:%' AND (enabled=1 OR sync_key IS NOT NULL) AND ?=1")
      .bind(mode==='mixed'||mode==='local-only'?0:1)]);

  return c.json({mode,limit});
});

// A child receives only one short-lived credential over stdin. The parent
// renews the lease while it owns the process. A restart frees it within 90s.
async function launch(env:Env,key:string,purpose:'browse'|'transfer',limit:number){
  const binary=python();
  if(!binary){
    await env.DB.prepare("UPDATE accounts SET last_error='This deployment lacks the server worker runtime. Choose External workers.' WHERE id=?").bind(id).run();
    throw new HTTPException(409,{message:'This deployment lacks the server worker runtime.'});
  }
  const token=random(),hash=await digest(token),run='server-'+crypto.randomUUID();
  const inserted=await env.DB.prepare(`INSERT INTO worker_credentials(hash,account_id,expires_at,run_id,purpose,last_seen,last_activity,shared_worker)
    SELECT ?,id,?,?,?,0,0,? FROM accounts a WHERE id=? AND enabled=1 AND state='ready'
      AND EXISTS(SELECT 1 FROM pool_lock WHERE id=1 AND key=? AND expires_at>?)
      AND (SELECT count(*) FROM worker_credentials WHERE account_id=a.id AND purpose=? AND expires_at>?)<?
      RETURNING hash`).bind(hash,now()+90,run,purpose,purpose==='transfer'?1:0,id,key,now()+5,purpose,now(),limit).first();
  if(!inserted)return null;
  const invocation=serverWorkerInvocation(binary);
  const child=spawn(invocation.command,invocation.args,{env:childEnvironment(invocation.privateDisplay),stdio:['pipe','ignore','ignore'],windowsHide:true,detached:invocation.privateDisplay});
  // Node's spawn timeout kills only xvfb-run. Terminate this worker's own
  // process group so a timed-out wrapper cannot leave Python/Chrome behind.
  const lifetime=setTimeout(()=>stopProcess(child,invocation.privateDisplay),21500000);
  lifetime.unref();
  const renew=setInterval(()=>{
    void env.DB.prepare('UPDATE worker_credentials SET expires_at=? WHERE hash=? AND account_id=? AND expires_at>? RETURNING hash')
      .bind(now()+90,hash,id,now()).first().then(row=>{if(!row)stopProcess(child,invocation.privateDisplay);}).catch(()=>console.warn('Server worker renewal deferred.'));
  },20000);
  renew.unref();
  child.on('error',()=>console.warn('Server worker startup failed.'));
  child.stdin.on('error',()=>{});
  child.once('close',(code)=>{
    clearTimeout(lifetime);
    clearInterval(renew);
    void env.DB.batch([
      env.DB.prepare('DELETE FROM worker_credentials WHERE hash=? AND account_id=?').bind(hash,id),
      env.DB.prepare("UPDATE accounts SET last_error=?,checked_at=? WHERE id=? AND enabled=1").bind(
        code===0?null:'Server worker exited'+(code===null?'':' (code '+code+')')+'. Check the server runtime and transfer trace.',now(),id),
    ]).catch(()=>console.warn('Server worker lease cleanup deferred.'));
  });
  child.stdin.end(JSON.stringify({origin:env.PUBLIC_ORIGIN,token,purpose,run,
    sample:env.ALLOW_LOOPBACK==='true'&&/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(env.PUBLIC_ORIGIN)}));
  return run;
}
export async function runOnServer(env:Env,key:string,local:Local,demand:{files:number;auxiliary:boolean}|null,manualBrowse:boolean){
  const submitted:string[]=[];
  const counts=await env.DB.prepare(`SELECT count(*) FILTER(WHERE purpose='browse')::int AS browsers,
      count(*) FILTER(WHERE purpose='transfer')::int AS transfers,
      count(*) FILTER(WHERE shared_worker=1)::int AS shared FROM worker_credentials WHERE account_id=? AND expires_at>?`)
    .bind(id,now()).first<{browsers:number;transfers:number;shared:number}>();
  const browse=manualBrowse||await env.DB.prepare(`SELECT 1 FROM browse_runtime WHERE manual_start_pending=1 OR EXISTS(
    SELECT 1 FROM source_pages WHERE attempts<3 AND (status='queued' OR status='running' AND lease_until<?))`).bind(now()).first();
  const desired=Math.min(local.max_workers,Math.max(Number(demand?.files??0),demand?.auxiliary?1:0));
  let transfers=counts?.transfers??0;
  let shared=counts?.shared??0;
  for(let i=transfers;i<desired;i++){
    const run=await launch(env,key,'transfer',local.max_workers);
    if(run){submitted.push(run);transfers++;shared++;}
  }
  if(shouldLaunchDedicatedBrowse(!!browse,counts?.browsers??0,shared)){
    const run=await launch(env,key,'browse',1);if(run)submitted.push(run);
  }
  return {state:submitted.length?'dispatched':'capacity',submitted,total:submitted.length+(counts?.browsers??0)+(counts?.transfers??0)};
}
