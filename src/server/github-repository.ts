import { HTTPException } from 'hono/http-exception';
import { github,conflict,source,sourceId,type Account,type GitHubRepository,type GitHubContent } from './github-oauth';
import type { Env } from './types';
import { now,random } from './security';
import {GitHubAuthenticationError} from './github-token';
import {forkIncludesUpstreamHead,synchronizeForkToUpstream,type ForkComparison} from './github-source-sync';

function validate(account:Account,repo:GitHubRepository|null|undefined,requireFork:boolean):asserts repo is GitHubRepository{
  if(!repo||repo.archived||repo.disabled||
    String(repo.owner?.id)!==account.github_id||repo.owner.login.toLowerCase()!==account.login.toLowerCase()||
    (account.repository_id&&String(repo.id)!==account.repository_id)||
    (String(repo.id)===sourceId
      ?(repo.full_name.toLowerCase()!==source.toLowerCase()||repo.private||repo.fork)
      :(requireFork?(!repo.fork||String(repo.source?.id??repo.parent?.id)!==sourceId||repo.private):(!repo.private||repo.fork))))
    conflict('Worker repository identity, ownership or visibility changed. No files were changed.');
  if(!/^[\w.-]+\/[\w.-]+$/.test(repo.full_name)||!/^[a-zA-Z0-9_.\/-]+$/.test(repo.default_branch))
    conflict('Unsupported GitHub repository or branch name.');
}
async function findOrCreateFork(env:Env,a:Account){
  const name='nileframe-flow';
  let repo:GitHubRepository|null|undefined;
  // Scan the source network, including forks whose owners changed the name.
  for(let page=1;page<=30;page++){
    const list=await github<GitHubRepository[]>(env,a,'/repos/'+source+'/forks?per_page=100&page='+page+'&sort=oldest');
    repo=list.find(item=>String(item.owner.id)===a.github_id);
    if(repo||list.length<100)break;
    if(page===30)conflict('Incomplete fork scan. Provisioning stopped before creating another repository.');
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
  return repo;
}
export async function resolveWorker(env:Env,a:Account){
  const root=await github<GitHubRepository>(env,a,'/repos/'+source);
  if(String(root.id)!==sourceId||root.private||root.fork)conflict('The Flow source identity changed.');
  const owner=String(root.owner.id)===a.github_id;
  let repo:GitHubRepository|null|undefined;
  if(a.repository_id){
    // This route follows the numeric identity even after a rename.
    repo=await github<GitHubRepository>(env,a,'/repositories/'+a.repository_id,'GET',undefined,true);
    if(!repo){
      // A deleted/inaccessible pin is not a provisioning target. Rediscover by
      // source-network identity; retain historical dispatches and their IDs.
      repo=owner?root:await findOrCreateFork(env,a);
      validate({...a,repository_id:null},repo,!owner);
    }else if(owner&&String(repo.id)!==sourceId){
      // Verify legacy worker ownership before moving to the canonical source.
      validate(a,repo,a.visibility==='public');
      await assertWorkerEnrollment(env,a,undefined,repo);
      repo=root;
    }else if(!owner&&!repo.fork){
      // A legacy private worker repository is never kept as a parallel source.
      validate(a,repo,false);
      await assertWorkerEnrollment(env,a,undefined,repo);
      repo=await findOrCreateFork(env,a);
      validate({...a,repository_id:null},repo,true);
    }else validate(a,repo,a.visibility==='public');
  }else{
    if(owner){
      repo=root;
    }else{
      repo=await findOrCreateFork(env,a);
    }
    validate(a,repo,!owner);
  }
  const migrating=a.repository_id!==null&&a.repository_id!==String(repo.id);
  const targetAccount=String(repo.id)===sourceId||migrating
    ?{...a,repository:repo.full_name,repository_id:null,
      branch:repo.default_branch,visibility:repo.private?'private':'public',workflow_sha:''}
    :a;
  await assertWorkerEnrollment(env,targetAccount,undefined,repo);
  return repo;
}

function enrollment(content:GitHubContent){
  try{
    const entry=JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(content.content.replaceAll('\n','')),c=>c.charCodeAt(0))));
    if(!entry||entry.project!=='nileframe-flow'||typeof entry.flowOrigin!=='string'||typeof entry.accountId!=='string')conflict('Invalid worker enrollment marker.');
    return entry as {project:string;version:number;flowOrigin:string;accountId:string};
  }catch{conflict('Invalid worker enrollment marker.');}
}
function canonicalHttps(value:string){try{const url=new URL(value);return url.protocol==='https:'&&url.origin===value&&!url.username&&!url.password;}catch{return false;}}

