import {Hono} from 'hono';
import {boundedJson,now} from './security';
import {HTTPException} from 'hono/http-exception';
import type {ContextEnv,Env} from './types';
import {browseReleaseSql,currentBrowseDispatchSql} from './browse-admission';
import {desiredWorkerVersion} from './github-provisioning';
import {pendingBrowserVerification} from './browser-verification';

export async function browseActivity(env:Env){
  await env.DB.prepare('UPDATE browse_runtime SET last_activity=?,active_until=? WHERE id=1').bind(now(),now()+3600).run();
}
export async function browseRunnerState(env:Env){
  const local=await env.DB.prepare(`SELECT a.id,a.enabled,a.state,a.last_error,b.last_activity,b.active_until,w.last_seen,w.run_id
    FROM accounts a CROSS JOIN browse_runtime b LEFT JOIN worker_credentials w ON w.account_id=a.id AND (w.purpose='browse' OR w.shared_worker=1) AND w.expires_at>?
    WHERE ((a.id='flow:server' AND (a.enabled=1 OR a.state IN ('paused','local-only'))) OR
      (a.id LIKE 'local:%' AND a.enabled=1 AND a.checked_at>?)) AND b.id=1 ORDER BY a.enabled DESC,a.updated_at,a.id,w.last_seen DESC NULLS LAST,w.expires_at DESC LIMIT 1`).bind(now(),now()-90)
    .first<{id:string;enabled:number;state:string;last_error:string|null;last_activity:number;active_until:number;last_seen:number|null;run_id:string|null}>();
  if(local){
    const verification=local.enabled?await pendingBrowserVerification(env,local.id,local.run_id):null;
    const state=!local.enabled?'blocked':verification?'verification':local.last_seen?'running':local.last_seen===0?'starting':local.last_error?'blocked':local.active_until>now()?'queued':'offline';
    return {state,verificationId:verification?.id,idleSeconds:3600,lastActivityAt:local.last_activity||null,lastSeenAt:verification?.updated_at||local.last_seen||null,
      idleUntil:local.active_until||null,runUrl:undefined,canStart:!!local.enabled&&local.last_seen===null,
      message:verification?.provider==='Runner'?'Chrome is ready. Open the runner window.':verification?'The worker is waiting for you to verify '+verification.provider+'. Open Verify website to continue.':local.state==='local-only'?'Waiting for a Local hosted connection.':!local.enabled?'Workers are paused. Enable a worker in Workers.':state==='running'?(local.id==='flow:server'?'Browsing on this server.':'Browsing on a Local hosted worker.'):
        local.last_error||(state==='offline'?'Browse a page to start a server worker.':'Starting the browser on this server.')};
  }
  const [runtime,account,dispatch]=await Promise.all([
    env.DB.prepare(`SELECT last_activity,active_until,(manual_start_pending=1 OR EXISTS(
      SELECT 1 FROM source_pages WHERE attempts<3 AND (status='queued' OR status='running' AND lease_until<?))) AS requested
      FROM browse_runtime WHERE id=1`).bind(now()).first<{last_activity:number;active_until:number;requested:boolean}>(),
    env.DB.prepare("SELECT id,NULLIF(last_error,?) AS last_error FROM accounts WHERE enabled=1 AND state='ready' AND repository_id IS NOT NULL ORDER BY (capacity_protocol=1 AND runner_slots>0) DESC,2 NULLS FIRST,updated_at DESC LIMIT 1").bind('An older queued run could not be cancelled. Its capacity stays reserved; remaining verified slots can still be used.').first<{id:string;last_error:string|null}>(),
    env.DB.prepare(`SELECT d.id,d.account_id,d.run_id,a.repository,d.created_at,(${browseReleaseSql}) AS current_run,
      coalesce((SELECT max(w.last_seen) FROM worker_credentials w WHERE w.run_id=d.run_id AND w.account_id=d.account_id AND (w.purpose='browse' OR w.shared_worker=1) AND w.expires_at>?),0) AS last_seen
      FROM dispatches d JOIN accounts a ON a.id=d.account_id WHERE ${currentBrowseDispatchSql}
      ORDER BY current_run DESC,last_seen DESC,d.created_at DESC LIMIT 1`)
      .bind(desiredWorkerVersion(env),now()).first<{id:string;account_id:string;current_run:boolean;run_id:string|null;repository:string|null;last_seen:number;created_at:number}>(),
  ]);
  const waiting=!!account&&!!runtime?.requested;
  const replacing=!!dispatch&&!dispatch.current_run;
  const verification=dispatch&&!replacing?await pendingBrowserVerification(env,dispatch.account_id,dispatch.run_id):null;
  const state=verification?'verification':!replacing&&dispatch?.last_seen&&dispatch.last_seen>now()-45?'running':!dispatch&&account?.last_error?'blocked':replacing?'starting':
    dispatch?(dispatch.created_at<now()-600?'stalled':'starting'):waiting?'queued':'offline';
  const runUrl=dispatch?.run_id&&/^\d+$/.test(dispatch.run_id)&&dispatch.repository&&/^[\w.-]+\/[\w.-]+$/.test(dispatch.repository)
    ?'https://github.com/'+dispatch.repository+'/actions/runs/'+dispatch.run_id:undefined;
  return {state,verificationId:verification?.id,idleSeconds:3600,lastActivityAt:runtime?.last_activity||null,lastSeenAt:verification?.updated_at||dispatch?.last_seen||null,
    idleUntil:runtime?.active_until||null,runUrl,canStart:!!account&&!dispatch,
    message:verification?.provider==='Runner'?'Chrome is ready. Open the runner window.':verification?'The worker is waiting for you to verify '+verification.provider+'. Open Verify website to continue.':!account?'Connect and sync a GitHub worker in Workers.':(state==='blocked'&&account.last_error)||
      (replacing?'The previous browser is finishing. Flow will start the updated runner after GitHub confirms it stopped.':state==='stalled'?'The dispatched runner has not checked in. Check its GitHub run in Workers; its slot remains reserved.':
        state==='queued'?'Browsing requested; waiting for a dispatch.':state==='starting'?'Waiting for GitHub runner capacity and startup.':state==='running'?'Browsing runner ready.':'Start a runner, or browse a page to start one automatically.')};
}
export const browseRuntimeRoutes=new Hono<ContextEnv>();
function memberRunner({state,idleSeconds,idleUntil,canStart}:Awaited<ReturnType<typeof browseRunnerState>>){
  const message=state==='verification'?'A workspace administrator must review this site.':
    state==='running'?'The browsing worker is ready.':
    state==='blocked'?'Ask your workspace administrator to check worker availability.':
    state==='offline'?'Start a browsing worker to load new pages.':'Waiting for a browsing worker.';
  return {state,idleSeconds,idleUntil,canStart,message};
}
browseRuntimeRoutes.get('/browse/runner',async c=>{
  const state=await browseRunnerState(c.env);
  if((state.idleUntil??0)>now()&&['starting','stalled','queued'].includes(state.state))
    c.header('X-Flow-Browse-Pending','1');
  return c.json(c.get('member')?memberRunner(state):state);
});
browseRuntimeRoutes.post('/browse/runner',async c=>{
  const body=c.req.raw.body?await boundedJson(c.req.raw) as {desktop?:boolean}:null;
  const state=await browseRunnerState(c.env);
  if(['offline','blocked'].includes(state.state)&&!state.canStart)throw new HTTPException(409,{message:c.get('member')?memberRunner(state).message:state.message});
  await browseActivity(c.env);
  if(body?.desktop===true&&!state.verificationId){
    await c.env.DB.prepare("UPDATE browse_runtime SET console_until=?,manual_start_pending=CASE WHEN ? THEN 1 ELSE manual_start_pending END WHERE id=1 AND console_until<=? AND NOT EXISTS(SELECT 1 FROM browser_verifications WHERE provider='Runner' AND state='waiting' AND expires_at>? AND updated_at>?)")
      .bind(now()+300,state.canStart,now(),now(),now()-45).run();
  }else if(state.canStart)await c.env.DB.prepare('UPDATE browse_runtime SET manual_start_pending=1 WHERE id=1').run();
  // The HTTP adapter schedules provisioning/dispatch after this fast response.
  const next=await browseRunnerState(c.env);
  return c.json(c.get('member')?memberRunner(next):next);
});
