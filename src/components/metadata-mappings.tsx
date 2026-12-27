'use client';

import {useState,type FormEvent} from 'react';
import {Plus,Trash2,RefreshCw,ArrowRight} from 'lucide-react';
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
import {Select,SelectTrigger,SelectValue,SelectContent,SelectGroup,SelectItem} from './ui/select';
import {Skeleton} from './ui/skeleton';

export type MetadataMappingProfile={id:string;name:string;panelId:string;revision:number;system:'jav'|'source'|'by-source';providers:string[];mappings:{source:string;target:string}[];groupCatalogRevision:number|null};
type Option={id:string;label:string;type?:string};
type Options={sources:Option[];targets:Option[];providers:Option[];systems:Option[];groupCatalogRevision:number|null;warnings?:string[];unavailableTargets?:{id:string;reason:string}[]};

export function MediaMetadataMapping({jobId,onSaved}:{jobId:string;onSaved:()=>void}){
  const current=useResource<{panel_id:string;metadata_version:number;metadata_mapping_revision:number;snapshot:MetadataMappingProfile|null}>('/jobs/'+jobId+'/metadata-mapping',true,0);
  const [selected,setSelected]=useState(''),[busy,setBusy]=useState(false),[issue,setIssue]=useState('');
  async function save(){
    if(!current.data||!selected||busy)return;setBusy(true);setIssue('');
    try{await api('/jobs/'+jobId+'/metadata-mapping',{metadataMappingId:selected,expectedVersion:current.data.metadata_version,expectedMappingRevision:current.data.metadata_mapping_revision},'PUT');current.refresh();setSelected('');onSaved();toast.success('Metadata mapping assigned');}
    catch(error){setIssue(error instanceof Error?error.message:'The mapping could not be assigned.');}finally{setBusy(false);}
  }
  return <section className="flex min-w-0 flex-col gap-3 rounded-md border p-3" aria-label="Media metadata mapping"><div><h3 className="text-sm font-medium">Metadata mapping</h3><p className="text-xs text-muted-foreground">{current.data?.snapshot?current.data.snapshot.name+' · saved revision '+current.data.snapshot.revision:'Choose a preset to enable metadata lookup and synchronization for this media.'}</p></div>{current.data&&<><MetadataMappingSelect panelId={current.data.panel_id} value={selected} onChange={setSelected} disabled={busy} id={'media-mapping-'+jobId}/><Button variant="outline" size="sm" className="self-start" disabled={!selected||busy} onClick={save}>{busy?'Saving…':'Use this mapping'}</Button></>}{(issue||current.error)&&<p role="alert" className="text-xs text-destructive">{issue||current.error?.message}</p>}</section>;
}

export function WatcherMetadataMapping({id,panelId,onSaved}:{id:string;panelId:string;onSaved:()=>void}){
  const [open,setOpen]=useState(false),[selected,setSelected]=useState(''),[busy,setBusy]=useState(false),[issue,setIssue]=useState('');
  return <Dialog open={open} onOpenChange={value=>!busy&&setOpen(value)}><Button variant="ghost" size="sm" onClick={()=>setOpen(true)}>Mapping</Button><DialogContent><DialogHeader><DialogTitle>Watcher metadata mapping</DialogTitle><DialogDescription>Applies to future discoveries. Existing transfers keep their saved mappings.</DialogDescription></DialogHeader><MetadataMappingSelect panelId={panelId} value={selected} onChange={setSelected} disabled={busy} id={'watcher-mapping-'+id}/>{issue&&<p role="alert" className="text-xs text-destructive">{issue}</p>}<DialogFooter><Button variant="outline" disabled={busy} onClick={()=>setOpen(false)}>Cancel</Button><Button disabled={!selected||busy} onClick={async()=>{setBusy(true);setIssue('');try{await api('/watchers/'+id+'/metadata-mapping',{metadataMappingId:selected},'PUT');onSaved();setOpen(false);}catch(error){setIssue(error instanceof Error?error.message:'The mapping could not be saved.');}finally{setBusy(false);}}}>Save mapping</Button></DialogFooter></DialogContent></Dialog>;
}