function comparisonPath(upstreamBranch:string,owner:string,forkBranch:string){
  return '/repos/'+source+'/compare/'+encodeURIComponent(upstreamBranch)+'...'+owner+':'+encodeURIComponent(forkBranch);
}

async function sourceRepository(env:Env,a:Account){
  const root=await github<GitHubRepository>(env,a,'/repos/'+source);
  if(String(root.id)!==sourceId||root.private||root.fork||!root.default_branch)
    conflict('The Flow source identity changed. Worker dispatch is paused.');
  return root;
}

export async function workerRepositoryNeedsSync(env:Env,a:Account){
  if(!a.repository_id||a.repository_id===sourceId)return false;
  const repo=await github<GitHubRepository>(env,a,'/repositories/'+a.repository_id,'GET',undefined,true);
  if(!repo)return true;
  const root=await sourceRepository(env,a);
  if(!repo.fork){
    validate(a,repo,false);
    return true;
  }
  validate(a,repo,true);
  const comparison=await github<ForkComparison>(env,a,comparisonPath(root.default_branch,repo.owner.login,repo.default_branch));
  return !forkIncludesUpstreamHead(comparison);
}

export async function synchronizeWorkerFork(env:Env,a:Account,repo:GitHubRepository){
  if(!repo.fork)return null;
  const root=await sourceRepository(env,a);
  const compare=()=>github<ForkComparison>(env,a,comparisonPath(root.default_branch,repo.owner.login,repo.default_branch));
  const merge=()=>github(env,a,'/repos/'+repo.full_name+'/merge-upstream','POST',{branch:repo.default_branch});
  return synchronizeForkToUpstream(compare,merge);
}

// Domain changes may follow an existing enrollment, never adopt a foreign one.
// Publication calls this again at each exact HEAD before a CAS write/retry.
export async function assertWorkerEnrollment(env:Env,a:Account,ref?:string,resolved?:GitHubRepository){
  const repo=resolved??await github<GitHubRepository>(env,a,'/repositories/'+a.repository_id);
  if(!resolved)validate(a,repo,a.visibility==='public');
  if(!resolved&&(repo.full_name!==a.repository||repo.default_branch!==a.branch))conflict('Worker repository or branch changed during synchronization.');
  const suffix=ref?'?ref='+encodeURIComponent(ref):'';
  const marker=await github<GitHubContent>(env,a,'/repos/'+repo.full_name+'/contents/nileframe-flow-worker.json'+suffix,'GET',undefined,true);
  if(!marker){
    if(a.workflow_sha){
      if(!repo.fork||a.visibility!=='public'||String(repo.id)!==a.repository_id||repo.default_branch!==a.branch||
        !/^[a-f0-9]{40}$/.test(a.workflow_sha))conflict('The enrolled worker marker is missing.');
      const prior=await verifiedEnrollment(env,a,repo);
      if(prior.version!==1||prior.accountId!==a.id||prior.flowOrigin!==env.PUBLIC_ORIGIN)conflict('The previous worker enrollment does not match this installation.');
      const head=ref??(await github<{object:{sha:string}}>(env,a,'/repos/'+repo.full_name+'/git/ref/heads/'+a.branch)).object.sha;
      if(!/^[a-f0-9]{40}$/.test(head))conflict('Cannot verify the worker branch.');
      const comparison=await github<{status:string;merge_base_commit:{sha:string}}>(env,a,'/repos/'+source+'/compare/'+head+'...main?per_page=1');
      if(!['identical','ahead'].includes(comparison.status)||comparison.merge_base_commit?.sha!==head)
        conflict('The worker marker is missing and the branch contains independent changes.');
      for(const path of ['flow-worker.py','.github/workflows/flow-worker.yml']){
        if(await github(env,a,'/repos/'+repo.full_name+'/contents/'+path+'?ref='+head,'GET',undefined,true))
          conflict('An existing worker file is not enrolled with Flow. No files were overwritten.');
      }
      return;
    }
    if(!a.repository_id&&(repo.fork||String(repo.id)===sourceId))for(const path of ['flow-worker.py','.github/workflows/flow-worker.yml']){
      if(await github(env,a,'/repos/'+repo.full_name+'/contents/'+path+suffix,'GET',undefined,true))conflict('An existing worker file is not enrolled with Flow. No files were overwritten.');
    }
    return;
  }
  const entry=enrollment(marker);
  if(entry.accountId!==a.id)conflict('This fork belongs to another Flow installation.');
  if(entry.flowOrigin===env.PUBLIC_ORIGIN)return;
  if(entry.version!==1||!a.repository_id||String(repo.id)!==a.repository_id||repo.default_branch!==a.branch||!canonicalHttps(entry.flowOrigin)||!canonicalHttps(env.PUBLIC_ORIGIN)||!/^[a-f0-9]{40}$/i.test(a.workflow_sha??''))conflict('This fork belongs to another Flow installation.');
  const prior=await verifiedEnrollment(env,a,repo);
  if(prior.project!==entry.project||prior.version!==entry.version||prior.accountId!==entry.accountId||prior.flowOrigin!==entry.flowOrigin)conflict('The worker enrollment changed after its verified source pin.');
}

