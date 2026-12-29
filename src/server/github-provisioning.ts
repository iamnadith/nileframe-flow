import {HTTPException} from 'hono/http-exception';
import {createHash} from 'node:crypto';
import {workerSource} from './worker-source';
import {github,source,type Account,type GitHubContent,type GitHubRepository} from './github-oauth';
import {synchronize,assertWorkerEnrollment} from './github-repository';
import {extraWorkflowPaths,listWorkflowFiles,synchronizeForkToUpstream,type ForkComparison} from './github-source-sync';
import {now} from './security';
import type {Env} from './types';
import {capacityProtocol,knownWorkerRepositories} from './github-capacity';
const workflowPath='.github/workflows/flow-worker.yml';
export const workerScriptPath='workers/flow-worker.py';
export function workerWorkflow(env:Env,account:Account){
  const budget=account.runner_slots??5;
  if(!Number.isInteger(budget)||budget<0||budget>5)throw new HTTPException(409,{message:'Invalid worker admission budget.'});
  const slots=Array.from({length:budget},(_,index)=>String(index+1));
  // A zero-budget workflow remains valid YAML; its placeholder input cannot
  // pass the job condition, and there is no scheduled trigger.
  const options=(slots.length?slots:['1']).map(slot=>"          - '"+slot+"'").join('\n');
  return `name: Nileframe Flow worker
run-name: Flow \${{ inputs.dispatch_id || github.run_id }} slot \${{ inputs.slot || '1' }}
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
      slot:
        description: Durable account runner slot
        required: true
        type: choice
        options:
${options}
permissions:
  contents: read
  id-token: write
concurrency:
  group: flow-worker-slot-\${{ inputs.slot || '1' }}
  cancel-in-progress: false
jobs:
  worker:
    if: \${{ ${budget>0?'true':'false'} && github.event_name == 'workflow_dispatch' && contains(fromJSON('${JSON.stringify(slots)}'), inputs.slot) }}
    runs-on: ubuntu-latest
    timeout-minutes: 360
    env:
      FLOW_URL: ${JSON.stringify(env.PUBLIC_ORIGIN)}
      FLOW_ACCOUNT_ID: ${JSON.stringify(account.id)}
      FLOW_MAX_SECONDS: '21000'
      FLOW_WORKER_PURPOSE: \${{ inputs.purpose || 'transfer' }}
      FLOW_BROWSE_IDLE_SECONDS: '3600'
      FLOW_BROWSER_VIRTUAL_DISPLAY: '1'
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
        run: python ${workerScriptPath} --probe
      - name: Install worker runtime
        # The probe uses only Python's standard library and OIDC. Idle runs
        # exit before installing the downloader and its large dependencies.
        if: steps.probe.outputs.has_work == 'true'
        run: |
          if [ "$FLOW_WORKER_PURPOSE" != "browse" ]; then
            sudo apt-get update -qq
            sudo apt-get install -y -qq ffmpeg curl
          fi
          python -m pip install 'uav-downloader @ git+https://github.com/Alos21750/UAV-Downloader.git@8d3fdda8da310d0dc597991a0bb6b93961d2f7c7' 'curl-cffi==0.15.0' 'psutil==7.2.2'
      - name: Install browser runtime for reusable workers
        if: steps.probe.outputs.browser_required == 'true' || steps.probe.outputs.has_work == 'true'
        run: |
          python -m pip install --disable-pip-version-check 'playwright==1.66.1'
          python -m playwright install --with-deps chrome
          if ! command -v xvfb-run >/dev/null || ! command -v xauth >/dev/null; then
            sudo apt-get update -qq
            sudo apt-get install -y -qq xvfb xauth
          fi
          echo 'FLOW_CUSTOM_PLAYWRIGHT_ENABLED=1' >> "$GITHUB_ENV"
      - name: Run finite worker
        if: steps.probe.outputs.has_work == 'true'
        run: xvfb-run -a -s "-screen 0 1920x1080x24 -nolisten tcp" python ${workerScriptPath} > /dev/null
`;
}
// Include the actual workflow scheduling protocol, not only the Python worker.
export const workerVersion=createHash('sha256').update(String(capacityProtocol)).update(workerSource)
  .update(workerWorkflow({PUBLIC_ORIGIN:'https://protocol.invalid'} as Env,{id:'protocol'} as Account)).digest('hex');
