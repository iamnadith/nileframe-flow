import { HTTPException } from 'hono/http-exception';
import { github,conflict,source,sourceId,type Account,type GitHubRepository,type GitHubContent } from './github-oauth';
import type { Env } from './types';
import { digest,now,random } from './security';
import {GitHubAuthenticationError} from './github-token';

function validate(account:Account,repo:GitHubRepository|null|undefined,requireFork:boolean):asserts repo is GitHubRepository{
  if(!repo||String(repo.id)===sourceId||repo.archived||repo.disabled||
    String(repo.owner?.id)!==account.github_id||repo.owner.login.toLowerCase()!==account.login.toLowerCase()||
    (account.repository_id&&String(repo.id)!==account.repository_id)||
    (requireFork?(!repo.fork||String(repo.source?.id??repo.parent?.id)!==sourceId||repo.private):!repo.private))
    conflict('Worker repository identity, ownership or visibility changed. No files were changed.');
  if(!/^[\w.-]+\/[\w.-]+$/.test(repo.full_name)||!/^[a-zA-Z0-9_.\/-]+$/.test(repo.default_branch))
    conflict('Unsupported GitHub repository or branch name.');
}
export async function resolveWorker(env:Env,a:Account){
  const root=await github<GitHubRepository>(env,a,'/repos/'+source);
  if(String(root.id)!==sourceId||root.private||root.fork)conflict('The Flow source identity changed.');
  const owner=String(root.owner.id)===a.github_id;
  let repo:GitHubRepository|null|undefined;
  if(a.repository_id){
    // This route follows the numeric identity even after a rename.
    repo=await github<GitHubRepository>(env,a,'/repositories/'+a.repository_id);
    validate(a,repo,a.visibility==='public');
  }else{
    const name='nileframe-flow-worker-'+(await digest(env.PUBLIC_ORIGIN)).slice(0,8);
    if(owner){
      const existing=await github(env,a,'/repos/'+a.login+'/'+name,'GET',undefined,true);
      if(existing)conflict('That name is already in use. Flow will not adopt an unrelated private repository.');
      repo=await github<GitHubRepository>(env,a,'/user/repos','POST',{name,private:true,auto_init:true});
    }else{
      // Scan the source network, including forks whose owners changed the name.
      let page=1;
      for(;;page++){
        const list=await github<GitHubRepository[]>(env,a,'/repos/'+source+'/forks?per_page=100&page='+page+'&sort=oldest');
        repo=list.find(item=>String(item.owner.id)===a.github_id);
        if(repo||list.length<100)break;
        if(page>=30)conflict('Incomplete fork scan. Provisioning stopped before creating another repository.');
      }
      if(!repo){
        const taken=await github(env,a,'/repos/'+a.login+'/'+name,'GET',undefined,true);
        repo=await github<GitHubRepository>(env,a,'/repos/'+source+'/forks','POST',{name:taken?name+'-'+a.id.slice(0,6):name,default_branch_only:true});
      }
      if(String(repo.owner?.id)!==a.github_id||String(repo.id)===sourceId)conflict('Unexpected fork owner.');
      const id=repo.id;
      for(let attempt=0;attempt<5;attempt++){
        repo=await github<GitHubRepository>(env,a,'/repositories/'+id,'GET',undefined,true);
        if(repo?.source||repo?.parent)break;
        await new Promise(resolve=>setTimeout(resolve,1000));
      }
      if(!repo?.source&&!repo?.parent)conflict('GitHub is preparing the fork. Sync again shortly.');
    }
    validate(a,repo,!owner);
  }
  const marker=await github<GitHubContent>(env,a,'/repos/'+repo.full_name+'/contents/nileframe-flow-worker.json','GET',undefined,true);
  if(marker){
    const entry=JSON.parse(atob(marker.content.replaceAll('\n','')));
    if(entry.project!=='nileframe-flow'||entry.flowOrigin!==env.PUBLIC_ORIGIN||entry.accountId!==a.id)
      conflict('This fork belongs to another Flow installation.');
  }else if(!a.repository_id&&repo.fork){
    for(const path of ['flow-worker.py','.github/workflows/flow-worker.yml']){
      if(await github(env,a,'/repos/'+repo.full_name+'/contents/'+path,'GET',undefined,true))
        conflict('An existing worker file is not enrolled with Flow. No files were overwritten.');
    }
  }
  return repo;
}

export async function synchronize(env:Env,a:Account,publish:(env:Env,a:Account,key:string)=>Promise<unknown>){
  const key=random();
  const locked=await env.DB.prepare("UPDATE accounts SET sync_key=?,sync_until=?,state='provisioning' WHERE id=? AND state<>'removed' AND (sync_until IS NULL OR sync_until<?) RETURNING *")
    .bind(key,now()+300,a.id,now()).first<Account>();
  if(!locked)conflict('Synchronization is already running.');
  try{
    const repo=await resolveWorker(env,{...locked,access:a.access});
    const saved=await env.DB.prepare('UPDATE accounts SET repository=?,repository_id=?,branch=?,visibility=? WHERE id=? AND sync_key=? RETURNING *')
      .bind(repo.full_name,String(repo.id),repo.default_branch,repo.private?'private':'public',a.id,key).first<Account>();
    if(!saved)conflict('Synchronization expired.');
    return await publish(env,{...saved,access:a.access},key);
  }catch(error){
    const message=error instanceof HTTPException?error.message:'GitHub synchronization failed. Check the OAuth configuration and retry.';
    await env.DB.prepare('UPDATE accounts SET sync_key=NULL,sync_until=NULL,state=?,last_error=? WHERE id=? AND sync_key=?')
      .bind(error instanceof GitHubAuthenticationError?'reconnect':'needs_sync',message,a.id,key).run();
    throw error;
  }
}