/** An explicit operator choice; a single available preset is never auto-selected. */
export function MetadataMappingSelect({panelId,value,onChange,disabled,id='metadata-mapping'}:{panelId:string;value:string;onChange:(value:string)=>void;disabled?:boolean;id?:string}){
  const resource=useResource<{profiles:MetadataMappingProfile[]}>('/metadata-mappings?panelId='+encodeURIComponent(panelId),!!panelId,30000);
  return <Field><FieldLabel htmlFor={id}>Metadata mapping</FieldLabel><Select value={value} onValueChange={onChange} disabled={disabled||!panelId||!resource.data}><SelectTrigger id={id} className="w-full"><SelectValue placeholder="Choose a mapping preset"/></SelectTrigger><SelectContent><SelectGroup>{resource.data?.profiles.map(profile=><SelectItem key={profile.id} value={profile.id}>{profile.name}</SelectItem>)}</SelectGroup></SelectContent></Select><FieldDescription>{resource.error?resource.error.message:resource.data&&!resource.data.profiles.length?'Create a preset in Metadata → Mappings before queuing.':'Choose the metadata system and authored field mappings for this transfer.'} <a className="underline underline-offset-4" href="/?view=metadata&tab=mappings" target="_blank" rel="noopener">Manage mappings</a></FieldDescription></Field>;
}

export function MetadataMappings({panels}:{panels:Panel[]}){
  const profiles=useResource<{profiles:MetadataMappingProfile[]}>('/metadata-mappings',true,15000);
  const [editing,setEditing]=useState<MetadataMappingProfile|null|undefined>();
  return <div className="flex min-w-0 flex-col gap-4"><div className="flex flex-wrap items-center justify-between gap-3"><p className="max-w-2xl text-sm text-muted-foreground">Reusable metadata systems and field mappings. Each transfer chooses a preset; unselected fields stay in Flow.</p><Button onClick={()=>setEditing(null)} disabled={!panels.length}><Plus data-icon="inline-start"/>New mapping</Button></div>
    {profiles.error&&<Alert variant="destructive"><AlertTitle>Mappings unavailable</AlertTitle><AlertDescription>{profiles.error.message}<Button variant="outline" size="sm" onClick={profiles.refresh}>Retry</Button></AlertDescription></Alert>}
    {!profiles.data&&!profiles.error&&<Skeleton className="h-36"/>}
    {profiles.data?.profiles.length===0&&<Card><CardHeader><CardTitle>No mappings configured</CardTitle><CardDescription>Create a preset, select its metadata providers and connect the fields you want to synchronize.</CardDescription></CardHeader></Card>}
    <div className="grid min-w-0 gap-3 lg:grid-cols-2">{profiles.data?.profiles.map(profile=><Card key={profile.id} size="sm"><CardHeader><div className="flex min-w-0 items-start justify-between gap-3"><div className="min-w-0"><CardTitle className="break-words">{profile.name}</CardTitle><CardDescription>{panels.find(panel=>panel.id===profile.panelId)?.name??'Unavailable panel'}</CardDescription></div><Button variant="outline" size="sm" onClick={()=>setEditing(profile)}>Edit</Button></div></CardHeader><CardContent className="flex flex-wrap gap-2"><Badge variant="secondary">{profile.system==='jav'?'JAV release lookup':profile.system==='source'?'Source website':'Route by source'}</Badge><Badge variant="outline">{profile.mappings.length} mapped fields</Badge>{profile.providers.length>0&&<span className="w-full break-words text-xs text-muted-foreground">{profile.providers.join(', ')}</span>}</CardContent></Card>)}</div>
    {editing!==undefined&&<MappingEditor key={editing?.id??'new'} panels={panels} profile={editing} onClose={()=>setEditing(undefined)} onSaved={()=>{profiles.refresh();setEditing(undefined);window.dispatchEvent(new Event('flow-refresh'));}}/>}
  </div>;
}

