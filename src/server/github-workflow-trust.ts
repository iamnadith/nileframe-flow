import {HTTPException} from 'hono/http-exception';
import type {JWTPayload} from 'jose';
import type {Env} from './types';
import type {Account,GitHubRun} from './github-oauth';
import {now} from './security';

// Provisioning verifies every source file at a pinned commit before recording
// it. A replacement does not invalidate a legitimate run already queued at the
// previous commit; that commit gets one finite six-hour retirement window.
export async function authorizeWorkflow(env:Env,account:Account,payload:JWTPayload){
  const expected=`${account.repository}/.github/workflows/flow-worker.yml@refs/heads/${account.branch}`;
  if(payload.runner_environment!=='github-hosted'||payload.repository_visibility!==account.visibility||
    String(payload.repository_owner_id)!==account.github_id||String(payload.repository_id)!==account.repository_id||
    payload.repository!==account.repository||payload.ref!=='refs/heads/'+account.branch||
    payload.workflow_ref!==expected||(payload.job_workflow_ref!==undefined&&payload.job_workflow_ref!==expected)||
    !['schedule','workflow_dispatch'].includes(String(payload.event_name))||
    typeof payload.sha!=='string'||!/^[0-9a-f]{40}$/.test(payload.sha)||
    payload.workflow_sha!==undefined&&payload.workflow_sha!==payload.sha||
    payload.job_workflow_sha!==undefined&&payload.job_workflow_sha!==payload.sha||
    typeof payload.run_id!=='string'||!/^\d+$/.test(payload.run_id)||String(payload.run_attempt)!=='1')
    throw new HTTPException(403,{message:'This workflow or repository is not authorized for the account.'});
  if(payload.sha!==account.workflow_sha){
    const verified=await env.DB.prepare(`SELECT capacity_protocol,runner_slots FROM worker_workflows WHERE account_id=? AND repository_id=? AND branch=? AND sha=? AND expires_at>?`)
      .bind(account.id,account.repository_id,account.branch,payload.sha,now()).first();
    if(!verified)throw new HTTPException(403,{message:'This worker commit is not verified or its retirement window has ended. Sync the account for new runs.'});
    if(account.capacity_protocol===1&&verified.capacity_protocol!==1)
      throw new HTTPException(403,{message:'A legacy workflow cannot activate after runner-slot migration.'});
    if(typeof verified.runner_slots!=='number'||verified.runner_slots>(account.runner_slots??5))
      throw new HTTPException(403,{message:'This worker commit exceeds the current runner admission budget.'});
  }
}

export function authorizeWorkflowRun(run:GitHubRun,payload:JWTPayload){
  if(String(run.id)!==payload.run_id||run.head_sha!==payload.sha||run.head_branch!==String(payload.ref).slice('refs/heads/'.length)||
    run.event!==payload.event_name||run.path!=='.github/workflows/flow-worker.yml'||run.run_attempt!==1||
    !['queued','requested','waiting','pending','in_progress'].includes(run.status))
    throw new HTTPException(403,{message:'Only the original active GitHub workflow run can claim work.'});
}
