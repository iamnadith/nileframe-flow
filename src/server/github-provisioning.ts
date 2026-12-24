import {HTTPException} from 'hono/http-exception';
import {createHash} from 'node:crypto';
import {workerSource} from './worker-source';
import {github,type Account,type GitHubContent} from './github-oauth';
import {synchronize} from './github-repository';
import {now} from './security';
import type {Env} from './types';
const workflowPath='.github/workflows/flow-worker.yml';
export const workerVersion=createHash('sha256').update('purpose-aware-worker-v1\n').update(workerSource).digest('hex');
export function workerWorkflow(env:Env,account:Account){
  return `name: Nileframe Flow worker
run-name: Flow \${{ inputs.dispatch_id || github.run_id }}
on:
  workflow_dispatch:
    inputs:
      dispatch_id:
        description: Durable Flow dispatch ID
        required: true
        type: string
      purpose:
        description: Work queue served by this runner
        required: true
        default: transfer
        type: choice
        options:
          - transfer
          - browse
  schedule:
    - cron: '*/15 * * * *'
permissions:
  contents: read
  id-token: write
concurrency:
  group: flow-\${{ inputs.dispatch_id || github.event_name }}
  cancel-in-progress: false
jobs:
  worker:
    runs-on: ubuntu-latest
    timeout-minutes: 360
    env:
      FLOW_URL: ${JSON.stringify(env.PUBLIC_ORIGIN)}
      FLOW_ACCOUNT_ID: ${JSON.stringify(account.id)}
      FLOW_MAX_SECONDS: '21000'
      FLOW_WORKER_PURPOSE: \${{ inputs.purpose || 'transfer' }}
      FLOW_BROWSE_IDLE_SECONDS: '3600'
      PYTHONUTF8: '1'
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: actions/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0 # v7.1.0
        with:
          python-version: '3.12'
      - name: Check for due work
        id: probe
        run: python flow-worker.py --probe
      - name: Install worker runtime
        # The probe uses only Python's standard library and OIDC. Idle runs
        # exit before installing the downloader and its large dependencies.
        if: steps.probe.outputs.has_work == 'true'
        run: |
          if [ "$FLOW_WORKER_PURPOSE" != "browse" ]; then
            sudo apt-get update -qq
            sudo apt-get install -y -qq ffmpeg
          fi
          python -m pip install 'uav-downloader @ git+https://github.com/Alos21750/UAV-Downloader.git@8d3fdda8da310d0dc597991a0bb6b93961d2f7c7'
      - name: Run finite worker
        if: steps.probe.outputs.has_work == 'true'
        run: python flow-worker.py > /dev/null
`;
}
export const provision=(env:Env,a:Account)=>synchronize(env,a,publish);
async function publish(env:Env,account:Account,key:string){
  const repository=account.repository!;
  const files:Record<string,string>={'nileframe-flow-worker.json':JSON.stringify({project:'nileframe-flow',version:1,flowOrigin:env.PUBLIC_ORIGIN,accountId:account.id},null,2),[workflowPath]:workerWorkflow(env,account),'flow-worker.py':workerSource};
  for(let attempt=0;attempt<3;attempt++){
    const ref=await github<{object:{sha:string}}>(env,account,'/repos/'+repository+'/git/ref/heads/'+account.branch);
    const commit=await github<{tree:{sha:string}}>(env,account,'/repos/'+repository+'/git/commits/'+ref.object.sha);
    const tree=await github<{sha:string}>(env,account,'/repos/'+repository+'/git/trees','POST',{base_tree:commit.tree.sha,tree:Object.entries(files).map(([path,content])=>({path,mode:'100644',type:'blob',content}))});
    if(tree.sha===commit.tree.sha)break;
    const next=await github<{sha:string}>(env,account,'/repos/'+repository+'/git/commits','POST',{message:'Sync Nileframe Flow worker',tree:tree.sha,parents:[ref.object.sha]});
    try{await github(env,account,'/repos/'+repository+'/git/refs/heads/'+account.branch,'PATCH',{sha:next.sha,force:false});break;}
    catch(error){if(attempt===2)throw error;}
  }
  const permissions=await github<{enabled:boolean;allowed_actions:string}>(env,account,'/repos/'+repository+'/actions/permissions');
  if(!permissions.enabled)await github(env,account,'/repos/'+repository+'/actions/permissions','PUT',{enabled:true,allowed_actions:permissions.allowed_actions});
  let workflow:{state:string}|null|undefined;
  for(let attempt=0;attempt<5&&!workflow;attempt++){
    if(attempt)await new Promise(resolve=>setTimeout(resolve,attempt*750));
    workflow=await github<{state:string}>(env,account,'/repos/'+repository+'/actions/workflows/flow-worker.yml','GET',undefined,true);
  }
  if(!workflow)throw new HTTPException(409,{message:'Waiting for GitHub to index the workflow. Retry sync shortly.'});
  if(workflow.state!=='active')await github(env,account,'/repos/'+repository+'/actions/workflows/flow-worker.yml/enable','PUT');
  const pinned=await github<{object:{sha:string}}>(env,account,'/repos/'+repository+'/git/ref/heads/'+account.branch);
  for(const [path,content] of Object.entries(files)){
    const verified=await github<GitHubContent>(env,account,'/repos/'+repository+'/contents/'+path+'?ref='+pinned.object.sha);
    const decoded=new TextDecoder().decode(Uint8Array.from(atob(verified.content.replaceAll('\n','')),c=>c.charCodeAt(0)));
    if(decoded!==content)throw new HTTPException(502,{message:'A worker source file did not verify. Dispatch is paused until synchronization succeeds.'});
  }
  await env.DB.batch([
    env.DB.prepare(`WITH changed AS (
      UPDATE accounts SET workflow_sha=?,worker_version=?,state='ready',last_error=NULL,sync_key=NULL,sync_until=NULL,updated_at=?
      WHERE id=? AND sync_key=? RETURNING id,repository_id,branch
    ), retired AS (
      UPDATE worker_workflows h SET expires_at=coalesce(h.expires_at,?) FROM changed c
      WHERE h.account_id=c.id AND (h.repository_id<>c.repository_id OR h.branch<>c.branch OR h.sha<>?) RETURNING h.account_id
    ) INSERT INTO worker_workflows(account_id,repository_id,branch,sha,verified_at,expires_at)
      SELECT id,repository_id,branch,?,?,NULL FROM changed
      ON CONFLICT(account_id,repository_id,branch,sha) DO UPDATE SET verified_at=excluded.verified_at,expires_at=NULL`)
      .bind(pinned.object.sha,workerVersion,now(),account.id,key,now()+21600,pinned.object.sha,pinned.object.sha,now()),
    env.DB.prepare('DELETE FROM worker_workflows WHERE expires_at<=?').bind(now()),
  ]);
  return {repository,repositoryId:account.repository_id};
}
