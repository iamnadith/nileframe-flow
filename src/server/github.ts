import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';
import { boundedJson, digest, now, stableToken } from './security';
import type { ContextEnv, Env } from './types';
import {provision} from './github-provisioning';

const jwks=createRemoteJWKSet(new URL('https://token.actions.githubusercontent.com/.well-known/jwks'));
import {callback,configured,connectGitHub,github,type Account,type GitHubRepository,type GitHubRun} from './github-oauth';
import {pool} from './github-pool';
import {authorizeWorkflow,authorizeWorkflowRun} from './github-workflow-trust';
import {removeAccount,removedRuns} from './github-removal';
import {capacityProtocol,dispatchIdentity,isWorkerWorkflowPath,workerRunStatuses,observeWorkerRun} from './github-capacity';
type ReservationDiagnostic={id:string;account_id:string;state:string;run_id:string|null;repository_id:string|null;
  slot:number|null;kind:string;purpose:string|null;created_at:number;updated_at:number;absence_count:number;absence_first_at:number|null;
  absence_last_at:number|null;reservation_count:number;position:number};
type RetiredReservationDiagnostic={id:string;account_id:string;run_id:string|null;repository_id:string|null;slot:number|null;purpose:string|null;
  created_at:number;retired_at:number;retirement_reason:string;absence_count:number;absence_first_at:number|null;absence_last_at:number|null;
  retirement_evidence:{complete:boolean;workflowPath:string;repositories:{repositoryId:string;checkedAt:number;statusCounts:Record<string,number>}[]}|null;
  retired_count:number;position:number};
