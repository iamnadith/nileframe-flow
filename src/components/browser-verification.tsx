'use client';
import {useEffect,useRef,useState} from 'react';
import {toast} from 'sonner';
import {api,useResource} from '@/lib/api';
import {verificationPoint,type VerificationFrame} from '@/lib/browser-verification-input';
import Link from 'next/link';
import {ArrowUpRight} from 'lucide-react';
import {Button} from './ui/button';

type Session={delivered_count:number;widget_error:string|null;id:string;provider:string;frame:string|null;width:number;height:number;frame_version:number;state:string};

export function ChromeLink({id,label}:{id:string;label:string}){
  return <Button asChild size="sm" variant="outline">
    <a href={'/verify/'+id} target="_blank" rel="noopener noreferrer">{label} in new tab<ArrowUpRight aria-hidden="true"/></a>
  </Button>;
}

export function BrowserVerification(){
  const sessions=useResource<{sessions:{id:string;provider:string}[]}>('/verification',true,3000);
  return <>{sessions.data?.sessions.map(item=><ChromeLink key={item.id} id={item.id} label={item.provider==='Runner'?'Open input test':'Verify '+item.provider}/>)}</>;
}

export function VerificationDesktop({selected}:{selected:string}){
  const [session,setSession]=useState<Session|null>(null);
  const [status,setStatus]=useState('Connecting to the worker browser...');
  const [ended,setEnded]=useState(false);
  const screen=useRef<HTMLDivElement>(null);
  const canvas=useRef<HTMLCanvasElement>(null);
  const current=useRef<VerificationFrame|null>(null),scope=useRef<{id:string;controller:AbortController}|null>(null),chain=useRef(Promise.resolve());
  useEffect(()=>{
    const source=new EventSource('/api/verification/'+selected+'/desktop');
    let stopped=false,sequence=0,consoleMode=false;
    function clear(){
      sequence++;
      current.current=null;
      const surface=canvas.current;
      if(surface)surface.getContext('2d')?.clearRect(0,0,surface.width,surface.height);
    }
    source.addEventListener('display',event=>{
      const row=JSON.parse(event.data) as Session;
      if(stopped||row.id!==selected)return;
      consoleMode=row.provider==='Runner';
      setSession({...row,frame:null});
      if(!row.frame)return;
      const order=++sequence;
      const image=new Image();
      image.onload=()=>{
        const surface=canvas.current;
        if(stopped||order!==sequence||!surface||image.naturalWidth!==row.width||image.naturalHeight!==row.height)return;
        surface.style.maxWidth='min(100%, '+(100*row.width/row.height)+'dvh)';
        if(surface.width!==row.width)surface.width=row.width;
        if(surface.height!==row.height)surface.height=row.height;
        surface.getContext('2d')?.drawImage(image,0,0);
        current.current={id:selected,width:row.width,height:row.height,frame_version:row.frame_version};
        setStatus('Connected');
      };
      image.onerror=()=>{if(order===sequence)setStatus('Waiting for the next browser update...');};
      image.src='data:image/jpeg;base64,'+row.frame;
    });
    source.addEventListener('ended',event=>{
      stopped=true;source.close();clear();setSession(null);setEnded(true);
      setStatus(consoleMode?'Runner console closed. Return to Flow to check the queue.':event.data==='completed'?'Verification completed. The worker is continuing.':event.data==='cancelled'?'Verification cancelled.':'This verification expired. Request a new check in Flow.');
    });
    source.onerror=()=>{
      if(stopped)return;
      clear();
      setStatus(source.readyState===EventSource.CLOSED?'Connection closed. Reload to sign in again.':'Reconnecting to the worker browser...');
    };
    return()=>{stopped=true;source.close();clear();};
  },[selected]);
  const move=useRef<{target:VerificationFrame;x:number;y:number}|null>(null),moveTimer=useRef<ReturnType<typeof setTimeout>|null>(null),moving=useRef(false);
  useEffect(()=>{
    const controller=new AbortController();scope.current={id:selected,controller};chain.current=Promise.resolve();
    return()=>{controller.abort();current.current=null;move.current=null;if(moveTimer.current)clearTimeout(moveTimer.current);moveTimer.current=null;};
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

  return <main className="mx-auto flex min-h-dvh w-full max-w-6xl flex-col gap-4 p-4 sm:p-6">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div><p className="text-xs text-muted-foreground">Nileframe Flow / Worker view</p>
      <h1 className="text-lg font-medium" >{ended?'Session ended':session?.provider==='Runner'?'Runner console':'Verify '+(session?.provider??'website')}</h1></div>
      <span role="status" className="text-sm">{status}</span>
    </header>
    {!ended&&<>
      <p className="text-sm text-muted-foreground">{session?.provider==='Runner'?'This private tab pauses the worker for up to two minutes. Select Return to queue to resume work.':"Use the worker's Chrome tab below. Leave this window open until the website finishes verification."}</p>
        {session?.widget_error?<p role="alert" className="text-sm text-destructive">The website reported verification error {session.widget_error}. If it repeats, stop this attempt and try another worker.</p>:session?.provider!=='Runner'&&session?.delivered_count?<p role="status" className="text-sm text-muted-foreground">Worker delivered your input. Waiting for the website to finish verification.</p>:null}
      <div ref={screen} className="grid place-items-center fullscreen:bg-black">
      <canvas ref={canvas} width={1280} height={720} tabIndex={0} role="application" aria-label="Remote Chrome verification. Click the website control or use the buttons below." className="block h-auto w-full rounded-lg bg-muted outline-offset-2"  onPointerMove={event=>{
          if(event.pointerType!=='mouse'&&event.pointerType!=='pen')return;
          const bounds=event.currentTarget.getBoundingClientRect();
          move.current=verificationPoint(current.current,selected,bounds,event.clientX,event.clientY);
          sendMove();
        }} onPointerLeave={()=>{move.current=null;}} onClick={event=>{
          move.current=null;
          const bounds=event.currentTarget.getBoundingClientRect();
          const point=verificationPoint(current.current,selected,bounds,event.clientX,event.clientY);
          if(point)void input({kind:'click',x:point.x,y:point.y},false,point.target);
        }} onKeyDown={event=>{if(!event.shiftKey&&['Tab','Enter',' ','Escape'].includes(event.key)){if(event.key!=='Escape')event.preventDefault();void input({kind:'key',key:event.key===' '?'Space':event.key});}}}/>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" disabled={!session} onClick={async()=>{
          try{
            if(!screen.current?.requestFullscreen)throw Error();
            await screen.current.requestFullscreen();
            canvas.current?.focus();
          }catch{toast.error('Full screen is unavailable in this browser.');}
        }}>Full screen</Button>
        <Button variant="outline" disabled={!session} onClick={()=>void input({kind:'key',key:'Tab'})}>Next control</Button>
        <Button variant="outline" disabled={!session} onClick={()=>void input({kind:'key',key:'Space'})}>Activate control</Button>
        <Button variant="ghost" onClick={()=>void api('/verification/'+selected+'/cancel',{}).catch(()=>toast.error('Could not cancel verification.'))}>{session?.provider==='Runner'?'Close console':'Cancel verification'}</Button>
      </div>
    </>}
    <Link className="text-sm underline" href="/">Return to Flow</Link>
  </main>;
}
