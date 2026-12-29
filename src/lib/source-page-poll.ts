'use client';
import {api} from './api';

export async function waitForSourcePage<T extends {id:string;status:string}>(page:T,signal:AbortSignal,validate:(page:T)=>void,onPending?:(page:T)=>void):Promise<T>{
  for(;;){
    signal.throwIfAborted();validate(page);
    if(page.status!=='queued'&&page.status!=='running')return page;
    onPending?.(page);
    await new Promise<void>((resolve,reject)=>{
      const aborted=()=>{clearTimeout(timer);reject(signal.reason);};
      const timer=setTimeout(()=>{signal.removeEventListener('abort',aborted);resolve();},1500);
      signal.addEventListener('abort',aborted,{once:true});
      if(signal.aborted)aborted();
    });
    page=(await api<{page:T}>('/browse/pages/'+encodeURIComponent(page.id),undefined,'GET',signal)).page;
  }
}
