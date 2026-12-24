import {conflict,type Account,type GitHubRun} from './github-oauth';
import {now} from './security';
import type {Env} from './types';

export const capacityProtocol=1;
export const workerWorkflowPath='.github/workflows/flow-worker.yml';
export const workerRunStatuses=['queued','in_progress','waiting','pending','requested'] as const;
export type RunnerOwner={id:string;run_id:string|null;repository_id:string|null;slot:number|null;capacity_protocol:number;
  kind:'dispatch'|'probe'|'external';purpose:'transfer'|'browse';state:string};
export type ReadGitHub=<T>(path:string)=>Promise<T>;
export function dispatchIdentity(title=''){
  const match=/^Flow ([0-9a-f-]{36})(?: slot ([1-5]))?$/.exec(title);
  return match?{id:match[1],slot:match[2]?Number(match[2]):null}:null;
}
export function runnerSlot(event:string,title=''){
  const match=/ slot ([1-5])$/.exec(title);
  return match&&(event==='schedule'||event==='workflow_dispatch')?Number(match[1]):null;
}
export function slotOccupancy(owners:RunnerOwner[],repositoryId:string,maxWorkers:number){
  const slots=new Set<number>();let legacy=0;
  const dispatchSlots=new Set<number>();
  for(const owner of owners){
    if(owner.repository_id!==repositoryId||owner.capacity_protocol!==capacityProtocol||owner.slot===null){legacy++;continue;}
    slots.add(owner.slot);
    if(owner.kind!=='probe')dispatchSlots.add(owner.slot);
  }
  // Probes share slot 1 with a possible queued worker. They never create a
  // sixth runner, even while GitHub's list of active jobs is stale.
  return {used:legacy+slots.size,slots,availableSlots:legacy?[]:
    Array.from({length:Math.min(5,maxWorkers)},(_,index)=>index+1).filter(slot=>!dispatchSlots.has(slot))};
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
  if(!Number.isSafeInteger(run.id)||run.path!==workerWorkflowPath||!['schedule','workflow_dispatch'].includes(run.event??''))
    conflict('Unexpected worker run identity. Capacity remains reserved.');
  const identity=dispatchIdentity(run.display_title),slot=runnerSlot(run.event!,run.display_title);
  const verified=run.head_sha&&await env.DB.prepare(`SELECT capacity_protocol FROM worker_workflows
    WHERE account_id=? AND repository_id=? AND sha=? LIMIT 1`).bind(account.id,repositoryId,run.head_sha).first<number>('capacity_protocol');
  const protocol=verified===capacityProtocol&&slot!==null?capacityProtocol:0;
  const state=run.status==='completed'?'completed':'observed';
  const updated=identity&&await env.DB.prepare(`UPDATE dispatches SET run_id=?,state=?,updated_at=?,repository_id=coalesce(repository_id,?)
    WHERE id=? AND account_id=? AND kind='dispatch' AND (repository_id IS NULL OR repository_id=?)
    AND (run_id IS NULL OR run_id=?) AND state<>'completed'
    AND (capacity_protocol=0 OR slot=?) RETURNING id`)
    .bind(String(run.id),state,now(),repositoryId,identity.id,account.id,repositoryId,String(run.id),slot).first();
  if(!updated)await env.DB.prepare(`INSERT INTO dispatches(id,account_id,state,run_id,created_at,updated_at,repository_id,slot,capacity_protocol,kind)
    SELECT ?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM dispatches WHERE repository_id=? AND run_id=?)
    ON CONFLICT(id)
    DO UPDATE SET state=excluded.state,updated_at=excluded.updated_at WHERE dispatches.state<>'completed'`)
    .bind('run:'+repositoryId+':'+run.id,account.id,state,String(run.id),now(),now(),repositoryId,slot,protocol,
      run.event==='schedule'?'probe':'external',repositoryId,String(run.id)).run();
  if(state==='completed')await env.DB.prepare("UPDATE dispatches SET state='completed',updated_at=? WHERE account_id=? AND repository_id=? AND run_id=?")
    .bind(now(),account.id,repositoryId,String(run.id)).run();
}
export async function reconcileWorkerRuns(env:Env,account:Account,repositoryId:string,repository:string,read:ReadGitHub){
  const runs=new Map<string,GitHubRun>();
  const unconfirmed=await env.DB.prepare(`SELECT min(created_at) AS since FROM dispatches WHERE account_id=? AND repository_id=?
    AND run_id IS NULL AND kind='dispatch' AND state<>'completed'`).bind(account.id,repositoryId).first<number>('since');
  // No event/SHA/date filter: old queued commits and scheduled probes still
  // consume actual GitHub capacity. Paginate each nonterminal status.
  for(const status of [...workerRunStatuses,...(unconfirmed!==null?['completed']:[])])for(let page=1;;page++){
    // A very short run may finish before its dispatch response/list is observed.
    // Find its original receipt without expiring an unresolved POST reservation.
    const created=status==='completed'?'&created='+encodeURIComponent('>='+new Date(unconfirmed!*1000).toISOString()):'';
    const list=await read<{workflow_runs:GitHubRun[]}>('/repos/'+repository+'/actions/workflows/flow-worker.yml/runs?per_page=100&page='+page+'&status='+status+created);
    for(const run of list.workflow_runs){
      await observeWorkerRun(env,account,repositoryId,run);
      if(run.status!=='completed')runs.set(String(run.id),run);
    }
    if(list.workflow_runs.length<100)break;
    if(page>=10)conflict('Too many worker runs to verify capacity safely.');
  }
  const owners=(await runnerOwners(env,account.id)).filter(owner=>owner.repository_id===repositoryId&&owner.run_id&&!runs.has(owner.run_id));
  for(const owner of owners){
    const run=await read<GitHubRun>('/repos/'+repository+'/actions/runs/'+owner.run_id);
    if(String(run.id)!==owner.run_id)conflict('Unexpected GitHub run identity. Capacity remains reserved.');
    await observeWorkerRun(env,account,repositoryId,run);
    if(run.status!=='completed')runs.set(owner.run_id!,run);
  }
  return [...runs.values()];
}