function MappingEditor({panels,profile,onClose,onSaved}:{panels:Panel[];profile:MetadataMappingProfile|null;onClose:()=>void;onSaved:()=>void}){
  const [panelId,setPanelId]=useState(profile?.panelId??''),[name,setName]=useState(profile?.name??''),[system,setSystem]=useState(profile?.system??'');
  const [providers,setProviders]=useState<string[]>(profile?.providers??[]),[mappings,setMappings]=useState(profile?.mappings??[]);
  const [busy,setBusy]=useState(false),[issue,setIssue]=useState('');
  const options=useResource<Options>('/metadata-mappings/options?panelId='+encodeURIComponent(panelId),!!panelId,0);
  const changed=(index:number,key:'source'|'target',value:string)=>setMappings(current=>current.map((row,i)=>i===index?{...row,[key]:value}:row));
  const invalid=!!options.data&&mappings.some(row=>!options.data!.sources.some(value=>value.id===row.source)||!options.data!.targets.some(value=>value.id===row.target));
  async function save(event:FormEvent){
    event.preventDefault();if(busy)return;
    if(!panelId||!system||!options.data||invalid||!mappings.length||mappings.some(row=>!row.source||!row.target)){setIssue('Choose a system and complete every field mapping using the current panel catalog.');return;}
    if(system!=='source'&&!providers.length){setIssue('Select at least one JAV metadata provider.');return;}
    setBusy(true);setIssue('');
    try{await api('/metadata-mappings'+(profile?'/'+profile.id:''),{name,panelId,system,providers:system==='source'?[]:providers,mappings,groupCatalogRevision:options.data.groupCatalogRevision,...(profile?{revision:profile.revision}:{})},profile?'PUT':'POST');toast.success('Metadata mapping saved');onSaved();}
    catch(error){setIssue(error instanceof Error?error.message:'The mapping could not be saved.');}finally{setBusy(false);}
  }
  return <Dialog open onOpenChange={open=>!open&&!busy&&onClose()}><DialogContent className="max-h-[92svh] overflow-y-auto sm:max-w-3xl"><DialogHeader><DialogTitle>{profile?'Edit metadata mapping':'Create metadata mapping'}</DialogTitle><DialogDescription>Only your selected fields will be synchronized. Queued transfers retain their saved mapping revision.</DialogDescription></DialogHeader>
    <form id="metadata-mapping-editor" onSubmit={save}><fieldset disabled={busy} className="min-w-0"><FieldGroup>
      <FieldGroup className="grid gap-3 sm:grid-cols-2"><Field><FieldLabel htmlFor="mapping-name">Name</FieldLabel><Input id="mapping-name" value={name} onChange={event=>setName(event.target.value)} required maxLength={120}/></Field><Field><FieldLabel htmlFor="mapping-panel">Destination panel</FieldLabel><Select value={panelId} disabled={!!profile} onValueChange={value=>{setPanelId(value);setMappings([]);}}><SelectTrigger id="mapping-panel" className="w-full"><SelectValue placeholder="Choose a panel"/></SelectTrigger><SelectContent><SelectGroup>{panels.map(panel=><SelectItem key={panel.id} value={panel.id}>{panel.name}</SelectItem>)}</SelectGroup></SelectContent></Select></Field></FieldGroup>
      {options.error&&<Alert variant="destructive"><AlertTitle>Panel fields unavailable</AlertTitle><AlertDescription>{options.error.message}<Button type="button" variant="outline" size="sm" onClick={options.refresh}>Retry field discovery</Button></AlertDescription></Alert>}
      {panelId&&!options.data&&!options.error&&<Skeleton className="h-24"/>}
      {options.data&&<><Field><FieldLabel htmlFor="mapping-system">Metadata system</FieldLabel><Select value={system} onValueChange={setSystem}><SelectTrigger id="mapping-system" className="w-full"><SelectValue placeholder="Choose a metadata system"/></SelectTrigger><SelectContent><SelectGroup>{options.data.systems.map(value=><SelectItem key={value.id} value={value.id}>{value.label}</SelectItem>)}</SelectGroup></SelectContent></Select><FieldDescription>JAV lookup uses a verified Release code. Source website reads the exact video page. Route by source supports both.</FieldDescription></Field>
      {system&&system!=='source'&&<FieldSet><FieldLegend>JAV metadata providers</FieldLegend><FieldDescription>Only selected catalogs are queried. A source may omit uncredited cast or other fields.</FieldDescription><FieldGroup className="grid gap-2 sm:grid-cols-3">{options.data.providers.map(value=><Field key={value.id} orientation="horizontal"><Checkbox id={'provider-'+value.id} checked={providers.includes(value.id)} onCheckedChange={checked=>setProviders(current=>checked?[...current,value.id]:current.filter(id=>id!==value.id))}/><FieldLabel htmlFor={'provider-'+value.id}>{value.label}</FieldLabel></Field>)}</FieldGroup></FieldSet>}
      <FieldSet><div className="flex flex-wrap items-center justify-between gap-2"><FieldLegend>Field mappings</FieldLegend><Button type="button" variant="outline" size="sm" disabled={mappings.length>=40} onClick={()=>setMappings(current=>[...current,{source:'',target:''}])}><Plus data-icon="inline-start"/>Add field</Button></div><FieldDescription>Choose both ends explicitly. Available destinations come from this panel, including its enabled video groups.</FieldDescription>
        <FieldGroup>{mappings.map((row,index)=><FieldGroup key={index} className="grid items-end gap-2 rounded-md border p-3 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_auto]"><Field><FieldLabel htmlFor={'source-field-'+index}>Source field</FieldLabel><Select value={row.source} onValueChange={value=>changed(index,'source',value)}><SelectTrigger id={'source-field-'+index} className="w-full"><SelectValue placeholder="Choose source"/></SelectTrigger><SelectContent><SelectGroup>{options.data!.sources.map(value=><SelectItem key={value.id} value={value.id}>{value.label}</SelectItem>)}</SelectGroup></SelectContent></Select></Field><ArrowRight className="hidden size-4 self-center text-muted-foreground sm:block"/><Field><FieldLabel htmlFor={'target-field-'+index}>Panel field</FieldLabel><Select value={row.target} onValueChange={value=>changed(index,'target',value)}><SelectTrigger id={'target-field-'+index} className="w-full"><SelectValue placeholder="Choose destination"/></SelectTrigger><SelectContent><SelectGroup>{options.data!.targets.filter(value=>value.id.startsWith('group:')||value.type===options.data!.sources.find(source=>source.id===row.source)?.type).map(value=><SelectItem key={value.id} value={value.id}>{value.label}</SelectItem>)}</SelectGroup></SelectContent></Select></Field><Button type="button" variant="ghost" size="icon" aria-label={'Remove mapping '+(index+1)} onClick={()=>setMappings(current=>current.filter((_,i)=>i!==index))}><Trash2/></Button></FieldGroup>)}</FieldGroup>
      </FieldSet>{invalid&&<Alert variant="destructive"><AlertTitle>Review unavailable fields</AlertTitle><AlertDescription>A saved field is no longer available. Your draft is preserved; choose a current destination before saving.</AlertDescription></Alert>}{options.data.warnings?.map(warning=><p key={warning} className="text-xs text-muted-foreground">{warning}</p>)}
      {options.data.unavailableTargets?.map(target=><p key={target.id} className="text-xs text-muted-foreground">{target.reason}</p>)}<Button type="button" variant="ghost" size="sm" className="self-start" onClick={options.refresh}><RefreshCw data-icon="inline-start"/>Refresh panel fields</Button></>}
      {issue&&<Alert variant="destructive"><AlertTitle>Mapping not saved</AlertTitle><AlertDescription>{issue}</AlertDescription></Alert>}
    </FieldGroup></fieldset></form><DialogFooter>{profile&&<AlertDialog><AlertDialogTrigger asChild><Button variant="ghost" disabled={busy} className="mr-auto"><Trash2 data-icon="inline-start"/>Delete preset</Button></AlertDialogTrigger><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>Delete this mapping preset?</AlertDialogTitle><AlertDialogDescription>Queued transfers keep their saved mapping. A preset selected by a configuration or watcher must be reassigned before deletion.</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>Cancel</AlertDialogCancel><AlertDialogAction onClick={async()=>{setBusy(true);setIssue('');try{await api('/metadata-mappings/'+profile.id,{revision:profile.revision},'DELETE');onSaved();}catch(error){setIssue(error instanceof Error?error.message:'The preset could not be deleted.');}finally{setBusy(false);}}}>Delete preset</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>}<Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button><Button form="metadata-mapping-editor" disabled={busy||!options.data}>{busy?'Saving…':'Save mapping'}</Button></DialogFooter>
  </DialogContent></Dialog>;
}
