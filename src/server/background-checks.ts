import type {Env} from './types';
import {wakeWorkerPool} from './worker-wakeup';
import {reconcilePanelAccess} from './panel-access-recovery';
import {reconcileProcessing} from './processing';

type Check='wake'|'access'|'processing';
type State={pending?:Promise<unknown>;next:number};
type Registry=WeakMap<Env['DB'],Partial<Record<Check,State>>>;
const shared=globalThis as typeof globalThis&{__flowPeriodicChecks?:Registry};
const registry=shared.__flowPeriodicChecks??=new WeakMap();

// Route handlers and instrumentation can live in different Next.js bundles.
// Share in-flight work by pool. Explicit mutations retain their immediate wake.
export function periodicCheck(name:Check,run:(env:Env)=>Promise<unknown>){
  return (env:Env)=>{
    let checks=registry.get(env.DB);
    if(!checks){checks={};registry.set(env.DB,checks);}
    const state:State=checks[name]??={next:0};
    if(state.pending)return state.pending;
    if(Date.now()<state.next)return Promise.resolve();
    state.next=Date.now()+30000;
    state.pending=Promise.resolve().then(()=>run(env)).catch(error=>{
      state.next=0;
      throw error;
    }).finally(()=>{state.pending=undefined;});
    return state.pending;
  };
}

export const backgroundChecks={
  wake:periodicCheck('wake',wakeWorkerPool),
  access:periodicCheck('access',reconcilePanelAccess),
  processing:periodicCheck('processing',reconcileProcessing),
};
