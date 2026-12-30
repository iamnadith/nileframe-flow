import {serverAccount,runOnServer} from './server-workers';
import {workerTransferDue} from './jobs';
import {workerPanelEnabled} from './connections';
import { github,conflict,source,sourceId,type Account,type GitHubRepository,type GitHubContent } from './github-oauth';
import { now,random } from './security';
import type { Env } from './types';
import { HTTPException } from 'hono/http-exception';
import {provision,desiredWorkerVersion,WorkerReleaseMismatch} from './github-provisioning';
import {workerRepositoryNeedsSync} from './github-repository';
import {reconcileRemoved} from './github-removal';
import {GitHubAuthenticationError} from './github-token';
import {DatabaseConnectionError,DatabaseTimeoutError} from './database';
import {currentBrowseDispatchSql} from './browse-admission';
import {setWorkerWorkflowState} from './github-workflow-state';
import {retireSupersededQueuedRuns} from './github-queued-runs';
import {metadataRetryLimit} from './metadata-policy';
import {resumeInterruptedRefreshes} from './metadata-source-recovery';
import {metadataScopes} from './metadata-scope';
import {capacityProtocol,knownWorkerRepositories,reconcileWorkerRuns,runnerOwners,slotOccupancy,type WorkerInventory} from './github-capacity';

const workflow='/actions/workflows/flow-worker.yml';
const workerRunWindow=6*3600;
const absenceRecheckWindow=30*60;
function servesTransferDemand(owner:Awaited<ReturnType<typeof runnerOwners>>[number],account:Account){
  if(owner.kind!=='dispatch'||owner.purpose!=='transfer'&&owner.shared_worker!==1)return false;
  // A lost receipt from replaced code still owns capacity, but provides no
  // evidence of a runner able to claim the current queue. Claims remain atomic
  // if that old dispatch eventually appears alongside its replacement.
  if(!owner.run_id&&owner.admission_sha&&owner.admission_sha!==account.workflow_sha)return false;
  return !(owner.state==='uncertain'&&!owner.run_id&&owner.created_at!==undefined&&owner.created_at<=now()-workerRunWindow);
}
type Run={id:string;status:string;url:string};
type Purpose='transfer'|'browse';
type PoolAccount=Account&{sync_until:number|null};
const scopedMetadataProviders=metadataScopes('jav321,saved-text,avdanyu,release-cohort').map(scope=>"'"+scope+"'").join(',');
const metadataDemand=`j.panel_deleted_at=0 AND ${workerPanelEnabled('lookup')} AND j.status NOT IN ('cancelled','cancel_requested')
  AND (t.require_review=1 OR j.status NOT IN ('paused','pause_requested')) AND t.attempts<${metadataRetryLimit}
  AND (t.provider_scope IS NULL OR t.provider_scope IN (${scopedMetadataProviders}))
  AND (t.provider_scope IS DISTINCT FROM 'avdanyu' AND t.provider_scope IS DISTINCT FROM 'release-cohort' OR
    t.require_review=0 AND j.status='completed' AND j.metadata_status IN ('synced','partial') AND j.metadata_version=j.metadata_synced_version
    AND j.media_id IS NOT NULL AND j.stage IN ('registered','processing','completed') AND j.metadata::jsonb->>'automatic'='true'
    AND EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1))
  AND t.next_retry_at<=? AND (t.status IN ('queued','scoped_queued') OR t.status IN ('running','scoped_running') AND t.lease_until<?)`;
