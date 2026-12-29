'use client';

import {useEffect,useState,type FormEvent} from 'react';
import {sourceCatalog} from '@/lib/source-catalog';
import {siteFieldLabel,metadataPlatformForSite,metadataPlatforms,fieldsForMetadataPlatform,commonMetadataFields,mappingCoversSite,type MetadataPlatform} from '@/lib/metadata-platforms';
import {Plus,Trash2,RefreshCw} from 'lucide-react';
import {toast} from 'sonner';
import {api,useResource,type Panel} from '@/lib/api';
import {Alert,AlertDescription,AlertTitle} from './ui/alert';
import {AlertDialog,AlertDialogTrigger,AlertDialogContent,AlertDialogHeader,AlertDialogTitle,AlertDialogDescription,AlertDialogFooter,AlertDialogCancel,AlertDialogAction} from './ui/alert-dialog';
import {Badge} from './ui/badge';
import {Button} from './ui/button';
import {Card,CardHeader,CardTitle,CardDescription,CardContent} from './ui/card';
import {Checkbox} from './ui/checkbox';
import {Dialog,DialogContent,DialogHeader,DialogTitle,DialogDescription,DialogFooter} from './ui/dialog';
import {Field,FieldGroup,FieldLabel,FieldDescription,FieldSet,FieldLegend} from './ui/field';
import {Input} from './ui/input';
import {Select,SelectTrigger,SelectValue,SelectContent,SelectGroup,SelectItem,SelectLabel} from './ui/select';
import {Skeleton} from './ui/skeleton';

export type MetadataMappingProfile={defaultSites?:string[];id:string;name:string;panelId:string;revision:number;system:'jav'|'source'|'by-source';providers:string[];contentType?:'porn';platforms?:MetadataPlatform[];platformMode?:'all'|'selected';mappings:{source:string;target:string;platform?:MetadataPlatform|'common'}[];groupCatalogRevision:number|null};
type Option={id:string;label:string;type?:string};
type Options={sources:Option[];targets:Option[];providers:Option[];systems:Option[];groupCatalogRevision:number|null;warnings?:string[];unavailableTargets?:{id:string;reason:string}[]};

export function MediaMetadataMapping({jobId,onSaved}:{jobId:string;onSaved:()=>void}){
  const current=useResource<{site:string;panel_id:string;metadata_version:number;metadata_mapping_revision:number;snapshot:MetadataMappingProfile|null}>('/jobs/'+jobId+'/metadata-mapping',true,0);
  const [selected,setSelected]=useState(''),[busy,setBusy]=useState(false),[issue,setIssue]=useState('');
  async function save(){
    if(!current.data||!selected||busy)return;setBusy(true);setIssue('');
    try{await api('/jobs/'+jobId+'/metadata-mapping',{metadataMappingId:selected,expectedVersion:current.data.metadata_version,expectedMappingRevision:current.data.metadata_mapping_revision},'PUT');current.refresh();setSelected('');onSaved();toast.success('Metadata mapping assigned');}
    catch(error){setIssue(error instanceof Error?error.message:'The mapping could not be assigned.');}finally{setBusy(false);}
  }
  return <section className="flex min-w-0 flex-col gap-3 rounded-md border p-3" aria-label="Media metadata mapping"><div><h3 className="text-sm font-medium">Metadata mapping</h3><p className="text-xs text-muted-foreground">{current.data?.snapshot?current.data.snapshot.name+' · saved revision '+current.data.snapshot.revision:'Choose a preset to enable metadata lookup and synchronization for this media.'}</p></div>{current.data&&<><MetadataMappingSelect siteId={current.data.site} panelId={current.data.panel_id} value={selected} onChange={setSelected} disabled={busy} id={'media-mapping-'+jobId}/><Button variant="outline" size="sm" className="self-start" disabled={!selected||busy} onClick={save}>{busy?'Saving…':'Use this mapping'}</Button></>}{(issue||current.error)&&<p role="alert" className="text-xs text-destructive">{issue||current.error?.message}</p>}</section>;
}

