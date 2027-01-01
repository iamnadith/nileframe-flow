'use client';
import { useCallback, useEffect, useState } from 'react';
export class ApiError extends Error { constructor(message:string,readonly status:number){super(message);} }
async function pageReadRecovery(path:string,request:RequestInit):Promise<Response>{
  const recover=request.method==='GET'&&/^\/browse\/(?:catalog|runner|pages\/[^/?]+)$/.test(path);
  if(!recover)return fetch('/api'+path,request);
  for(let attempt=0;;attempt++){
    try{
      const signal=AbortSignal.any([...(request.signal?[request.signal]:[]),AbortSignal.timeout(20000)]);
      const response=await fetch('/api'+path,{...request,signal});
      // Consume here so a dropped response body receives the same bounded
      // recovery as a connection interrupted before its headers arrived.
      const text=await response.text();
      if(![502,503,504].includes(response.status)||attempt===2)
        return new Response([204,205,304].includes(response.status)?null:text,{status:response.status,statusText:response.statusText,headers:response.headers});
    }catch(error){
      if(request.signal?.aborted)throw request.signal.reason;
      if(attempt===2)throw error;
    }
    await new Promise<void>((resolve,reject)=>{
      const aborted=()=>{clearTimeout(timer);reject(request.signal!.reason);};
      const timer=setTimeout(()=>{request.signal?.removeEventListener('abort',aborted);resolve();},attempt===0?250:750);
      request.signal?.addEventListener('abort',aborted,{once:true});
      if(request.signal?.aborted)aborted();
    });
  }
}
export async function api<T=Record<string,unknown>>(path:string,data?:unknown,method=data?'POST':'GET',signal?:AbortSignal):Promise<T> {
  let response:Response;
  try{
    response=await pageReadRecovery(path,{method,headers:data?{'Content-Type':'application/json'}:undefined,body:data?JSON.stringify(data):undefined,signal:signal?AbortSignal.any([signal,AbortSignal.timeout(25000)]):AbortSignal.timeout(120000),cache:'no-store'});
  }catch(error){
    if(signal?.aborted)throw error;
    throw new ApiError((error as Error).name==='TimeoutError'?'Flow timed out on '+path.split('?')[0]+'.':'Network connection interrupted while requesting '+path.split('?')[0]+'.',0);
  }
  if(response.status===401&&response.headers.get('X-Flow-Session')==='expired')window.dispatchEvent(new Event('flow-session-expired'));
  if(response.status===403&&path!=='/auth/status'&&path!=='/auth/options')window.dispatchEvent(new Event('flow-access-changed'));
  const output=await response.json().catch(()=>null);
  if(!output||!response.ok){
    const field=path.startsWith('/metadata-mappings')&&Array.isArray(output?.fields)?output.fields[0]:undefined;
    if(typeof field?.message==='string')throw new ApiError(field.message,response.status);
    throw new ApiError(typeof output?.error==='string'?output.error:'Unexpected response from '+path.split('?')[0]+' (HTTP '+response.status+').',response.status);
  }
  return output;
}
type PollSnapshot={revision?:string;unchanged?:boolean;jobs?:unknown[]|null};
async function readSnapshot<T>(path:string,signal:AbortSignal,previous?:T):Promise<T>{
  const prior=previous as PollSnapshot|undefined;
  const result=await api<T&PollSnapshot>(path+(path.includes('?')?'&':'?')+'revision='+(prior?.revision??''),undefined,'GET',signal);
  if(prior?.revision&&result.revision===prior.revision){
    if(result.unchanged)return previous!;
    if(result.jobs===null)return {...result,jobs:prior.jobs};
  }
  return result;
}
export function useResource<T>(path:string,enabled=true,interval=15000,reader?:(path:string,signal:AbortSignal,previous?:T)=>Promise<T>,listenGlobal=true) {
  const [snapshot,setSnapshot]=useState<{path:string;data?:T;error?:ApiError}>({path}),[revision,setRevision]=useState(0);
  const refresh=useCallback(()=>setRevision(value=>value+1),[]);
  useEffect(()=>{
    if(!listenGlobal)return;
    window.addEventListener('flow-refresh',refresh);
    return()=>window.removeEventListener('flow-refresh',refresh);
  },[listenGlobal,refresh]);
  useEffect(()=>{
    if(!enabled) return;
    const controller=new AbortController();let timer:ReturnType<typeof setTimeout>;
    const load=reader??(/^\/(?:jobs(?:\?|\/[^/?]+\/metadata$)|library\/videos\?)/.test(path)?readSnapshot<T>:undefined);
    let previous:T|undefined;
    async function read(){
      try { const next=load?await load(path,controller.signal,previous):await api<T>(path,undefined,'GET',controller.signal);if(controller.signal.aborted)return;previous=next;setSnapshot({path,data:next}); }
      catch(error){if(!controller.signal.aborted)setSnapshot(previous=>({path,data:previous.path===path?previous.data:undefined,error:error instanceof ApiError?error:new ApiError('Cannot reach the Flow API.',0)}));}
      if(!controller.signal.aborted&&Number.isFinite(interval)&&interval>0) timer=setTimeout(tick,interval);
    }
    function tick(){
      if(document.visibilityState==='visible')void read();else timer=setTimeout(tick,interval);
    }
    void read();return()=>{controller.abort();clearTimeout(timer);};
  },[path,enabled,revision,interval,reader]);
  // Identity changes hide the previous resource during render, before effects
  // run. Refreshes of the same identity retain their last successful data.
  return {data:snapshot.path===path?snapshot.data:undefined,error:snapshot.path===path?snapshot.error:undefined,refresh};
}
export type Panel={id:string;connection_id:string;name:string;origin:string;role:string;enabled:number};
export type Job={id:string;asset_id:string;upload_id:string;title:string;metadata_title?:string|null;reference_code:string;source_url:string;quality:string;panel_id:string;status:string;stage:string;bytes:number;uploaded_bytes:number;segments_done?:number|null;segments_total?:number|null;total_bytes:number|null;media_id:string|null;metadata_status?:string;lookup_status?:string|null;error:string|null;updated_at:number};
export type Watcher={metadata_mapping_id?:string|null;id:string;name:string;provider:string;category:string;enabled:number;baseline:number;last_scan:number|null;next_scan:number|null;panel_id:string;interval_minutes:number};
