import type {Env} from './types';
import {wakeWorkerPool} from './worker-wakeup';
import {reconcilePanelAccess} from './panel-access-recovery';
import {reconcileProcessing} from './processing';

type Timer=ReturnType<typeof setInterval>;
type Dependencies={wake:(env:Env)=>Promise<unknown>;access:(env:Env)=>Promise<unknown>;processing:(env:Env)=>Promise<unknown>;interval:(callback:()=>void,ms:number)=>Timer;clear:(timer:Timer)=>void;warn:(message:string)=>void};
type State={running:boolean;stopped:boolean;timer:Timer|null;stop:()=>void};
const owner=globalThis as typeof globalThis&{__nileframeFlowWorkerScheduler?:State};

// A long-lived Node server wakes its own authorized queues without a browser.
// PostgreSQL leases still fence separate hosts and every GitHub admission.
export function startWorkerScheduler(getEnv:()=>Env|null,overrides:Partial<Dependencies>={}):()=>void{
  if(owner.__nileframeFlowWorkerScheduler)return owner.__nileframeFlowWorkerScheduler.stop;
  const dependencies:Dependencies={wake:wakeWorkerPool,access:reconcilePanelAccess,processing:reconcileProcessing,interval:setInterval,clear:clearInterval,warn:message=>console.warn(message),...overrides};
  const state:State={running:false,stopped:false,timer:null,stop:()=>{}};
  const release=()=>{if(owner.__nileframeFlowWorkerScheduler===state)delete owner.__nileframeFlowWorkerScheduler;};
  state.stop=()=>{state.stopped=true;if(state.timer)dependencies.clear(state.timer);state.timer=null;if(!state.running)release();};
  owner.__nileframeFlowWorkerScheduler=state;
  async function tick(){
    if(state.stopped||state.running)return;
    state.running=true;
    try{
      const env=getEnv();if(!env||!await env.DB.prepare('SELECT id FROM flow_operator WHERE id=1').first())return;
      for(const [step,message] of [[dependencies.wake,'Flow background worker check deferred.'],[dependencies.access,'Flow background panel access check deferred.'],[dependencies.processing,'Flow background processing check deferred.']] as const){
        if(state.stopped)return;
        try{await step(env);}catch{dependencies.warn(message);}
      }
    }catch{dependencies.warn('Flow background maintenance deferred.');}
    finally{state.running=false;if(state.stopped)release();}
  }
  state.timer=dependencies.interval(()=>{void tick();},60000);state.timer.unref?.();
  // register() returns before database/GitHub I/O; startup traffic is unblocked.
  void Promise.resolve().then(tick);
  return state.stop;
}