export function WatcherMetadataMapping({id,panelId,onSaved}:{id:string;panelId:string;onSaved:()=>void}){
  const [open,setOpen]=useState(false),[selected,setSelected]=useState(''),[busy,setBusy]=useState(false),[issue,setIssue]=useState('');
  return <Dialog open={open} onOpenChange={value=>!busy&&setOpen(value)}><Button variant="ghost" size="sm" onClick={()=>setOpen(true)}>Mapping</Button><DialogContent><DialogHeader><DialogTitle>Watcher metadata mapping</DialogTitle><DialogDescription>Applies to future discoveries. Existing transfers keep their saved mappings.</DialogDescription></DialogHeader><MetadataMappingSelect panelId={panelId} value={selected} onChange={setSelected} disabled={busy} id={'watcher-mapping-'+id}/>{issue&&<p role="alert" className="text-xs text-destructive">{issue}</p>}<DialogFooter><Button variant="outline" disabled={busy} onClick={()=>setOpen(false)}>Cancel</Button><Button disabled={!selected||busy} onClick={async()=>{setBusy(true);setIssue('');try{await api('/watchers/'+id+'/metadata-mapping',{metadataMappingId:selected},'PUT');onSaved();setOpen(false);}catch(error){setIssue(error instanceof Error?error.message:'The mapping could not be saved.');}finally{setBusy(false);}}}>Save mapping</Button></DialogFooter></DialogContent></Dialog>;
}

/** An explicit operator choice; a single available preset is never auto-selected. */
export function useSiteMappings(panelId:string,enabled=true){
  const resource=useResource<{profiles:MetadataMappingProfile[]}>('/metadata-mappings?panelId='+encodeURIComponent(panelId),enabled&&!!panelId,30000);
  function resolve(site:string){
    const eligible=resource.data?.profiles.filter(p=>p.panelId===panelId&&mappingCoversSite(p,site==='local'?'JableTV':site))??[];
    return eligible.find(p=>p.defaultSites?.includes(site))??(eligible.length===1?eligible[0]:undefined);
  }
  return {resolve,resource};
}

export function AssignedMappings({sites,lookup}:{sites:string[];lookup:ReturnType<typeof useSiteMappings>}){
  return <div className="flex min-w-0 flex-col gap-1 text-xs">
    <span className="font-medium">Metadata map</span>
    {lookup.resource.error?<span role="alert">{lookup.resource.error.message}</span>:sites.map(site=><p key={site} className="break-words text-muted-foreground">{site==='local'?'Local files':site} / {lookup.resolve(site)?.name??(lookup.resource.data?'Mapping required':'Waiting for panel')}</p>)}
    <a className="w-fit underline underline-offset-4" href="/?view=mappings" target="_blank" rel="noopener">Manage mappings</a>
  </div>;
}

export function MetadataMappingSelect({panelId,value,onChange,disabled,id='metadata-mapping',siteId,siteIds}:{panelId:string;value:string;onChange:(value:string)=>void;disabled?:boolean;id?:string;siteId?:string;siteIds?:string[]}){
  const resource=useResource<{profiles:MetadataMappingProfile[]}>('/metadata-mappings?panelId='+encodeURIComponent(panelId),!!panelId,30000);
  const requested=siteIds??(siteId?[siteId]:[]),profiles=resource.data?.profiles.filter(profile=>requested.every(site=>mappingCoversSite(profile,site==='local'?'JableTV':site)))??[];
  return <Field><FieldLabel htmlFor={id}>Metadata mapping</FieldLabel><Select value={profiles.some(profile=>profile.id===value)?value:''} onValueChange={onChange} disabled={disabled||!panelId||!resource.data}><SelectTrigger id={id} className="w-full"><SelectValue placeholder="Choose a mapping preset"/></SelectTrigger><SelectContent><SelectGroup>{profiles.map(profile=><SelectItem key={profile.id} value={profile.id}>{profile.name}</SelectItem>)}</SelectGroup></SelectContent></Select><FieldDescription>{resource.error?resource.error.message:resource.data&&!profiles.length?'No preset covers the selected source sites. Create one in Metadata map → Mappings before queuing.':'Choose the authored preset for this transfer.'} <a className="underline underline-offset-4" href="/?view=mappings" target="_blank" rel="noopener">Manage mappings</a></FieldDescription></Field>;
}

