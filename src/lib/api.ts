'use client';
import { useCallback, useEffect, useState } from 'react';
export class ApiError extends Error { constructor(message:string,readonly status:number){super(message);} }
export async function api<T=Record<string,unknown>>(path:string,data?:unknown,method=data?'POST':'GET',signal?:AbortSignal):Promise<T> {
  const response=await fetch('/api'+path,{method,headers:data?{'Content-Type':'application/json'}:undefined,body:data?JSON.stringify(data):undefined,signal,cache:'no-store'});
  const output=await response.json();if(!response.ok) throw new ApiError(output.error||'The request failed.',response.status);return output;
}
export function useResource<T>(path:string,enabled=true) {
  const [data,setData]=useState<T>(),[error,setError]=useState<ApiError>(),[revision,setRevision]=useState(0);
  const refresh=useCallback(()=>setRevision(value=>value+1),[]);
  useEffect(()=>{
    if(!enabled) return;
    const controller=new AbortController();let timer:ReturnType<typeof setTimeout>;
    async function read(){
      try { const next=await api<T>(path,undefined,'GET',controller.signal);setData(next);setError(undefined); }
      catch(error){if(!controller.signal.aborted)setError(error instanceof ApiError?error:new ApiError('Cannot reach the Flow API.',0));}
      if(!controller.signal.aborted) timer=setTimeout(()=>{if(document.visibilityState==='visible')void read();else timer=setTimeout(read,5000);},4000);
    }
    void read();return()=>{controller.abort();clearTimeout(timer);};
  },[path,enabled,revision]);
  return {data,error,refresh};
}
export type Panel={id:string;connection_id:string;name:string;origin:string;role:string;enabled:number};
export type Job={id:string;asset_id:string;upload_id:string;title:string;reference_code:string;source_url:string;quality:string;panel_id:string;status:string;stage:string;bytes:number;total_bytes:number|null;media_id:string|null;error:string|null;updated_at:number};
export type Watcher={id:string;name:string;provider:string;category:string;enabled:number;baseline:number;last_scan:number|null;next_scan:number|null;panel_id:string;interval_minutes:number};
