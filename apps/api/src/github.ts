import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';
import { boundedJson, digest, now, random, seal, unseal } from './security';
import type { ContextEnv, Env } from './types';
import { workerSource } from './worker-source';

const jwks=createRemoteJWKSet(new URL('https://token.actions.githubusercontent.com/.well-known/jwks'));
type Account={id:string;state:string;login:string;token:string;repository:string|null;repository_id:string|null;branch:string;enabled:number;max_workers:number};
const workflowPath='.github/workflows/flow-worker.yml';
async function github(env:Env,account:Account,path:string,method='GET',body?:unknown,allow404=false):Promise<any>{
  const token=await unseal<string>(env,account.token,'github:'+account.id);
  const response=await fetch('https://api.github.com'+path,{method,headers:{authorization:'Bearer '+token,accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','User-Agent':'Nileframe-Flow','Content-Type':'application/json'},body:body?JSON.stringify(body):undefined,redirect:'manual',signal:AbortSignal.timeout(15000)});
  if(response.status===404&&allow404)return null;
  if(!response.ok)throw new HTTPException(response.status===401||response.status===403?409:502,{message:response.status===401||response.status===403?'GitHub access is missing repository or workflow permissions, or the account has reached a limit.':'GitHub could not complete the operation. Retry to reconcile its current state.'});
  return response.status===204?null:response.json();
}
async function accountFor(env:Env,id:string){const row=await env.DB.prepare('SELECT * FROM accounts WHERE id=?').bind(id).first<Account>();if(!row)throw new HTTPException(404,{message:'GitHub account not found.'});return row;}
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
  group: nileframe-flow-worker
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
        run: python flow-worker.py --probe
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
        run: python flow-worker.py
`;
}
async function provision(env:Env,account:Account){
  const name='nileframe-flow-worker-'+(await digest(env.PUBLIC_ORIGIN)).slice(0,8),repository=account.login+'/'+name;
  if(account.repository&&account.repository!==repository)throw new HTTPException(409,{message:'This account is bound to a different worker repository.'});
  let repo=await github(env,account,'/repos/'+repository,'GET',undefined,true);
  if(!repo && account.repository_id)throw new HTTPException(409,{message:'The bound worker repository is missing or inaccessible. Restore access before provisioning.'});
  if(!repo){
    try{repo=await github(env,account,'/user/repos','POST',{name,private:true,auto_init:true,description:'Dedicated Nileframe Flow runner. Managed only by its Flow installation.'});}
    catch(error){
      // An unmarked repository after an uncertain create response is not
      // proof of ownership. Never adopt it and overwrite somebody's files.
      const observed=await github(env,account,'/repos/'+repository,'GET',undefined,true);
      if(observed)throw new HTTPException(409,{message:'Repository creation had an uncertain response. The unmarked repository was left untouched; review its identity before retrying.'});
      throw error;
    }
    // Record the exact repository ID before publishing any workflow files.
    await env.DB.prepare("UPDATE accounts SET repository=?,repository_id=?,branch=?,state='provisioning',updated_at=? WHERE id=?")
      .bind(repository,String(repo.id),repo.default_branch,now(),account.id).run();
    account={...account,repository,repository_id:String(repo.id),branch:repo.default_branch};
  }else if(!account.repository_id){
    const marker=await github(env,account,'/repos/'+repository+'/contents/nileframe-flow-worker.json','GET',undefined,true);
    const enrollment=marker&&JSON.parse(atob(marker.content.replaceAll('\n','')));
    if(!enrollment||enrollment.project!=='nileframe-flow'||enrollment.accountId!==account.id||enrollment.flowOrigin!==env.PUBLIC_ORIGIN)throw new HTTPException(409,{message:'That repository already exists and is not enrolled with this Flow installation. No files were changed.'});
    account={...account,repository,repository_id:String(repo.id),branch:repo.default_branch};
  }
  if(String(repo.id)!==account.repository_id||repo.owner.login.toLowerCase()!==account.login.toLowerCase()||!repo.private)throw new HTTPException(409,{message:'The worker repository identity or privacy changed. No files were changed.'});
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
  const workflow=await github(env,account,'/repos/'+repository+'/actions/workflows/flow-worker.yml','GET',undefined,true);
  if(workflow&&workflow.state!=='active')await github(env,account,'/repos/'+repository+'/actions/workflows/flow-worker.yml/enable','PUT');
  for(const [path,content] of Object.entries(files)){
    const verified=await github(env,account,'/repos/'+repository+'/contents/'+path+'?ref='+account.branch);
    const decoded=new TextDecoder().decode(Uint8Array.from(atob(verified.content.replaceAll('\n','')),c=>c.charCodeAt(0)));
    if(decoded!==content)throw new HTTPException(502,{message:'A worker source file did not verify. Dispatch is paused until synchronization succeeds.'});
  }
  await env.DB.prepare("UPDATE accounts SET repository=?,repository_id=?,branch=?,state='ready',updated_at=? WHERE id=?").bind(repository,account.repository_id,account.branch,now(),account.id).run();
  return {repository,repositoryId:account.repository_id};
}
export async function dispatchWorker(env:Env,id:string){
  const account=await accountFor(env,id);
  if(!account.enabled||account.state!=='ready'||!account.repository||!account.repository_id)throw new HTTPException(409,{message:'Provision and enable this worker first.'});
  const identity=await github(env,account,'/repos/'+account.repository);
  if(!identity.private||String(identity.id)!==account.repository_id||identity.full_name!==account.repository)
    throw new HTTPException(409,{message:'Repository identity changed. Dispatch stopped.'});
  const active=await github(env,account,'/repos/'+account.repository+'/actions/workflows/flow-worker.yml/runs?per_page=30');
  const running=active.workflow_runs.filter((run:any)=>['queued','in_progress','waiting','requested','pending'].includes(run.status));
  if(running.length>=account.max_workers)return {state:'capacity',runs:running.map((run:any)=>({id:run.id,status:run.status,url:run.html_url}))};
  const idempotency=crypto.randomUUID();
  // Serialize the interval between submitting a dispatch and GitHub listing it.
  for(const run of active.workflow_runs){
    const match=/^Flow ([0-9a-f-]{36})$/.exec(run.display_title||'');
    if(match)await env.DB.prepare("UPDATE dispatches SET state='observed',run_id=?,updated_at=? WHERE id=? AND account_id=? AND run_id IS NULL")
      .bind(String(run.id),now(),match[1],id).run();
  }
  const [,lock]=await env.DB.batch([
    env.DB.prepare('SELECT id FROM accounts WHERE id=? FOR UPDATE').bind(id),
    env.DB.prepare(`INSERT INTO dispatches(id,account_id,state,created_at,updated_at)
    SELECT ?,id,'dispatching',?,? FROM accounts WHERE id=? AND enabled=1 AND state='ready' AND NOT EXISTS(
      SELECT 1 FROM dispatches WHERE account_id=? AND state IN ('dispatching','dispatched','uncertain') AND updated_at>?)`)
    .bind(idempotency,now(),now(),id,id,now()-300)]);
  if(!lock.meta.changes)return {state:'pending'};
  try{await github(env,account,'/repos/'+account.repository+'/actions/workflows/flow-worker.yml/dispatches','POST',{ref:account.branch,inputs:{dispatch_id:idempotency}});}
  catch(error){await env.DB.prepare("UPDATE dispatches SET state='uncertain',updated_at=? WHERE id=?").bind(now(),idempotency).run();throw error;}
  await env.DB.prepare("UPDATE dispatches SET state='dispatched',updated_at=? WHERE id=?").bind(now(),idempotency).run();
  return {state:'dispatched',dispatchId:idempotency};
}
export const githubRoutes=new Hono<ContextEnv>();
githubRoutes.get('/accounts',async c=>c.json({accounts:(await c.env.DB.prepare('SELECT id,login,repository,enabled,max_workers,state,updated_at FROM accounts ORDER BY login').all()).results}));
githubRoutes.post('/accounts',async c=>{
  const {token}=z.object({token:z.string().min(20).max(512)}).parse(await boundedJson(c.req.raw));
  const response=await fetch('https://api.github.com/user',{headers:{authorization:'Bearer '+token,accept:'application/vnd.github+json','User-Agent':'Nileframe-Flow'},redirect:'manual',signal:AbortSignal.timeout(12000)});
  if(!response.ok)throw new HTTPException(400,{message:'GitHub could not verify this account token.'});
  const user=z.object({login:z.string().regex(/^[\w-]{1,39}$/)}).parse(await response.json());
  const existing=await c.env.DB.prepare('SELECT id FROM accounts WHERE login=?').bind(user.login).first<{id:string}>();const id=existing?.id??crypto.randomUUID();
  await c.env.DB.prepare(`INSERT INTO accounts(id,login,token,updated_at) VALUES(?,?,?,?) ON CONFLICT(login) DO UPDATE SET token=excluded.token,updated_at=excluded.updated_at`)
    .bind(id,user.login,await seal(c.env,token,'github:'+id),now()).run();return c.json({id,login:user.login},201);
});
githubRoutes.post('/accounts/:id/provision',async c=>c.json(await provision(c.env,await accountFor(c.env,c.req.param('id')))));
githubRoutes.post('/accounts/:id/dispatch',async c=>c.json(await dispatchWorker(c.env,c.req.param('id'))));
githubRoutes.post('/accounts/:id/control',async c=>{const {enabled}=z.object({enabled:z.boolean()}).parse(await boundedJson(c.req.raw));await c.env.DB.prepare('UPDATE accounts SET enabled=?,updated_at=? WHERE id=?').bind(enabled?1:0,now(),c.req.param('id')).run();return c.json({ok:true});});
githubRoutes.get('/accounts/:id/runs',async c=>{const account=await accountFor(c.env,c.req.param('id'));if(!account.repository)return c.json({runs:[]});const runs=await github(c.env,account,'/repos/'+account.repository+'/actions/workflows/flow-worker.yml/runs?per_page=30');return c.json({runs:runs.workflow_runs.map((run:any)=>({id:run.id,status:run.status,conclusion:run.conclusion,url:run.html_url,createdAt:run.created_at}))});});
export async function exchangeRunner(env:Env,raw:unknown){
  const input=z.object({accountId:z.uuid(),assertion:z.string().min(100).max(16000)}).parse(raw),account=await accountFor(env,input.accountId);
  if(!account.enabled||account.state!=='ready'||!account.repository_id||!account.repository)throw new HTTPException(403,{message:'This worker is disabled or not provisioned.'});
  let payload;
  try{({payload}=await jwtVerify(input.assertion,jwks,{issuer:'https://token.actions.githubusercontent.com',audience:env.PUBLIC_ORIGIN,algorithms:['RS256'],maxTokenAge:'10 minutes',requiredClaims:['iat','exp','sub','run_id','repository_visibility']}));}
  catch{throw new HTTPException(401,{message:'GitHub could not verify this runner identity.'});}
  const expectedWorkflow=`${account.repository}/${workflowPath}@refs/heads/${account.branch}`;
  if(payload.repository_visibility!=='private'||String(payload.repository_id)!==account.repository_id||payload.repository!==account.repository||payload.ref!=='refs/heads/'+account.branch||
    payload.workflow_ref!==expectedWorkflow||(payload.job_workflow_ref!==undefined&&payload.job_workflow_ref!==expectedWorkflow)||!['schedule','workflow_dispatch'].includes(String(payload.event_name)))
    throw new HTTPException(403,{message:'This workflow or repository is not authorized for the account.'});
  const token=random();await env.DB.prepare('INSERT INTO worker_credentials(hash,account_id,expires_at,run_id) VALUES(?,?,?,?)').bind(await digest(token),account.id,now()+3600,String(payload.run_id)).run();
  return {token,expiresIn:3600};
}
