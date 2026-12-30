'use client';

import {useEffect,useState} from 'react';
import Link from 'next/link';
import {ArrowRight,Check,ChevronRight,ExternalLink,Network,Pencil,Plus,RefreshCw,Trash2} from 'lucide-react';
import {toast} from 'sonner';
import {api,useResource,type Panel} from '@/lib/api';
import {effectiveMapping,fieldsForMetadataPlatform,mappingCoversSite,metadataPlatformForSite,siteFieldLabel} from '@/lib/metadata-platforms';
import {
  assignedProfile,coveredSites,mappingLink,mappingSites,nextMapSite,siteName,
  type MappingOptions,type MetadataMappingProfile,
} from '@/lib/mapping-editor';
import {Alert,AlertDescription,AlertTitle} from './ui/alert';
import {AlertDialog,AlertDialogAction,AlertDialogCancel,AlertDialogContent,AlertDialogDescription,AlertDialogFooter,AlertDialogHeader,AlertDialogTitle,AlertDialogTrigger} from './ui/alert-dialog';
import {Badge} from './ui/badge';
import {Button} from './ui/button';
import {Card,CardContent,CardDescription,CardHeader,CardTitle} from './ui/card';
import {Empty,EmptyHeader,EmptyDescription,EmptyMedia,EmptyTitle} from './ui/empty';
import {Field,FieldGroup,FieldLabel} from './ui/field';
import {Select,SelectContent,SelectGroup,SelectItem,SelectTrigger,SelectValue} from './ui/select';
import {Skeleton} from './ui/skeleton';
import {MappingEditor} from './metadata-mapping-editor';

function choose(panel:string,site='',id=''){
  history.replaceState(history.state,'',mappingLink(panel,site,id));
  window.dispatchEvent(new Event('flow-navigation'));
}
function Picker({id,label,items,value,onChange,disabled}:{id:string;label:string;items:{id:string;name:string}[];value:string;onChange:(value:string)=>void;disabled:boolean}){
  return <Field className="min-w-0 gap-1.5"><FieldLabel htmlFor={id}>{label}</FieldLabel>
    <Select value={value} onValueChange={onChange} disabled={disabled}>
      <SelectTrigger id={id} className="w-full min-w-0 [&_[data-slot=select-value]]:truncate"><SelectValue/></SelectTrigger>
      <SelectContent position="popper" align="start" collisionPadding={12} className="w-(--radix-select-trigger-width) min-w-0">
        <SelectGroup>{items.map(item=><SelectItem key={item.id} value={item.id} className="wrap-anywhere">{item.name}</SelectItem>)}</SelectGroup>
      </SelectContent>
    </Select>
  </Field>;
}

function Rules({profile,site,options}:{profile:MetadataMappingProfile;site:string;options?:MappingOptions}){
  const platform=metadataPlatformForSite(site);
  const rules=site?effectiveMapping(profile.mappings,platform):profile.mappings;
  const shared=new Set(profile.mappings.filter(row=>row.platform==='common').map(row=>row.target));
  return <div className="divide-y rounded-lg border">
    <div className="hidden grid-cols-[minmax(0,1fr)_1rem_minmax(0,1fr)_minmax(0,0.8fr)] items-center gap-3 rounded-t-lg bg-muted/50 px-3 py-2 text-xs font-medium text-muted-foreground @xl/workspace:grid">
      <span>Source field</span><span/><span>Panel field</span><span>Applies to</span>
    </div>
    {rules.map((row,index)=>{
      const source=site?platform:row.platform&&row.platform!=='common'?row.platform:profile.platforms?.[0]??(profile.system==='jav'?'jav':'HQPorner');
      const field=fieldsForMetadataPlatform(source,profile.providers).find(item=>item.id===row.source);
      const scoped=row.platform&&row.platform!=='common';
      const label=field?(site||scoped?siteFieldLabel(site||source,field):field.label):row.source;
      const target=options?.targets.find(item=>item.id===row.target);
      return <div key={index} className="grid min-w-0 grid-cols-[minmax(0,1fr)_1rem_minmax(0,1fr)] items-center gap-2 px-3 py-3 text-sm wrap-anywhere @xl/workspace:grid-cols-[minmax(0,1fr)_1rem_minmax(0,1fr)_minmax(0,0.8fr)] @xl/workspace:gap-3">
        <span>{label}</span><ArrowRight aria-hidden className="size-3.5 text-muted-foreground"/>
        <span className="font-medium">{target?.label??row.target}{!target&&options&&<span className="block text-xs text-destructive">Unavailable</span>}</span>
        <span className="col-span-full text-xs text-muted-foreground @xl/workspace:col-span-1">
          {scoped?siteName(row.platform!)+(shared.has(row.target)?' override':''):site?siteName(site):'All selected sources'}
        </span>
      </div>;
    })}
  </div>;
}