async function verifiedEnrollment(env:Env,a:Account,repo:GitHubRepository){
  const current=await env.DB.prepare(`SELECT a.id FROM accounts a JOIN worker_workflows h ON h.account_id=a.id
    AND h.repository_id=a.repository_id AND h.branch=a.branch AND h.sha=a.workflow_sha
    WHERE a.id=? AND a.state<>'removed' AND a.repository_id=? AND a.github_id=? AND a.branch=? AND a.workflow_sha=?
      AND h.verified_at>0 AND h.expires_at IS NULL AND h.capacity_protocol=1`)
    .bind(a.id,a.repository_id,a.github_id,a.branch,a.workflow_sha).first();
  if(!current)conflict('The previous worker enrollment has no current verified provenance.');
  const pinned=await github<GitHubContent>(env,a,'/repos/'+repo.full_name+'/contents/nileframe-flow-worker.json?ref='+a.workflow_sha,'GET',undefined,true);
  if(!pinned)conflict('The previous worker enrollment marker is missing.');
  return enrollment(pinned);
}

export async function synchronize(env:Env,a:Account,publish:(env:Env,a:Account,key:string)=>Promise<unknown>){
  const key=random();
  const locked=await env.DB.prepare("UPDATE accounts SET sync_key=?,sync_until=?,state='provisioning' WHERE id=? AND state<>'removed' AND (sync_until IS NULL OR sync_until<?) RETURNING *")
    .bind(key,now()+300,a.id,now()).first<Account>();
  if(!locked)conflict('Synchronization is already running.');
  try{
    const repo=await resolveWorker(env,{...locked,access:a.access});
    const saved=await env.DB.prepare(`UPDATE accounts SET repository=?,repository_id=?,branch=?,visibility=?,
      workflow_sha=CASE WHEN repository_id=? AND branch=? THEN workflow_sha ELSE '' END,
      worker_version=CASE WHEN repository_id=? AND branch=? THEN worker_version ELSE '' END,
      capacity_protocol=CASE WHEN repository_id=? AND branch=? THEN capacity_protocol ELSE 0 END,
      capacity_checked_at=CASE WHEN repository_id=? AND branch=? THEN capacity_checked_at ELSE NULL END,
      last_error=CASE WHEN repository_id=? AND branch=? THEN last_error ELSE 'Verifying runner ownership and admission budget after repository migration.' END
      WHERE id=? AND sync_key=? RETURNING *`)
      .bind(repo.full_name,String(repo.id),repo.default_branch,repo.private?'private':'public',
        String(repo.id),repo.default_branch,String(repo.id),repo.default_branch,String(repo.id),repo.default_branch,
        String(repo.id),repo.default_branch,String(repo.id),repo.default_branch,a.id,key).first<Account>();
    if(!saved)conflict('Synchronization expired.');
    return await publish(env,{...saved,access:a.access},key);
  }catch(error){
    const message=error instanceof HTTPException?error.message:'GitHub synchronization failed. Check the OAuth configuration and retry.';
    await env.DB.prepare('UPDATE accounts SET sync_key=NULL,sync_until=NULL,state=?,last_error=? WHERE id=? AND sync_key=? AND state<>\'removed\'')
      .bind(error instanceof GitHubAuthenticationError?'reconnect':'needs_sync',message,a.id,key).run();
    throw error;
  }
}
