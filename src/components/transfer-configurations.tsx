'use client';
import {useCallback,useEffect,useState,type FormEvent} from 'react';
import {ArrowLeft,ArrowRight,Plus,Settings2} from 'lucide-react';
import {toast} from 'sonner';
import {api,useResource,type Job,type Panel} from '@/lib/api';
import type {TransferConfiguration} from '@/lib/transfer-configuration';
import {sourceCatalog} from '@/lib/source-catalog';
import {SiteBrowser} from './site-browser';
import {TransferTable} from './transfer-table';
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
import {Tabs,TabsList,TabsTrigger,TabsContent} from './ui/tabs';

type Props={panels:Panel[];onWorkers:()=>void;onTrace:(id:string)=>void;onChange:()=>void;initialTab?:'browse'|'queue'};
export function TransfersView(props:Props){
  const resource=useResource<{configurations:TransferConfiguration[]}>('/transfer-configurations',true,15000);
  const [selected,setSelected]=useState<string|null>(null),[editing,setEditing]=useState<TransferConfiguration|null|undefined>(undefined);
  const all=resource.data?.configurations??[],current=all.find(item=>item.id===selected);
  function saved(id:string){setEditing(undefined);setSelected(id);resource.refresh();props.onChange();}
  return <div className="flex min-w-0 flex-col gap-4">
    {resource.error&&<Alert variant="destructive"><AlertTitle>Configurations unavailable</AlertTitle><AlertDescription>{resource.error.message}<Button variant="outline" onClick={resource.refresh}>Retry</Button></AlertDescription></Alert>}
    {current?<>
      <div className="flex flex-wrap items-center justify-between gap-3"><div className="flex min-w-0 items-center gap-2"><Button variant="ghost" size="icon-sm" aria-label="Back to configurations" onClick={()=>setSelected(null)}><ArrowLeft/></Button><h2 className="truncate font-medium">{current.name}</h2><Badge variant="outline">{current.settings.quality==='ask'?'Ask for quality':current.settings.quality}</Badge></div><div className="flex gap-2"><Button variant="outline" onClick={()=>setEditing(current)}><Settings2 data-icon="inline-start"/>Configure</Button><NewTransfer configuration={current} panels={props.panels.filter(panel=>current.settings.panelIds.includes(panel.id))} onCreated={()=>{resource.refresh();props.onChange();}}/></div></div>
      <p className="text-xs text-muted-foreground">{current.settings.siteMode==='ask'?'Choose a site for this session':current.settings.sites.join(', ')} · {current.settings.panelIds.map(id=>props.panels.find(panel=>panel.id===id)?.name??'Unavailable panel').join(', ')}</p>
      {current.settings.panelIds.some(id=>!current.settings.metadataMappingIds?.[id])&&<Alert><AlertTitle>Metadata mapping required</AlertTitle><AlertDescription>Configure a metadata mapping for each destination before adding more transfers. Existing files keep their original configuration.</AlertDescription></Alert>}
      <ConfigurationWorkspace key={current.id+':'+current.revision} {...props} configuration={current} onChange={()=>{props.onChange();resource.refresh();}}/>
    </>:<>
      <div className="flex flex-wrap items-center justify-between gap-3"><p className="text-sm text-muted-foreground">Save your sources and destinations, then open a configuration to transfer.</p><Button onClick={()=>setEditing(null)}><Plus data-icon="inline-start"/>New transfer</Button></div>
      {!resource.data&&!resource.error&&<p role="status">Loading configurations…</p>}
      {resource.data&&!all.length&&<Empty><EmptyHeader><EmptyTitle>No transfer configurations</EmptyTitle><EmptyDescription>Create one to save sites, quality and destination panels.</EmptyDescription></EmptyHeader></Empty>}
      <div className="flex flex-col divide-y rounded-md border">{all.map(item=><button type="button" key={item.id} className="flex min-w-0 items-center justify-between gap-3 p-4 text-left hover:bg-muted focus-visible:outline focus-visible:outline-ring" onClick={()=>setSelected(item.id)}><div className="flex min-w-0 flex-col gap-1"><span className="truncate text-sm font-medium">{item.name}</span><span className="text-xs text-muted-foreground">{item.settings.siteMode==='ask'?'Always ask for sites':item.settings.sites.join(', ')} · {item.settings.quality==='ask'?'Always ask for quality':item.settings.quality} · {item.settings.panelIds.length} destinations · {item.jobIds.length} files</span></div><ArrowRight className="size-4 shrink-0"/></button>)}</div>
      <TransferQueue {...props}/>
    </>}
    {editing!==undefined&&<ConfigurationEditor key={editing?.id??'new'} value={editing} panels={props.panels} onClose={()=>setEditing(undefined)} onSaved={saved}/>}
  </div>;
}
function ConfigurationWorkspace({configuration,...props}:Props&{configuration:TransferConfiguration}){
  const [tab,setTab]=useState<'browse'|'queue'>('queue');
  return <Tabs value={tab} onValueChange={value=>setTab(value as 'browse'|'queue')} className="min-w-0 gap-4">
    <TabsList variant="line" aria-label="Configuration workspace"><TabsTrigger value="queue">Configuration files</TabsTrigger><TabsTrigger value="browse">Browse sites</TabsTrigger></TabsList>
    <TabsContent value="queue"><TransferQueue {...props} configurationId={configuration.id}/></TabsContent>
    <TabsContent value="browse" forceMount className="data-[state=inactive]:hidden"><SiteBrowser configuration={configuration} onWorkers={props.onWorkers} panels={props.panels.filter(panel=>configuration.settings.panelIds.includes(panel.id))} onQueued={()=>{props.onChange();setTab('queue');}}/></TabsContent>
  </Tabs>;
}
type QueueCounts=Record<'total'|'pending'|'active'|'queued'|'attention'|'paused'|'completed'|'cancelled',number>;
function TransferQueue({configurationId,onTrace,onChange}:{configurationId?:string;onTrace:Props['onTrace'];onChange:()=>void}){
  const [page,setPage]=useState(1),[status,setStatus]=useState('all'),[search,setSearch]=useState('');
  const query=new URLSearchParams({view:'transfers',page:String(page),status,search,...(configurationId?{configurationId}:{})});
  const files=useResource<{jobs:Job[];total:number;pageSize:number;counts:QueueCounts}>('/jobs?'+query.toString());
  const groups=[['active','Active'],['queued','Queued'],['attention','Needs attention'],['paused','Paused'],['completed','Transferred'],['cancelled','Cancelled']] as const;
  const total=files.data?.total??0,pageSize=files.data?.pageSize??25,pages=Math.max(1,Math.ceil(total/pageSize));
  return <section aria-label={configurationId?'Configuration transfer files':'All transfer files'} className="flex min-w-0 flex-col gap-4">
    <div className="flex flex-wrap items-center justify-between gap-2"><div><h2 className="text-sm font-medium">{configurationId?'Configuration transfers':'All transfers'}</h2><p className="mt-1 text-xs text-muted-foreground">{configurationId?'Files linked to this configuration.':'Every transfer, including files added from Browse and saved configurations.'}</p></div><Badge variant="outline">{files.data?.counts.total??0} {files.data?.counts.total===1?'file':'files'}</Badge></div>
    <dl className="grid grid-cols-2 overflow-hidden rounded-md border bg-background sm:grid-cols-3 xl:grid-cols-6">{groups.map(([id,label])=><div key={id} className="flex min-w-0 flex-col gap-1 border-r border-b px-3 py-3"><dt className="text-xs text-muted-foreground">{label}</dt><dd className="text-lg font-semibold tabular-nums">{files.data?.counts[id]??0}</dd></div>)}</dl>
    {files.error&&<Alert variant="destructive"><AlertTitle>File list interrupted</AlertTitle><AlertDescription>{files.error.message}<Button onClick={files.refresh} variant="outline">Retry</Button></AlertDescription></Alert>}
    <div className="grid items-end gap-3 sm:grid-cols-[minmax(0,1fr)_190px]"><Field><FieldLabel htmlFor="queue-search">Search transfers</FieldLabel><Input id="queue-search" placeholder="Title, release, asset or media ID" value={search} onChange={event=>{setSearch(event.target.value);setPage(1);}}/></Field><Field><FieldLabel htmlFor="queue-status">Status</FieldLabel><Select value={status} onValueChange={value=>{setStatus(value);setPage(1);}}><SelectTrigger id="queue-status" aria-label="Filter transfer status"><SelectValue/></SelectTrigger><SelectContent><SelectGroup><SelectItem value="all">All transfers</SelectItem><SelectItem value="pending">Transfer queue</SelectItem>{groups.map(([id,label])=><SelectItem key={id} value={id}>{label}</SelectItem>)}</SelectGroup></SelectContent></Select></Field></div>
    {!files.data&&!files.error?<p role="status" className="text-sm text-muted-foreground">Loading transfers…</p>:<TransferTable jobs={files.data?.jobs??[]} onTrace={onTrace} onChange={()=>{files.refresh();onChange();}} title="Transfer files" extra={<span className="text-xs text-muted-foreground">{total?((page-1)*pageSize+1)+'–'+Math.min(page*pageSize,total):0} of {total}</span>}/>}
    <nav aria-label="Transfer pagination" className="flex flex-wrap items-center justify-between gap-3"><p className="text-xs text-muted-foreground">Page {page} of {pages}</p><div className="flex gap-2"><Button variant="outline" disabled={page<=1} onClick={()=>setPage(page-1)}>Previous page</Button><Button variant="outline" disabled={!files.data||page>=pages} onClick={()=>setPage(page+1)}>Next page</Button></div></nav>
  </section>;
}
function ConfigurationEditor({value,panels,onClose,onSaved}:{value:TransferConfiguration|null;panels:Panel[];onClose:()=>void;onSaved:(id:string)=>void}){
  const [name,setName]=useState(value?.name??''),[mode,setMode]=useState<'ask'|'selected'>(value?.settings.siteMode??'selected');
  const [sites,setSites]=useState(value?.settings.sites??[]),[panelIds,setPanelIds]=useState(value?.settings.panelIds??[]);
  const [quality,setQuality]=useState(value?.settings.quality??'highest'),[busy,setBusy]=useState(false);
  const [metadataMappingIds,setMetadataMappingIds]=useState<Record<string,string>>(value?.settings.metadataMappingIds??{}),[validMappings,setValidMappings]=useState<Record<string,boolean>>({});
  const mappingValidity=useCallback((panelId:string,valid:boolean)=>setValidMappings(previous=>previous[panelId]===valid?previous:{...previous,[panelId]:valid}),[]);
  const siteTypes=new Set(sourceCatalog.filter(site=>sites.includes(site.id)).map(site=>site.type));
  const mappingSystem=mode==='ask'||siteTypes.size>1?'by-source':siteTypes.has('jav')?'jav':'source';
  const mappingsValid=panelIds.every(id=>!!metadataMappingIds[id]&&validMappings[id]);
  function toggle(list:string[],id:string,checked:boolean){return checked?[...new Set([...list,id])]:list.filter(value=>value!==id);}
  async function submit(event:FormEvent){event.preventDefault();if(busy)return;setBusy(true);
    try{if(!mappingsValid)throw new Error('Select an available metadata mapping for each destination.');const result=await api<{id?:string}>('/transfer-configurations'+(value?'/'+value.id:''),{name,settings:{siteMode:mode,sites,quality,panelIds,metadataMappingIds:Object.fromEntries(panelIds.map(id=>[id,metadataMappingIds[id]]))},...(value?{revision:value.revision}:{})},value?'PUT':'POST');onSaved(value?.id??result.id!);}
    catch(error){toast.error(error instanceof Error?error.message:'Could not save configuration.');}finally{setBusy(false);}
  }
  return <Dialog open onOpenChange={open=>{if(!open&&!busy)onClose();}}><DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl"><DialogHeader><DialogTitle>{value?'Configure transfer':'New transfer configuration'}</DialogTitle><DialogDescription>Save the choices used each time you browse and transfer.</DialogDescription></DialogHeader><form id="transfer-config" onSubmit={submit}><fieldset disabled={busy}><FieldGroup>
    <Field><FieldLabel htmlFor="configuration-name">Name</FieldLabel><Input id="configuration-name" required maxLength={120} value={name} onChange={event=>setName(event.target.value)}/></Field>
    <Field><FieldLabel>Sites</FieldLabel><Select value={mode} onValueChange={next=>setMode(next as 'ask'|'selected')}><SelectTrigger><SelectValue/></SelectTrigger><SelectContent><SelectGroup><SelectItem value="selected">Use selected sites</SelectItem><SelectItem value="ask">Always ask</SelectItem></SelectGroup></SelectContent></Select><FieldDescription>Always ask lets you choose any enabled site when opening this configuration.</FieldDescription></Field>
    {mode==='selected'&&<fieldset className="flex flex-col gap-3"><legend className="mb-2 text-sm font-medium">Select sites</legend>{(['jav','other'] as const).map(type=><div key={type} className="flex flex-col gap-2"><p className="text-xs text-muted-foreground">{type==='jav'?'JAV / distributors':'Other sites'}</p>{sourceCatalog.filter(site=>site.type===type).map(site=><label key={site.id} className="flex items-center gap-2 text-sm"><Checkbox disabled={!site.available} checked={sites.includes(site.id)} onCheckedChange={checked=>setSites(toggle(sites,site.id,checked===true))}/>{site.name}{!site.available&&<span className="text-xs text-muted-foreground">Integration unavailable</span>}</label>)}</div>)}</fieldset>}
    <Field><FieldLabel>Quality</FieldLabel><Select value={quality} onValueChange={setQuality}><SelectTrigger><SelectValue/></SelectTrigger><SelectContent><SelectGroup>{[['ask','Always ask'],['highest','Best available'],['2160','2160p'],['1080','1080p'],['720','720p'],['480','480p'],['360','360p'],['lowest','Smallest available'],['provider-default','Site default']].map(([id,label])=><SelectItem key={id} value={id}>{label}</SelectItem>)}</SelectGroup></SelectContent></Select></Field>
    <fieldset className="flex flex-col gap-2"><legend className="mb-2 text-sm font-medium">Destination panels</legend>{panels.map(panel=><label key={panel.id} className="flex items-center gap-2 text-sm"><Checkbox checked={panelIds.includes(panel.id)} onCheckedChange={checked=>setPanelIds(toggle(panelIds,panel.id,checked===true))}/>{panel.name}</label>)}{!panels.length&&<p className="text-sm text-muted-foreground">Connect a Media Panel in Connections first.</p>}</fieldset>
    {panelIds.length>0&&<fieldset className="flex flex-col gap-4"><legend className="mb-2 text-sm font-medium">Metadata mappings</legend><p className="text-xs text-muted-foreground">Choose an existing mapping for each destination. {mappingSystem==='by-source'?'Always ask and mixed-site configurations need a By source mapping.':'A By source mapping can also handle this configuration.'}</p>{panelIds.map(id=><PanelMappingField key={id} panelId={id} panelName={panels.find(panel=>panel.id===id)?.name??'Unavailable panel'} system={mappingSystem} value={metadataMappingIds[id]??''} onChange={profile=>setMetadataMappingIds(previous=>({...previous,[id]:profile}))} onValidityChange={mappingValidity}/>)}<Button asChild variant="outline" size="sm" className="w-fit"><a href="/?view=metadata&tab=mappings" target="_blank" rel="noopener noreferrer">Manage metadata mappings</a></Button></fieldset>}
  </FieldGroup></fieldset></form><DialogFooter><Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button><Button form="transfer-config" disabled={busy||!panelIds.length||!mappingsValid||mode==='selected'&&!sites.length}>{busy?'Saving…':'Save configuration'}</Button></DialogFooter></DialogContent></Dialog>;
}
type MappingProfile={id:string;name:string;panelId:string;system:'jav'|'source'|'by-source';revision:number};
function PanelMappingField({panelId,panelName,system,value,onChange,onValidityChange}:{panelId:string;panelName:string;system:string;value:string;onChange:(id:string)=>void;onValidityChange:(panelId:string,valid:boolean)=>void}){
  const resource=useResource<{profiles:MappingProfile[]}>('/metadata-mappings?panelId='+encodeURIComponent(panelId),true,15000);
  const profiles=(resource.data?.profiles??[]).filter(profile=>profile.panelId===panelId&&(profile.system===system||profile.system==='by-source'));
  const valid=profiles.some(profile=>profile.id===value);
  useEffect(()=>onValidityChange(panelId,valid),[panelId,valid,onValidityChange]);
  return <Field><FieldLabel htmlFor={'mapping-'+panelId}>{panelName} mapping</FieldLabel><Select value={valid?value:''} onValueChange={onChange} disabled={!resource.data}><SelectTrigger id={'mapping-'+panelId} aria-label={panelName+' metadata mapping'} className="w-full"><SelectValue placeholder="Select a metadata mapping"/></SelectTrigger><SelectContent><SelectGroup>{profiles.map(profile=><SelectItem key={profile.id} value={profile.id}>{profile.name} · {profile.system==='by-source'?'By source':profile.system==='jav'?'JAV':'Source page'}</SelectItem>)}</SelectGroup></SelectContent></Select>{resource.error?<FieldDescription>{resource.error.message}<Button type="button" variant="ghost" size="sm" onClick={resource.refresh}>Retry mappings</Button></FieldDescription>:<FieldDescription>{!resource.data?'Loading mappings…':!profiles.length?'Create a compatible mapping in Metadata → Mappings.':value&&!valid?'The earlier mapping is unavailable or incompatible. Choose another mapping.':'Select the preset that defines which fetched fields reach this panel.'}</FieldDescription>}</Field>;
}
