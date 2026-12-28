'use client';
import {useEffect,useState} from 'react';
import {toast} from 'sonner';
import {api,useResource} from '@/lib/api';
import {Button} from './ui/button';
import {Dialog,DialogContent,DialogDescription,DialogHeader,DialogTitle} from './ui/dialog';

type Session={id:string;provider:string;frame:string|null;width:number;height:number;frame_version:number;state:string};
export function openBrowserVerification(id:string){
  window.dispatchEvent(new CustomEvent('flow-verify-website',{detail:id}));
}
export function BrowserVerification(){
  const sessions=useResource<{sessions:{id:string;provider:string}[]}>('/verification',true,3000);
  const [selected,setSelected]=useState<string|null>(null);
  useEffect(()=>{
    const open=(event:Event)=>{const id=(event as CustomEvent<unknown>).detail;if(typeof id==='string')setSelected(id);};
    window.addEventListener('flow-verify-website',open);
    return()=>window.removeEventListener('flow-verify-website',open);
  },[]);
  const view=useResource<{session:Session|null;state?:string}>('/verification/'+(selected??'none'),!!selected,1500);
  const session=view.data?.session;
  async function input(value:Record<string,unknown>){
    if(!session)return;
    try{await api('/verification/'+session.id+'/input',{...value,frameVersion:session.frame_version});}
    catch(error){toast.error(error instanceof Error?error.message:'Could not send verification input.');}
  }
  return <>
    {!!sessions.data?.sessions.length&&<Button size="sm" variant="outline" onClick={()=>setSelected(sessions.data!.sessions[0].id)}>Verify website ({sessions.data.sessions.length})</Button>}
    <Dialog open={!!selected} onOpenChange={open=>{if(!open)setSelected(null);}}>
      <DialogContent className="max-h-[95dvh] overflow-y-auto sm:max-w-5xl">
        <DialogHeader><DialogTitle>Verify {session?.provider??'website'}</DialogTitle><DialogDescription>This is the worker’s live browser. Complete the website’s verification here; the waiting task will resume automatically.</DialogDescription></DialogHeader>
        {(sessions.data?.sessions.length??0)>1&&<div className="flex flex-wrap gap-2">{sessions.data!.sessions.map(item=><Button key={item.id} size="sm" variant={item.id===selected?'default':'outline'} onClick={()=>setSelected(item.id)}>{item.provider}</Button>)}</div>}
        {view.error&&<p role="alert" className="text-sm text-destructive">{view.error.message}</p>}
        {session?.frame?<button type="button" aria-label="Live worker browser. Click the website verification control." className="block w-full overflow-hidden rounded border bg-white text-left focus-visible:outline focus-visible:outline-ring" onClick={event=>{
          const bounds=event.currentTarget.querySelector('img')!.getBoundingClientRect();
          void input({kind:'click',x:Math.min(session.width-1,Math.max(0,Math.floor((event.clientX-bounds.left)*session.width/bounds.width))),y:Math.min(session.height-1,Math.max(0,Math.floor((event.clientY-bounds.top)*session.height/bounds.height)))});
        }} onKeyDown={event=>{if(['Tab','Enter',' ','Escape'].includes(event.key)){if(event.key!=='Escape')event.preventDefault();void input({kind:'key',key:event.key===' '?'Space':event.key});}}}>
          {/* A raw image preserves the exact remote viewport and needs no image proxy. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={'data:image/jpeg;base64,'+session.frame} width={session.width} height={session.height} alt="Live website verification on the worker" className="block h-auto w-full" draggable={false}/>
        </button>:<p role="status" className="text-sm text-muted-foreground">{view.data&&!session?(view.data.state==='completed'?'Verification completed. The worker is continuing the task.':view.data.state==='cancelled'?'Verification ended without confirmation. Check the task for its result.':'This verification request expired. Retry the task to request a fresh check.'):'Waiting for the worker’s browser image…'}</p>}
        <div className="flex flex-wrap items-center gap-2"><Button size="sm" variant="outline" disabled={!session} onClick={()=>void input({kind:'key',key:'Tab'})}>Next control</Button><Button size="sm" variant="outline" disabled={!session} onClick={()=>void input({kind:'key',key:'Space'})}>Activate control</Button><Button size="sm" variant="ghost" onClick={async()=>{if(selected)await api('/verification/'+selected+'/cancel',{}).catch(()=>toast.error('Could not cancel verification.'));setSelected(null);sessions.refresh();}}>Cancel verification</Button></div>
      </DialogContent>
    </Dialog>
  </>;
}
