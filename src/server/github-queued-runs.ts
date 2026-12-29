import {github,conflict,type Account,type GitHubRun} from './github-oauth';
import {isWorkerWorkflowPath,observeWorkerRun} from './github-capacity';
import {now} from './security';
import type {Env} from './types';

// A superseded run which never received a job cannot drain current work.
// Cancellation does not release capacity: only GitHub's terminal receipt does.
export async function retireSupersededQueuedRuns(env:Env,account:Account,key:string,runs:GitHubRun[]){
  const remaining:GitHubRun[]=[];
  const failedCancellations=new Map<string,number>();
  const backoff=new Map<string,number>();
  // Refresh inventory on every pass. Only the failed cancellation POST backs off.
  try{
    const cached=JSON.parse(account.runs);
    if(Array.isArray(cached))for(const row of cached){
      if(row?.cancellationFailed&&Number.isSafeInteger(row.retryCancelAt)&&row.retryCancelAt>now()&&row.retryCancelAt<=now()+300)
        backoff.set(String(row.id),row.retryCancelAt);
    }
  }catch{/* Missing cache never authorizes cancellation or releases a slot. */}
  let inspected=0;
  for(const run of runs){
    const created=Date.parse(run.created_at??'')/1000;
    if(inspected>=5||!account.enabled||account.state!=='ready'||run.status!=='queued'||!isWorkerWorkflowPath(run.path)||
      run.event!=='workflow_dispatch'||!run.head_sha||run.head_sha===account.workflow_sha||!Number.isFinite(created)||created>now()-3600){
      remaining.push(run);continue;
    }
    const retry=backoff.get(String(run.id));
    if(retry){
      failedCancellations.set(String(run.id),retry);
      remaining.push(run);continue;
    }
    const eligible=()=>env.DB.prepare(`SELECT a.id FROM accounts a
      WHERE a.id=? AND a.enabled=1 AND a.state='ready' AND a.repository_id=? AND a.workflow_sha=?
      AND EXISTS(SELECT 1 FROM worker_workflows w WHERE w.account_id=a.id AND w.repository_id=a.repository_id AND w.sha=? AND w.capacity_protocol=1)
      AND NOT EXISTS(SELECT 1 FROM worker_credentials c WHERE c.account_id=a.id AND c.run_id=? AND c.expires_at>?)
      AND EXISTS(SELECT 1 FROM pool_lock WHERE id=1 AND key=? AND expires_at>?)`)
      .bind(account.id,account.repository_id!,account.workflow_sha,run.head_sha!,String(run.id),now(),key,now()+16).first();
    if(!await eligible()){remaining.push(run);continue;}
    inspected++;
    const path='/repos/'+account.repository+'/actions/runs/'+run.id;
    const jobs=await github<{total_count:number;jobs:unknown[]}>(env,account,path+'/jobs?per_page=1');
    if(jobs.total_count!==0||!Array.isArray(jobs.jobs)||jobs.jobs.length){remaining.push(run);continue;}
    const current=await github<GitHubRun>(env,account,path);
    if(String(current.id)!==String(run.id)||current.head_sha!==run.head_sha||!isWorkerWorkflowPath(current.path))
      conflict('The queued worker identity changed. Its capacity remains reserved.');
    if(current.status!=='queued'||!await eligible()){
      await observeWorkerRun(env,account,account.repository_id!,current);
      if(current.status!=='completed')remaining.push(current);
      continue;
    }
    let cancellationError:unknown;
    try{await github(env,account,path+'/cancel','POST');}catch(error){cancellationError=error;}
    const confirmed=await github<GitHubRun>(env,account,path);
    if(String(confirmed.id)!==String(run.id)||confirmed.head_sha!==run.head_sha||!isWorkerWorkflowPath(confirmed.path))
      conflict('GitHub did not confirm the cancelled worker identity. Its capacity remains reserved.');
    await observeWorkerRun(env,account,account.repository_id!,confirmed);
    if(confirmed.status==='completed'){
      await env.DB.prepare(`UPDATE dispatches SET retired_at=?,retirement_reason='superseded_queued_run'
        WHERE account_id=? AND repository_id=? AND run_id=? AND state='completed'`)
        .bind(now(),account.id,account.repository_id!,String(run.id)).run();
    }else{
      remaining.push(confirmed);
      if(cancellationError&&confirmed.status==='queued')failedCancellations.set(String(run.id),now()+300);
    }
  }
  return {runs:remaining,failedCancellations};
}