export const desiredWorkerVersion=(env:Env)=>createHash('sha256').update(workerVersion).update('\n').update(env.PUBLIC_ORIGIN).digest('hex');
export const provision=(env:Env,a:Account)=>synchronize(env,a,publish);
async function publish(env:Env,account:Account,key:string){
  const repository=account.repository!;
  const budget=account.runner_slots??5;
  async function remote<T>(path:string,method?:string,body?:unknown,allow404?:false):Promise<T>;
  async function remote<T>(path:string,method:string,body:unknown,allow404:true):Promise<T|null>;
  async function remote<T>(path:string,method='GET',body?:unknown,allow404=false):Promise<T|null>{
    if(method!=='GET'&&!await env.DB.prepare(`SELECT id FROM accounts WHERE id=? AND state='provisioning' AND sync_key=? AND sync_until>?
      AND repository_id=? AND branch=?`).bind(account.id,key,now(),account.repository_id!,account.branch).first())
      throw new HTTPException(409,{message:'Worker synchronization expired before publication.'});
    return allow404?github<T>(env,account,path,method,body,true):github<T>(env,account,path,method,body);
  };
  if((await knownWorkerRepositories(env,account.id)).some(repositoryId=>repositoryId!==account.repository_id)){
    await env.DB.prepare('UPDATE accounts SET capacity_protocol=0 WHERE id=? AND sync_key=?').bind(account.id,key).run();
    account.capacity_protocol=0;
  }
  const repositoryInfo=await remote<GitHubRepository>('/repositories/'+account.repository_id);
  if(repositoryInfo.fork){
    const upstream=await remote<GitHubRepository>('/repos/'+source);
    if(String(upstream.id)!=='1504166396'||upstream.private||upstream.fork||!upstream.default_branch)
      throw new HTTPException(409,{message:'The Flow upstream repository could not be verified. Dispatch is paused.'});
    const comparePath='/repos/'+source+'/compare/'+encodeURIComponent(upstream.default_branch)+'...'+repositoryInfo.owner.login+':'+encodeURIComponent(repositoryInfo.default_branch);
    const compare=()=>remote<ForkComparison>(comparePath);
    await synchronizeForkToUpstream(compare,()=>remote('/repos/'+repository+'/merge-upstream','POST',{branch:repositoryInfo.default_branch}));
  }
  // Never enable unpublished admission rules. Disabling does not release any
  // queued/running owner; those reservations remain the pool's responsibility.
  const initialHead=await remote<{object:{sha:string}}>('/repos/'+repository+'/git/ref/heads/'+account.branch);
  await assertWorkerEnrollment(env,account,initialHead.object.sha);
  const previous=await remote<{state:string}>('/repos/'+repository+'/actions/workflows/flow-worker.yml','GET',undefined,true);
  if(previous?.state==='active')await remote('/repos/'+repository+'/actions/workflows/flow-worker.yml/disable','PUT');
  const files:Record<string,string>={'nileframe-flow-worker.json':JSON.stringify({project:'nileframe-flow',version:1,flowOrigin:env.PUBLIC_ORIGIN,accountId:account.id},null,2),[workflowPath]:workerWorkflow(env,account)};
  const decode=(file:GitHubContent)=>new TextDecoder().decode(Uint8Array.from(atob(file.content.replaceAll('\n','')),c=>c.charCodeAt(0)));
  async function verifyCanonicalScript(ref:string){
    const script=await remote<GitHubContent>('/repos/'+repository+'/contents/'+workerScriptPath+'?ref='+ref,'GET',undefined,true);
    if(!script||decode(script)!==workerSource)
      throw new HTTPException(409,{message:'The synced Flow source differs from this deployment. Deploy the matching Flow release before dispatching; no worker code was overwritten.'});
  }
  for(let attempt=0;attempt<3;attempt++){
    const ref=await remote<{object:{sha:string}}>('/repos/'+repository+'/git/ref/heads/'+account.branch);
    await assertWorkerEnrollment(env,account,ref.object.sha);
    await verifyCanonicalScript(ref.object.sha);
    const commit=await remote<{tree:{sha:string}}>('/repos/'+repository+'/git/commits/'+ref.object.sha);
    const existingWorkflows=await listWorkflowFiles(page=>remote<{path:string;type:string}[]>(
      '/repos/'+repository+'/contents/.github/workflows?ref='+encodeURIComponent(ref.object.sha)+'&per_page=100&page='+page,'GET',undefined,true));
    const removals=extraWorkflowPaths(existingWorkflows);
    const legacy=await remote<GitHubContent>('/repos/'+repository+'/contents/flow-worker.py?ref='+ref.object.sha,'GET',undefined,true);
    if(legacy&&decode(legacy)!==workerSource){
      const prior=account.workflow_sha?await remote<GitHubContent>('/repos/'+repository+'/contents/flow-worker.py?ref='+account.workflow_sha,'GET',undefined,true):null;
      if(!prior||decode(prior)!==decode(legacy))
        throw new HTTPException(409,{message:'The legacy root worker script changed outside its verified pin. No script was removed.'});
    }
    const tree=await remote<{sha:string}>('/repos/'+repository+'/git/trees','POST',{base_tree:commit.tree.sha,tree:[
      ...Object.entries(files).map(([path,content])=>({path,mode:'100644',type:'blob',content})),
      ...removals.map(entry=>({path:entry.path,mode:'100644',type:'blob',sha:null})),
      ...(legacy?[{path:'flow-worker.py',mode:'100644',type:'blob',sha:null}]:[]),
    ]});
    if(tree.sha===commit.tree.sha)break;
    const next=await remote<{sha:string}>('/repos/'+repository+'/git/commits','POST',{message:'Sync Nileframe Flow worker',tree:tree.sha,parents:[ref.object.sha]});
    try{await remote('/repos/'+repository+'/git/refs/heads/'+account.branch,'PATCH',{sha:next.sha,force:false});break;}
    catch(error){if(attempt===2)throw error;}
  }
  const permissions=await remote<{enabled:boolean;allowed_actions:string}>('/repos/'+repository+'/actions/permissions');
  if(!permissions.enabled)await remote('/repos/'+repository+'/actions/permissions','PUT',{enabled:true,allowed_actions:permissions.allowed_actions});
  let workflow:{state:string}|null|undefined;
  for(let attempt=0;attempt<5&&!workflow;attempt++){
    if(attempt)await new Promise(resolve=>setTimeout(resolve,attempt*750));
    workflow=await remote<{state:string}>('/repos/'+repository+'/actions/workflows/flow-worker.yml','GET',undefined,true);
    if(workflow?.state==='deleted')workflow=null;
  }
  if(!workflow)throw new HTTPException(409,{message:'Waiting for GitHub to index the workflow. Retry sync shortly.'});
  if(workflow.state==='active')await remote('/repos/'+repository+'/actions/workflows/flow-worker.yml/disable','PUT');
  const pinned=await remote<{object:{sha:string}}>('/repos/'+repository+'/git/ref/heads/'+account.branch);
  await verifyCanonicalScript(pinned.object.sha);
  if(await remote('/repos/'+repository+'/contents/flow-worker.py?ref='+pinned.object.sha,'GET',undefined,true))
    throw new HTTPException(502,{message:'The duplicate root worker script remains. Dispatch is paused until cleanup verifies.'});
  for(const [path,content] of Object.entries(files)){
    const verified=await remote<GitHubContent>('/repos/'+repository+'/contents/'+path+'?ref='+pinned.object.sha);
    const decoded=new TextDecoder().decode(Uint8Array.from(atob(verified.content.replaceAll('\n','')),c=>c.charCodeAt(0)));
    if(decoded!==content)throw new HTTPException(502,{message:'A worker source file did not verify. Dispatch is paused until synchronization succeeds.'});
  }
  const workflows=await listWorkflowFiles(page=>remote<{path:string;type:string}[]>(
    '/repos/'+repository+'/contents/.github/workflows?ref='+encodeURIComponent(pinned.object.sha)+'&per_page=100&page='+page,'GET',undefined,true));
  const active=workflows.filter(entry=>(entry.type==='file'||entry.type==='blob')&&/\.ya?ml$/i.test(entry.path??''));
  if(active.length!==1||active[0]?.path!==workflowPath)
    throw new HTTPException(502,{message:'The worker repository has extra Actions workflows. Dispatch is paused until cleanup verifies.'});
  const [saved]=await env.DB.batch([
    env.DB.prepare(`WITH changed AS (
      UPDATE accounts SET workflow_sha=?,worker_version=?,state='ready',
        last_error=CASE WHEN capacity_protocol=1 THEN NULL ELSE 'Verifying runner ownership and admission budget before activation.' END,
        sync_key=NULL,sync_until=NULL,updated_at=?
      WHERE id=? AND sync_key=? AND runner_slots=? AND state='provisioning' AND sync_until>? AND repository_id=? AND branch=? RETURNING id,repository_id,branch,runner_slots
    ), retired AS (
      UPDATE worker_workflows h SET expires_at=coalesce(h.expires_at,?) FROM changed c
      WHERE h.account_id=c.id AND (h.repository_id<>c.repository_id OR h.branch<>c.branch OR h.sha<>?) RETURNING h.account_id
    ) INSERT INTO worker_workflows(account_id,repository_id,branch,sha,verified_at,expires_at,capacity_protocol,runner_slots)
      SELECT id,repository_id,branch,?,?,NULL,1,runner_slots FROM changed
      ON CONFLICT(account_id,repository_id,branch,sha) DO UPDATE SET verified_at=excluded.verified_at,expires_at=NULL,capacity_protocol=1,runner_slots=excluded.runner_slots
      RETURNING account_id`)
      .bind(pinned.object.sha,desiredWorkerVersion(env),now(),account.id,key,budget,now(),account.repository_id!,account.branch,now()+21600,pinned.object.sha,pinned.object.sha,now()),
    // Old repository provenance must outlive authorization grace: its separate
    // GitHub concurrency groups can otherwise silently escape account capacity.
    env.DB.prepare(`DELETE FROM worker_workflows h USING accounts a WHERE h.account_id=a.id
      AND h.repository_id=a.repository_id AND h.expires_at<=?
      AND NOT EXISTS(SELECT 1 FROM dispatches d WHERE d.account_id=h.account_id AND d.repository_id=h.repository_id
        AND d.state<>'completed' AND (d.admission_sha=h.sha OR d.admission_sha IS NULL))`).bind(now()),
  ]);
  if(!saved.meta.changes)throw new HTTPException(409,{message:'Worker admission changed during synchronization. The workflow remains disabled.'});
  // A draining account is activated only by the pool after its inventory gate.
  // Normal same-budget source synchronization can resume after persistence.
  if(account.capacity_protocol===capacityProtocol&&budget>0){
    const current=await env.DB.prepare(`SELECT id FROM accounts WHERE id=? AND enabled=1 AND state='ready'
      AND capacity_protocol=1 AND runner_slots=? AND repository_id=? AND workflow_sha=?`)
      .bind(account.id,budget,account.repository_id!,pinned.object.sha).first();
    if(current)await github(env,account,'/repos/'+repository+'/actions/workflows/flow-worker.yml/enable','PUT');
  }
  return {repository,repositoryId:account.repository_id};
}
