'use client';
import {useEffect,useRef,useState} from 'react';
import {toast} from 'sonner';
import {api,useResource} from '@/lib/api';
import {verificationPoint,type VerificationFrame} from '@/lib/browser-verification-input';
import {Button} from './ui/button';
import {Dialog,DialogContent,DialogDescription,DialogHeader,DialogTitle} from './ui/dialog';

type Session={delivered_count:number;widget_error:string|null;id:string;provider:string;frame:string|null;width:number;height:number;frame_version:number;state:string};
type View={session:Session|null;state?:string};
async function readView(path:string,signal:AbortSignal,previous?:View):Promise<View>{
  const prior=previous?.session;
  const next=await api<View>(prior?.frame?path+'?since='+prior.frame_version:path,undefined,'GET',signal);
  const row=next.session;
  if(row&&prior?.frame&&row.id===prior.id&&row.frame_version===prior.frame_version&&!row.frame)
    return {...next,session:{...row,frame:prior.frame}};
  return next;
}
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
  const view=useResource<View>('/verification/'+(selected??'none'),!!selected,1500,readView);
  const session=view.data?.session?.id===selected?view.data.session:null;
  const current=useRef<VerificationFrame|null>(null),pixels=useRef<string|null>(null),scope=useRef<{id:string|null;controller:AbortController}|null>(null),chain=useRef(Promise.resolve());
  const move=useRef<{target:VerificationFrame;x:number;y:number}|null>(null),moveTimer=useRef<ReturnType<typeof setTimeout>|null>(null),moving=useRef(false);
  useEffect(()=>{
    if(!session){current.current=null;pixels.current=null;}
    else if(current.current?.id===session.id&&pixels.current===session.frame&&current.current.width===session.width&&current.current.height===session.height)
      current.current={id:session.id,width:session.width,height:session.height,frame_version:session.frame_version};
  },[session]);
  useEffect(()=>{
    const controller=new AbortController();scope.current={id:selected,controller};chain.current=Promise.resolve();
    return()=>{controller.abort();current.current=null;pixels.current=null;move.current=null;if(moveTimer.current)clearTimeout(moveTimer.current);moveTimer.current=null;};
  },[selected]);
  function input(value:Record<string,unknown>,quiet=false,target=current.current){
    const active=scope.current,controller=active?.controller;
    if(!target||!controller||active?.id!==target.id||controller.signal.aborted)return Promise.resolve();
    const send=async()=>{
      if(controller.signal.aborted)return;
      try{await api('/verification/'+target.id+'/input',{...value,frameVersion:target.frame_version},'POST',AbortSignal.any([controller.signal,AbortSignal.timeout(10000)]));}
      catch(error){if(!quiet&&!controller.signal.aborted)toast.error(error instanceof Error?error.message:'Could not send verification input.');}
    };
    chain.current=chain.current.then(send);return chain.current;
  }
  function sendMove(){
    if(moveTimer.current)return;
    moveTimer.current=setTimeout(()=>{
      moveTimer.current=null;
      if(moving.current){if(move.current)sendMove();return;}
      const point=move.current;move.current=null;
      if(!point)return;
      moving.current=true;
      void input({kind:'move',x:point.x,y:point.y},true,point.target).finally(()=>{moving.current=false;if(move.current)sendMove();});
    },250);
  }
  return <>
    {!!sessions.data?.sessions.length&&<Button size="sm" variant="outline" onClick={()=>setSelected(sessions.data!.sessions[0].id)}>Verify website ({sessions.data.sessions.length})</Button>}
    <Dialog open={!!selected} onOpenChange={open=>{if(!open)setSelected(null);}}>
      <DialogContent className="max-h-[95dvh] overflow-y-auto sm:max-w-5xl">
        <DialogHeader><DialogTitle>Verify {session?.provider??'website'}</DialogTitle><DialogDescription>This is the worker’s live browser. Complete the website’s verification here; the waiting task will resume automatically.</DialogDescription></DialogHeader>
        {(sessions.data?.sessions.length??0)>1&&<div className="flex flex-wrap gap-2">{sessions.data!.sessions.map(item=><Button key={item.id} size="sm" variant={item.id===selected?'default':'outline'} onClick={()=>setSelected(item.id)}>{item.provider}</Button>)}</div>}
        {view.error&&<p role="alert" className="text-sm text-destructive">{view.error.message}</p>}
        {session?.widget_error?<p role="alert" className="text-sm text-destructive">The website reported verification error {session.widget_error}. If it repeats, stop this attempt and try another worker.</p>:session?.delivered_count?<p role="status" className="text-sm text-muted-foreground">Worker delivered your input. Waiting for the website to finish verification.</p>:null}
        {session?.frame?<button type="button" aria-label="Live worker browser. Move your mouse and click the website verification control." className="block w-full overflow-hidden rounded border bg-white text-left focus-visible:outline focus-visible:outline-ring" onPointerMove={event=>{
          if(event.pointerType!=='mouse'&&event.pointerType!=='pen')return;
          const bounds=event.currentTarget.querySelector('img')!.getBoundingClientRect();
          move.current=verificationPoint(current.current,selected,bounds,event.clientX,event.clientY);
          sendMove();
        }} onPointerLeave={()=>{move.current=null;}} onClick={event=>{
          move.current=null;
          const bounds=event.currentTarget.querySelector('img')!.getBoundingClientRect();
          const point=verificationPoint(current.current,selected,bounds,event.clientX,event.clientY);
          if(point)void input({kind:'click',x:point.x,y:point.y},false,point.target);
        }} onKeyDown={event=>{if(['Tab','Enter',' ','Escape'].includes(event.key)){if(event.key!=='Escape')event.preventDefault();void input({kind:'key',key:event.key===' '?'Space':event.key});}}}>
          {/* A raw image preserves the exact remote viewport and needs no image proxy. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img key={session.id} src={'data:image/jpeg;base64,'+session.frame} width={session.width} height={session.height} alt="Live website verification on the worker" className="block h-auto w-full" draggable={false} onLoad={event=>{
            if(scope.current?.id!==session.id||event.currentTarget.naturalWidth!==session.width||event.currentTarget.naturalHeight!==session.height)return;
            pixels.current=session.frame;current.current={id:session.id,width:session.width,height:session.height,frame_version:session.frame_version};
          }}/>
        </button>:<p role="status" className="text-sm text-muted-foreground">{view.data&&!session?(view.data.state==='completed'?'Verification completed. The worker is continuing the task.':view.data.state==='cancelled'?'Verification ended without confirmation. Check the task for its result.':'This verification request expired. Retry the task to request a fresh check.'):'Waiting for the worker’s browser image…'}</p>}
        <div className="flex flex-wrap items-center gap-2"><Button size="sm" variant="outline" disabled={!session} onClick={()=>void input({kind:'key',key:'Tab'})}>Next control</Button><Button size="sm" variant="outline" disabled={!session} onClick={()=>void input({kind:'key',key:'Space'})}>Activate control</Button><Button size="sm" variant="ghost" onClick={async()=>{if(selected)await api('/verification/'+selected+'/cancel',{}).catch(()=>toast.error('Could not cancel verification.'));setSelected(null);sessions.refresh();}}>Cancel verification</Button></div>
      </DialogContent>
    </Dialog>
  </>;
}
