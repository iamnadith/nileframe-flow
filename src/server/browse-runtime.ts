import {Hono} from 'hono';
import {boundedJson,now} from './security';
import {HTTPException} from 'hono/http-exception';
import type {ContextEnv,Env} from './types';
import {browseReleaseSql,currentBrowseDispatchSql} from './browse-admission';
import {desiredWorkerVersion} from './github-provisioning';

export async function browseActivity(env:Env){
  await env.DB.prepare('UPDATE browse_runtime SET last_activity=?,active_until=? WHERE id=1').bind(now(),now()+3600).run();
}
export async function browseRunnerState(env:Env){
  const [runtime,account,dispatch]=await Promise.all([
    env.DB.prepare('SELECT last_activity,active_until FROM browse_runtime WHERE id=1').first<{last_activity:number;active_until:number}>(),
    env.DB.prepare("SELECT id,last_error FROM accounts WHERE enabled=1 AND state='ready' AND repository_id IS NOT NULL ORDER BY updated_at DESC LIMIT 1").first<{id:string;last_error:string|null}>(),
    env.DB.prepare(`SELECT d.id,d.run_id,a.repository,d.created_at,(${browseReleaseSql}) AS current_run,
      coalesce((SELECT max(w.last_seen) FROM worker_credentials w WHERE w.run_id=d.run_id AND w.account_id=d.account_id AND w.purpose='browse' AND w.expires_at>?),0) AS last_seen
      FROM dispatches d JOIN accounts a ON a.id=d.account_id WHERE ${currentBrowseDispatchSql}
      ORDER BY d.created_at DESC LIMIT 1`)
      .bind(desiredWorkerVersion(env),now()).first<{id:string;current_run:boolean;run_id:string|null;repository:string|null;last_seen:number;created_at:number}>(),
  ]);
  const waiting=!!account&&(runtime?.active_until??0)>now();
  const replacing=!!dispatch&&!dispatch.current_run;
  const state=!replacing&&dispatch?.last_seen&&dispatch.last_seen>now()-30?'running':account?.last_error?'blocked':replacing?'starting':
    dispatch?(dispatch.created_at<now()-600?'stalled':'starting'):waiting?'queued':'offline';
  const runUrl=dispatch?.run_id&&/^\d+$/.test(dispatch.run_id)&&dispatch.repository&&/^[\w.-]+\/[\w.-]+$/.test(dispatch.repository)
    ?'https://github.com/'+dispatch.repository+'/actions/runs/'+dispatch.run_id:undefined;
  return {state,idleSeconds:3600,lastActivityAt:runtime?.last_activity||null,lastSeenAt:dispatch?.last_seen||null,
    idleUntil:runtime?.active_until||null,runUrl,canStart:!!account&&!dispatch,
    message:!account?'Connect and sync a GitHub worker in Workers.':account.last_error||
      (replacing?'The previous browser is finishing. Flow will start the updated runner after GitHub confirms it stopped.':state==='stalled'?'The dispatched runner has not checked in. Check its GitHub run in Workers; its slot remains reserved.':
        state==='queued'?'Browsing requested; waiting for a dispatch.':state==='starting'?'Waiting for GitHub runner capacity and startup.':state==='running'?'Browsing runner ready.':'Start a runner, or browse a page to start one automatically.')};
}
export const browseRuntimeRoutes=new Hono<ContextEnv>();
browseRuntimeRoutes.get('/browse/runner',async c=>{
  const state=await browseRunnerState(c.env);
  if((state.idleUntil??0)>now()&&['starting','stalled','queued'].includes(state.state))
    c.header('X-Flow-Browse-Pending','1');
  return c.json(state);
});
browseRuntimeRoutes.post('/browse/runner',async c=>{
  if(c.req.raw.body)await boundedJson(c.req.raw);
  const state=await browseRunnerState(c.env);
  if(state.state==='offline'&&!state.canStart)throw new HTTPException(409,{message:state.message});
  await browseActivity(c.env);
  // The HTTP adapter schedules provisioning/dispatch after this fast response.
  return c.json(await browseRunnerState(c.env));
});
