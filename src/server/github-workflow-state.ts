import {github,conflict,type Account} from './github-oauth';
import type {Env} from './types';

// Fork workflows may already be disabled. Avoid redundant mutation requests,
// while still requiring GitHub to confirm the requested state.
export async function setWorkerWorkflowState(env:Env,account:Account,repository:string,enabled:boolean,beforeChange?:()=>Promise<void>){
  const path='/repos/'+repository+'/actions/workflows/flow-worker.yml';
  const current=await github<{state:string}>(env,account,path);
  const matches=(state:string)=>enabled?state==='active':['disabled_manually','disabled_inactivity','disabled_fork'].includes(state);
  if(matches(current.state))return;
  if(enabled&&!['disabled_manually','disabled_inactivity','disabled_fork'].includes(current.state))conflict('GitHub has not indexed an available worker workflow. Retry synchronization.');
  await beforeChange?.();
  await github(env,account,path+(enabled?'/enable':'/disable'),'PUT');
  const verified=await github<{state:string}>(env,account,path);
  if(!matches(verified.state))conflict('GitHub has not confirmed the worker workflow '+(enabled?'activation':'shutdown')+'. Retry synchronization.');
}