async function accountFor(env:Env,id:string){const row=await env.DB.prepare("SELECT * FROM accounts WHERE id=? AND id<>'flow:server' AND id NOT LIKE 'local:%' AND state<>'removed'").bind(id).first<Account>();if(!row)throw new HTTPException(404,{message:'GitHub account not found.'});return row;}
export const githubRoutes=new Hono<ContextEnv>();
githubRoutes.get('/connect',connectGitHub);
githubRoutes.get('/callback',async c=>{
  try{return await callback(c,provision);}
  catch(error){
    if(error instanceof HTTPException&&error.message.includes('connection request expired'))throw error;
    return c.redirect('/?view=workers&github=failed');
  }
});
githubRoutes.get('/accounts',async c=>{
  const [accounts,reservationRows,retiredRows,retiring]=await Promise.all([
    c.env.DB.prepare("SELECT id,login,repository,enabled,max_workers,state,visibility,checked_at,runs,last_error,capacity_protocol,runner_slots,(SELECT count(*) FROM dispatches d WHERE d.account_id=accounts.id AND d.state<>'completed' AND (d.admission_sha IS NULL OR d.capacity_protocol<>1 OR d.repository_id IS DISTINCT FROM accounts.repository_id OR d.runner_slots>accounts.runner_slots)) AS reserved_slots FROM accounts WHERE state<>'removed' AND id<>'flow:server' AND id NOT LIKE 'local:%' ORDER BY login").all<Account>(),
    c.env.DB.prepare(`SELECT * FROM (
    SELECT d.id,d.account_id,d.state,d.run_id,d.repository_id,d.slot,d.kind,d.purpose,d.created_at,d.updated_at,d.absence_count,d.absence_first_at,d.absence_last_at,
      count(*) OVER(PARTITION BY d.account_id)::integer AS reservation_count,
      row_number() OVER(PARTITION BY d.account_id ORDER BY d.created_at,d.id)::integer AS position
    FROM dispatches d JOIN accounts a ON a.id=d.account_id AND a.state<>'removed' WHERE d.state<>'completed'
  ) active WHERE position<=20 ORDER BY account_id,position`).all<ReservationDiagnostic>(),
    c.env.DB.prepare(`SELECT * FROM (
      SELECT d.id,d.account_id,d.run_id,d.repository_id,d.slot,d.purpose,d.created_at,d.retired_at,d.retirement_reason,d.absence_count,
        d.absence_first_at,d.absence_last_at,d.absence_last_evidence AS retirement_evidence,
        count(*) OVER(PARTITION BY d.account_id)::integer AS retired_count,
        row_number() OVER(PARTITION BY d.account_id ORDER BY d.retired_at DESC,d.id)::integer AS position
      FROM dispatches d JOIN accounts a ON a.id=d.account_id AND a.state<>'removed'
      WHERE d.state='completed' AND d.retired_at IS NOT NULL
    ) recent WHERE position<=5 ORDER BY account_id,position`).all<RetiredReservationDiagnostic>(),
    removedRuns(c.env),
  ]);
  const reservations=new Map<string,ReservationDiagnostic[]>();
  for(const row of reservationRows.results){const rows=reservations.get(row.account_id)??[];rows.push(row);reservations.set(row.account_id,rows);}
  const retiredReservations=new Map<string,RetiredReservationDiagnostic[]>();
  for(const row of retiredRows.results){const rows=retiredReservations.get(row.account_id)??[];rows.push(row);retiredReservations.set(row.account_id,rows);}
  return c.json({configured:configured(c.env),retiring:retiring.length,accounts:accounts.results.map(a=>{
    const capacityState=a.capacity_protocol===capacityProtocol?'ready':'draining';
    const canDispatch=!!a.enabled&&a.state==='ready'&&capacityState==='ready'&&Number(a.runner_slots)>0;
    const reserved=Number((a as Account&{reserved_slots?:number}).reserved_slots??0);
    const capacityNote=reserved?`${reserved} capacity hold${reserved===1?'':'s'}; ${capacityState==='ready'?`${a.runner_slots} managed slots in total`:`checking admission for ${a.runner_slots} slots`}.`:undefined;
    const rows=reservations.get(a.id)??[];
    const reservationCount=rows[0]?.reservation_count??0;
    const reservationDetails=rows.map(({id,state,run_id,repository_id,slot,kind,purpose,created_at,updated_at,absence_count,absence_first_at,absence_last_at})=>
      ({id,state,run_id,repository_id,slot,kind,purpose,created_at,updated_at,absence_count,absence_first_at,absence_last_at}));
    const retired=retiredReservations.get(a.id)??[];
    const retiredCount=retired.length;
    const retiredDetails=retired.map(({id,run_id,repository_id,slot,purpose,created_at,retired_at,retirement_reason,absence_count,
      absence_first_at,absence_last_at,retirement_evidence})=>({id,run_id,repository_id,slot,purpose,created_at,retired_at,retirement_reason,
      absence_count,absence_first_at,absence_last_at,retirement_evidence}));
    try{
      const runs=JSON.parse(a.runs);
      const failed=Array.isArray(runs)?runs.filter(r=>r?.cancellationFailed&&/^\d+$/.test(r.id)).map(r=>'#'+r.id):[];
      const notice=failed.length?'Cancellation unconfirmed for '+failed.join(', ')+'. Flow will recheck these runs.':'';
      const pending=rows.filter(row=>!row.run_id).length;
      const breakdown=pending?pending+' awaiting a GitHub run ID.':'';
      if(Array.isArray(runs))return {...a,capacityState,canDispatch,capacityNote:[capacityNote,breakdown,notice].filter(Boolean).join(' ')||undefined,reservationCount,reservations:reservationDetails,
        retiredReservationCount:retiredCount,retiredReservations:retiredDetails,
        runs:runs.filter(r=>r&&typeof r.status==='string'&&typeof r.url==='string'&&r.url.startsWith('https://github.com/'))};
    }catch{}
    return {...a,capacityState,canDispatch,capacityNote,reservationCount,reservations:reservationDetails,retiredReservationCount:retiredCount,
      retiredReservations:retiredDetails,runs:[],last_error:a.last_error||'Run history unavailable. Refresh this account.'};
  })});
});
githubRoutes.post('/refresh',async c=>c.json(await pool(c.env,'inspect')));
githubRoutes.post('/auto',async c=>c.json(await pool(c.env,'auto')));
githubRoutes.delete('/accounts/:id',async c=>{if(c.req.param('id')==='flow:server'||c.req.param('id').startsWith('local:'))throw new HTTPException(404);return c.json(await removeAccount(c.env,c.req.param('id')));});
githubRoutes.post('/accounts/:id/provision',async c=>c.json(await provision(c.env,await accountFor(c.env,c.req.param('id')))));
githubRoutes.post('/accounts/:id/dispatch',async c=>c.json(await pool(c.env,'manual',c.req.param('id'))));
githubRoutes.post('/accounts/:id/runs/:run/stop',async c=>{
  const a=await accountFor(c.env,c.req.param('id')),id=c.req.param('run');
  if(!a.repository_id||!a.repository||!/^\d+$/.test(id)||!Number.isSafeInteger(Number(id)))throw new HTTPException(404);
  const owner=await c.env.DB.prepare("SELECT admission_sha FROM dispatches WHERE account_id=? AND repository_id=? AND run_id=? AND state<>'completed' AND admission_sha IS NOT NULL")
    .bind(a.id,a.repository_id,id).first<{admission_sha:string}>();
  if(!owner)throw new HTTPException(409,{message:'No verified active reservation for this run. Refresh Workers.'});
  const repo=await github<GitHubRepository>(c.env,a,'/repositories/'+a.repository_id);
  if(String(repo.id)!==a.repository_id||String(repo.owner.id)!==a.github_id||repo.full_name!==a.repository)
    throw new HTTPException(409,{message:'Worker repository ownership changed.'});
  const path='/repos/'+a.repository+'/actions/runs/'+id;
  async function read(){
    const run=await github<GitHubRun>(c.env,a,path);
    if(String(run.id)!==id||!isWorkerWorkflowPath(run.path)||run.head_sha!==owner!.admission_sha||run.run_attempt!==1||
      !['workflow_dispatch','schedule'].includes(run.event??''))throw new HTTPException(409,{message:'GitHub worker identity changed. Refresh Workers.'});
    return run;
  }
  let run=await read();
  if(run.status!=='completed'){
    if(!workerRunStatuses.some(status=>status===run.status))throw new HTTPException(409,{message:'Refresh the GitHub run status first.'});
    let failure:unknown;
    try{await github(c.env,a,path+'/cancel','POST');}catch(error){failure=error;}
    run=await read();
    if(failure&&run.status!=='completed')throw failure;
  }
  await observeWorkerRun(c.env,a,a.repository_id,run);
  if(run.status==='completed'){
    await c.env.DB.prepare("UPDATE accounts SET runs=coalesce((SELECT jsonb_agg(item) FROM jsonb_array_elements(runs::jsonb) item WHERE item->>'id'<>?),'[]'::jsonb)::text WHERE id=? AND repository_id=?")
      .bind(id,a.id,a.repository_id).run();
  }
  return c.json({state:run.status==='completed'?'stopped':'stopping'});
});
githubRoutes.post('/accounts/:id/control',async c=>{
  const {enabled,maxWorkers}=z.object({enabled:z.boolean(),maxWorkers:z.number().int().min(1).max(5).optional()}).parse(await boundedJson(c.req.raw));
  const account=await accountFor(c.env,c.req.param('id'));
  const changed=await c.env.DB.prepare("UPDATE accounts SET enabled=?,max_workers=coalesce(?,max_workers),updated_at=? WHERE id=? AND state<>'removed'")
    .bind(enabled?1:0,maxWorkers??null,now(),account.id).run();
  if(!changed.meta.changes)throw new HTTPException(404,{message:'GitHub account not found.'});
  if(!enabled)await c.env.DB.prepare('DELETE FROM worker_credentials WHERE account_id=?').bind(account.id).run();
  return c.json({ok:true});
});
export async function exchangeRunner(env:Env,raw:unknown){
  const input=z.object({accountId:z.uuid(),assertion:z.string().min(100).max(16000)}).parse(raw),account=await accountFor(env,input.accountId);
  if(!account.enabled||account.state!=='ready'||!account.repository_id||!account.repository)throw new HTTPException(403,{message:'This worker is disabled or not provisioned.'});
  if(account.capacity_protocol!==capacityProtocol)throw new HTTPException(409,{message:'Legacy GitHub runners are draining. New runner exchanges are paused.'});
  let payload;
  try{({payload}=await jwtVerify(input.assertion,jwks,{issuer:'https://token.actions.githubusercontent.com',audience:env.PUBLIC_ORIGIN,algorithms:['RS256'],maxTokenAge:'10 minutes',requiredClaims:['iat','exp','sub','run_id','repository_visibility']}));}
  catch{throw new HTTPException(401,{message:'GitHub could not verify this runner identity.'});}
  await authorizeWorkflow(env,account,payload);
  const run=await github<GitHubRun>(env,account,'/repos/'+account.repository+'/actions/runs/'+payload.run_id);
  authorizeWorkflowRun(run,payload);
  const match=dispatchIdentity(run.display_title);
  const confirmed=match&&await env.DB.prepare(`UPDATE dispatches SET state='observed',run_id=?,updated_at=? WHERE id=? AND account_id=? AND
    (run_id IS NULL OR run_id=?) AND state IN ('dispatching','dispatched','observed','uncertain')
    AND kind='dispatch' AND capacity_protocol=1 AND repository_id=? AND slot=? AND admission_sha=? RETURNING id,purpose,runner_slots,shared_worker`)
    .bind(String(payload.run_id),now(),match.id,account.id,String(payload.run_id),account.repository_id,match.slot,String(payload.sha)).first<{id:string;purpose:'browse'|'transfer';runner_slots:number;shared_worker:number}>();
  if(!confirmed||!['queued','requested','waiting','pending','in_progress'].includes(run.status)||run.run_attempt!==1)
    throw new HTTPException(403,{message:'Only a current Flow dispatch can claim work.'});
  // A runner may retry this POST after the server issued its response but the
  // network lost it. Derive the same credential for this verified run and
  // upsert only that exact account/run/purpose tuple, so the retry is safe.
  const token=await stableToken(env,'nileframe-flow-worker-credential-v1',JSON.stringify([
    env.PUBLIC_ORIGIN,account.id,account.repository_id,String(payload.run_id),run.run_attempt,confirmed.purpose
  ]));
  const [,,issued]=await env.DB.batch([
    env.DB.prepare('SELECT id FROM pool_lock WHERE id=1 FOR UPDATE'),
    env.DB.prepare(`UPDATE dispatches SET state='completed',updated_at=?,retirement_reason='matched_durable_dispatch'
      WHERE account_id=? AND repository_id=? AND run_id=? AND kind<>'dispatch' AND state<>'completed'`)
      .bind(now(),account.id,account.repository_id,String(payload.run_id)),
    env.DB.prepare(`WITH active AS (
      SELECT DISTINCT w.run_id,w.account_id FROM worker_credentials w
      JOIN dispatches d ON d.run_id=w.run_id AND d.account_id=w.account_id
      WHERE w.expires_at>? AND d.state='observed' AND w.run_id<>?
    ) INSERT INTO worker_credentials(hash,account_id,expires_at,run_id,purpose,last_seen,last_activity,shared_worker)
      SELECT ?,id,?,?,?,?,?,? FROM accounts WHERE id=? AND enabled=1 AND state='ready'
      AND capacity_protocol=1 AND runner_slots>=? AND ? BETWEEN 1 AND runner_slots
      AND EXISTS(SELECT 1 FROM dispatches d WHERE d.id=? AND d.account_id=accounts.id AND d.state='observed' AND d.admission_sha=? AND d.runner_slots<=accounts.runner_slots)
      AND (workflow_sha=? OR EXISTS(SELECT 1 FROM worker_workflows h WHERE h.account_id=accounts.id AND h.sha=? AND h.repository_id=accounts.repository_id AND h.capacity_protocol=1 AND h.runner_slots<=accounts.runner_slots AND h.expires_at>?))
      AND (SELECT count(*) FROM active WHERE account_id=?)<max_workers
    ON CONFLICT(hash) DO UPDATE SET expires_at=excluded.expires_at,last_seen=excluded.last_seen,last_activity=excluded.last_activity
      WHERE worker_credentials.account_id=excluded.account_id AND worker_credentials.run_id=excluded.run_id
        AND worker_credentials.purpose=excluded.purpose`)
      .bind(now(),String(payload.run_id),await digest(token),now()+21600,String(payload.run_id),confirmed.purpose,0,0,confirmed.shared_worker,account.id,confirmed.runner_slots,match!.slot,confirmed.id,String(payload.sha),String(payload.sha),String(payload.sha),now(),account.id)
  ]);
  if(!issued.meta.changes)throw new HTTPException(409,{message:'Worker capacity changed.'});
  return {token,expiresIn:21600,purpose:confirmed.purpose};
}