export function MetadataMappings({panels}:{panels:Panel[]}){
  const [selected,select]=useState('');
  const panel=panels.find(item=>item.id===selected)??panels[0];
  const panelId=panel?.id??'';
  const [site,setSite]=useState(sourceCatalog[0]?.id??'local');
  const {resource:profiles,resolve}=useSiteMappings(panelId);
  const options=useResource<Options>('/metadata-mappings/options?panelId='+encodeURIComponent(panelId),!!panelId,0);
  const sync=options.refresh;
  useEffect(()=>{
    window.addEventListener('focus',sync);
    return ()=>window.removeEventListener('focus',sync);
  },[sync]);
  const platform=metadataPlatformForSite(site);
  const assigned=resolve(site);
  const choices=profiles.data?.profiles.filter(item=>item.panelId===panelId&&mappingCoversSite(item,site==='local'?'JableTV':site))??[];
  const [editing,setEditing]=useState<MetadataMappingProfile|null|undefined>();
  const [saving,setSaving]=useState(false);
  const fields=fieldsForMetadataPlatform(platform,assigned?.providers.length?assigned.providers:options.data?.providers.map(p=>p.id));
  async function assign(id:string){
    const profile=choices.find(p=>p.id===id);
    if(!profile)return;
    setSaving(true);
    try{
      await api('/metadata-mappings/'+id+'/default',{panelId,site,revision:profile.revision},'PUT');
      profiles.refresh();window.dispatchEvent(new Event('flow-refresh'));toast.success('Default mapping saved');
    }catch(error){toast.error((error as Error).message);}finally{setSaving(false);}
  }
  if(!panel)return <p role="status">Connect a destination in Connections to map its metadata.</p>;
  return <div className="flex min-w-0 flex-col gap-4">
    <Card><CardHeader><CardTitle>Destination and source</CardTitle><CardDescription>New transfers use the assigned map. A single compatible mapping is selected automatically. Existing jobs keep their saved fields.</CardDescription></CardHeader>
    <CardContent className="flex min-w-0 flex-col gap-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field><FieldLabel htmlFor="map-panel">Destination panel</FieldLabel><select id="map-panel" className="h-9 w-full min-w-0 rounded-md border bg-background px-2" value={panelId} onChange={e=>select(e.target.value)}>{panels.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></Field>
        <Field><FieldLabel htmlFor="map-site">Source website</FieldLabel><select id="map-site" className="h-9 w-full min-w-0 rounded-md border bg-background px-2" value={site} onChange={e=>setSite(e.target.value)}>{sourceCatalog.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}<option value="local">Local files</option></select></Field>
      </div>
      <Field><FieldLabel htmlFor="map-default">Default mapping</FieldLabel><select id="map-default" className="h-9 w-full min-w-0 rounded-md border bg-background px-2" value={assigned?.id??''} disabled={saving||!choices.length} onChange={e=>void assign(e.target.value)}><option disabled value="">{choices.length?'Select a default':'Create a mapping for this site'}</option>{choices.map(item=><option value={item.id} key={item.id}>{item.name}</option>)}</select></Field>
      <div className="flex flex-wrap gap-2"><Button onClick={()=>setEditing(null)}><Plus/>New mapping</Button><Button variant="outline" onClick={()=>{options.refresh();profiles.refresh();}}><RefreshCw/>Sync panel fields</Button>
      <Button asChild variant="outline"><a target="_blank" rel="noopener noreferrer" href={panel.origin+'/admin/settings?section=library-groups'}>Add or remove library groups</a></Button></div>
      <p className="text-xs text-muted-foreground">Group changes require the panel superadmin role. Fields refresh when you return here.</p>
      {options.error&&<p role="alert">{options.error.message}</p>}
      {options.data?.warnings?.map(w=><p key={w} role="alert">{w}</p>)}
      <div className="flex flex-wrap gap-2">{options.data?.targets.map(t=><Badge key={t.id} variant="secondary">{t.label}</Badge>)}</div>
    </CardContent></Card>
    <div className="overflow-hidden rounded-lg border bg-card">
      <h2 className="border-b p-3 text-sm font-semibold">{site==='local'?'JAV lookup':site} fields</h2>
      {fields.map(field=>{
        const rows=assigned?.mappings.filter(row=>row.source===field.id&&(!row.platform||row.platform===platform||row.platform==='common'&&!assigned.mappings.some(other=>other.platform===platform&&other.target===row.target)));
        return <div key={field.id} className="grid min-w-0 gap-2 border-b p-3 text-sm last:border-b-0 sm:grid-cols-2">
          <div className="min-w-0 break-words"><strong className="font-medium">{siteFieldLabel(site,field)}</strong> {siteFieldLabel(site,field)!==field.label&&<span className="text-xs text-muted-foreground">({field.label})</span>}<p className="text-xs text-muted-foreground">{field.originalName}</p></div>
          <div className="min-w-0 break-words">{rows?.length?rows.map(row=>options.data?.targets.find(t=>t.id===row.target)?.label??row.target).join(', '):<span className="text-xs text-muted-foreground">Unmapped</span>}</div>
        </div>;
      })}
    </div>
    {profiles.error&&<Alert variant="destructive"><AlertTitle>Mappings unavailable</AlertTitle><AlertDescription>{profiles.error.message}<Button variant="outline" size="sm" onClick={profiles.refresh}>Retry</Button></AlertDescription></Alert>}
    {!profiles.data&&!profiles.error&&<Skeleton className="h-36"/>}
    {profiles.data?.profiles.length===0&&<Card><CardHeader><CardTitle>No mappings configured</CardTitle><CardDescription>Create a preset, select its metadata providers and connect the fields you want to synchronize.</CardDescription></CardHeader></Card>}
    <div className="grid min-w-0 gap-3 lg:grid-cols-2">{choices.map(profile=><Card key={profile.id} size="sm"><CardHeader><div className="flex min-w-0 items-start justify-between gap-3"><div className="min-w-0"><CardTitle className="break-words">{profile.name}</CardTitle><CardDescription>{panels.find(panel=>panel.id===profile.panelId)?.name??'Unavailable panel'}</CardDescription></div><Button variant="outline" size="sm" onClick={()=>setEditing(profile)}>Edit</Button></div></CardHeader><CardContent className="flex flex-wrap gap-2"><Badge variant="secondary">{profile.system==='jav'?'JAV release lookup':profile.system==='source'?'Source website':'Route by source'}</Badge><Badge variant="outline">{profile.mappings.length} mapped fields</Badge>
      {profile.defaultSites?.map(siteId=><Badge key={siteId} variant="secondary">Default for {siteId}</Badge>)}
      {assigned?.id===profile.id&&!profile.defaultSites?.includes(site)&&<Button size="sm" variant="outline" disabled={saving} onClick={()=>void assign(profile.id)}>Keep as default for {site}</Button>}{profile.providers.length>0&&<span className="w-full break-words text-xs text-muted-foreground">{profile.providers.join(', ')}</span>}</CardContent></Card>)}</div>
    {editing!==undefined&&<MappingEditor key={editing?.id??'new'} initialSite={site} panels={[panel]} profile={editing} onClose={()=>setEditing(undefined)} onSaved={()=>{profiles.refresh();setEditing(undefined);window.dispatchEvent(new Event('flow-refresh'));}}/>}
  </div>;
}

