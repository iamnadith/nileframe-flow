import {workerTransferDue} from './jobs';
import { github,conflict,type Account,type GitHubRepository,type GitHubRun } from './github-oauth';
import { now,random } from './security';
import type { Env } from './types';
import { HTTPException } from 'hono/http-exception';
import {provision,workerVersion} from './github-provisioning';
import {reconcileRemoved} from './github-removal';
import {GitHubAuthenticationError} from './github-token';
import {metadataRetryLimit} from './metadata-policy';

const workflow='/actions/workflows/flow-worker.yml';
type Run={id:string;status:string;url:string};
type Purpose='transfer'|'browse';
type PoolAccount=Account&{sync_until:number|null};
async function recordFailure(env:Env,a:Account,error:unknown){
  const message=error instanceof HTTPException?error.message:'Cannot check GitHub Actions.';
  await env.DB.prepare("UPDATE accounts SET last_error=?,state=CASE WHEN ? THEN 'reconnect' ELSE state END WHERE id=? AND token=? AND state<>'removed'")
    .bind(message,error instanceof GitHubAuthenticationError,a.id,a.token).run();
}
// A failing account cannot lend its slots to another GitHub identity, but its
// durable work still consumes demand until the run is confirmed finished.
async function reserved(env:Env,a:Account){
  const dispatches=(await env.DB.prepare(`SELECT run_id,purpose FROM dispatches WHERE account_id=? AND state<>'completed'
    AND (run_id IS NOT NULL OR state IN ('dispatching','dispatched','uncertain') AND updated_at>?)`)
    .bind(a.id,now()-21600).all<{run_id:string|null;purpose:Purpose}>()).results;
  let runs:Run[]=[];
  try{const value=JSON.parse(a.runs);if(Array.isArray(value))runs=value.filter(run=>run&&typeof run.id==='string'&&run.status!=='completed');}catch{}
  const known=new Set(dispatches.map(dispatch=>dispatch.run_id));
  const extra=runs.filter(run=>!known.has(run.id)).length;
  return {used:dispatches.length+extra,transfers:dispatches.filter(dispatch=>dispatch.purpose!=='browse').length+extra};
}
async function inspect(env:Env,a:Account){
  const repo=await github<GitHubRepository>(env,a,'/repositories/'+a.repository_id);
  if(String(repo.id)!==a.repository_id||String(repo.owner.id)!==a.github_id||repo.private!==(a.visibility==='private'))
    conflict('Worker repository identity changed. Dispatch stopped.');
  if(repo.full_name!==a.repository){
    if(repo.owner.login!==a.login)conflict('Reconnect this account after the username change.');
    await env.DB.prepare('UPDATE accounts SET repository=? WHERE id=? AND repository_id=?').bind(repo.full_name,a.id,a.repository_id).run();
    a.repository=repo.full_name;
  }
  const path='/repos/'+a.repository+workflow;
  const runs:Run[]=[];
  const since=encodeURIComponent('>='+new Date((now()-86400)*1000).toISOString());
  for(let page=1;;page++){
    const list=await github<{workflow_runs:GitHubRun[]}>(env,a,path+'/runs?event=workflow_dispatch&per_page=100&page='+page+'&created='+since);
    const ids:string[]=[],states:string[]=[],numbers:string[]=[];
    for(const run of list.workflow_runs){
      const match=/^Flow ([0-9a-f-]{36})$/.exec(run.display_title||'');
      if(match){ids.push(match[1]);states.push(run.status==='completed'?'completed':'observed');numbers.push(String(run.id));}
      if(run.status!=='completed')runs.push({id:String(run.id),status:run.status,url:run.html_url});
    }
    if(ids.length)await env.DB.prepare(`UPDATE dispatches d SET state=r.state,run_id=r.run,updated_at=?
      FROM unnest(string_to_array(?,','),string_to_array(?,','),string_to_array(?,',')) AS r(id,state,run)
      WHERE d.id=r.id AND d.account_id=? AND (d.run_id IS NULL OR d.run_id=r.run) AND d.state<>'completed'`)
      .bind(now(),ids.join(','),states.join(','),numbers.join(','),a.id).run();
    if(list.workflow_runs.length<100)break;
    if(page>=10)conflict('Too many recent runs to verify capacity safely.');
  }
  // A paginated list can miss a known run. Never free its slot solely on that basis.
  const missing=(await env.DB.prepare(`SELECT id,run_id FROM dispatches WHERE account_id=? AND run_id IS NOT NULL
    AND state IN ('dispatched','observed','uncertain') AND NOT(run_id=ANY(string_to_array(?,','))) LIMIT 6`)
    .bind(a.id,runs.map(r=>r.id).join(',')).all<{id:string;run_id:string}>()).results;
  for(const known of missing){
    const run=await github<GitHubRun>(env,a,'/repos/'+a.repository+'/actions/runs/'+known.run_id);
    if(String(run.id)!==known.run_id)conflict('Unexpected GitHub run identity.');
    if(run.status!=='completed')runs.push({id:known.run_id,status:run.status,url:run.html_url});
    await env.DB.prepare('UPDATE dispatches SET state=?,updated_at=? WHERE id=? AND account_id=?')
      .bind(run.status==='completed'?'completed':'observed',now(),known.id,a.id).run();
  }
  const pending=(await env.DB.prepare(`SELECT run_id,purpose,state FROM dispatches WHERE account_id=? AND
    ((run_id IS NULL AND state IN ('dispatching','dispatched','uncertain') AND updated_at>?) OR
    (run_id IS NOT NULL AND state<>'completed' AND NOT (run_id=ANY(string_to_array(?,',')))))`)
    .bind(a.id,now()-21600,runs.map(r=>r.id).join(',')).all<{run_id:string|null;purpose:Purpose;state:string}>()).results;
  const known=(await env.DB.prepare("SELECT run_id,purpose FROM dispatches WHERE account_id=? AND run_id IS NOT NULL AND state<>'completed'")
    .bind(a.id).all<{run_id:string;purpose:Purpose}>()).results;
  const purposes=new Map(known.map(dispatch=>[dispatch.run_id,dispatch.purpose]));
  await env.DB.prepare("UPDATE accounts SET runs=?,checked_at=?,last_error=CASE WHEN state='ready' THEN NULL ELSE last_error END WHERE id=?").bind(JSON.stringify(runs),now(),a.id).run();
  return {account:a,runs,used:runs.length+pending.length,
    drainingTransfers:pending.filter(dispatch=>dispatch.purpose==='transfer'&&dispatch.state!=='uncertain').length+
      runs.filter(run=>purposes.get(run.id)!=='browse').length,
    transfers:pending.filter(dispatch=>dispatch.purpose==='transfer').length+
      runs.filter(run=>purposes.get(run.id)!=='browse').length};
}
async function submit(env:Env,a:Account,key:string,purpose:Purpose){
  const id=crypto.randomUUID();
  const reservation=await env.DB.prepare(`INSERT INTO dispatches(id,account_id,state,created_at,updated_at,purpose)
    SELECT ?,id,'dispatching',?,?,? FROM accounts WHERE id=? AND enabled=1 AND state='ready' AND max_workers=?
    AND EXISTS(SELECT 1 FROM pool_lock WHERE id=1 AND key=? AND expires_at>?)
    AND (?<>'browse' OR NOT EXISTS(SELECT 1 FROM dispatches d JOIN accounts a ON a.id=d.account_id
      WHERE d.purpose='browse' AND d.state<>'completed'
      AND (d.updated_at>? OR d.run_id IS NOT NULL AND a.state<>'removed')))`)
    .bind(id,now(),now(),purpose,a.id,a.max_workers,key,now()+16,purpose,now()-21600).run();
  if(!reservation.meta.changes)conflict('Worker capacity changed. Refresh the pool.');
  try{
    const result=await github<{workflow_run_id?:number}|null>(env,a,'/repos/'+a.repository+workflow+'/dispatches','POST',{ref:a.branch,inputs:{dispatch_id:id,purpose}});
    await env.DB.prepare("UPDATE dispatches SET state='dispatched',run_id=?,updated_at=? WHERE id=? AND state='dispatching'")
      .bind(result?.workflow_run_id?String(result.workflow_run_id):null,now(),id).run();
  }catch(error){
    const state=error instanceof HTTPException&&error.status===409?'completed':'uncertain';
    await env.DB.prepare("UPDATE dispatches SET state=?,updated_at=? WHERE id=? AND state='dispatching'").bind(state,now(),id).run();
    throw error;
  }
  return id;
}
export async function pool(env:Env,mode:'inspect'|'auto'|'manual'|'browse',target?:string){
  const key=random();
  const lock=await env.DB.prepare('UPDATE pool_lock SET key=?,expires_at=? WHERE id=1 AND (expires_at IS NULL OR expires_at<?)')
    .bind(key,now()+150,now()).run();
  if(!lock.meta.changes)return {state:'pending',submitted:[]};
  try{
    const accounts=(await env.DB.prepare(`SELECT * FROM accounts WHERE state<>'removed' AND github_id IS NOT NULL
      AND (repository_id IS NOT NULL OR enabled=1 AND state IN ('connected','needs_sync','provisioning')) ORDER BY updated_at,id`).all<PoolAccount>()).results;
    if(target&&!accounts.some(a=>a.id===target&&a.enabled&&a.state==='ready'))conflict('Enable and sync this account first.');
    let total=await reconcileRemoved(env,accounts.find(account=>account.enabled&&!!account.token));
    let unavailableTransfers=await env.DB.prepare(`SELECT count(*) AS n FROM dispatches d JOIN accounts a ON a.id=d.account_id
      WHERE a.state='removed' AND d.state<>'completed' AND d.purpose='transfer' AND d.updated_at>?`)
      .bind(now()-21600).first<number>('n')??0;
    const members=[];
    for(let account of accounts){
      try{
        if(account.enabled&&(account.state==='needs_sync'||account.state==='connected'||
          account.state==='provisioning'&&(account.sync_until===null||account.sync_until<now())||
          account.state==='ready'&&account.worker_version!==workerVersion)){
          await provision(env,account);
          account=(await env.DB.prepare('SELECT * FROM accounts WHERE id=?').bind(account.id).first<PoolAccount>())!;
        }
        if(!account.repository_id)continue;
        const member=await inspect(env,account);
        members.push(member);
        total+=member.used;
      }catch(error){
        await recordFailure(env,account,error);
        if(target===account.id)throw error;
        const held=await reserved(env,account);
        total+=held.used;unavailableTransfers+=held.transfers;
      }
    }
    if(mode==='inspect')return {state:'checked',total,submitted:[]};
    const demand=mode==='auto'?await env.DB.prepare(`SELECT
      (SELECT count(*) FROM jobs WHERE
        ((status='queued' AND (available_at<=? OR stage='processing' AND available_at<=?) AND attempts<max_attempts) OR
        (status='running' AND (lease_until>=? OR attempts<max_attempts))) AND ${workerTransferDue}) AS files,
      EXISTS(SELECT 1 FROM metadata_tasks t JOIN jobs j ON j.id=t.job_id
        WHERE j.panel_deleted_at=0 AND j.status NOT IN ('cancelled','cancel_requested') AND (t.require_review=1 OR j.status NOT IN ('paused','pause_requested')) AND t.attempts<${metadataRetryLimit}
        AND t.next_retry_at<=? AND (t.status='queued' OR t.status='running' AND t.lease_until<?)) OR
      EXISTS(SELECT 1 FROM watchers WHERE enabled=1 AND coalesce(next_scan,0)<=? AND (scan_until IS NULL OR scan_until<?)) AS auxiliary`)
      .bind(now(),now()+90,now(),now(),now(),now(),now()).first<{files:number;auxiliary:boolean}>():null;
    // Metadata for a transfer belongs to that file's existing worker demand.
    // A running worker still drains the queue, so it consumes demand as well as
    // capacity. Auxiliary metadata/scans only need one worker without files.
    const due=demand?.files?demand.files:demand?.auxiliary?1:0;
    // An ambiguous POST still reserves capacity, but is not evidence that a
    // runner is draining metadata. With no file demand, allow one acknowledged
    // auxiliary runner in a spare slot instead of stranding the whole queue.
    const auxiliaryRecovery=demand?.auxiliary&&!demand.files&&!members.some(m=>
      m.account.enabled&&m.account.state==='ready'&&m.drainingTransfers>0)?1:0;
    const desired=mode==='manual'?1:Math.max(auxiliaryRecovery,0,due-unavailableTransfers-members.reduce((sum,m)=>sum+m.transfers,0));
    // A single warm runner drains the interactive listing queue. Count its
    // durable intent even before GitHub's run list catches up, and keep counting
    // it after it starts or goes idle between page requests.
    const browse=(mode==='auto'||mode==='browse')&&await env.DB.prepare(`SELECT
      (? OR EXISTS(SELECT 1 FROM source_pages WHERE attempts<3 AND (status='queued' OR status='running' AND lease_until<?))
        OR EXISTS(SELECT 1 FROM browse_runtime WHERE id=1 AND active_until>?))
      AND NOT EXISTS(SELECT 1 FROM dispatches d JOIN accounts a ON a.id=d.account_id
        WHERE d.purpose='browse' AND d.state<>'completed'
        AND (d.updated_at>? OR d.run_id IS NOT NULL AND a.state<>'removed')) AS needed`)
      .bind(mode==='browse',now(),now(),now()-21600).first<boolean>('needed');
    // With just one configured slot a warm browser must not monopolize every
    // replacement. Its durable activity window remains for after files drain.
    // Explicit manual starts keep their existing semantics.
    const usableCapacity=members.reduce((sum,member)=>sum+
      (member.account.enabled&&member.account.state==='ready'?member.account.max_workers:0),0);
    const filePriority=mode==='auto'&&usableCapacity===1&&Number(demand?.files??0)>0;
    const requested:Purpose[]=[...(browse&&!filePriority?['browse' as const]:[]),...Array.from({length:Math.min(usableCapacity,desired)},()=>'transfer' as const)];
    const submitted=[];
    const rejected=new Set<string>();
    requests:for(const purpose of requested){
      let rejectedError:unknown;
      for(;;){
        const next=members.filter(m=>!rejected.has(m.account.id)&&m.account.state==='ready'&&m.account.enabled&&(!target||m.account.id===target)&&m.used<m.account.max_workers)
          .sort((a,b)=>a.used-b.used)[0];
        if(!next){if(rejectedError)throw rejectedError;break requests;}
        try{
          submitted.push(await submit(env,next.account,key,purpose));
          next.used++;total++;break;
        }catch(error){
          await recordFailure(env,next.account,error);
          // Only an explicit rejection frees the reservation. An ambiguous POST
          // retains its slot and must never be replayed on another account.
          if(target||!(error instanceof HTTPException)||error.status!==409)throw error;
          rejected.add(next.account.id);rejectedError=error;
        }
      }
    }
    return {state:submitted.length?'dispatched':'capacity',submitted,total};
  }finally{
    await env.DB.prepare('UPDATE pool_lock SET key=NULL,expires_at=NULL WHERE id=1 AND key=?').bind(key).run();
  }
}
