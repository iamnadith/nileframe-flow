'use client';
import {useEffect,useState} from 'react';
import {api,useResource} from '@/lib/api';
import {Button} from './ui/button';

type Desktop={id:string;slot:number;linked:boolean};
export function ChromeDesktops(){
  const list=useResource<{configured:boolean;desktops:Desktop[]}>('/desktops',true,0);
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const rows=list.data?.desktops??[];
  const slot=[1,2,3].find(n=>!rows.some(row=>row.slot===n));
  async function change(path:string){
    setBusy(true);setError('');
    try{await api('/desktops/'+path,{});}
    catch(e){setError(e instanceof Error?e.message:'Desktop operation failed.');}
    finally{list.refresh();setBusy(false);}
  }
  return <section aria-label="Chrome desktops" className="flex flex-col gap-3 rounded-lg border p-4 text-sm">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="font-medium">Full Chrome desktops</h2>
      {list.data?.configured&&<Button size="sm" disabled={busy||!slot} onClick={()=>void change('start/'+slot)}>Start new desktop</Button>}
    </div>
    {list.data?.configured?<p className="text-xs text-muted-foreground">Independent Chrome sessions with tabs and an address bar. Reopen a desktop from this sign-in. Stop it before signing out. Worker verification stays on its original runner.</p>:
      list.data&&<p className="text-xs text-muted-foreground">Configure Kasm Workspaces on the Flow server to enable isolated Chrome desktops. See docs/chrome-desktops.md.</p>}
    {rows.map(row=><div key={row.id} className="flex flex-wrap items-center gap-2 border-t pt-3">
      <span className="mr-auto">Desktop {row.slot}{row.linked?'':' (unconfirmed)'}</span>
      {row.linked&&<>
        <Button asChild size="sm"><a href={'/desktop/'+row.id} target="_blank" rel="noopener noreferrer">Open or resume in new tab</a></Button>
        <Button disabled={busy} variant="outline" size="sm" onClick={()=>{if(confirm('Stop this Chrome desktop and discard its tabs and temporary files?'))void change(row.id+'/stop');}}>Stop</Button>
      </>}
      <Button disabled={busy} variant="ghost" size="sm" onClick={()=>{if(confirm('Only remove this record if the desktop has already ended in Kasm. This does not stop a running desktop.'))void change(row.id+'/forget');}}>Forget</Button>
    </div>)}
    {(error||list.error)&&<p role="alert" className="text-destructive">{error||list.error?.message}</p>}
  </section>;
}

export function ConnectDesktop({id}:{id:string}){
  const [error,setError]=useState('');
  useEffect(()=>{
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    const deadline=Date.now()+90000;
    async function connect(){
      try{
        const result=await api<{starting?:boolean;url?:string}>('/desktops/'+id+'/connect',{},'POST',controller.signal);
        if(controller.signal.aborted)return;
        if(result.url){window.location.replace(result.url);return;}
        if(!result.starting||Date.now()>deadline)throw Error('Chrome is still starting. Reopen this desktop from Workers in a moment.');
        timer=setTimeout(connect,2500);
      }catch(e){if(!controller.signal.aborted)setError(e instanceof Error?e.message:'Connection failed.');}
    }
    timer=setTimeout(connect,0);
    return()=>{clearTimeout(timer);controller.abort();};
  },[id]);
  return <main className="mx-auto max-w-lg p-8"><h1 className="font-medium">Chrome desktop</h1><p role="status">{error||'Connecting to your isolated desktop...'}</p></main>;
}
