'use client';

import {useState} from 'react';
import {mappingCoversSite} from '@/lib/metadata-platforms';
import {assignedProfile,mappingLink,siteName,type MetadataMappingProfile} from '@/lib/mapping-editor';
import {toast} from 'sonner';
import {api,useResource} from '@/lib/api';
import {Button} from './ui/button';
import {Dialog,DialogContent,DialogHeader,DialogTitle,DialogDescription,DialogFooter} from './ui/dialog';
import {Field,FieldLabel,FieldDescription} from './ui/field';
import {Select,SelectTrigger,SelectValue,SelectContent,SelectGroup,SelectItem} from './ui/select';

export type {MetadataMappingProfile} from '@/lib/mapping-editor';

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

/** Use a site default or the only compatible profile. Never guess between several. */
export function useSiteMappings(panelId:string,enabled=true){
  const resource=useResource<{profiles:MetadataMappingProfile[]}>('/metadata-mappings?panelId='+encodeURIComponent(panelId),enabled&&!!panelId,30000);
  function resolve(site:string){
    return assignedProfile(resource.data?.profiles.filter(p=>p.panelId===panelId)??[],site);
  }
  return {resolve,resource,panelId};
}

export function AssignedMappings({sites,lookup}:{sites:string[];lookup:ReturnType<typeof useSiteMappings>}){
  return <div className="flex min-w-0 flex-col gap-1 text-xs">
    <span className="font-medium">Metadata map</span>
    {lookup.resource.error?<span role="alert">{lookup.resource.error.message}</span>:sites.map(site=><p key={site} className="break-words text-muted-foreground">{siteName(site)} / {lookup.resolve(site)?.name??(lookup.resource.data?'Mapping required':'Waiting for panel')}</p>)}
    <a className="w-fit underline underline-offset-4" href={mappingLink(lookup.panelId,sites.length===1?sites[0]:undefined)} target="_blank" rel="noopener">Manage mappings</a>
  </div>;
}

export function MetadataMappingSelect({panelId,value,onChange,disabled,id='metadata-mapping',siteId,siteIds}:{panelId:string;value:string;onChange:(value:string)=>void;disabled?:boolean;id?:string;siteId?:string;siteIds?:string[]}){
  const resource=useResource<{profiles:MetadataMappingProfile[]}>('/metadata-mappings?panelId='+encodeURIComponent(panelId),!!panelId,30000);
  const requested=siteIds??(siteId?[siteId]:[]),profiles=resource.data?.profiles.filter(profile=>requested.every(site=>mappingCoversSite(profile,site==='local'?'JableTV':site)))??[];
  return <Field><FieldLabel htmlFor={id}>Metadata mapping</FieldLabel><Select value={profiles.some(profile=>profile.id===value)?value:''} onValueChange={onChange} disabled={disabled||!panelId||!resource.data}><SelectTrigger id={id} className="w-full"><SelectValue placeholder="Choose a mapping preset"/></SelectTrigger><SelectContent position="popper" align="start" collisionPadding={12} className="w-(--radix-select-trigger-width)"><SelectGroup>{profiles.map(profile=><SelectItem key={profile.id} value={profile.id}>{profile.name}</SelectItem>)}</SelectGroup></SelectContent></Select><FieldDescription>{resource.error?resource.error.message:resource.data&&!profiles.length?'No preset covers the selected source sites. Use Add mapping before queuing.':'Choose the authored preset for this transfer.'} <a className="underline underline-offset-4" href={mappingLink(panelId,requested.length===1?requested[0]:undefined)} target="_blank" rel="noopener">Manage mappings</a></FieldDescription></Field>;
}