function MapPanel({panel,panels,site,selectedId}:{panel:Panel;panels:Panel[];site:string;selectedId:string}){
  const key=encodeURIComponent(panel.id);
  const profiles=useResource<{profiles:MetadataMappingProfile[]}>('/metadata-mappings?panelId='+key,true,30000);
  const options=useResource<MappingOptions>('/metadata-mappings/options?panelId='+key,true,0);
  const [draft,setDraft]=useState<MetadataMappingProfile|null|undefined>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [write,setReceipt]=useState<{profile:MetadataMappingProfile;previous:typeof profiles.data}>();
  const receipt=write?.profile;
  const listed=profiles.data?.profiles.filter(item=>item.panelId===panel.id)??[];
  // The committed server response is available before the list refetch finishes.
  const all=receipt&&write?.previous===profiles.data
    ? [receipt,...listed.filter(item=>item.id!==receipt.id)]:listed;
  const choices=all.filter(item=>!site||mappingCoversSite(item,site));
  const active=site?assignedProfile(all,site):undefined;
  const current=choices.find(item=>item.id===selectedId)??active??choices[0];
  const sync=options.refresh;
  useEffect(()=>{
    window.addEventListener('focus',sync);
    return ()=>window.removeEventListener('focus',sync);
  },[sync]);
  function select(panelId:string,siteId='',profileId=''){
    setError('');setReceipt(undefined);choose(panelId,siteId,profileId);
  }
  function changed(saved?:MetadataMappingProfile){
    setDraft(undefined);setError('');setReceipt(saved?{profile:saved,previous:profiles.data}:undefined);
    choose(panel.id,saved?nextMapSite(saved,site):site,saved?.id);
    window.dispatchEvent(new Event('flow-refresh'));
    window.scrollTo({top:0});
  }
  async function manage(profile:MetadataMappingProfile,action:'delete'|'assign',targetSite=''){
    if(busy)return;
    setBusy(true);setError('');
    try{
      if(action==='delete'){
        await api('/metadata-mappings/'+profile.id,{revision:profile.revision},'DELETE');
        changed();toast.success('Mapping deleted');
      }else{
        await api('/metadata-mappings/'+profile.id+'/default',{panelId:panel.id,site:targetSite,revision:profile.revision},'PUT');
        window.dispatchEvent(new Event('flow-refresh'));
        toast.success('Default saved for '+siteName(targetSite));
      }
    }catch(cause){setError((cause as Error).message);}
    finally{setBusy(false);}
  }
  const editing=draft!==undefined;
  const add=<Button disabled={busy||!profiles.data||!!profiles.error} onClick={()=>setDraft(null)}><Plus data-icon="inline-start"/>Add mapping</Button>;
  const tools=<div className="flex flex-wrap items-center gap-2">
    <Button variant="outline" size="sm" onClick={()=>{sync();profiles.refresh();}} disabled={busy}><RefreshCw data-icon="inline-start"/>Sync panel fields</Button>
    <Button asChild size="sm" variant="ghost"><a target="_blank" rel="noopener noreferrer" href={panel.origin+'/admin/settings?section=library-groups'}>Manage library groups<ExternalLink data-icon="inline-end"/></a></Button>
  </div>;
  return <div className="flex min-w-0 flex-col gap-4">
    {!editing&&<Card size="sm"><CardContent className="flex min-w-0 flex-wrap items-end gap-3">
      <FieldGroup className="grid min-w-0 flex-[1_1_25rem] gap-3 @md/workspace:grid-cols-2">
        <Picker id="map-panel" label="Destination panel" items={panels} value={panel.id} disabled={busy} onChange={id=>select(id,site)}/>
        <Picker id="map-site" label="Source website" items={[{id:'all',name:'All websites'},...mappingSites]} value={site||'all'} disabled={busy} onChange={value=>select(panel.id,value==='all'?'':value)}/>
      </FieldGroup>
      {!!choices.length&&add}
    </CardContent></Card>}
    {profiles.error&&<Alert variant="destructive"><AlertTitle>Could not load saved mappings</AlertTitle><AlertDescription>{profiles.error.message}<Button variant="outline" size="sm" onClick={profiles.refresh}>Retry</Button></AlertDescription></Alert>}
    {(error||options.error)&&<Alert variant="destructive"><AlertTitle>{error?'Mapping unchanged':'Could not sync panel fields'}</AlertTitle><AlertDescription>{error||options.error?.message}{options.error&&<Button variant="outline" size="sm" onClick={sync}>Retry sync</Button>}</AlertDescription></Alert>}
    {options.data?.warnings?.map(message=><Alert key={message}><AlertDescription>{message}</AlertDescription></Alert>)}
    {editing?<MappingEditor panel={panel} profile={draft} site={site} profiles={all} options={options.data} unavailable={!!options.error||!!profiles.error} tools={tools} onCancel={()=>setDraft(undefined)} onSaved={changed}/>:<>
      {receipt&&current?.id===receipt.id&&current.revision===receipt.revision&&<p role="status" className="flex items-center gap-2 text-sm wrap-anywhere"><Check className="size-4 shrink-0"/>Saved {receipt.name} · Revision {receipt.revision}</p>}
      {!profiles.data&&!profiles.error&&<Skeleton className="h-44"/>}
      {profiles.data&&!current&&!profiles.error&&<Card><CardContent>
        <Empty><EmptyHeader><EmptyMedia variant="icon"><Network/></EmptyMedia>
          <EmptyTitle className="wrap-anywhere">{site?'No mapping for '+siteName(site):'No mappings yet'}</EmptyTitle>
          <EmptyDescription className="wrap-anywhere">Choose the fields to send to {panel.name} when you start a transfer or set up a watcher.</EmptyDescription>
        </EmptyHeader>{add}{site&&!!all.length&&<Button variant="link" onClick={()=>select(panel.id)}>View all mappings</Button>}</Empty>
      </CardContent></Card>}
      {current&&<div className={choices.length>1?"grid min-w-0 items-start gap-4 @4xl/workspace:grid-cols-[minmax(12rem,0.32fr)_minmax(0,1fr)]":"min-w-0"}>
        {choices.length>1&&<Card size="sm"><CardHeader><CardTitle>Saved mappings · {choices.length}</CardTitle></CardHeader>
          <CardContent className="flex max-h-72 flex-col gap-1 overflow-y-auto @4xl/workspace:max-h-[65svh]">
            {choices.map(item=><Button key={item.id} variant={item.id===current.id?'secondary':'ghost'} aria-pressed={item.id===current.id} className="h-auto w-full justify-between gap-2 px-2.5 py-2.5 text-left whitespace-normal" onClick={()=>select(panel.id,site,item.id)} disabled={busy}>
              <span className="min-w-0 wrap-anywhere">{item.name}<span className="mt-1 block text-xs font-normal text-muted-foreground">
                {item.id===active?.id?'In use · ':''}{item.mappings.length} {item.mappings.length===1?'field':'fields'} · v{item.revision}
              </span></span><ChevronRight data-icon="inline-end"/>
            </Button>)}
          </CardContent>
        </Card>}
        <Card className="min-w-0" aria-label="Current mapping">
          <CardHeader><div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
            <div className="flex min-w-0 flex-[1_1_14rem] flex-col gap-1.5 wrap-anywhere"><CardTitle>{current.name}</CardTitle>
              <CardDescription>{current.system==='jav'?'JAV release lookup':current.system==='by-source'?'Legacy combined mapping':'Website metadata'} · Revision {current.revision}</CardDescription>
            </div>
            <div className="flex flex-wrap gap-1">
              <Button variant="outline" size="sm" disabled={busy||!!profiles.error} onClick={()=>{setDraft(current);window.scrollTo({top:0});}}><Pencil data-icon="inline-start"/>{current.system==='by-source'?'Copy and edit':'Edit mapping'}</Button>
              <AlertDialog><AlertDialogTrigger asChild><Button size="icon-sm" variant="ghost" aria-label="Delete mapping" disabled={busy||!!profiles.error}><Trash2/></Button></AlertDialogTrigger>
                <AlertDialogContent><AlertDialogHeader><AlertDialogTitle>Delete this mapping?</AlertDialogTitle><AlertDialogDescription className="wrap-anywhere">This removes {current.name} and its site assignments. Queued transfers keep their saved revision.</AlertDialogDescription></AlertDialogHeader>
                  <AlertDialogFooter><AlertDialogCancel>Cancel</AlertDialogCancel><AlertDialogAction onClick={()=>void manage(current,'delete')}>Delete mapping</AlertDialogAction></AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </div>
          </div></CardHeader>
          <CardContent className="flex min-w-0 flex-col gap-4">
            {current.providers.length>0&&<p className="text-xs text-muted-foreground wrap-anywhere">{current.providers.map(id=>options.data?.providers.find(p=>p.id===id)?.label??id).join(', ')}</p>}
            <div className="flex flex-wrap gap-1.5">{coveredSites(current).map(item=><Badge variant={item.id===site?'default':'secondary'} key={item.id}>{assignedProfile(all,item.id)?.id===current.id&&<Check aria-label="In use"/>}{item.name}</Badge>)}</div>
            {site&&<div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground wrap-anywhere">
              <span>{active?.id===current.id?'Used for new '+siteName(site)+' transfers':active?'Currently using '+active.name:'Choose a default for '+siteName(site)}</span>
              {!current.defaultSites?.includes(site)&&<Button variant="outline" size="sm" disabled={busy||!!profiles.error} onClick={()=>void manage(current,'assign',site)}>Set as default</Button>}
            </div>}
            {!site&&<p className="text-xs text-muted-foreground">A check marks the mapping used for new transfers. Select a website above to change its default.</p>}
            <Rules profile={current} site={site} options={options.data}/>
          </CardContent>
        </Card>
      </div>}
      {tools}
    </>}
  </div>;
}

export function MetadataMappings({panels,query}:{panels:Panel[];query:string}){
  const params=new URLSearchParams(query);
  const panel=panels.find(item=>item.id===params.get('panel'))??panels[0];
  const site=mappingSites.find(item=>item.id===params.get('site'))?.id??'';
  if(!panel)return <Empty className="border"><EmptyHeader><EmptyTitle>Connect a panel first</EmptyTitle><EmptyDescription>Mappings use your destination’s available fields and library groups.</EmptyDescription></EmptyHeader><Button asChild><Link href="/?view=connections">Open connections</Link></Button></Empty>;
  return <MapPanel key={panel.id} panel={panel} panels={panels} site={site} selectedId={params.get('mapping')??''}/>;
}
