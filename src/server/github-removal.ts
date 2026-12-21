import {HTTPException} from 'hono/http-exception';
import {github,sourceId,type Account,type GitHubRun,type GitHubRepository,type GitHubContent} from './github-oauth';
import {now,random} from './security';
import type {Env} from './types';

const workflow='/actions/workflows/flow-worker.yml';
type RemovedRun={id:string;run_id:string|null;repository:string};
export async function removedRuns(env:Env){
  return (await env.DB.prepare(`SELECT d.id,d.run_id,a.repository FROM dispatches d JOIN accounts a ON a.id=d.account_id
    WHERE a.state='removed' AND a.repository_id IS NOT NULL AND d.state<>'completed' AND
    d.updated_at>?`)
    .bind(now()-21600).all<RemovedRun>()).results;
}

export async function reconcileRemoved(env:Env,reader?:Account){
  const pending=await removedRuns(env);
  if(reader)for(const entry of pending){
    if(!entry.run_id)continue;
    try{
      // Another connected account can read public forks after the old token is erased.
      // If a private run cannot be verified, retain its slot until the runner limit.
      const run=await github<GitHubRun>(env,reader,'/repos/'+entry.repository+'/actions/runs/'+entry.run_id);
      if(String(run.id)===entry.run_id&&run.status==='completed'){
        await env.DB.prepare("UPDATE dispatches SET state='completed',updated_at=? WHERE id=?")
          .bind(now(),entry.id).run();
      }
    }catch{}
  }
  return (await removedRuns(env)).length;
}

export async function removeAccount(env:Env,id:string){
  const key=random();
  const [before,changed]=await env.DB.batch([
    env.DB.prepare('SELECT * FROM accounts WHERE id=? FOR UPDATE').bind(id),
    env.DB.prepare(`UPDATE accounts SET state='removed',enabled=0,token='',sync_key=?,sync_until=?,updated_at=?
      WHERE id=? AND state<>'removed' RETURNING id`).bind(key,now()+120,now(),id),
    env.DB.prepare('DELETE FROM worker_credentials WHERE account_id=?').bind(id),
    env.DB.prepare("UPDATE dispatches SET updated_at=? WHERE account_id=? AND state<>'completed' AND (run_id IS NOT NULL OR updated_at>?) AND EXISTS(SELECT 1 FROM accounts WHERE id=? AND sync_key=?)")
      .bind(now(),id,now()-21600,id,key),
  ]);
  const account=before.results[0] as unknown as Account|undefined;
  if(!account)throw new HTTPException(404,{message:'GitHub account not found.'});
  if(!changed.meta.changes)return {removed:true};
  let warning:string|undefined;
  try{
    if(account.repository_id&&account.token){
      if(account.repository_id===sourceId)throw new Error('Upstream is never a worker target');
      const repo=await github<GitHubRepository>(env,account,'/repositories/'+account.repository_id);
      if(String(repo.id)!==account.repository_id||String(repo.owner?.id)!==account.github_id)
        throw new Error('Repository ownership changed');
      await env.DB.prepare("UPDATE accounts SET repository=? WHERE id=? AND state='removed' AND sync_key=?")
        .bind(repo.full_name,id,key).run();
      account.repository=repo.full_name;
      const path='/repos/'+repo.full_name;
      const marker=await github<GitHubContent>(env,account,path+'/contents/nileframe-flow-worker.json','GET',undefined,true);
      const enrollment=marker&&JSON.parse(atob(marker.content.replaceAll('\n','')));
      if(enrollment?.project!=='nileframe-flow'||enrollment.accountId!==id||enrollment.flowOrigin!==env.PUBLIC_ORIGIN)
        throw new Error('Repository enrollment changed');
      await github(env,account,path+workflow+'/disable','PUT');
      const known=(await removedRuns(env)).filter(entry=>entry.repository===account.repository&&entry.run_id);
      const listing=await github<{workflow_runs:GitHubRun[]}>(env,account,path+workflow+'/runs?per_page=100');
      const ids=new Set<string>(known.map(entry=>entry.run_id!));
      for(const run of listing.workflow_runs){
        if(run.status!=='completed'&&/^Flow [0-9a-f-]+$/i.test(run.display_title??''))ids.add(String(run.id));
      }
      // Normal Flow capacity is five. Keep cleanup bounded if the repository has unrelated runs.
      const results=await Promise.allSettled([...ids].slice(0,5).map(async runId=>{
        let run=await github<GitHubRun>(env,account,path+'/actions/runs/'+runId);
        if(run.path!=='.github/workflows/flow-worker.yml')throw new Error('Unexpected workflow');
        if(run.status!=='completed'){
          await github(env,account,path+'/actions/runs/'+runId+'/cancel','POST');
          run=await github<GitHubRun>(env,account,path+'/actions/runs/'+runId);
        }
        if(run.status==='completed'){
          const dispatch=/^Flow ([0-9a-f-]{36})$/.exec(run.display_title??'');
          await env.DB.prepare("UPDATE dispatches SET state='completed',run_id=coalesce(run_id,?),updated_at=? WHERE account_id=? AND (run_id=? OR (run_id IS NULL AND id=?))")
            .bind(runId,now(),id,runId,dispatch?.[1]??null).run();
        }
      }));
      if(ids.size>5||results.some(result=>result.status==='rejected'))throw new Error('Run cleanup incomplete');
    }
  }catch{
    warning='The account was removed from Flow. GitHub workflow shutdown could not be fully confirmed. Check its Actions page for remaining runs.';
  }finally{
    await env.DB.prepare("UPDATE accounts SET sync_key=NULL,sync_until=NULL,runs='[]' WHERE id=? AND state='removed' AND sync_key=?")
      .bind(id,key).run();
  }
  return {removed:true,...(warning?{warning}:{})};
}