function MappingEditor({initialSite,panels,profile,onClose,onSaved}:{initialSite:string;panels:Panel[];profile:MetadataMappingProfile|null;onClose:()=>void;onSaved:()=>void}){
  type Mapping=MetadataMappingProfile['mappings'][number];
  const initialPlatform=metadataPlatformForSite(initialSite);
  const [panelId,setPanelId]=useState(profile?.panelId??panels[0].id),[name,setName]=useState(profile?.name??initialSite);
  const [system,setSystem]=useState(profile?.system==='by-source'?'':profile?.system??(initialPlatform==='jav'?'jav':'source'));
  const [mode,setMode]=useState(profile?.platformMode??(profile?'':'selected')),[platforms,setPlatforms]=useState<MetadataPlatform[]>(profile?.platforms??(profile?profile.system==='jav'?['jav']:[]:[initialPlatform]));
  const [providers,setProviders]=useState<string[]>(profile?.providers??[]),[mappings,setMappings]=useState<Mapping[]>(profile?.mappings??[]);
  const [section,setSection]=useState<MetadataPlatform|'common'>(profile?'common':initialPlatform);
  const [busy,setBusy]=useState(false),[issue,setIssue]=useState('');
  const options=useResource<Options>('/metadata-mappings/options?panelId='+encodeURIComponent(panelId),!!panelId,0);
  const sourceSites=metadataPlatforms.filter(platform=>platform.id!=='jav');
  const activePlatforms=system==='jav'?(['jav'] as MetadataPlatform[]):platforms.filter(platform=>platform!=='jav');
  const activeRows=mappings.map((row,index)=>({row,index})).filter(({row})=>row.platform==='common'||!!row.platform&&activePlatforms.includes(row.platform));
  const activeSection=section==='common'||activePlatforms.includes(section)?section:'common';
  const visible=activeRows.filter(({row})=>row.platform===activeSection);
  const fields=activeSection==='common'?commonMetadataFields(activePlatforms,providers):fieldsForMetadataPlatform(activeSection,providers);
  const choicesFor=(platform:Mapping['platform'])=>platform==='common'?commonMetadataFields(activePlatforms,providers):platform?fieldsForMetadataPlatform(platform,providers):[];
  const invalid=!!options.data&&activeRows.some(({row})=>!choicesFor(row.platform).some(field=>field.id===row.source)||!options.data!.targets.some(target=>target.id===row.target)||!row.target.startsWith('group:')&&options.data!.targets.find(target=>target.id===row.target)?.type!==choicesFor(row.platform).find(field=>field.id===row.source)?.type);
  const changed=(index:number,key:'source'|'target'|'platform',value:string)=>setMappings(current=>current.map((row,i)=>i===index?{...row,[key]:value}:row) as Mapping[]);
  function selectMode(next:string){
    setMode(next);
    if(next==='all'){if(system==='jav')setProviders(options.data?.providers.map(provider=>provider.id)??[]);else setPlatforms(sourceSites.map(platform=>platform.id));}
  }
  async function save(event:FormEvent){
    event.preventDefault();if(busy)return;
    const rows=activeRows.map(({row})=>row);
    if(!panelId||!system||!mode||!options.data||invalid||!activePlatforms.length||!rows.length||rows.some(row=>!row.source||!row.target)||mappings.some(row=>!row.platform)){
      setIssue('Select your sites/providers, assign any legacy drafts and complete the field mappings.');return;
    }
    const missing=activePlatforms.filter(platform=>!rows.some(row=>row.platform==='common'||row.platform===platform));
    if(missing.length){setIssue('Add common or site-specific mappings for: '+missing.join(', '));return;}
    if(system==='jav'&&!providers.length){setIssue('Select at least one JAV metadata provider.');return;}
    setBusy(true);setIssue('');
    try{await api('/metadata-mappings'+(profile?'/'+profile.id:''),{name,panelId,system,contentType:'porn',platforms:activePlatforms,platformMode:mode,providers:system==='jav'?providers:[],mappings:rows,groupCatalogRevision:options.data.groupCatalogRevision,...(profile?{revision:profile.revision}:{})},profile?'PUT':'POST');toast.success('Metadata mapping saved');onSaved();}
    catch(error){setIssue(error instanceof Error?error.message:'The mapping could not be saved.');}finally{setBusy(false);}
  }
  return <Dialog open onOpenChange={open=>!open&&!busy&&onClose()}><DialogContent className="max-h-[92svh] overflow-y-auto sm:max-w-3xl">
    <DialogHeader><DialogTitle>{profile?'Edit metadata mapping':'Create metadata mapping'}</DialogTitle><DialogDescription>Select your metadata platforms, then author common mappings and site-specific overrides. Queued transfers retain their saved revision.</DialogDescription></DialogHeader>
    <form id="metadata-mapping-editor" onSubmit={save}><fieldset disabled={busy} className="min-w-0"><FieldGroup>
      <FieldGroup className="grid gap-3 sm:grid-cols-2"><Field><FieldLabel htmlFor="mapping-name">Name</FieldLabel><Input id="mapping-name" value={name} onChange={event=>setName(event.target.value)} required maxLength={120}/></Field><Field><FieldLabel htmlFor="mapping-panel">Destination panel</FieldLabel><Select value={panelId} disabled={!!profile} onValueChange={setPanelId}><SelectTrigger id="mapping-panel" className="w-full"><SelectValue placeholder="Choose a panel"/></SelectTrigger><SelectContent><SelectGroup>{panels.map(panel=><SelectItem key={panel.id} value={panel.id}>{panel.name}</SelectItem>)}</SelectGroup></SelectContent></Select></Field></FieldGroup>
      <FieldGroup className="grid gap-3 sm:grid-cols-2"><Field><FieldLabel htmlFor="mapping-provider">Metadata provider</FieldLabel><Select value={system} onValueChange={value=>{setSystem(value);setMode('');setSection('common');setPlatforms(value==='jav'?['jav']:[]);}}><SelectTrigger id="mapping-provider"><SelectValue placeholder="Choose JAV or Other websites"/></SelectTrigger><SelectContent><SelectGroup><SelectLabel>Porn</SelectLabel><SelectItem value="jav">JAV</SelectItem><SelectItem value="source">Other websites</SelectItem></SelectGroup></SelectContent></Select></Field><Field><FieldLabel htmlFor="mapping-sites-mode">{system==='jav'?'JAV providers':'Websites'}</FieldLabel><Select value={mode} disabled={!system||!options.data} onValueChange={selectMode}><SelectTrigger id="mapping-sites-mode"><SelectValue placeholder="Choose All or Specific"/></SelectTrigger><SelectContent><SelectGroup><SelectItem value="all">All</SelectItem><SelectItem value="selected">Specific</SelectItem></SelectGroup></SelectContent></Select></Field></FieldGroup>
      {options.error&&<Alert variant="destructive"><AlertTitle>Panel fields unavailable</AlertTitle><AlertDescription>{options.error.message}<Button type="button" variant="outline" size="sm" onClick={options.refresh}>Retry field discovery</Button></AlertDescription></Alert>}
      {panelId&&!options.data&&!options.error&&<Skeleton className="h-24"/>}
      {!!system&&!!mode&&<FieldSet><FieldLegend>{system==='jav'?'JAV metadata providers':'Source websites'}</FieldLegend><FieldDescription>{system==='jav'?'Release-code lookup uses only your selected catalogs.':'Each source collects metadata from its own exact video page.'}</FieldDescription><FieldGroup className="grid gap-2 sm:grid-cols-3">
        {(system==='jav'?options.data?.providers??[]:sourceSites).map(value=><Field key={value.id} orientation="horizontal"><Checkbox id={'platform-'+value.id} checked={system==='jav'?providers.includes(value.id):platforms.includes(value.id as MetadataPlatform)} onCheckedChange={checked=>{setMode('selected');if(system==='jav')setProviders(current=>checked?[...current,value.id]:current.filter(id=>id!==value.id));else setPlatforms(current=>checked?[...current,value.id as MetadataPlatform]:current.filter(id=>id!==value.id));}}/><FieldLabel htmlFor={'platform-'+value.id}>{value.label}</FieldLabel></Field>)}
      </FieldGroup></FieldSet>}
      {options.data&&<>
        {!options.data.targets.length&&<Alert><AlertTitle>No Panel destinations advertised</AlertTitle><AlertDescription>This panel did not provide mappable built-in fields or video groups. Retry discovery and check its integration capabilities.</AlertDescription></Alert>}
        {mappings.some(row=>!row.platform)&&<FieldSet><FieldLegend>Assign existing draft mappings</FieldLegend><FieldDescription>Choose which selected site owns each earlier mapping. Destinations are preserved.</FieldDescription>{mappings.map((row,index)=>!row.platform&&<Field key={index}><FieldLabel>{row.source} to {row.target}</FieldLabel><Select onValueChange={value=>changed(index,'platform',value)}><SelectTrigger><SelectValue placeholder="Assign to common or a site"/></SelectTrigger><SelectContent><SelectGroup><SelectItem value="common">Common fields</SelectItem>{activePlatforms.map(id=><SelectItem key={id} value={id}>{metadataPlatforms.find(platform=>platform.id===id)?.label}</SelectItem>)}</SelectGroup></SelectContent></Select></Field>)}</FieldSet>}
        {activePlatforms.length>0&&!!mode&&<FieldSet>
          <FieldLegend>Field mappings</FieldLegend><FieldDescription>Common mappings apply to every selected site. A site-specific mapping overrides the same Panel destination only for that site. Missing source values remain visible for review.</FieldDescription>
          <Field><FieldLabel htmlFor="mapping-section">Mapping section</FieldLabel><Select value={activeSection} onValueChange={value=>setSection(value as MetadataPlatform|'common')}><SelectTrigger id="mapping-section"><SelectValue/></SelectTrigger><SelectContent><SelectGroup><SelectItem value="common">Common fields</SelectItem>{activePlatforms.map(id=><SelectItem key={id} value={id}>{metadataPlatforms.find(platform=>platform.id===id)?.label} · site-specific</SelectItem>)}</SelectGroup></SelectContent></Select></Field>
          <p className="text-xs text-muted-foreground">Only supported fields are listed. Individual videos can omit optional values. Leave a field unmapped to skip it.</p>
          {!fields.length&&<p role="status">Select providers to see available metadata.</p>}
          {fields.map(field=>{
            const selected=visible.filter(({row})=>row.source===field.id);
            const label=siteFieldLabel(activeSection==='jav'||activeSection==='common'&&activePlatforms.length===1?initialSite:activeSection,field);
            const targets=options.data!.targets.filter(t=>t.id.startsWith('group:')||field.type===t.type);
            const available=targets.filter(t=>!visible.some(({row})=>row.target===t.id));
            const inherited=activeSection==='common'?[]:activeRows.filter(({row})=>row.platform==='common'&&row.source===field.id&&!visible.some(v=>v.row.target===row.target));
            return <div key={field.id} className="grid min-w-0 items-start gap-3 border-t pt-3 sm:grid-cols-2">
              <div className="min-w-0 break-words text-sm"><strong className="font-medium">{label}</strong>
                <p className="text-xs text-muted-foreground">{activeSection==='common'?activePlatforms.map(platform=>platform+' / '+fieldsForMetadataPlatform(platform,providers).find(f=>f.id===field.id)?.originalName).join(', '):field.originalName}</p>
                {field.providers&&<p className="text-xs text-muted-foreground">{field.providers.join(', ')}</p>}
                {inherited.map(({row})=><Badge key={row.target} variant="secondary">Shared / {targets.find(t=>t.id===row.target)?.label??row.target}</Badge>)}
              </div>
              <div className="flex min-w-0 flex-col gap-2">
                {selected.map(({row,index})=><div className="flex min-w-0 gap-1" key={index}>
                  <select className="h-9 w-full min-w-0 rounded-md border bg-background px-2 text-sm" aria-label={label+' destination'} value={row.target} onChange={e=>changed(index,'target',e.target.value)}>
                    {!targets.some(t=>t.id===row.target)&&<option disabled value={row.target}>Unavailable / {row.target}</option>}
                    {targets.filter(t=>t.id===row.target||available.includes(t)).map(t=><option key={t.id} value={t.id}>{t.label}</option>)}
                  </select>
                  <Button type="button" variant="ghost" size="icon" aria-label={'Unmap '+label+' from '+row.target} onClick={()=>setMappings(current=>current.filter((_,i)=>i!==index))}><Trash2/></Button>
                </div>)}
                {(!selected.length||available.length>0)&&<select aria-label={'Map '+label} className="h-9 w-full min-w-0 rounded-md border bg-background px-2 text-sm" value="" disabled={!available.length||mappings.length>=100}
                  onChange={e=>{const target=e.target.value;if(target)setMappings(current=>[...current,{source:field.id,target,platform:activeSection}]);}}>
                  <option value="">{!available.length?'No compatible destination':selected.length?'Additional destination':inherited.length?'Override or add destination':'Unmapped'}</option>
                  {available.map(t=><option key={t.id} value={t.id}>{t.label}</option>)}
                </select>}
              </div>
            </div>;
          })}
          {visible.filter(({row})=>!fields.some(f=>f.id===row.source)).map(({row,index})=><Button type="button" key={index} variant="outline" onClick={()=>setMappings(current=>current.filter((_,i)=>i!==index))}>Remove unsupported field {row.source}</Button>)}
        </FieldSet>}
        {invalid&&<Alert variant="destructive"><AlertTitle>Review unavailable fields</AlertTitle><AlertDescription>A saved source or destination is unsupported or incompatible. Your draft is preserved.</AlertDescription></Alert>}
        {options.data.warnings?.map(warning=><p key={warning} className="text-xs text-muted-foreground">{warning}</p>)}{options.data.unavailableTargets?.map(target=><p key={target.id} className="text-xs text-muted-foreground">{target.reason}</p>)}
        <Button type="button" variant="ghost" size="sm" className="self-start" onClick={options.refresh}><RefreshCw data-icon="inline-start"/>Refresh panel fields</Button>
      </>}
      {issue&&<Alert variant="destructive"><AlertTitle>Mapping not saved</AlertTitle><AlertDescription>{issue}</AlertDescription></Alert>}
    </FieldGroup></fieldset></form>
    <DialogFooter>{profile&&<AlertDialog><AlertDialogTrigger asChild><Button variant="ghost" disabled={busy} className="mr-auto"><Trash2 data-icon="inline-start"/>Delete preset</Button></AlertDialogTrigger><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>Delete this mapping preset?</AlertDialogTitle><AlertDialogDescription>Queued transfers keep their saved mapping. Reassign configurations and watchers before deletion.</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>Cancel</AlertDialogCancel><AlertDialogAction onClick={async()=>{setBusy(true);setIssue('');try{await api('/metadata-mappings/'+profile.id,{revision:profile.revision},'DELETE');onSaved();}catch(error){setIssue(error instanceof Error?error.message:'The preset could not be deleted.');}finally{setBusy(false);}}}>Delete preset</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>}<Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button><Button form="metadata-mapping-editor" disabled={busy||!options.data}>{busy?'Saving...':'Save mapping'}</Button></DialogFooter>
  </DialogContent></Dialog>;
}
