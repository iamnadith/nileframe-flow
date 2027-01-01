'use client';

import {useState} from 'react';
import {mappingCoversSite} from '@/lib/metadata-platforms';
import {mappingLink,selectedProfile,siteName,type MetadataMappingProfile} from '@/lib/mapping-editor';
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
  function options(site:string){
    return (resource.data?.profiles??[]).filter(profile=>profile.panelId===panelId&&mappingCoversSite(profile,site));
  }
  function resolve(site:string,id?:string){
    return selectedProfile(options(site),site,id);
  }
  return {resolve,options,resource,panelId};
}

export function AssignedMappings({sites,lookup,selections,onSelect}:{sites:string[];lookup:ReturnType<typeof useSiteMappings>;selections:Record<string,string>;onSelect:(site:string,id:string)=>void}){
  return <div className="flex min-w-0 flex-col gap-1 text-xs">
    <span className="font-medium">Metadata mapping by source and destination panel</span>
    {lookup.resource.error?<span role="alert">{lookup.resource.error.message}</span>:sites.map(site=>{
      const options=lookup.options(site),resolved=lookup.resolve(site,selections[site]);
      return <Field key={site} className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(10rem,1.5fr)] items-center gap-2">
        <FieldLabel htmlFor={'browse-mapping-'+site} className="min-w-0 break-words">{siteName(site)}</FieldLabel>
        <Select value={resolved?.id??''} onValueChange={id=>onSelect(site,id)} disabled={!lookup.resource.data||!options.length}>
          <SelectTrigger id={'browse-mapping-'+site} className="h-8 min-w-0"><SelectValue placeholder="Choose a mapping"/></SelectTrigger>
          <SelectContent position="popper" align="end" collisionPadding={12} className="w-(--radix-select-trigger-width)">
            <SelectGroup>{options.map(profile=><SelectItem key={profile.id} value={profile.id}>{profile.name}{profile.defaultSites?.includes(site)?' · default':''}</SelectItem>)}</SelectGroup>
          </SelectContent>
        </Select>
        {!options.length&&lookup.resource.data&&<span className="col-span-2 text-muted-foreground">No saved mapping covers this source. <a className="underline underline-offset-4" href={mappingLink(lookup.panelId,site)} target="_blank" rel="noopener">Add mapping</a></span>}
      </Field>;
    })}
    <p className="text-muted-foreground">Destination panel: {lookup.panelId}. Choose a saved mapping for each selected source.</p>
  </div>;
}

export function MetadataMappingSelect({panelId,value,onChange,disabled,id='metadata-mapping',siteId,siteIds}:{panelId:string;value:string;onChange:(value:string)=>void;disabled?:boolean;id?:string;siteId?:string;siteIds?:string[]}){
  const resource=useResource<{profiles:MetadataMappingProfile[]}>('/metadata-mappings?panelId='+encodeURIComponent(panelId),!!panelId,30000);
  const requested=siteIds??(siteId?[siteId]:[]),profiles=resource.data?.profiles.filter(profile=>requested.every(site=>mappingCoversSite(profile,site==='local'?'JableTV':site)))??[];
  return <Field><FieldLabel htmlFor={id}>Metadata mapping</FieldLabel><Select value={profiles.some(profile=>profile.id===value)?value:''} onValueChange={onChange} disabled={disabled||!panelId||!resource.data}><SelectTrigger id={id} className="w-full"><SelectValue placeholder="Choose a mapping preset"/></SelectTrigger><SelectContent position="popper" align="start" collisionPadding={12} className="w-(--radix-select-trigger-width)"><SelectGroup>{profiles.map(profile=><SelectItem key={profile.id} value={profile.id}>{profile.name}</SelectItem>)}</SelectGroup></SelectContent></Select><FieldDescription>{resource.error?resource.error.message:resource.data&&!profiles.length?'No preset covers the selected source sites. Use Add mapping before queuing.':'Choose the authored preset for this transfer.'} <a className="underline underline-offset-4" href={mappingLink(panelId,requested.length===1?requested[0]:undefined)} target="_blank" rel="noopener">Manage mappings</a></FieldDescription></Field>;
}
