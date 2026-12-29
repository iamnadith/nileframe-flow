import {conflict,type Account,type GitHubRun} from './github-oauth';
import {now} from './security';
import type {Env} from './types';

export const capacityProtocol=1;
export const workerWorkflowPath='.github/workflows/flow-worker.yml';
export const workerRunStatuses=['queued','in_progress','waiting','pending','requested'] as const;
export function isWorkerWorkflowPath(path:string|undefined){return typeof path==='string'&&/^\.github\/workflows\/flow-worker\.yml(?:@[^\s]+)?$/.test(path);}
export type RunnerOwner={id:string;run_id:string|null;repository_id:string|null;slot:number|null;capacity_protocol:number;created_at?:number;
  admission_sha?:string|null;runner_slots?:number|null;shared_worker?:number;kind:'dispatch'|'probe'|'external';purpose:'transfer'|'browse';state:string};
export type ReadGitHub=<T>(path:string)=>Promise<T>;
export type WorkerInventory={repositoryId:string;checkedAt:number;workflowPath:string;statusCounts:Record<string,number>;unconfirmedCreatedAt:number|null;complete:true};
export function dispatchIdentity(title=''){
  const match=/^Flow ([0-9a-f-]{36})(?: slot ([1-5]))?$/.exec(title);
  return match?{id:match[1],slot:match[2]?Number(match[2]):null}:null;
}
export function runnerSlot(event:string,title=''){
  const match=/ slot ([1-5])$/.exec(title);
  return match&&(event==='schedule'||event==='workflow_dispatch')?Number(match[1]):null;
}
export function admissionBudget(owners:RunnerOwner[],repositoryId:string,maxWorkers:number){
  const limit=Math.max(0,Math.min(5,maxWorkers));
  const shared=(owner:RunnerOwner,budget:number)=>!!owner.admission_sha&&owner.capacity_protocol===capacityProtocol&&owner.repository_id===repositoryId&&Number.isInteger(owner.runner_slots)&&Number(owner.runner_slots)>0&&Number(owner.runner_slots)<=budget&&owner.slot!==null&&owner.slot>=1&&owner.slot<=Number(owner.runner_slots);
  for(let budget=limit;budget>=0;budget--){
    const quarantine=owners.filter(owner=>!shared(owner,budget)).length;
    if(budget+quarantine<=limit)return {budget,quarantine,shared};
  }
  return {budget:0,quarantine:owners.length,shared};
}
export function slotOccupancy(owners:RunnerOwner[],repositoryId:string,maxWorkers:number,admitted=maxWorkers){
  const {budget,quarantine,shared}=admissionBudget(owners,repositoryId,maxWorkers),slots=new Set<number>(),occupied=new Set<number>();
  for(const owner of owners){
    if(shared(owner,budget))slots.add(owner.slot!);
    if(owner.repository_id===repositoryId&&owner.kind==='dispatch'&&owner.slot!==null)occupied.add(owner.slot);
  }
  return {used:quarantine+slots.size,slots,budget,quarantine,availableSlots:Array.from({length:Math.max(0,Math.min(budget,admitted))},(_,index)=>index+1).filter(slot=>!occupied.has(slot))};
}
export async function runnerOwners(env:Env,accountId:string){
  return (await env.DB.prepare("SELECT * FROM dispatches WHERE account_id=? AND state<>'completed'")
    .bind(accountId).all<RunnerOwner>()).results;
}
export async function knownWorkerRepositories(env:Env,accountId:string){
  return (await env.DB.prepare(`SELECT repository_id FROM worker_workflows WHERE account_id=?
    UNION SELECT repository_id FROM dispatches WHERE account_id=? AND state<>'completed' AND repository_id IS NOT NULL`)
    .bind(accountId,accountId).all<{repository_id:string}>()).results.map(row=>row.repository_id);
}
export async function observeWorkerRun(env:Env,account:Account,repositoryId:string,run:GitHubRun){
  if(!Number.isSafeInteger(run.id)||!isWorkerWorkflowPath(run.path)||!['schedule','workflow_dispatch'].includes(run.event??''))
    conflict('Unexpected worker run identity. Capacity remains reserved.');
  const identity=dispatchIdentity(run.display_title),slot=runnerSlot(run.event!,run.display_title);
  const verified=run.head_sha?await env.DB.prepare(`SELECT capacity_protocol,runner_slots FROM worker_workflows
    WHERE account_id=? AND repository_id=? AND sha=? LIMIT 1`).bind(account.id,repositoryId,run.head_sha).first<{capacity_protocol:number;runner_slots:number}>():null;
  // GitHub may omit the computed run title while a run is queued. Source
  // verification and knowledge of its slot are separate facts: keep charging
  // an unknown slot, without treating a verified workflow as arbitrary code.
  const trusted=verified?.capacity_protocol===capacityProtocol&&Number.isInteger(verified.runner_slots)&&verified.runner_slots>0&&verified.runner_slots<=5;
  const protocol=trusted&&slot!==null&&slot<=verified!.runner_slots?capacityProtocol:0;
  const admission=trusted?run.head_sha!:null,budget=trusted?verified!.runner_slots:null;
  const state=run.status==='completed'?'completed':'observed';
  const updated=identity&&await env.DB.prepare(`UPDATE dispatches SET run_id=?,state=?,updated_at=?,repository_id=coalesce(repository_id,?),
    absence_count=0,absence_first_at=NULL,absence_last_at=NULL,absence_first_evidence=NULL,absence_last_evidence=NULL,
    retired_at=NULL,retirement_reason=NULL
    WHERE id=? AND account_id=? AND kind='dispatch' AND (repository_id IS NULL OR repository_id=?)
    AND (run_id IS NULL OR run_id=?) AND state<>'completed'
    AND (capacity_protocol=0 OR slot=? AND admission_sha=?) RETURNING id`)
    .bind(String(run.id),state,now(),repositoryId,identity.id,account.id,repositoryId,String(run.id),slot,run.head_sha??null).first();
  if(updated)await env.DB.prepare(`UPDATE dispatches SET state='completed',updated_at=?,retirement_reason='matched_durable_dispatch'
    WHERE account_id=? AND repository_id=? AND run_id=? AND kind<>'dispatch' AND state<>'completed'`)
    .bind(now(),account.id,repositoryId,String(run.id)).run();
  // Refresh an existing observation as GitHub fills in its title or a source
  // pin becomes available. INSERT ... WHERE NOT EXISTS cannot perform this.
  if(!updated)await env.DB.prepare(`UPDATE dispatches SET state=?,updated_at=?,slot=?,capacity_protocol=?,admission_sha=?,runner_slots=?
    WHERE account_id=? AND repository_id=? AND run_id=? AND kind<>'dispatch' AND state<>'completed'`)
    .bind(state,now(),slot,protocol,admission,budget,account.id,repositoryId,String(run.id)).run();
  if(!updated)await env.DB.prepare(`INSERT INTO dispatches(id,account_id,state,run_id,created_at,updated_at,repository_id,slot,capacity_protocol,kind,admission_sha,runner_slots)
    SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM dispatches WHERE repository_id=? AND run_id=?)
    ON CONFLICT(id)
    DO UPDATE SET state=excluded.state,updated_at=excluded.updated_at WHERE dispatches.state<>'completed'`)
    .bind('run:'+repositoryId+':'+run.id,account.id,state,String(run.id),now(),now(),repositoryId,slot,protocol,
      run.event==='schedule'?'probe':'external',admission,budget,repositoryId,String(run.id)).run();
  if(state==='completed')await env.DB.prepare("UPDATE dispatches SET state='completed',updated_at=? WHERE account_id=? AND repository_id=? AND run_id=?")
    .bind(now(),account.id,repositoryId,String(run.id)).run();
}
export async function reconcileWorkerRuns(env:Env,account:Account,repositoryId:string,repository:string,read:ReadGitHub,inventories?:WorkerInventory[]){
  const runs=new Map<string,GitHubRun>();
  const pending=(await env.DB.prepare(`SELECT id,created_at FROM dispatches WHERE account_id=? AND (repository_id=? OR repository_id IS NULL)
    AND run_id IS NULL AND kind='dispatch' AND state<>'completed'`).bind(account.id,repositoryId).all<{id:string;created_at:number}>()).results;
  const missing=new Set(pending.map(row=>row.id));
  const unconfirmed=pending.length?Math.min(...pending.map(row=>row.created_at)):null;
  const statusCounts:Record<string,number>={};
  // No event/SHA/date filter: old queued commits and scheduled probes still
  // consume actual GitHub capacity. Paginate each nonterminal status.
  for(const status of [...workerRunStatuses,...(unconfirmed!==null?['completed']:[])]){
    let seen=0;
    for(let page=1;;page++){
    // A very short run may finish before its dispatch response/list is observed.
    // Find its original receipt without expiring an unresolved POST reservation.
    const created=status==='completed'?'&created='+encodeURIComponent('>='+new Date(unconfirmed!*1000).toISOString()):'';
    const path='/repos/'+repository+'/actions/workflows/flow-worker.yml/runs?per_page=100&page='+page+'&status='+status+created;
    type RunPage={workflow_runs:GitHubRun[];total_count?:number};
    let list=await read<RunPage>(path);
    // A runner transitioning from queued to in_progress can briefly leave
    // a stale count. Retry only a single-page snapshot before using any rows.
    if(page===1&&Array.isArray(list.workflow_runs)&&list.workflow_runs.length<100&&
      Number.isSafeInteger(list.total_count)&&list.total_count!==list.workflow_runs.length){
      await new Promise(resolve=>setTimeout(resolve,800));
      list=await read<RunPage>(path);
    }
    if(!Array.isArray(list.workflow_runs))conflict('GitHub returned an incomplete worker inventory. Capacity remains reserved.');
    seen+=list.workflow_runs.length;
    const totalCount=Number.isSafeInteger(list.total_count)&&Number(list.total_count)>=0?Number(list.total_count):null;
    if(totalCount!==null&&seen>totalCount)conflict('GitHub worker inventory changed while being read. Capacity remains reserved.');
    for(const run of list.workflow_runs){
      // The completed inventory only resolves lost dispatch receipts. Avoid
      // rereading workflow pins and rewriting every historical run per poll.
      const identity=dispatchIdentity(run.display_title);
      if(status==='completed'&&run.status==='completed'&&(!identity||!missing.has(identity.id)))continue;
      await observeWorkerRun(env,account,repositoryId,run);
      if(run.status!=='completed')runs.set(String(run.id),run);
    }
    if(totalCount!==null&&seen===totalCount)break;
    if(list.workflow_runs.length<100){
      if(totalCount!==null&&seen<totalCount)conflict('GitHub worker inventory was truncated. Capacity remains reserved.');
      break;
    }
    // The Actions workflow-runs API caps each search at 1,000 results. A
    // capped page set cannot prove that an unconfirmed dispatch is absent.
    if(page>=10)conflict('Too many worker runs to verify capacity safely.');
    }
    statusCounts[status]=seen;
  }
  const owners=(await runnerOwners(env,account.id)).filter(owner=>owner.repository_id===repositoryId&&owner.run_id&&!runs.has(owner.run_id));
  for(const owner of owners){
    const run=await read<GitHubRun>('/repos/'+repository+'/actions/runs/'+owner.run_id);
    if(String(run.id)!==owner.run_id)conflict('Unexpected GitHub run identity. Capacity remains reserved.');
    await observeWorkerRun(env,account,repositoryId,run);
    if(run.status!=='completed')runs.set(owner.run_id!,run);
  }
  inventories?.push({repositoryId,checkedAt:now(),workflowPath:workerWorkflowPath,statusCounts,unconfirmedCreatedAt:unconfirmed,complete:true});
  return [...runs.values()];
}
