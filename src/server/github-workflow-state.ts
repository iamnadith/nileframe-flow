import {github,conflict,type Account} from './github-oauth';
import type {Env} from './types';

type ActionsPermissions={enabled:boolean;allowed_actions?:string};
const disabledStates=['disabled_manually','disabled_inactivity','disabled_fork'];

async function ensureRepositoryActionsEnabled(env:Env,account:Account,repository:string,validate:()=>Promise<void>){
  const path='/repos/'+repository+'/actions/permissions';
  const current=await github<ActionsPermissions>(env,account,path);
  if(current.enabled)return;
  if(!current.allowed_actions||!['all','local_only','selected'].includes(current.allowed_actions))
    conflict('GitHub returned an unknown Actions policy. Flow left the repository settings unchanged.');
  await validate();
  await github(env,account,path,'PUT',{enabled:true,allowed_actions:current.allowed_actions});
  const confirmed=await github<ActionsPermissions>(env,account,path);
  if(!confirmed.enabled)conflict('GitHub still reports Actions as disabled for this worker repository.');
}

// Fork workflows may already be disabled. Avoid redundant mutation requests,
// while still requiring GitHub to confirm the requested state.
export async function setWorkerWorkflowState(env:Env,account:Account,repository:string,enabled:boolean,beforeChange?:()=>Promise<void>){
  const path='/repos/'+repository+'/actions/workflows/flow-worker.yml';
  const current=await github<{state:string}>(env,account,path);
  const matches=(state:string)=>enabled?state==='active':disabledStates.includes(state);
  if(enabled&&current.state!=='active'&&!disabledStates.includes(current.state))
    conflict('GitHub has not indexed an available worker workflow. Retry synchronization.');
  let validated=false;
  const validate=async()=>{if(!validated){await beforeChange?.();validated=true;}};
  if(enabled)await ensureRepositoryActionsEnabled(env,account,repository,validate);
  if(matches(current.state))return;
  await validate();
  await github(env,account,path+(enabled?'/enable':'/disable'),'PUT');
  for(const delay of [0,350,800,1600,2500]){
    if(delay)await new Promise(resolve=>setTimeout(resolve,delay));
    const verified=await github<{state:string}>(env,account,path);
    if(matches(verified.state))return;
  }
  conflict('Waiting for GitHub to confirm workflow '+(enabled?'activation':'shutdown')+'. Flow will check again automatically.');
}