async function recordFailure(env:Env,a:Account,error:unknown){
  const message=error instanceof HTTPException?error.message:error instanceof DatabaseConnectionError||error instanceof DatabaseTimeoutError
    ?error.message:'GitHub runner refresh failed before it could confirm capacity. Retry refresh in Workers.';
  await env.DB.prepare("UPDATE accounts SET last_error=?,state=CASE WHEN ? THEN 'reconnect' ELSE state END WHERE id=? AND token=? AND state<>'removed'")
    .bind(message,error instanceof GitHubAuthenticationError,a.id,a.token).run();
}
async function retireConfirmedAbsent(env:Env,a:Account,key:string,inventories:WorkerInventory[],requiredRepositories:Set<string>){
  if(!a.repository_id||!requiredRepositories.size)return [];
  const complete=[...requiredRepositories].every(repositoryId=>inventories.some(inventory=>inventory.complete&&inventory.repositoryId===repositoryId));
  // Incomplete historical visibility forbids retiring reservations, rather
  // than forbidding bounded use of the slots those reservations leave free.
  if(!complete)return [];
  const checkedAt=now(),repositoryIds=[...requiredRepositories].sort();
  const candidates=(await env.DB.prepare(`SELECT id,repository_id,created_at,absence_count,absence_last_at FROM dispatches
    WHERE account_id=? AND state<>'completed' AND kind='dispatch' AND run_id IS NULL AND created_at<=?
    AND (repository_id IS NULL OR repository_id=ANY(string_to_array(?,','))) ORDER BY created_at,id`)
    .bind(a.id,checkedAt-workerRunWindow,repositoryIds.join(',')).all<{id:string;repository_id:string|null;created_at:number;absence_count:number;absence_last_at:number|null}>()).results;
  const retired:string[]=[];
  for(const candidate of candidates){
    const first=candidate.absence_count===0;
    const second=candidate.absence_count===1&&candidate.absence_last_at!==null&&candidate.absence_last_at<=checkedAt-absenceRecheckWindow;
    if(!first&&!second)continue;
    const evidence=JSON.stringify({dispatchId:candidate.id,repositoryId:candidate.repository_id,workflowPath:'.github/workflows/flow-worker.yml',
      workflowSha:a.workflow_sha,checkedAt,complete:true,repositories:inventories.map(inventory=>({repositoryId:inventory.repositoryId,
        checkedAt:inventory.checkedAt,statusCounts:inventory.statusCounts,unconfirmedCreatedAt:inventory.unconfirmedCreatedAt})).sort((left,right)=>left.repositoryId.localeCompare(right.repositoryId))});
    const updated=await env.DB.prepare(`UPDATE dispatches SET absence_count=?,absence_first_at=CASE WHEN ? THEN ? ELSE absence_first_at END,
      absence_last_at=?,absence_first_evidence=CASE WHEN ? THEN ?::jsonb ELSE absence_first_evidence END,absence_last_evidence=?::jsonb,
      state=CASE WHEN ? THEN 'completed' ELSE state END,retired_at=CASE WHEN ? THEN ? ELSE retired_at END,
      retirement_reason=CASE WHEN ? THEN 'confirmed_absent_after_two_complete_inventories' ELSE retirement_reason END,
      updated_at=CASE WHEN ? THEN ? ELSE updated_at END
      WHERE id=? AND account_id=? AND state<>'completed' AND kind='dispatch' AND run_id IS NULL AND created_at<=?
      AND (repository_id IS NULL OR repository_id=ANY(string_to_array(?,',')))
      AND EXISTS(SELECT 1 FROM pool_lock WHERE id=1 AND key=? AND expires_at>?) RETURNING id,state`)
      .bind(second?2:1,first?1:0,checkedAt,checkedAt,first?1:0,evidence,evidence,second?1:0,second?1:0,checkedAt,second?1:0,
        second?1:0,checkedAt,candidate.id,a.id,checkedAt-workerRunWindow,repositoryIds.join(','),key,checkedAt+16).first<{id:string;state:string}>();
    if(updated?.state==='completed')retired.push(updated.id);
  }
  return retired;
}
// A failing account cannot lend its slots to another GitHub identity, but its
// durable work still consumes demand until the run is confirmed finished.
async function reserved(env:Env,a:Account){
  const dispatches=await runnerOwners(env,a.id);
  let runs:Run[]=[];
  try{const value=JSON.parse(a.runs);if(Array.isArray(value))runs=value.filter(run=>run&&typeof run.id==='string'&&run.status!=='completed');}catch{}
  const known=new Set(dispatches.map(dispatch=>dispatch.run_id));
  const extra=runs.filter(run=>!known.has(run.id)).length;
  return {used:slotOccupancy(dispatches,a.repository_id??'',a.max_workers).used+extra,
    transfers:dispatches.filter(dispatch=>servesTransferDemand(dispatch,a)).length};
}
// A release mismatch must fence new dispatches without freezing the Actions view.
async function refreshBlockedRuns(env:Env,a:Account,key:string){
  if(!a.repository_id||!a.repository)return;
  const repo=await github<GitHubRepository>(env,a,'/repositories/'+a.repository_id);
  if(String(repo.id)!==a.repository_id||String(repo.owner.id)!==a.github_id||repo.full_name!==a.repository)return;
  const observed=await reconcileWorkerRuns(env,a,a.repository_id,a.repository,path=>github(env,a,path));
  const runs=observed.map(run=>({id:String(run.id),status:run.status,url:run.html_url}));
  await env.DB.prepare("UPDATE accounts SET runs=?,checked_at=? WHERE id=? AND repository_id=? AND token=? AND EXISTS(SELECT 1 FROM pool_lock WHERE id=1 AND key=? AND expires_at>?)")
    .bind(JSON.stringify(runs),now(),a.id,a.repository_id,a.token,key,now()).run();
}
async function inspect(env:Env,a:Account,key:string){
  const repo=await github<GitHubRepository>(env,a,'/repositories/'+a.repository_id);
  if(String(repo.id)!==a.repository_id||String(repo.owner.id)!==a.github_id||repo.private!==(a.visibility==='private'))
    conflict('Worker repository identity changed. Dispatch stopped.');
  if(repo.full_name!==a.repository){
    if(repo.owner.login!==a.login)conflict('Reconnect this account after the username change.');
    await env.DB.prepare('UPDATE accounts SET repository=? WHERE id=? AND repository_id=?').bind(repo.full_name,a.id,a.repository_id).run();
    a.repository=repo.full_name;
  }
  if(a.enabled&&a.state==='ready'&&a.workflow_sha){
    const head=await github<{object:{sha:string}}>(env,a,'/repos/'+a.repository+'/git/ref/heads/'+a.branch);
    if(head.object.sha!==a.workflow_sha){
      await provision(env,a);
      a=(await env.DB.prepare('SELECT * FROM accounts WHERE id=?').bind(a.id).first<Account>())!;
    }
  }
  const previousRepositories=new Set((await knownWorkerRepositories(env,a.id)).filter(id=>id!==a.repository_id));
  const inventories:WorkerInventory[]=[];
  const missingRepositories:string[]=[];
  let previousFenced=false;
  async function fencePrevious(){
    if(previousFenced)return;
    await env.DB.prepare('UPDATE accounts SET capacity_protocol=0 WHERE id=? AND repository_id=?').bind(a.id,a.repository_id!).run();
    a.capacity_protocol=0;
    await setWorkerWorkflowState(env,a,a.repository!,false);
    previousFenced=true;
  }
  for(const repositoryId of previousRepositories){
    let previous:GitHubRepository|null;
    try{previous=await github<GitHubRepository>(env,a,'/repositories/'+repositoryId,'GET',undefined,true);}
    catch(error){await fencePrevious();throw error;}
    // A missing historical repository cannot be controlled. Do not confuse its
    // retained enrollment with a current target or release unresolved runners.
    // Their durable owners still reduce the new repository's admission budget.
    if(!previous){missingRepositories.push(repositoryId);continue;}
    await fencePrevious();
    if(String(previous.id)!==repositoryId||String(previous.owner.id)!==a.github_id||
      repositoryId===sourceId&&(previous.full_name.toLowerCase()!==source.toLowerCase()||previous.private||previous.fork))
      conflict('A previous worker repository cannot be verified. Its capacity stays reserved.');
    const marker=await github<GitHubContent>(env,a,'/repos/'+previous.full_name+'/contents/nileframe-flow-worker.json');
    const enrollment=JSON.parse(atob(marker.content.replaceAll('\n','')));
    if(enrollment?.project!=='nileframe-flow'||enrollment.accountId!==a.id||enrollment.flowOrigin!==env.PUBLIC_ORIGIN)
      conflict('A previous worker repository enrollment changed. Capacity stays paused.');
    await setWorkerWorkflowState(env,a,previous.full_name,false);
    await reconcileWorkerRuns(env,a,repositoryId!,previous.full_name,path=>github(env,a,path),inventories);
  }
  const queuedCleanup=await retireSupersededQueuedRuns(env,a,key,
    await reconcileWorkerRuns(env,a,a.repository_id!,a.repository!,path=>github(env,a,path),inventories));
  const observed=queuedCleanup.runs;
  // A deleted repository cannot supply a terminal run receipt. Release only
  // observed, pinned runs from a previous enrollment after authorization has
  // expired and two separate checks agree. Never infer completion for a lost POST.
  for(const id of missingRepositories){
    const at=now();
    await env.DB.prepare(`WITH candidates AS (
      SELECT d.id,d.absence_count=1 AS confirmed,
        jsonb_build_object('reason','expired_previous_repository','repositoryId',d.repository_id,
          'runId',d.run_id,'checkedAt',?::bigint,'status',404) AS evidence
      FROM dispatches d JOIN accounts a ON a.id=d.account_id
      WHERE d.account_id=? AND d.repository_id=? AND a.repository_id=? AND a.repository_id<>d.repository_id
        AND a.enabled=1 AND a.state='ready' AND d.kind='dispatch' AND d.state='observed'
        AND d.run_id IS NOT NULL AND d.capacity_protocol=1 AND d.updated_at<=? AND d.created_at<=?
        AND (d.absence_count=0 OR (d.absence_count=1 AND d.absence_last_at<=?
          AND d.absence_first_evidence->>'reason'='expired_previous_repository'))
        AND EXISTS(SELECT 1 FROM worker_workflows w WHERE w.account_id=d.account_id AND w.repository_id=d.repository_id
          AND w.sha=d.admission_sha AND w.expires_at<=?)
        AND NOT EXISTS(SELECT 1 FROM worker_workflows w WHERE w.account_id=d.account_id AND w.repository_id=d.repository_id
          AND (w.expires_at IS NULL OR w.expires_at>?))
        AND NOT EXISTS(SELECT 1 FROM worker_credentials c WHERE c.account_id=d.account_id AND c.run_id=d.run_id AND c.expires_at>?)
        AND EXISTS(SELECT 1 FROM pool_lock WHERE id=1 AND key=? AND expires_at>?)
      FOR UPDATE OF d
    ) UPDATE dispatches d SET absence_count=d.absence_count+1,absence_first_at=coalesce(d.absence_first_at,?),
      absence_last_at=?,absence_first_evidence=coalesce(d.absence_first_evidence,c.evidence),absence_last_evidence=c.evidence,
      state=CASE WHEN c.confirmed THEN 'completed' ELSE d.state END,
      retired_at=CASE WHEN c.confirmed THEN ?::bigint END,
      retirement_reason=CASE WHEN c.confirmed THEN 'expired_previous_repository' END
      FROM candidates c WHERE d.id=c.id`)
      .bind(at,a.id,id,a.repository_id!,at-workerRunWindow,at-workerRunWindow,at-60,at,at,at,key,at+16,at,at,at).run();
  }
  await retireConfirmedAbsent(env,a,key,inventories,new Set([...previousRepositories,a.repository_id!]));
  const runs=observed.map(run=>({id:String(run.id),status:run.status,url:run.html_url,cancellationFailed:queuedCleanup.failedCancellations.has(String(run.id))||undefined,
    retryCancelAt:queuedCleanup.failedCancellations.get(String(run.id))}));
  const owners=await runnerOwners(env,a.id);
  let occupancy=slotOccupancy(owners,a.repository_id!,a.max_workers,a.runner_slots??5);
  const unknownSource=owners.some(owner=>owner.kind!=='dispatch'&&!owner.admission_sha);
  const budget=unknownSource?0:occupancy.budget;
  if((a.runner_slots??5)!==budget){
    const changed=await env.DB.prepare(`UPDATE accounts SET capacity_protocol=0,runner_slots=?,worker_version='',capacity_checked_at=NULL
      WHERE id=? AND state='ready' AND repository_id=? AND EXISTS(SELECT 1 FROM pool_lock WHERE id=1 AND key=? AND expires_at>?) RETURNING id`)
      .bind(budget,a.id,a.repository_id!,key,now()+16).first();
    if(!changed)conflict('Worker admission changed. Refresh the account.');
    a.capacity_protocol=0;a.runner_slots=budget;
    await setWorkerWorkflowState(env,a,a.repository!,false);
    await provision(env,a);
    a=(await env.DB.prepare('SELECT * FROM accounts WHERE id=?').bind(a.id).first<Account>())!;
  }
  if(a.capacity_protocol!==capacityProtocol){
    if(budget===0){
      await env.DB.prepare("UPDATE accounts SET capacity_checked_at=NULL,last_error=? WHERE id=? AND capacity_protocol=0")
        .bind(unknownSource?'An unverified external runner must finish before safe admission.':'All configured capacity is reserved by older or unresolved runs.',a.id).run();
    }else{
      const historical=await env.DB.prepare('SELECT 1 FROM worker_workflows WHERE account_id=? AND capacity_protocol=0 LIMIT 1').bind(a.id).first();
      if(historical&&(a.capacity_checked_at==null||a.capacity_checked_at>now()-30)){
        await env.DB.prepare("UPDATE accounts SET capacity_checked_at=coalesce(capacity_checked_at,?),last_error='Confirming legacy inventory before activating the reduced runner budget.' WHERE id=? AND capacity_protocol=0")
          .bind(now(),a.id).run();
      }else if(a.enabled&&a.state==='ready'){
        const activated=await env.DB.prepare(`UPDATE accounts SET capacity_protocol=1,capacity_checked_at=?,last_error=NULL WHERE id=? AND state='ready' AND enabled=1
          AND runner_slots=? AND repository_id=? AND workflow_sha=? AND EXISTS(SELECT 1 FROM pool_lock WHERE id=1 AND key=? AND expires_at>?) RETURNING id`)
          .bind(now(),a.id,budget,a.repository_id!,a.workflow_sha,key,now()+16).first();
        if(activated){
          try{
            await setWorkerWorkflowState(env,a,a.repository!,true);
            const current=await env.DB.prepare(`SELECT id FROM accounts WHERE id=? AND capacity_protocol=1 AND runner_slots=? AND workflow_sha=? AND enabled=1 AND state='ready'
              AND EXISTS(SELECT 1 FROM pool_lock WHERE id=1 AND key=? AND expires_at>?)`).bind(a.id,budget,a.workflow_sha,key,now()).first();
            if(!current){await setWorkerWorkflowState(env,a,a.repository!,false);conflict('Worker activation changed. Refresh the account.');}
            a.capacity_protocol=capacityProtocol;
          }catch(error){
            await env.DB.prepare('UPDATE accounts SET capacity_protocol=0 WHERE id=? AND runner_slots=? AND workflow_sha=?').bind(a.id,budget,a.workflow_sha).run();
            throw error;
          }
        }
      }
    }
  }
  occupancy=slotOccupancy(owners,a.repository_id!,a.max_workers,a.runner_slots??5);
  // Only the source already verified during provisioning establishes the
  // current closed metadata capabilities. A remote repository head does not.
  const currentScopedCapable=a.capacity_protocol===capacityProtocol&&a.worker_version===desiredWorkerVersion(env)&&!!await env.DB.prepare(`SELECT 1 FROM worker_workflows
    WHERE account_id=? AND repository_id=? AND branch=? AND sha=? AND capacity_protocol=1 AND runner_slots=?
    AND (expires_at IS NULL OR expires_at>?)`).bind(a.id,a.repository_id!,a.branch,a.workflow_sha,a.runner_slots??5,now()).first();
  await env.DB.prepare("UPDATE accounts SET runs=?,checked_at=?,last_error=CASE WHEN state='ready' AND capacity_protocol=1 THEN NULL ELSE last_error END WHERE id=?")
    .bind(JSON.stringify(runs),now(),a.id).run();
  return {account:a,runs,...occupancy,currentScopedCapable,availableSlots:a.capacity_protocol===capacityProtocol?occupancy.availableSlots:[],
    currentScopedTransfers:currentScopedCapable?owners.filter(owner=>servesTransferDemand(owner,a)&&['dispatched','observed'].includes(owner.state)
      &&owner.repository_id===a.repository_id&&owner.admission_sha===a.workflow_sha).length:0,
    drainingTransfers:owners.filter(owner=>servesTransferDemand(owner,a)&&owner.state!=='uncertain').length,
    // Keep the physical slot reserved indefinitely. After a full runner window
    // an unacknowledged POST cannot be relied on to consume new file demand.
    transfers:owners.filter(owner=>servesTransferDemand(owner,a)).length};
}
async function activateVerifiedWorkflow(env:Env,key:string,a:Account,currentScopedCapable:boolean){
  await setWorkerWorkflowState(env,a,a.repository!,true,async()=>{
    const head=await github<{object:{sha:string}}>(env,a,'/repos/'+a.repository+'/git/ref/heads/'+a.branch);
    if(head.object.sha!==a.workflow_sha||!currentScopedCapable||!await env.DB.prepare(`SELECT id FROM accounts
      WHERE id=? AND enabled=1 AND state='ready' AND capacity_protocol=1 AND repository_id=? AND workflow_sha=?
      AND runner_slots=? AND max_workers=? AND branch=? AND EXISTS(SELECT 1 FROM pool_lock WHERE id=1 AND key=? AND expires_at>?)`)
      .bind(a.id,a.repository_id!,a.workflow_sha,a.runner_slots??5,a.max_workers,a.branch,key,now()+16).first())
      conflict('Worker enrollment changed before activation. Refresh the pool.');
  });
}
async function submit(env:Env,a:Account,key:string,purpose:Purpose,slot:number){
  const id=crypto.randomUUID();
  const reservation=await env.DB.prepare(`INSERT INTO dispatches(id,account_id,state,created_at,updated_at,purpose,repository_id,slot,capacity_protocol,admission_sha,runner_slots,shared_worker)
    SELECT ?,id,'dispatching',?,?,?,repository_id,?,1,workflow_sha,runner_slots,1 FROM accounts WHERE id=? AND enabled=1 AND state='ready' AND max_workers=?
    AND capacity_protocol=1 AND repository_id=? AND ? BETWEEN 1 AND least(5,max_workers,runner_slots)
    AND EXISTS(SELECT 1 FROM pool_lock WHERE id=1 AND key=? AND expires_at>?)
    AND NOT EXISTS(SELECT 1 FROM dispatches d WHERE d.account_id=accounts.id AND d.state<>'completed'
      AND d.repository_id=accounts.repository_id AND d.slot=? AND d.kind='dispatch')
    AND workflow_sha=? AND runner_slots=?
    AND (?<>'browse' OR NOT EXISTS(SELECT 1 FROM dispatches d JOIN accounts a ON a.id=d.account_id
      WHERE ${currentBrowseDispatchSql}))`)
    .bind(id,now(),now(),purpose,slot,a.id,a.max_workers,a.repository_id!,slot,key,now()+16,slot,a.workflow_sha,a.runner_slots??5,purpose).run();
  if(!reservation.meta.changes)conflict('Worker capacity changed. Refresh the pool.');
  try{
    const result=await github<{workflow_run_id?:number}|null>(env,a,'/repos/'+a.repository+workflow+'/dispatches','POST',{ref:a.branch,return_run_details:true,inputs:{dispatch_id:id,purpose,slot:String(slot)}});
    await env.DB.prepare("UPDATE dispatches SET state='dispatched',run_id=?,updated_at=? WHERE id=? AND state='dispatching'")
      .bind(Number.isSafeInteger(result?.workflow_run_id)&&Number(result?.workflow_run_id)>0?String(result!.workflow_run_id):null,now(),id).run();
  }catch(error){
    const state=error instanceof HTTPException&&error.status===409?'completed':'uncertain';
    await env.DB.prepare("UPDATE dispatches SET state=?,updated_at=? WHERE id=? AND state='dispatching'").bind(state,now(),id).run();
    throw error;
  }
  return id;
}
async function workerDemand(env:Env){
  return env.DB.prepare(`SELECT
      (SELECT count(*) FROM jobs WHERE
        ((status='queued' AND (available_at<=? OR stage='processing' AND available_at<=?) AND attempts<max_attempts) OR
        (status='running' AND (lease_until>=? OR attempts<max_attempts))) AND ${workerTransferDue}
        AND (media_id IS NULL OR stage NOT IN ('registered','processing','completed'))) AS files,
      EXISTS(SELECT 1 FROM jobs WHERE media_id IS NOT NULL AND stage IN ('registered','processing','completed')
        AND ${workerTransferDue} AND attempts<max_attempts
        AND (status='queued' AND available_at<=? OR status='running' AND lease_until<?)) OR
      EXISTS(SELECT 1 FROM metadata_tasks t JOIN jobs j ON j.id=t.job_id WHERE ${metadataDemand}) OR
      EXISTS(SELECT 1 FROM watchers WHERE enabled=1 AND ${workerPanelEnabled('scan')} AND metadata_mapping_id IS NOT NULL AND coalesce(next_scan,0)<=? AND (scan_until IS NULL OR scan_until<?)) AS auxiliary,
      EXISTS(SELECT 1 FROM metadata_tasks t JOIN jobs j ON j.id=t.job_id
        WHERE t.provider_scope IN (${scopedMetadataProviders}) AND ${metadataDemand}) AS scoped_metadata`)
      .bind(now(),now()+90,now(),now(),now(),now(),now(),now(),now(),now(),now()).first<{files:number;auxiliary:boolean;scoped_metadata:boolean}>();
}
export async function pool(env:Env,mode:'inspect'|'auto'|'manual'|'browse',target?:string){
  const key=random();
  const lock=await env.DB.prepare('UPDATE pool_lock SET key=?,expires_at=? WHERE id=1 AND (expires_at IS NULL OR expires_at<?)')
    .bind(key,now()+150,now()).run();
  if(!lock.meta.changes)return {state:'pending',submitted:[],total:0};
  try{
    const local=await serverAccount(env);
    if(local?.state==='paused'||local?.state==='local-only'){
      if(target)conflict('Worker starts are paused.');
      return {state:'paused',submitted:[],total:0};
    }
    if(local?.enabled){
      if(mode==='inspect')return {state:'checked',submitted:[],total:0};
      if(target)conflict('This server is selected. Switch to GitHub before starting a GitHub worker.');
      // Keep the pool lock until every server credential has been reserved.
      return await runOnServer(env,key,local,await workerDemand(env),mode==='browse');
    }
    const accounts=(await env.DB.prepare(`SELECT * FROM accounts WHERE state<>'removed' AND github_id IS NOT NULL
      AND (repository_id IS NOT NULL OR enabled=1 AND state IN ('connected','needs_sync','provisioning')) ORDER BY updated_at,id`).all<PoolAccount>()).results;
    if(target&&!accounts.some(a=>a.id===target&&a.enabled&&a.state==='ready'))conflict('Enable and sync this account first.');
    let total=await reconcileRemoved(env,accounts.find(account=>account.enabled&&!!account.token));
    let unavailableTransfers=await env.DB.prepare(`SELECT count(*) AS n FROM dispatches d JOIN accounts a ON a.id=d.account_id
      WHERE a.state='removed' AND d.state<>'completed' AND d.kind='dispatch' AND d.purpose='transfer'`)
      .first<number>('n')??0;
    const members=[];
    const workflowReady=new Set<string>();
    for(let account of accounts){
      try{
        const upstreamSyncDue=account.enabled&&account.state==='ready'&&await workerRepositoryNeedsSync(env,account);
        const upgrading=account.enabled&&account.state==='ready'&&account.worker_version&&account.worker_version!==desiredWorkerVersion(env);
        if(account.enabled&&(account.state==='needs_sync'||account.state==='connected'||
          account.state==='provisioning'&&(account.sync_until===null||account.sync_until<now())||
          account.state==='ready'&&(upstreamSyncDue||account.worker_version!==desiredWorkerVersion(env)))){
          await provision(env,account);
          account=(await env.DB.prepare('SELECT * FROM accounts WHERE id=?').bind(account.id).first<PoolAccount>())!;
        }
        if(!account.repository_id)continue;
        const member=await inspect(env,account,key);
        if(member.account.enabled&&member.account.state==='ready'&&member.currentScopedCapable){
          // GitHub disables workflows on new forks and after inactivity. Repair
          // the exact verified worker automatically, even while the queue is idle.
          await activateVerifiedWorkflow(env,key,member.account,member.currentScopedCapable);
          workflowReady.add(member.account.id);
        }
        if(upgrading&&member.currentScopedCapable)await resumeInterruptedRefreshes(env,account.id);
        members.push(member);
        total+=member.used;
      }catch(error){
        await recordFailure(env,account,error);
        if(error instanceof WorkerReleaseMismatch){
          try{await refreshBlockedRuns(env,account,key);}
          catch{await recordFailure(env,account,new HTTPException(409,{message:error.message+' GitHub run status could not be refreshed. The displayed runs may be stale.'}));}
        }
        if(target===account.id)throw error;
        const held=await reserved(env,account);
        total+=held.used;unavailableTransfers+=held.transfers;
      }
    }
    if(mode==='inspect')return {state:'checked',total,submitted:[]};
    // Registered media only needs lightweight metadata synchronization. Count
    // that as auxiliary work, not another parallel file transfer per row.
    const demand=mode==='auto'?await workerDemand(env):null;
    // Metadata for a transfer belongs to that file's existing worker demand.
    // A running worker still drains the queue, so it consumes demand as well as
    // capacity. Auxiliary metadata/scans only need one worker without files.
    const due=demand?.files?demand.files:demand?.auxiliary?1:0;
    // An ambiguous POST still reserves capacity, but is not evidence that a
    // runner is draining metadata. With no file demand, allow one acknowledged
    // auxiliary runner in a spare slot instead of stranding the whole queue.
    const auxiliaryRecovery=demand?.auxiliary&&!demand.files&&!members.some(m=>
      m.account.enabled&&m.account.state==='ready'&&m.drainingTransfers>0)?1:0;
    // Old uploads retain their capacity, but cannot satisfy newer scoped work.
    // One acknowledged current dispatch covers all due scopes, even with files.
    const scopedRecovery=demand?.scoped_metadata&&!members.some(m=>m.account.enabled&&m.account.state==='ready'&&m.currentScopedTransfers>0)?1:0;
    const localSlots=local?.state==='mixed'?local.devices:0;
    const desired=mode==='manual'?1:Math.max(0,Math.max(scopedRecovery,auxiliaryRecovery,due-unavailableTransfers-members.reduce((sum,m)=>sum+m.transfers,0))-localSlots);
    // A single warm runner drains the interactive listing queue. Count its
    // durable intent even before GitHub's run list catches up, and keep counting
    // it after it starts or goes idle between page requests.
    const browse=!localSlots&&(mode==='auto'||mode==='browse')&&await env.DB.prepare(`SELECT
      (? OR EXISTS(SELECT 1 FROM source_pages WHERE attempts<3 AND (status='queued' OR status='running' AND lease_until<?))
        OR EXISTS(SELECT 1 FROM browse_runtime WHERE id=1 AND manual_start_pending=1))
      AND NOT EXISTS(SELECT 1 FROM dispatches d JOIN accounts a ON a.id=d.account_id
        WHERE ${currentBrowseDispatchSql}) AS needed`)
      .bind(mode==='browse',now()).first<boolean>('needed');
    // The first shared runner handles both a pending page and one file.
    const usableCapacity=members.reduce((sum,member)=>sum+
      (member.account.enabled&&member.account.state==='ready'&&member.account.capacity_protocol===capacityProtocol?member.account.max_workers:0),0);
    const requested:Purpose[]=[...(browse?['browse' as const]:[]),...Array.from({length:Math.min(usableCapacity,Math.max(0,desired-(browse?1:0)))},()=>'transfer' as const)];
    const submitted=[];
    let scopedRecoveryPending=scopedRecovery>0;
    const rejected=new Set<string>();
    requests:for(const purpose of requested){
      let rejectedError:unknown;
      for(;;){
        const next=members.filter(m=>!rejected.has(m.account.id)&&m.account.state==='ready'&&m.account.enabled&&(!target||m.account.id===target)&&m.availableSlots.length>0
          &&(!scopedRecoveryPending||purpose!=='transfer'||m.currentScopedCapable))
          .sort((a,b)=>a.used-b.used)[0];
        if(!next){if(rejectedError)throw rejectedError;break requests;}
        try{
          const slot=next.availableSlots[0];
          const a=next.account;
          // A restart between persisting the pin and GitHub's enable PUT
          // leaves a ready account with a disabled workflow. Repair only
          // the current verified enrollment, before reserving any slots.
          if(!workflowReady.has(a.id)){
            await activateVerifiedWorkflow(env,key,a,next.currentScopedCapable);
            workflowReady.add(a.id);
          }
          submitted.push(await submit(env,next.account,key,purpose,slot));
          if(purpose==='transfer')scopedRecoveryPending=false;
          next.availableSlots.shift();
          if(!next.slots.has(slot)){next.slots.add(slot);next.used++;total++;}break;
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
