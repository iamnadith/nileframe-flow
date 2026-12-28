'use client';
import {mappingCoversSite} from '@/lib/metadata-platforms';
import {TransferConfigurationDeletion} from './transfer-deletion';

import {useCallback,useEffect,useState,type FormEvent} from 'react';
import {ArrowLeft,ArrowRight,Plus,Settings2} from 'lucide-react';
import {toast} from 'sonner';
import {api,useResource,type Job,type Panel} from '@/lib/api';
import {configurationPresetId,type TransferConfiguration} from '@/lib/transfer-configuration';
import {sourceCatalog} from '@/lib/source-catalog';
import {SiteBrowser} from './site-browser';
import {SourceTargetSelector,type SiteSelection} from './source-target-selector';
import {TransferTable} from './transfer-table';
import {NewTransfer} from './flow-views';
import {Button} from './ui/button';
import {Input} from './ui/input';
import {Checkbox} from './ui/checkbox';
import {Badge} from './ui/badge';
import {Alert,AlertTitle,AlertDescription} from './ui/alert';
import {Field,FieldLabel,FieldGroup,FieldDescription,FieldSet,FieldLegend} from './ui/field';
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
      <div className="flex flex-wrap items-center justify-between gap-3"><div className="flex min-w-0 items-center gap-2"><Button variant="ghost" size="icon-sm" aria-label="Back to configurations" onClick={()=>setSelected(null)}><ArrowLeft/></Button><h2 className="truncate font-medium">{current.name}</h2><Badge variant="outline">{current.settings.quality==='ask'?'Ask for quality':current.settings.quality}</Badge></div><div className="flex flex-wrap gap-2"><TransferConfigurationDeletion configuration={current} onDeleted={()=>{setSelected(null);resource.refresh();props.onChange();}}/><Button variant="outline" onClick={()=>setEditing(current)}><Settings2 data-icon="inline-start"/>Configure</Button><NewTransfer configuration={current} panels={props.panels.filter(panel=>current.settings.panelIds.includes(panel.id))} onCreated={()=>{resource.refresh();props.onChange();}}/></div></div>
      <p className="text-xs text-muted-foreground">{current.settings.siteMode==='ask'?'Choose a site for this session: '+(current.settings.sites.join(', ')||'covered sites'):current.settings.sites.join(', ')} · {current.settings.panelIds.map(id=>props.panels.find(panel=>panel.id===id)?.name??'Unavailable panel').join(', ')}</p>
      {current.settings.sites.length>0&&current.settings.sites.some(site=>current.settings.panelIds.some(id=>!configurationPresetId(current.settings,id,site)))&&<Alert><AlertTitle>Metadata mapping required</AlertTitle><AlertDescription>Configure a metadata mapping for each destination before adding more transfers. Existing files keep their original configuration.</AlertDescription></Alert>}
      <ConfigurationWorkspace key={current.id+':'+current.revision} {...props} configuration={current} onChange={()=>{props.onChange();resource.refresh();}}/>
    </>:<>
      <div className="flex flex-wrap items-center justify-between gap-3"><p className="text-sm text-muted-foreground">Save your sources and destinations, then open a configuration to transfer.</p><Button onClick={()=>setEditing(null)}><Plus data-icon="inline-start"/>New transfer</Button></div>
      {!resource.data&&!resource.error&&<p role="status">Loading configurations…</p>}
      {resource.data&&!all.length&&<Empty><EmptyHeader><EmptyTitle>No transfer configurations</EmptyTitle><EmptyDescription>Create one to save sites, quality and destination panels.</EmptyDescription></EmptyHeader></Empty>}
      <div className="flex flex-col divide-y rounded-md border">{all.map(item=><button type="button" key={item.id} className="flex min-w-0 items-center justify-between gap-3 p-4 text-left hover:bg-muted focus-visible:outline focus-visible:outline-ring" onClick={()=>setSelected(item.id)}><div className="flex min-w-0 flex-col gap-1"><span className="truncate text-sm font-medium">{item.name}</span><span className="text-xs text-muted-foreground">{item.settings.siteMode==='ask'?'Always ask: '+(item.settings.sites.join(', ')||'covered sites'):item.settings.sites.join(', ')} · {item.settings.quality==='ask'?'Always ask for quality':item.settings.quality} · {item.settings.panelIds.length} destinations · {item.jobIds.length} files</span></div><ArrowRight className="size-4 shrink-0"/></button>)}</div>
      <TransferQueue {...props}/>
    </>}
    {editing!==undefined&&<ConfigurationEditor key={editing?.id??'new'} value={editing} panels={props.panels} onWorkers={props.onWorkers} onClose={()=>setEditing(undefined)} onSaved={saved}/>}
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
function ConfigurationEditor({value,panels,onWorkers,onClose,onSaved}:{value:TransferConfiguration|null;panels:Panel[];onWorkers:()=>void;onClose:()=>void;onSaved:(id:string)=>void}){
  const [name,setName]=useState(value?.name??''),[mode,setMode]=useState<'ask'|'selected'>(value?.settings.siteMode??'selected');
  const [sources,setSources]=useState<SiteSelection[]>(()=>value?.settings.sites.map(provider=>({provider,categoryMode:value.settings.sourceTargets?.[provider]?.categoryMode??'all',categories:value.settings.sourceTargets?.[provider]?.categories??[],metadataMappingId:''}))??[]);
  const sites=sources.map(source=>source.provider),legacyUnbounded=!!value&&value.settings.siteMode==='ask'&&value.settings.sites.length===0;
  const [panelIds,setPanelIds]=useState(value?.settings.panelIds??[]);
  const [quality,setQuality]=useState(value?.settings.quality??'highest'),[busy,setBusy]=useState(false);
  const [metadataMappingIds,setMetadataMappingIds]=useState<Record<string,string>>(value?.settings.metadataMappingIds??{});
  const [siteMappings,setSiteMappings]=useState<Record<string,Record<string,string>>>(value?.settings.metadataMappingIdsBySite??{});
  const [validMappings,setValidMappings]=useState<Record<string,boolean>>({});
  const profilesResource=useResource<{profiles:MappingProfile[]}>('/metadata-mappings',true,15000);
  const mappingValidity=useCallback((key:string,valid:boolean)=>setValidMappings(previous=>previous[key]===valid?previous:{...previous,[key]:valid}),[]);
  const sitePreset=(site:string,panel:string)=>siteMappings[site]?.[panel]??metadataMappingIds[panel]??'';
  const siteValid=sources.length>0&&sources.every(source=>(source.categoryMode==='all'||source.categories.length>0)&&panelIds.every(panel=>!!sitePreset(source.provider,panel)&&validMappings[source.provider+':'+panel]));
  const mappingsValid=(siteValid||legacyUnbounded&&!sources.length&&mode==='ask'&&panelIds.every(panel=>!!metadataMappingIds[panel]&&validMappings['local:'+panel]))&&panelIds.every(panel=>!metadataMappingIds[panel]||validMappings['local:'+panel]);
  function toggle(list:string[],id:string,checked:boolean){return checked?[...new Set([...list,id])]:list.filter(value=>value!==id);}
  async function submit(event:FormEvent){event.preventDefault();if(busy)return;setBusy(true);
    try{
      if(!mappingsValid)throw new Error('Choose source categories and a compatible metadata preset for each platform and destination.');
      const settings={siteMode:mode,sites,quality,panelIds,
        sourceTargets:Object.fromEntries(sources.map(source=>[source.provider,{categoryMode:source.categoryMode,categories:source.categories}])),
        metadataMappingIds:Object.fromEntries(panelIds.filter(id=>!!metadataMappingIds[id]).map(id=>[id,metadataMappingIds[id]])),
        metadataMappingIdsBySite:Object.fromEntries(sites.map(site=>[site,Object.fromEntries(panelIds.map(panel=>[panel,sitePreset(site,panel)]))])),
      };
      const result=await api<{id?:string}>('/transfer-configurations'+(value?'/'+value.id:''),{name,settings,...(value?{revision:value.revision}:{})},value?'PUT':'POST');onSaved(value?.id??result.id!);
    }catch(error){toast.error(error instanceof Error?error.message:'Could not save configuration.');}finally{setBusy(false);}
  }
  return <Dialog open onOpenChange={open=>{if(!open&&!busy)onClose();}}><DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl"><DialogHeader><DialogTitle>{value?'Configure transfer':'New transfer configuration'}</DialogTitle><DialogDescription>Save source boundaries, quality, destinations and the preset used for each source.</DialogDescription></DialogHeader><form id="transfer-config" onSubmit={submit}><fieldset disabled={busy}><FieldGroup>
    <Field><FieldLabel htmlFor="configuration-name">Name</FieldLabel><Input id="configuration-name" required maxLength={120} value={name} onChange={event=>setName(event.target.value)}/></Field>
    <Field><FieldLabel htmlFor="configuration-site-mode">Site selection</FieldLabel><Select value={mode} onValueChange={next=>setMode(next as 'ask'|'selected')}><SelectTrigger id="configuration-site-mode"><SelectValue/></SelectTrigger><SelectContent><SelectGroup><SelectItem value="selected">Use configured sites</SelectItem><SelectItem value="ask">Always ask</SelectItem></SelectGroup></SelectContent></Select><FieldDescription>Choose the allowed platforms below. Always ask lets you choose among them for each browsing session.</FieldDescription></Field>
    {legacyUnbounded&&!sources.length&&<Alert><AlertTitle>Earlier source policy</AlertTitle><AlertDescription>This saved configuration allows every site covered by its default presets. Select platforms below to replace that policy with explicit boundaries.</AlertDescription></Alert>}
    <SourceTargetSelector value={sources} onChange={setSources} panelId="" showMappings={false} context="transfer" onWorkers={onWorkers}/>
    <Field><FieldLabel htmlFor="configuration-quality">Quality</FieldLabel><Select value={quality} onValueChange={setQuality}><SelectTrigger id="configuration-quality"><SelectValue/></SelectTrigger><SelectContent><SelectGroup>{[['ask','Always ask'],['highest','Best available'],['2160','2160p'],['1080','1080p'],['720','720p'],['480','480p'],['360','360p'],['lowest','Smallest available'],['provider-default','Site default']].map(([id,label])=><SelectItem key={id} value={id}>{label}</SelectItem>)}</SelectGroup></SelectContent></Select></Field>
    <FieldSet><FieldLegend>Destination panels</FieldLegend><FieldGroup>{panels.map(panel=><Field key={panel.id} orientation="horizontal"><Checkbox id={'configuration-panel-'+panel.id} checked={panelIds.includes(panel.id)} onCheckedChange={checked=>setPanelIds(toggle(panelIds,panel.id,checked===true))}/><FieldLabel htmlFor={'configuration-panel-'+panel.id}>{panel.name}</FieldLabel></Field>)}{!panels.length&&<FieldDescription>Connect a Media Panel in Connections first.</FieldDescription>}</FieldGroup></FieldSet>
    {panelIds.length>0&&<FieldSet><FieldLegend>Source metadata presets</FieldLegend><FieldDescription>Choose an authored preset for every platform and panel. JAV catalogs and source-page metadata keep their own mappings.</FieldDescription><FieldGroup>{sources.map(source=><FieldSet key={source.provider} className="rounded-md border p-3"><FieldLegend>{sourceCatalog.find(site=>site.id===source.provider)?.name??source.provider}</FieldLegend><FieldGroup>{panelIds.map(panel=><PanelMappingField resource={profilesResource} key={panel} fieldKey={source.provider+':'+panel} panelId={panel} panelName={panels.find(value=>value.id===panel)?.name??'Unavailable panel'} sites={[source.provider]} value={sitePreset(source.provider,panel)} label={(sourceCatalog.find(site=>site.id===source.provider)?.name??source.provider)+' / '+(panels.find(value=>value.id===panel)?.name??panel)+' preset'} onChange={profile=>setSiteMappings(previous=>({...previous,[source.provider]:{...previous[source.provider],[panel]:profile}}))} onValidityChange={mappingValidity}/>)}</FieldGroup></FieldSet>)}</FieldGroup><Button asChild variant="outline" size="sm" className="w-fit"><a href="/?view=metadata&tab=mappings" target="_blank" rel="noopener noreferrer">Manage metadata mappings</a></Button></FieldSet>}
    {panelIds.length>0&&<details className="rounded-md border p-3" open={legacyUnbounded&&!sources.length}><summary className="cursor-pointer text-sm font-medium">Default and local-file presets</summary><FieldGroup className="mt-3"><FieldDescription>Optional explicit fallback presets. Local uploads use these presets because they have no source website. A selected source-specific preset takes priority.</FieldDescription>{panelIds.map(panel=><PanelMappingField resource={profilesResource} key={panel} fieldKey={'local:'+panel} panelId={panel} panelName={panels.find(value=>value.id===panel)?.name??'Unavailable panel'} sites={[]} value={metadataMappingIds[panel]??''} optional label={(panels.find(value=>value.id===panel)?.name??panel)+' default / local-file preset'} onChange={profile=>setMetadataMappingIds(previous=>({...previous,[panel]:profile}))} onValidityChange={mappingValidity}/>)}</FieldGroup></details>}
  </FieldGroup></fieldset></form><DialogFooter><Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button><Button form="transfer-config" disabled={busy||!panelIds.length||!mappingsValid}>{busy?'Saving...':'Save configuration'}</Button></DialogFooter></DialogContent></Dialog>;
}

