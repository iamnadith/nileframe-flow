import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';
import { boundedJson, digest, now, random } from './security';
import type { ContextEnv, Env } from './types';
import { workerSource } from './worker-source';

const jwks=createRemoteJWKSet(new URL('https://token.actions.githubusercontent.com/.well-known/jwks'));
import {callback,configured,connectGitHub,github,type Account} from './github-oauth';
import {synchronize} from './github-repository';
import {pool} from './github-pool';
import {removeAccount,removedRuns} from './github-removal';
const workflowPath='.github/workflows/flow-worker.yml';
async function accountFor(env:Env,id:string){const row=await env.DB.prepare("SELECT * FROM accounts WHERE id=? AND state<>'removed'").bind(id).first<Account>();if(!row)throw new HTTPException(404,{message:'GitHub account not found.'});return row;}
function workerWorkflow(env:Env,account:Account){
  return `name: Nileframe Flow worker
run-name: Flow \${{ inputs.dispatch_id || github.run_id }}
on:
  workflow_dispatch:
    inputs:
      dispatch_id:
        description: Durable Flow dispatch ID
        required: true
        type: string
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
    timeout-minutes: 55
    env:
      FLOW_URL: ${JSON.stringify(env.PUBLIC_ORIGIN)}
      FLOW_ACCOUNT_ID: ${JSON.stringify(account.id)}
      FLOW_MAX_SECONDS: '2700'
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
        run: python flow-worker.py --probe > /dev/null 2>&1
      - name: Install download runtime
        # The probe uses only Python's standard library and OIDC. Idle runs
        # exit before installing the downloader and its large dependencies.
        if: steps.probe.outputs.has_work == 'true'
        run: |
          sudo apt-get update -qq
          sudo apt-get install -y -qq ffmpeg
          python -m pip install 'uav-downloader @ git+https://github.com/Alos21750/UAV-Downloader.git@8d3fdda8da310d0dc597991a0bb6b93961d2f7c7'
      - name: Run finite worker
        if: steps.probe.outputs.has_work == 'true'
        run: python flow-worker.py > /dev/null 2>&1
`;
}
const provision=(env:Env,a:Account)=>synchronize(env,a,publish);
async function publish(env:Env,account:Account,key:string){
  const repository=account.repository!;
  const files:Record<string,string>={'nileframe-flow-worker.json':JSON.stringify({project:'nileframe-flow',version:1,flowOrigin:env.PUBLIC_ORIGIN,accountId:account.id},null,2),[workflowPath]:workerWorkflow(env,account),'flow-worker.py':workerSource};
  for(let attempt=0;attempt<3;attempt++){
    const ref=await github(env,account,'/repos/'+repository+'/git/ref/heads/'+account.branch);
    const commit=await github(env,account,'/repos/'+repository+'/git/commits/'+ref.object.sha);
    const tree=await github(env,account,'/repos/'+repository+'/git/trees','POST',{base_tree:commit.tree.sha,tree:Object.entries(files).map(([path,content])=>({path,mode:'100644',type:'blob',content}))});
    if(tree.sha===commit.tree.sha)break;
    const next=await github(env,account,'/repos/'+repository+'/git/commits','POST',{message:'Sync Nileframe Flow worker',tree:tree.sha,parents:[ref.object.sha]});
    try{await github(env,account,'/repos/'+repository+'/git/refs/heads/'+account.branch,'PATCH',{sha:next.sha,force:false});break;}
    catch(error){if(attempt===2)throw error;}
  }
  const permissions=await github(env,account,'/repos/'+repository+'/actions/permissions');
  if(!permissions.enabled)await github(env,account,'/repos/'+repository+'/actions/permissions','PUT',{enabled:true,allowed_actions:permissions.allowed_actions});
  let workflow;
  for(let attempt=0;attempt<5&&!workflow;attempt++){
    if(attempt)await new Promise(resolve=>setTimeout(resolve,attempt*750));
    workflow=await github(env,account,'/repos/'+repository+'/actions/workflows/flow-worker.yml','GET',undefined,true);
  }
  if(!workflow)throw new HTTPException(409,{message:'Waiting for GitHub to index the workflow. Retry sync shortly.'});
  if(workflow.state!=='active')await github(env,account,'/repos/'+repository+'/actions/workflows/flow-worker.yml/enable','PUT');
  const pinned=await github(env,account,'/repos/'+repository+'/git/ref/heads/'+account.branch);
  for(const [path,content] of Object.entries(files)){
    const verified=await github(env,account,'/repos/'+repository+'/contents/'+path+'?ref='+pinned.object.sha);
    const decoded=new TextDecoder().decode(Uint8Array.from(atob(verified.content.replaceAll('\n','')),c=>c.charCodeAt(0)));
    if(decoded!==content)throw new HTTPException(502,{message:'A worker source file did not verify. Dispatch is paused until synchronization succeeds.'});
  }
  await env.DB.prepare("UPDATE accounts SET workflow_sha=?,state='ready',last_error=NULL,sync_key=NULL,sync_until=NULL,updated_at=? WHERE id=? AND sync_key=?")
    .bind(pinned.object.sha,now(),account.id,key).run();
  return {repository,repositoryId:account.repository_id};
}
export const githubRoutes=new Hono<ContextEnv>();
githubRoutes.get('/connect',connectGitHub);
githubRoutes.get('/callback',async c=>{
  try{return await callback(c,provision);}
  catch(error){
    if(error instanceof HTTPException&&error.message.includes('connection request expired'))throw error;
    return c.redirect('/?view=workers&github=failed');
  }
});
githubRoutes.get('/accounts',async c=>{
  const accounts=await c.env.DB.prepare("SELECT id,login,repository,enabled,max_workers,state,visibility,checked_at,runs,last_error FROM accounts WHERE state<>'removed' ORDER BY login").all<Account>();
  return c.json({configured:configured(c.env),retiring:(await removedRuns(c.env)).length,accounts:accounts.results.map(a=>{
    try{
      const runs=JSON.parse(a.runs);
      if(Array.isArray(runs))return {...a,runs:runs.filter(r=>r&&typeof r.status==='string'&&typeof r.url==='string'&&r.url.startsWith('https://github.com/'))};
    }catch{}
    return {...a,runs:[],last_error:a.last_error||'Run history unavailable. Refresh this account.'};
  })});
});
githubRoutes.post('/refresh',async c=>c.json(await pool(c.env,'inspect')));
githubRoutes.post('/auto',async c=>c.json(await pool(c.env,'auto')));
githubRoutes.delete('/accounts/:id',async c=>c.json(await removeAccount(c.env,c.req.param('id'))));
githubRoutes.post('/accounts/:id/provision',async c=>c.json(await provision(c.env,await accountFor(c.env,c.req.param('id')))));
githubRoutes.post('/accounts/:id/dispatch',async c=>c.json(await pool(c.env,'manual',c.req.param('id'))));
githubRoutes.post('/accounts/:id/control',async c=>{
  const {enabled,maxWorkers}=z.object({enabled:z.boolean(),maxWorkers:z.number().int().min(1).max(5).optional()}).parse(await boundedJson(c.req.raw));
  const account=await accountFor(c.env,c.req.param('id'));
  const changed=await c.env.DB.prepare("UPDATE accounts SET enabled=?,max_workers=coalesce(?,max_workers),updated_at=? WHERE id=? AND state<>'removed'")
    .bind(enabled?1:0,maxWorkers??null,now(),account.id).run();
  if(!changed.meta.changes)throw new HTTPException(404,{message:'GitHub account not found.'});
  if(!enabled)await c.env.DB.prepare('DELETE FROM worker_credentials WHERE account_id=?').bind(account.id).run();
  return c.json({ok:true});
});
export async function exchangeRunner(env:Env,raw:unknown){
  const input=z.object({accountId:z.uuid(),assertion:z.string().min(100).max(16000)}).parse(raw),account=await accountFor(env,input.accountId);
  if(!account.enabled||account.state!=='ready'||!account.repository_id||!account.repository)throw new HTTPException(403,{message:'This worker is disabled or not provisioned.'});
  let payload;
  try{({payload}=await jwtVerify(input.assertion,jwks,{issuer:'https://token.actions.githubusercontent.com',audience:env.PUBLIC_ORIGIN,algorithms:['RS256'],maxTokenAge:'10 minutes',requiredClaims:['iat','exp','sub','run_id','repository_visibility']}));}
  catch{throw new HTTPException(401,{message:'GitHub could not verify this runner identity.'});}
  const expectedWorkflow=`${account.repository}/${workflowPath}@refs/heads/${account.branch}`;
  if(payload.runner_environment!=='github-hosted'||payload.repository_visibility!==account.visibility||payload.sha!==account.workflow_sha||String(payload.repository_owner_id)!==account.github_id||String(payload.repository_id)!==account.repository_id||payload.repository!==account.repository||payload.ref!=='refs/heads/'+account.branch||
    payload.workflow_ref!==expectedWorkflow||(payload.job_workflow_ref!==undefined&&payload.job_workflow_ref!==expectedWorkflow)||!['schedule','workflow_dispatch'].includes(String(payload.event_name)))
    throw new HTTPException(403,{message:'This workflow or repository is not authorized for the account.'});
  if(payload.event_name==='schedule'){
    await pool(env,'auto');
    return {scheduled:true};
  }
  const run=await github(env,account,'/repos/'+account.repository+'/actions/runs/'+payload.run_id);
  const match=/^Flow ([0-9a-f-]{36})$/.exec(run.display_title??'');
  const confirmed=match&&await env.DB.prepare(`UPDATE dispatches SET state='observed',run_id=?,updated_at=? WHERE id=? AND account_id=? AND
    ((run_id IS NULL AND updated_at>?) OR run_id=?) AND state<>'completed' RETURNING id`)
    .bind(String(payload.run_id),now(),match[1],account.id,now()-600,String(payload.run_id)).first();
  if(!confirmed||run.status!=='in_progress'||run.run_attempt!==1)throw new HTTPException(403,{message:'Only a current Flow dispatch can claim work.'});
  const token=random();
  const [,issued]=await env.DB.batch([
    env.DB.prepare('SELECT id FROM pool_lock WHERE id=1 FOR UPDATE'),
    env.DB.prepare(`WITH active AS (
      SELECT DISTINCT w.run_id,w.account_id FROM worker_credentials w
      JOIN dispatches d ON d.run_id=w.run_id AND d.account_id=w.account_id
      WHERE w.expires_at>? AND d.state='observed' AND w.run_id<>?
    ) INSERT INTO worker_credentials(hash,account_id,expires_at,run_id)
      SELECT ?,id,?,? FROM accounts WHERE id=? AND enabled=1 AND state='ready'
      AND (SELECT count(*) FROM active)<5 AND (SELECT count(*) FROM active WHERE account_id=?)<max_workers`)
      .bind(now(),String(payload.run_id),await digest(token),now()+3600,String(payload.run_id),account.id,account.id)
  ]);
  if(!issued.meta.changes)throw new HTTPException(409,{message:'Worker capacity changed.'});
  return {token,expiresIn:3600};
}
