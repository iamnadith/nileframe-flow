import {HTTPException} from 'hono/http-exception';
import {github,githubCleanup,sourceId,type Account,type GitHubRun,type GitHubRepository,type GitHubContent} from './github-oauth';
import {knownWorkerRepositories,reconcileWorkerRuns,runnerOwners,workerWorkflowPath} from './github-capacity';
import {now,random} from './security';
import type {Env} from './types';

const workflow='/actions/workflows/flow-worker.yml';
type RemovedRun={id:string;run_id:string|null;repository:string;repository_id:string|null;account_id:string;github_id:string};
export async function removedRuns(env:Env){
  return (await env.DB.prepare(`SELECT d.id,d.run_id,a.repository,d.repository_id,d.account_id,a.github_id
    FROM dispatches d JOIN accounts a ON a.id=d.account_id WHERE a.state='removed' AND d.state<>'completed'`)
    .all<RemovedRun>()).results;
}

export async function reconcileRemoved(env:Env,reader?:Account){
  const pending=await removedRuns(env);
  if(reader){
    const repositories=new Map<string,GitHubRepository>();
    const checked=new Set<string>();
    for(const entry of pending){
      if(!entry.repository_id)continue;
      const identity=entry.account_id+':'+entry.repository_id;
      if(checked.has(identity))continue;checked.add(identity);
      try{
        let repository=repositories.get(entry.repository_id);
        if(!repository){
          repository=await github<GitHubRepository>(env,reader,'/repositories/'+entry.repository_id);
          if(String(repository.id)!==entry.repository_id||String(repository.owner.id)!==entry.github_id)continue;
          repositories.set(entry.repository_id,repository);
        }
        // Numeric identity survives repository renames after token erasure.
        const account=await env.DB.prepare('SELECT * FROM accounts WHERE id=?').bind(entry.account_id).first<Account>();
        if(account)await reconcileWorkerRuns(env,account,entry.repository_id,repository.full_name,path=>github(env,reader,path));
      }catch{} // Unknown/private/inaccessible runs retain durable ownership.
    }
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
  ]);
  const account=before.results[0] as unknown as Account|undefined;
  if(!account)throw new HTTPException(404,{message:'GitHub account not found.'});
  if(!changed.meta.changes)return {removed:true};
  let warning:string|undefined;
  try{
    if(account.repository_id&&account.token){
      const repositories=new Set([account.repository_id,...await knownWorkerRepositories(env,id)]);
      for(const repositoryId of repositories){
      const cleanup=githubCleanup(env,{...account,repository_id:repositoryId},key);
      if(repositoryId===sourceId)throw new Error('Upstream is never a worker target');
      const repo=await cleanup<GitHubRepository>('/repositories/'+repositoryId);
      if(String(repo.id)!==repositoryId||String(repo.owner?.id)!==account.github_id)throw new Error('Repository ownership changed');
      if(repositoryId===account.repository_id)await env.DB.prepare("UPDATE accounts SET repository=? WHERE id=? AND state='removed' AND sync_key=?").bind(repo.full_name,id,key).run();
      const path='/repos/'+repo.full_name;
      const marker=await cleanup<GitHubContent>(path+'/contents/nileframe-flow-worker.json','GET',undefined,true);
      const enrollment=marker&&JSON.parse(atob(marker.content.replaceAll('\n','')));
      if(enrollment?.project!=='nileframe-flow'||enrollment.accountId!==id||enrollment.flowOrigin!==env.PUBLIC_ORIGIN)
        throw new Error('Repository enrollment changed');
      await cleanup(path+workflow+'/disable','PUT');
      const runs=await reconcileWorkerRuns(env,account,repositoryId,repo.full_name,p=>cleanup(p));
      const owners=await runnerOwners(env,id);
      // Cancel only recorded Flow dispatches or verified worker commits.
      for(const run of runs){
        const owner=owners.find(owner=>owner.repository_id===repositoryId&&owner.run_id===String(run.id));
        const verified=run.head_sha&&await env.DB.prepare('SELECT 1 FROM worker_workflows WHERE account_id=? AND repository_id=? AND sha=?')
          .bind(id,repositoryId,run.head_sha).first();
        if(!owner||owner.kind!=='dispatch'&&!verified)continue;
        if(run.path!==workerWorkflowPath)throw new Error('Unexpected workflow');
        await cleanup(path+'/actions/runs/'+run.id+'/cancel','POST');
        const terminal=await cleanup<GitHubRun>(path+'/actions/runs/'+run.id);
        if(String(terminal.id)!==String(run.id)||terminal.path!==workerWorkflowPath)throw new Error('Unexpected run');
        if(terminal.status==='completed')await env.DB.prepare("UPDATE dispatches SET state='completed',updated_at=? WHERE account_id=? AND repository_id=? AND run_id=?")
          .bind(now(),id,repositoryId,String(run.id)).run();
      }
      }
      if((await runnerOwners(env,id)).length)throw new Error('Run cleanup incomplete');
    }
  }catch{
    warning='The account was removed from Flow. GitHub workflow shutdown could not be fully confirmed. Check its Actions page for remaining runs.';
  }finally{
    // Observations and unknown dispatches survive removal without a timeout.
    await env.DB.prepare("UPDATE accounts SET sync_key=NULL,sync_until=NULL WHERE id=? AND state='removed' AND sync_key=?").bind(id,key).run();
  }
  return {removed:true,...(warning?{warning}:{})};
}
