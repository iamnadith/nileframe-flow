'use client';

import {useEffect,useRef,useState} from 'react';
import {ExternalLink,RefreshCw,ShieldCheck} from 'lucide-react';
import {toast} from 'sonner';
import {api} from '@/lib/api';
import {Alert,AlertDescription,AlertTitle} from './ui/alert';
import {Button} from './ui/button';

type Access={authorized:boolean;approvalUrl?:string;recoveredJobs?:number};
type Challenge={panelId:string;approvalUrl:string};

export function usePanelAccess(){
  const [challenge,setChallenge]=useState<Challenge|null>(null);
  const [checking,setChecking]=useState(false);
  const pending=useRef<((value:boolean)=>void)|null>(null);
  const active=useRef<Challenge|null>(null);
  const mounted=useRef(true),generation=useRef(0),checkingNow=useRef(false);
  const initialRequest=useRef<AbortController|null>(null),verification=useRef<AbortController|null>(null);
  function finish(value:boolean){
    generation.current++;
    initialRequest.current?.abort();initialRequest.current=null;
    verification.current?.abort();verification.current=null;checkingNow.current=false;
    active.current=null;
    if(mounted.current){setChallenge(null);setChecking(false);}
    const resolve=pending.current;pending.current=null;resolve?.(value);
  }
  async function verify(manual=false){
    const current=active.current;if(!mounted.current||!current||checkingNow.current)return;
    const version=generation.current,controller=new AbortController();
    verification.current=controller;checkingNow.current=true;setChecking(true);
    try{
      const result=await api<Access>('/panels/'+encodeURIComponent(current.panelId)+'/authorize',{},'POST',controller.signal);
      if(!mounted.current||generation.current!==version||active.current!==current)return;
      if(result.authorized){finish(true);toast.success('Panel access confirmed. Transfers can continue.');}
      else{
        if(result.approvalUrl&&result.approvalUrl!==current.approvalUrl){
          const next={panelId:current.panelId,approvalUrl:result.approvalUrl};active.current=next;setChallenge(next);
        }
        if(manual)toast.info('Approval is still pending for this panel connection. Flow will check again automatically.');
      }
    }catch(error){if(mounted.current&&!controller.signal.aborted&&generation.current===version)toast.error(error instanceof Error?error.message:'Panel access could not be checked.');}
    finally{if(verification.current===controller){verification.current=null;checkingNow.current=false;if(mounted.current)setChecking(false);}}
  }
  useEffect(()=>{
    mounted.current=true;
    return()=>{mounted.current=false;finish(false);};
  },[]);
  useEffect(()=>{
    if(!challenge)return;
    // Returning from the panel approval tab continues the original operation.
    const focus=()=>{if(document.visibilityState==='visible')void verify();};
    window.addEventListener('focus',focus);
    document.addEventListener('visibilitychange',focus);
    const timer=window.setInterval(focus,3000);
    return()=>{window.removeEventListener('focus',focus);document.removeEventListener('visibilitychange',focus);window.clearInterval(timer);};
    // verify reads the current challenge through a ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[challenge]);
  async function ensure(panelId:string){
    if(!mounted.current)return false;
    if(pending.current||initialRequest.current)finish(false);
    const version=++generation.current,controller=new AbortController();
    initialRequest.current=controller;
    let result:Access;
    try{
      result=await api<Access>('/panels/'+encodeURIComponent(panelId)+'/authorize',{},'POST',controller.signal);
    }catch(error){
      if(!mounted.current||controller.signal.aborted||generation.current!==version)return false;
      throw error;
    }finally{if(initialRequest.current===controller)initialRequest.current=null;}
    if(!mounted.current||generation.current!==version)return false;
    if(result.authorized)return true;
    if(!result.approvalUrl)throw new Error('Media Panel did not return an approval link.');
    const next={panelId,approvalUrl:result.approvalUrl};
    active.current=next;setChallenge(next);
    return new Promise<boolean>(resolve=>{pending.current=resolve;});
  }
  const notice=challenge&&<Alert><ShieldCheck/><AlertTitle>Approve upload access</AlertTitle><AlertDescription>
    <p>Review all requested permissions in Media Panel, including deletion if you requested it.</p>
    <p>Waiting for approval from {new URL(challenge.approvalUrl).hostname}. Flow checks automatically when access is approved. Your selection and media identities are preserved.</p>
    <div className="flex flex-wrap gap-2">
      <Button variant="outline" size="sm" asChild><a href={challenge.approvalUrl} target="_blank" rel="noopener noreferrer">Open Media Panel<ExternalLink data-icon="inline-end"/></a></Button>
      <Button type="button" variant="outline" size="sm" disabled={checking} onClick={()=>void verify(true)}><RefreshCw data-icon="inline-start"/>Check access</Button>
      <Button type="button" variant="ghost" size="sm" onClick={()=>finish(false)}>Cancel</Button>
    </div>
  </AlertDescription></Alert>;
  return {ensure,notice};
}

export function PanelAccessButton({panelId,onAuthorized,label='Approve panel access'}:{panelId:string;onAuthorized:()=>void;label?:string}){
  const access=usePanelAccess();
  const [busy,setBusy]=useState(false);
  return <div className="flex flex-col gap-3"><Button type="button" size="sm" variant="outline" disabled={busy} onClick={async()=>{
    setBusy(true);
    try{if(await access.ensure(panelId)){toast.success('Panel access confirmed');onAuthorized();}}
    catch(error){toast.error(error instanceof Error?error.message:'Panel access could not be checked.');}
    finally{setBusy(false);}
  }}><ShieldCheck data-icon="inline-start"/>{label}</Button>{access.notice}</div>;
}
