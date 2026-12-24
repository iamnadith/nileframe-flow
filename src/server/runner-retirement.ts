import {github,type Account,type GitHubRun,type GitHubRepository} from './github-oauth';
import {pool} from './github-pool';
import {now} from './security';
import type {Env} from './types';

// Runs after the retirement response. The runner can finish its GitHub job
// while this callback waits; no replacement consumes a sixth active slot.
export async function replaceRetiredRunner(env:Env,accountId:string,runId:string,options:{waitMs?:number;pause?:(ms:number)=>Promise<void>}={}){
  if(!/^\d+$/.test(runId))return;
  const account=await env.DB.prepare("SELECT * FROM accounts WHERE id=? AND state<>'removed'").bind(accountId).first<Account>();
  if(!account?.repository||!account.token)return;
  const owner=await env.DB.prepare('SELECT repository_id FROM dispatches WHERE account_id=? AND run_id=? LIMIT 1')
    .bind(accountId,runId).first<{repository_id:string|null}>();
  if(!owner?.repository_id)return;
  let repository:GitHubRepository;
  try{repository=await github(env,account,'/repositories/'+owner.repository_id);}catch{return;}
  if(String(repository.id)!==owner.repository_id||String(repository.owner.id)!==account.github_id)return;
  const end=Date.now()+(options.waitMs??45000),pause=options.pause??(ms=>new Promise(resolve=>setTimeout(resolve,ms)));
  do{
    try{
      const run=await github<GitHubRun>(env,account,'/repos/'+repository.full_name+'/actions/runs/'+runId);
      if(String(run.id)!==runId||run.path!=='.github/workflows/flow-worker.yml')return;
      if(run.status==='completed'){
        await env.DB.prepare("UPDATE dispatches SET state='completed',updated_at=? WHERE account_id=? AND repository_id=? AND run_id=?")
          .bind(now(),accountId,owner.repository_id,runId).run();
        await pool(env,'auto');return;
      }
    }catch{return;} // Scheduled probes remain the durable recovery backstop.
    if(Date.now()>=end)return;
    await pause(Math.min(2000,Math.max(0,end-Date.now())));
  }while(Date.now()<end);
}
