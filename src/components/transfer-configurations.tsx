'use client';
import {useState,type FormEvent} from 'react';
import {ArrowLeft,ArrowRight,Plus,Settings2} from 'lucide-react';
import {toast} from 'sonner';
import {api,useResource,type Job,type Panel} from '@/lib/api';
import type {TransferConfiguration} from '@/lib/transfer-configuration';
import {sourceCatalog} from '@/lib/source-catalog';
import {TransferWorkspace} from './site-browser';
import {NewTransfer} from './flow-views';
import {Button} from './ui/button';
import {Input} from './ui/input';
import {Checkbox} from './ui/checkbox';
import {Badge} from './ui/badge';
import {Alert,AlertTitle,AlertDescription} from './ui/alert';
import {Field,FieldLabel,FieldGroup,FieldDescription} from './ui/field';
import {Dialog,DialogContent,DialogHeader,DialogTitle,DialogDescription,DialogFooter} from './ui/dialog';
import {Select,SelectContent,SelectGroup,SelectItem,SelectTrigger,SelectValue} from './ui/select';
import {Empty,EmptyHeader,EmptyTitle,EmptyDescription} from './ui/empty';

type Props={panels:Panel[];jobs:Job[];onWorkers:()=>void;onTrace:(id:string)=>void;onChange:()=>void;initialTab?:'browse'|'queue'};
export function TransfersView(props:Props){
  const resource=useResource<{configurations:TransferConfiguration[]}>('/transfer-configurations',true,15000);
  const [unassignedOpen,setUnassignedOpen]=useState(false);
  const [selected,setSelected]=useState<string|null>(null),[editing,setEditing]=useState<TransferConfiguration|null|undefined>(undefined);
  const all=resource.data?.configurations??[],current=all.find(item=>item.id===selected);
  function saved(id:string){setEditing(undefined);setSelected(id);resource.refresh();props.onChange();}
  return <div className="flex min-w-0 flex-col gap-4">
    {resource.error&&<Alert variant="destructive"><AlertTitle>Configurations unavailable</AlertTitle><AlertDescription>{resource.error.message}<Button variant="outline" onClick={resource.refresh}>Retry</Button></AlertDescription></Alert>}
    {current?<>
      <div className="flex flex-wrap items-center justify-between gap-3"><div className="flex min-w-0 items-center gap-2"><Button variant="ghost" size="icon-sm" aria-label="Back to configurations" onClick={()=>setSelected(null)}><ArrowLeft/></Button><h2 className="truncate font-medium">{current.name}</h2><Badge variant="outline">{current.settings.quality==='ask'?'Ask for quality':current.settings.quality}</Badge></div><div className="flex gap-2"><Button variant="outline" onClick={()=>setEditing(current)}><Settings2 data-icon="inline-start"/>Configure</Button><NewTransfer configuration={current} panels={props.panels.filter(panel=>current.settings.panelIds.includes(panel.id))} onCreated={()=>{resource.refresh();props.onChange();}}/></div></div>
      <p className="text-xs text-muted-foreground">{current.settings.siteMode==='ask'?'Choose a site for this session':current.settings.sites.join(', ')} · {current.settings.panelIds.map(id=>props.panels.find(panel=>panel.id===id)?.name??'Unavailable panel').join(', ')}</p>
      <ConfigurationWorkspace key={current.id+':'+current.revision} {...props} configuration={current} onChange={()=>{props.onChange();resource.refresh();}}/>
    </>:<>
      <div className="flex flex-wrap items-center justify-between gap-3"><p className="text-sm text-muted-foreground">Save your sources and destinations, then open a configuration to transfer.</p><Button onClick={()=>setEditing(null)}><Plus data-icon="inline-start"/>New transfer</Button></div>
      {!resource.data&&!resource.error&&<p role="status">Loading configurations…</p>}
      {resource.data&&!all.length&&<Empty><EmptyHeader><EmptyTitle>No transfer configurations</EmptyTitle><EmptyDescription>Create one to save sites, quality and destination panels.</EmptyDescription></EmptyHeader></Empty>}
      <div className="flex flex-col divide-y rounded-md border">{all.map(item=><button type="button" key={item.id} className="flex min-w-0 items-center justify-between gap-3 p-4 text-left hover:bg-muted focus-visible:outline focus-visible:outline-ring" onClick={()=>setSelected(item.id)}><div className="flex min-w-0 flex-col gap-1"><span className="truncate text-sm font-medium">{item.name}</span><span className="text-xs text-muted-foreground">{item.settings.siteMode==='ask'?'Always ask for sites':item.settings.sites.join(', ')} · {item.settings.quality==='ask'?'Always ask for quality':item.settings.quality} · {item.settings.panelIds.length} destinations · {item.jobIds.length} files</span></div><ArrowRight className="size-4 shrink-0"/></button>)}</div>
      <details className="rounded-md border p-3" onToggle={event=>setUnassignedOpen(event.currentTarget.open)}><summary className="cursor-pointer text-sm">Earlier and unassigned transfers</summary><div className="pt-4">{unassignedOpen&&<TransferWorkspace {...props} initialTab="queue" jobs={props.jobs.filter(job=>!all.some(item=>item.jobIds.includes(job.id)))}/>}</div></details>
    </>}
    {editing!==undefined&&<ConfigurationEditor key={editing?.id??'new'} value={editing} panels={props.panels} onClose={()=>setEditing(undefined)} onSaved={saved}/>}
  </div>;
}
function ConfigurationWorkspace({configuration,...props}:Props&{configuration:TransferConfiguration}){
  const [page,setPage]=useState(1);
  const files=useResource<{jobs:Job[];total:number;pageSize:number}>('/jobs?configurationId='+encodeURIComponent(configuration.id)+'&page='+page);
  return <>{files.error&&<Alert variant="destructive"><AlertTitle>File list interrupted</AlertTitle><AlertDescription>{files.error.message}<Button onClick={files.refresh} variant="outline">Retry</Button></AlertDescription></Alert>}
    <TransferWorkspace {...props} configuration={configuration} panels={props.panels.filter(panel=>configuration.settings.panelIds.includes(panel.id))} jobs={files.data?.jobs??[]} onChange={()=>{files.refresh();props.onChange();}}/>
    <div className="flex flex-wrap items-center justify-between gap-3"><p className="text-xs text-muted-foreground">Page {page} ? {files.data?.total??0} files in this configuration</p><div className="flex gap-2"><Button variant="outline" disabled={page<=1} onClick={()=>setPage(page-1)}>Previous page</Button><Button variant="outline" disabled={!files.data||page*files.data.pageSize>=files.data.total} onClick={()=>setPage(page+1)}>Next page</Button></div></div>
  </>;
}
function ConfigurationEditor({value,panels,onClose,onSaved}:{value:TransferConfiguration|null;panels:Panel[];onClose:()=>void;onSaved:(id:string)=>void}){
  const [name,setName]=useState(value?.name??''),[mode,setMode]=useState<'ask'|'selected'>(value?.settings.siteMode??'selected');
  const [sites,setSites]=useState(value?.settings.sites??[]),[panelIds,setPanelIds]=useState(value?.settings.panelIds??[]);
  const [quality,setQuality]=useState(value?.settings.quality??'highest'),[busy,setBusy]=useState(false);
  function toggle(list:string[],id:string,checked:boolean){return checked?[...new Set([...list,id])]:list.filter(value=>value!==id);}
  async function submit(event:FormEvent){event.preventDefault();if(busy)return;setBusy(true);
    try{const result=await api<{id?:string}>('/transfer-configurations'+(value?'/'+value.id:''),{name,settings:{siteMode:mode,sites,quality,panelIds},...(value?{revision:value.revision}:{})},value?'PUT':'POST');onSaved(value?.id??result.id!);}
    catch(error){toast.error(error instanceof Error?error.message:'Could not save configuration.');}finally{setBusy(false);}
  }
  return <Dialog open onOpenChange={open=>{if(!open&&!busy)onClose();}}><DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl"><DialogHeader><DialogTitle>{value?'Configure transfer':'New transfer configuration'}</DialogTitle><DialogDescription>Save the choices used each time you browse and transfer.</DialogDescription></DialogHeader><form id="transfer-config" onSubmit={submit}><fieldset disabled={busy}><FieldGroup>
    <Field><FieldLabel htmlFor="configuration-name">Name</FieldLabel><Input id="configuration-name" required maxLength={120} value={name} onChange={event=>setName(event.target.value)}/></Field>
    <Field><FieldLabel>Sites</FieldLabel><Select value={mode} onValueChange={next=>setMode(next as 'ask'|'selected')}><SelectTrigger><SelectValue/></SelectTrigger><SelectContent><SelectGroup><SelectItem value="selected">Use selected sites</SelectItem><SelectItem value="ask">Always ask</SelectItem></SelectGroup></SelectContent></Select><FieldDescription>Always ask lets you choose any enabled site when opening this configuration.</FieldDescription></Field>
    {mode==='selected'&&<fieldset className="flex flex-col gap-3"><legend className="mb-2 text-sm font-medium">Select sites</legend>{(['jav','other'] as const).map(type=><div key={type} className="flex flex-col gap-2"><p className="text-xs text-muted-foreground">{type==='jav'?'JAV / distributors':'Other sites'}</p>{sourceCatalog.filter(site=>site.type===type).map(site=><label key={site.id} className="flex items-center gap-2 text-sm"><Checkbox disabled={!site.available} checked={sites.includes(site.id)} onCheckedChange={checked=>setSites(toggle(sites,site.id,checked===true))}/>{site.name}{!site.available&&<span className="text-xs text-muted-foreground">Integration unavailable</span>}</label>)}</div>)}</fieldset>}
    <Field><FieldLabel>Quality</FieldLabel><Select value={quality} onValueChange={setQuality}><SelectTrigger><SelectValue/></SelectTrigger><SelectContent><SelectGroup>{[['ask','Always ask'],['highest','Best available'],['2160','2160p'],['1080','1080p'],['720','720p'],['480','480p'],['360','360p'],['lowest','Smallest available'],['provider-default','Site default']].map(([id,label])=><SelectItem key={id} value={id}>{label}</SelectItem>)}</SelectGroup></SelectContent></Select></Field>
    <fieldset className="flex flex-col gap-2"><legend className="mb-2 text-sm font-medium">Destination panels</legend>{panels.map(panel=><label key={panel.id} className="flex items-center gap-2 text-sm"><Checkbox checked={panelIds.includes(panel.id)} onCheckedChange={checked=>setPanelIds(toggle(panelIds,panel.id,checked===true))}/>{panel.name}</label>)}{!panels.length&&<p className="text-sm text-muted-foreground">Connect a Media Panel in Connections first.</p>}</fieldset>
  </FieldGroup></fieldset></form><DialogFooter><Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button><Button form="transfer-config" disabled={busy||!panelIds.length||mode==='selected'&&!sites.length}>{busy?'Saving…':'Save configuration'}</Button></DialogFooter></DialogContent></Dialog>;
}
