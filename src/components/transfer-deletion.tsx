'use client';
import {useEffect,useState} from 'react';
import {Trash2} from 'lucide-react';
import {toast} from 'sonner';
import {api,type Job} from '@/lib/api';
import type {TransferConfiguration} from '@/lib/transfer-configuration';
import {Button} from './ui/button';
import {Dialog,DialogContent,DialogHeader,DialogTitle,DialogDescription,DialogFooter} from './ui/dialog';
import {Alert,AlertDescription} from './ui/alert';
type Result={request_id:string;state:string;error:string|null;mode:'recordsOnly'|'panelAndRecords'};
type Plan={title:string;panelId:string;mediaId:string|null;memberships:{id:string;name:string}[];remoteAllowed:boolean;remoteReason:string;existing:Result|null};
export function TransferDeletionButton({job,onChange}:{job:Job;onChange:()=>void}){
  const [open,setOpen]=useState(false),[plan,setPlan]=useState<Plan|null>(null),[mode,setMode]=useState<'recordsOnly'|'panelAndRecords'>('recordsOnly'),[busy,setBusy]=useState(false),[error,setError]=useState(''),[result,setResult]=useState<Result|null>(null),[requestId,setRequestId]=useState('');
  useEffect(()=>{
    if(!open)return;
    const controller=new AbortController();
    void api<Plan>('/jobs/'+encodeURIComponent(job.id)+'/deletion-plan',undefined,'GET',controller.signal).then(value=>{setPlan(value);setResult(value.existing);if(value.existing){setRequestId(value.existing.request_id);setMode(value.existing.mode);}}).catch(error=>{if(!controller.signal.aborted)setError((error as Error).message);});
    return()=>controller.abort();
  },[open,job.id]);
  useEffect(()=>{
    if(!open||result?.state!=='pending')return;
    let cancelled=false;const controller=new AbortController();
    const timer=setTimeout(()=>{void api<Result>('/jobs/'+encodeURIComponent(job.id)+'/deletion/'+encodeURIComponent(result.request_id),undefined,'GET',controller.signal).then(value=>{if(cancelled)return;setResult(value);if(value.state==='completed'){toast.success('File records deleted');setOpen(false);onChange();}}).catch(error=>{if(!cancelled)setError((error as Error).message);});},3000);
    return()=>{cancelled=true;clearTimeout(timer);controller.abort();};
  },[open,result,job.id,onChange]);
  function show(){setPlan(null);setResult(null);setError('');setMode('recordsOnly');setRequestId(crypto.randomUUID());setOpen(true);}
  async function remove(){
    setBusy(true);setError('');
    try{const value=await api<Result>('/jobs/'+encodeURIComponent(job.id)+'/deletion',{requestId,mode});setResult(value);if(value.state==='completed'){toast.success('File records deleted');setOpen(false);onChange();}}
    catch(error){setError((error as Error).message);}finally{setBusy(false);}
  }
  return <><Button variant="ghost" size="icon-sm" aria-label={'Delete '+job.title} onClick={show}><Trash2/></Button><Dialog open={open} onOpenChange={setOpen}><DialogContent><DialogHeader><DialogTitle>Delete file</DialogTitle><DialogDescription>1 file: {job.title}. Destination: {plan?.panelId??job.panel_id}{plan?.mediaId?' · Media '+plan.mediaId:''}.</DialogDescription></DialogHeader>
    {!plan&&!error&&<p role="status" className="text-sm">Checking the exact file and deletion permissions…</p>}
    {plan&&<div className="flex flex-col gap-3 text-sm"><p>This removes this file from every Flow list, its Library entry and {plan.memberships.length} linked configuration{plan.memberships.length===1?'':'s'}{plan.memberships.length?': '+plan.memberships.map(item=>item.name).join(', '):'.'}. Identity and trace history remain archived.</p>
      <label className="flex items-start gap-2"><input type="radio" name={'deletion-'+job.id} checked={mode==='recordsOnly'} disabled={busy||!!result} onChange={()=>setMode('recordsOnly')}/><span>Flow records only<span className="block text-xs text-muted-foreground">Keep the media and stored file in Media Panel.</span></span></label>
      <label className="flex items-start gap-2"><input type="radio" name={'deletion-'+job.id} checked={mode==='panelAndRecords'} disabled={!plan.remoteAllowed||busy||!!result} onChange={()=>setMode('panelAndRecords')}/><span>Media Panel media and Flow records<span className="block text-xs text-muted-foreground">Permanently delete the exact registered media and stored file. Flow keeps its records until Panel confirms completed cleanup.</span></span></label>
      {!plan.remoteAllowed&&<p className="text-xs text-muted-foreground">{plan.remoteReason}</p>}
      {['running','pause_requested','cancel_requested','manual_upload'].includes(job.status)&&<p className="text-destructive">Stop this transfer and wait for its workers to finish before deleting.</p>}
    </div>}
    {error&&<Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
    {result&&result.state!=='completed'&&<Alert><AlertDescription>{result.state==='pending'?'Deletion is pending. Flow records remain until exact Panel completion.':'Panel deletion failed. Flow records are preserved.'}{result.error?' '+result.error:''}</AlertDescription></Alert>}
    <DialogFooter><Button variant="outline" onClick={()=>setOpen(false)}>Close</Button><Button variant="destructive" disabled={!plan||busy||!!result&&result.state!=='pending'||['running','pause_requested','cancel_requested','manual_upload'].includes(job.status)||mode==='panelAndRecords'&&!plan.remoteAllowed} onClick={()=>void remove()}>{busy?'Deleting…':result?.state==='pending'?'Check deletion':'Delete 1 file'}</Button></DialogFooter>
  </DialogContent></Dialog></>;
}
export function TransferConfigurationDeletion({configuration,onDeleted}:{configuration:TransferConfiguration;onDeleted:()=>void}){
  const [open,setOpen]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
  async function remove(){setBusy(true);setError('');try{await api('/transfer-configurations/'+encodeURIComponent(configuration.id),{revision:configuration.revision},'DELETE');setOpen(false);onDeleted();toast.success('Configuration deleted. All file records preserved.');}catch(error){setError((error as Error).message);}finally{setBusy(false);}}
  return <><Button variant="outline" onClick={()=>setOpen(true)}><Trash2/>Delete configuration</Button><Dialog open={open} onOpenChange={setOpen}><DialogContent><DialogHeader><DialogTitle>Delete configuration</DialogTitle><DialogDescription>Delete “{configuration.name}”? Its {configuration.jobIds.length} file records remain in the global transfer queue and in any other linked configurations. No Panel media or stored files will be deleted.</DialogDescription></DialogHeader>{error&&<Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}<DialogFooter><Button variant="outline" onClick={()=>setOpen(false)}>Cancel</Button><Button variant="destructive" disabled={busy} onClick={()=>void remove()}>{busy?'Deleting…':'Delete configuration'}</Button></DialogFooter></DialogContent></Dialog></>;
}