type MappingProfile={id:string;name:string;panelId:string;system:'jav'|'source'|'by-source';revision:number;platforms?:string[]};
type MappingCatalog={data?:{profiles:MappingProfile[]};error?:{message:string};refresh:()=>void};
function PanelMappingField({resource,fieldKey,panelId,panelName,sites,value,label,optional=false,onChange,onValidityChange}:{resource:MappingCatalog;fieldKey:string;panelId:string;panelName:string;sites:string[];value:string;label?:string;optional?:boolean;onChange:(id:string)=>void;onValidityChange:(key:string,valid:boolean)=>void}){
  const profiles=(resource.data?.profiles??[]).filter(profile=>profile.panelId===panelId&&sites.every(site=>mappingCoversSite(profile,site)));
  const valid=profiles.some(profile=>profile.id===value);
  useEffect(()=>onValidityChange(fieldKey,optional&&!value||valid),[fieldKey,optional,value,valid,onValidityChange]);
  const title=label??panelName+' metadata preset',id='mapping-'+fieldKey.replace(/[^a-zA-Z0-9_-]/g,'-');
  return <Field><FieldLabel htmlFor={id}>{title}</FieldLabel><Select value={valid?value:''} onValueChange={onChange} disabled={!resource.data}><SelectTrigger id={id} aria-label={title} className="w-full"><SelectValue placeholder="Select a metadata preset"/></SelectTrigger><SelectContent><SelectGroup>{profiles.map(profile=><SelectItem key={profile.id} value={profile.id}>{profile.name} / {profile.system==='by-source'?'Legacy source routing':profile.system==='jav'?'JAV':'Source page'}</SelectItem>)}</SelectGroup></SelectContent></Select>{optional&&value&&<Button type="button" variant="ghost" size="sm" className="self-start" onClick={()=>onChange('')}>Clear fallback</Button>}{resource.error?<FieldDescription>{resource.error.message}<Button type="button" variant="ghost" size="sm" onClick={resource.refresh}>Retry presets</Button></FieldDescription>:<FieldDescription>{!resource.data?'Loading presets...':!profiles.length?'Create a compatible preset in Metadata / Mappings.':value&&!valid?'The earlier preset is unavailable or incompatible. Choose another preset.':optional?'Optional. No fallback is selected automatically.':'Only presets covering this actual source are available.'}</FieldDescription>}</Field>;
}
