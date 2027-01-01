'use client';
import {ChromeDesktops} from './chrome-desktops';
import {BrowsingWorker} from './site-browser';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ArrowDownToLine, ArrowUpRight, Database, GitFork as Github, Link2, LoaderCircle, Play, Plus, RefreshCw, Search, Square, Trash2 } from 'lucide-react';
import { ApiError, api, type Job, type Panel, type Watcher, useResource } from '@/lib/api';
import { toast } from 'sonner';
import { uploadFile } from '@/lib/upload';
import {waitForSourcePage} from '@/lib/source-page-poll';
import Link from 'next/link';
import {AssignedMappings,useSiteMappings,MetadataMappingSelect,WatcherMetadataMapping} from './metadata-mappings';
import {CategorySelect} from './category-select';
import { MetadataWorkspace } from './metadata-workspace';
import {WorkspaceReset} from './workspace-reset';

import {DisconnectAccount} from './member-connections';
import {PanelAccessButton,usePanelAccess} from './panel-access';
import {sourceCatalog} from '@/lib/source-catalog';
import {configurationPresetId,configurationSourceSite} from '@/lib/transfer-configuration';
import {mappingCoversSite} from '@/lib/metadata-platforms';
import {sourcePerformerSlug} from '@/lib/source-performer';
import type { Connections } from './flow-dashboard';
import { action, Blank, Status, time } from './transfer-table';
import { Alert, AlertDescription, AlertTitle } from './ui/alert';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from './ui/dialog';
import { Field, FieldDescription, FieldGroup, FieldLabel } from './ui/field';
import { Input } from './ui/input';
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from './ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './ui/table';

const watcherSites=sourceCatalog.filter(site=>site.available&&site.watchable);
type WatcherCreatePayload={metadataMappingId:string;name:string;provider:string;category:string;panelId:string;intervalMinutes:number};
type WatcherBatchItem={key:string;payload:WatcherCreatePayload;state:'pending'|'posting'|'created'|'present'|'uncertain'|'blocked';error?:string};
type WatcherBatch={items:WatcherBatchItem[];issue?:string};
function watcherPayloadKey(value:WatcherCreatePayload){return JSON.stringify([value.name,value.provider,value.category,value.panelId,value.metadataMappingId,value.intervalMinutes]);}
function watcherMatches(value:Watcher,payload:WatcherCreatePayload){
  return value.name===payload.name&&value.provider===payload.provider&&value.category===payload.category&&
    value.panel_id===payload.panelId&&value.metadata_mapping_id===payload.metadataMappingId&&value.interval_minutes===payload.intervalMinutes;
}
export function NewTransfer({panels,onCreated,configuration}:{configuration?:import('@/lib/transfer-configuration').TransferConfiguration;panels:Panel[];onCreated:()=>void}){
  const access=usePanelAccess();
  const submitting=useRef(false);
  const [open,setOpen]=useState(false),[busy,setBusy]=useState(false),[local,setLocal]=useState(false),[message,setMessage]=useState('');
  const [manualPanel,setManualPanel]=useState(panels[0]?.id??''),[sourceUrl,setSourceUrl]=useState('');
  const [manualMappings,setManualMappings]=useState<Record<string,string>>({});
  const localPresets=useResource<{profiles:{id:string;panelId:string;system:string;platforms?:string[]}[]}>('/metadata-mappings',!!configuration&&open&&local,0);
  const sourceSite=local?undefined:configurationSourceSite(sourceUrl);
  const lookup=useSiteMappings(manualPanel,open&&!configuration);
  const mappingSite=local?'local':sourceSite;
  const mapping=mappingSite?lookup.resolve(mappingSite,manualMappings[mappingSite])?.id:undefined;
  const destinationIds=configuration?.settings.panelIds??[manualPanel];
  const sourceAllowed=!configuration||local||!!sourceSite&&(!configuration.settings.sites.length||configuration.settings.sites.includes(sourceSite));
  const presetFor=(panel:string)=>configuration?configurationPresetId(configuration.settings,panel,sourceSite):mapping;
  const mapped=destinationIds.every(panel=>{
    const selected=presetFor(panel);
    return !!selected&&(!configuration||!local||!!localPresets.data?.profiles.some(profile=>profile.id===selected&&profile.panelId===panel&&mappingCoversSite(profile,'JableTV')));
  });
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();if(submitting.current)return;submitting.current=true;setBusy(true);const form=new FormData(event.currentTarget);
    try{
      if(!sourceAllowed)throw new Error('Choose a video URL from the platforms saved in this configuration.');
      if(!mapped)throw new Error(local?'Configure a JAV/local-capable default metadata preset for every destination before uploading.':'Choose an authored metadata preset for this source and every destination.');
      for(const panelId of destinationIds)if(!await access.ensure(panelId))return;
      for(const panelId of destinationIds){
        form.set('panelId',panelId);form.set('metadataMappingId',presetFor(panelId)!);
        if(configuration){form.set('configurationRevision',String(configuration.revision));if(configuration.settings.quality!=='ask')form.set('quality',configuration.settings.quality);}
        const payload=Object.fromEntries(form);
        const result=local?await uploadFile(form,setMessage):await api('/jobs',{...payload,...(configuration?{configurationRevision:configuration.revision}:{})});
        if(!result)throw new Error('The transfer could not be queued.');
      }
      toast.success(local?'File uploaded. Registration queued.':'Transfer queued.');setOpen(false);onCreated();
    }catch(error){toast.error(error instanceof Error?error.message:'Upload failed');}
    finally{submitting.current=false;setBusy(false);setMessage('');}
  }
  return <Dialog open={open} onOpenChange={busy?undefined:setOpen}><DialogTrigger asChild><Button><Plus data-icon="inline-start"/>Add file or URL</Button></DialogTrigger><DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl"><DialogHeader><DialogTitle>Add a transfer</DialogTitle><DialogDescription>{configuration?'The actual source selects the preset saved for each destination.':'Choose a panel. The source determines its metadata mapping.'}</DialogDescription></DialogHeader>{access.notice}{!panels.length?<Blank title="Connect a destination first" description="Connect Nileframe from the Connections page to discover your panels." icon={Link2}/>:<form id="new-transfer" onSubmit={submit}><fieldset disabled={busy} className="min-w-0"><FieldGroup>
    {configuration&&<input type="hidden" name="configurationId" value={configuration.id}/>}
    <div className="flex gap-2"><Button type="button" disabled={busy} aria-pressed={!local} variant={local?'outline':'secondary'} onClick={()=>setLocal(false)}>Video URL</Button><Button type="button" disabled={busy} aria-pressed={local} variant={local?'secondary':'outline'} onClick={()=>setLocal(true)}>Local file</Button></div>
    {local?<Field><FieldLabel htmlFor="source-file">Video file</FieldLabel><Input type="file" name="file" id="source-file" accept=".mp4,.webm,.mkv,.avi,.m4v,.mov" required/><FieldDescription role="status">{message||'Keep this window open until the upload finishes.'}</FieldDescription></Field>:<Field><FieldLabel htmlFor="source-url">Video URL</FieldLabel><Input id="source-url" name="sourceUrl" type="url" placeholder="https://..." required value={sourceUrl} onChange={event=>setSourceUrl(event.target.value)}/>{configuration&&<FieldDescription>{sourceSite?(sourceAllowed?'Source: '+(sourceCatalog.find(site=>site.id===sourceSite)?.name??sourceSite):'This platform is not allowed by the configuration.'):'Enter a supported source URL to select its saved presets.'}</FieldDescription>}</Field>}
    <Field><FieldLabel htmlFor="video-title">Title</FieldLabel><Input id="video-title" name="title" maxLength={200} placeholder="Give this video a title" required/></Field>
    <Field><FieldLabel htmlFor="reference-code">Release <span className="text-muted-foreground">auto-detected when possible</span></FieldLabel><Input id="reference-code" name="referenceCode" placeholder="ABC-001 or FC2-PPV-1234567" maxLength={255}/><FieldDescription>Leave blank to detect a JAV release from the URL, title or file name. Source-page metadata uses its original website.</FieldDescription></Field>
    {configuration?<Field><FieldLabel>Destinations</FieldLabel><p className="text-sm">{panels.map(panel=>panel.name).join(', ')}</p><FieldDescription>{local?'Local files use the explicit default / local-file preset saved for each panel.':'Each destination uses the preset assigned to the actual source platform.'}</FieldDescription></Field>:<Field><FieldLabel>Destination</FieldLabel><Select name="panelId" value={manualPanel} onValueChange={value=>{setManualPanel(value);}}><SelectTrigger className="w-full"><SelectValue placeholder="Choose a destination"/></SelectTrigger><SelectContent><SelectGroup>{panels.map(panel=><SelectItem key={panel.id} value={panel.id}>{panel.name}</SelectItem>)}</SelectGroup></SelectContent></Select></Field>}
    {!configuration&&mappingSite&&<AssignedMappings sites={[mappingSite]} lookup={lookup} selections={manualMappings} onSelect={(site,id)=>setManualMappings(previous=>({...previous,[site]:id}))}/>}
    {configuration&&!mapped&&(local||sourceSite)&&<Alert><AlertTitle>Metadata preset required</AlertTitle><AlertDescription>{local?(!localPresets.data&&!localPresets.error?'Checking configured local-file presets...':localPresets.error?localPresets.error.message:'Open Configure and choose a JAV/local-capable default preset for every destination. Source-website presets require a video URL.'):'Open Configure and assign a preset for this platform and every destination.'}</AlertDescription></Alert>}
    {!local&&<Field><FieldLabel>Quality</FieldLabel><Select name="quality" required defaultValue={configuration?.settings.quality==='ask'?undefined:configuration?.settings.quality??'highest'} disabled={!!configuration&&configuration.settings.quality!=='ask'}><SelectTrigger className="w-full"><SelectValue placeholder="Choose quality"/></SelectTrigger><SelectContent><SelectGroup>{['highest','2160','1080','720','480','360','lowest','provider-default'].map(q=><SelectItem key={q} value={q}>{q==='highest'?'Best available':q==='lowest'?'Smallest available':q==='provider-default'?'Site default':q+'p'}</SelectItem>)}</SelectGroup></SelectContent></Select></Field>}
  </FieldGroup></fieldset></form>}<DialogFooter><Button variant="outline" disabled={busy} onClick={()=>setOpen(false)}>Cancel</Button><Button form="new-transfer" disabled={busy||!panels.length||!sourceAllowed||!mapped}>{busy?<LoaderCircle className="animate-spin" data-icon="inline-start"/>:<ArrowDownToLine data-icon="inline-start"/>}{local?'Upload file':'Add to queue'}</Button></DialogFooter></DialogContent></Dialog>;
}
export function WatchersView({watchers,panels,onChange}:{watchers:Watcher[];panels:Panel[];onChange:()=>void}){
  const [busy,setBusy]=useState(false),[adding,setAdding]=useState(false),[query,setQuery]=useState('');
  const batchSubmitting=useRef(false);
  const [watchPanel,setWatchPanel]=useState(panels[0]?.id??''),[watchMapping,setWatchMapping]=useState('');
  const [provider,setProvider]=useState('all'),[category,setCategory]=useState('latest'),[intervalMinutes,setIntervalMinutes]=useState('1440');
  const [batch,setBatch]=useState<WatcherBatch|null>(null);
  const [dynamicCategories,setDynamicCategories]=useState<Record<string,{id:string;name:string;url:string}[]>>({});
  const [categoryState,setCategoryState]=useState<{provider:string;status:'loading'|'ready'|'failed';error?:string}|null>(null);
  const categoryController=useRef<AbortController|null>(null);
  const filtered=useMemo(()=>watchers.filter(w=>(w.name+' '+w.provider+' '+w.category).toLowerCase().includes(query.toLowerCase())),[watchers,query]);
  useEffect(()=>()=>categoryController.current?.abort(),[]);
  const selectedSite=watcherSites.find(site=>site.id===provider);
  const staticCategories=selectedSite?.groups.flatMap(group=>group.targets)??[];
  const dynamicForProvider=dynamicCategories[provider]??[];
  const categoryBusy=categoryState?.provider===provider&&categoryState.status==='loading';
  async function loadSiteCategories(){
    if(!selectedSite?.dynamicCategories)return;
    categoryController.current?.abort();
    const controller=new AbortController();categoryController.current=controller;
    setCategoryState({provider,status:'loading'});
    const active=()=>!controller.signal.aborted&&categoryController.current===controller;
    try{
      let page=await api<{page:{id:string;provider:string;category:string;status:'queued'|'running'|'ready'|'failed';categories?:{id:string;name:string;url:string}[];error:string|null}}>(
        '/browse/categories',{provider,refresh:false},'POST',controller.signal).then(result=>result.page);
      page=await waitForSourcePage(page,controller.signal,candidate=>{if(candidate.provider!==provider||candidate.category!=='__categories__')throw new Error('The category response did not match this source.');});
      if(!active())return;
      if(page.status!=='ready'||!page.categories?.length)throw new Error(page.error||'No categories were returned. Retry the category lookup.');
      setDynamicCategories(previous=>({...previous,[provider]:page.categories??[]}));
      setCategory(previous=>previous.startsWith('category:')?previous:page.categories![0].id);
      setCategoryState({provider,status:'ready'});
    }catch(error){
      if(active())setCategoryState({provider,status:'failed',error:error instanceof Error?error.message:'The category list could not be loaded.'});
    }
  }
  async function create(event:FormEvent<HTMLFormElement>){
    event.preventDefault();if(batchSubmitting.current)return;batchSubmitting.current=true;setBusy(true);const form=new FormData(event.currentTarget);
    try{
      let items=batch?.items;
      if(!items){
        const panelId=String(form.get('panelId')??''),interval=Number(intervalMinutes);
        if(!watchMapping)throw new Error('Choose a metadata mapping for this watcher.');
        if(!panels.some(panel=>panel.id===panelId&&panel.enabled))throw new Error('Choose an available destination panel.');
        if(!Number.isSafeInteger(interval)||interval<15||interval>10080)throw new Error('Choose a supported scan interval.');
        const sites=provider==='all'?watcherSites:[selectedSite].filter((site):site is NonNullable<typeof site>=>!!site);
        if(!sites.length)throw new Error('Choose an available source.');
        // Validate every entry before the first write. A bad category or an
        // oversized name must not leave a partially-created batch behind.
        const planned=sites.map(site=>{
          const targets=site.groups.flatMap(group=>group.targets);
          const selectedCategory=provider==='all'?targets[0]?.id:category;
          if(!selectedCategory)throw new Error('Choose a category for '+site.name+'.');
          const option=[...targets,...(dynamicCategories[site.id]??[])].find(item=>item.id===selectedCategory);
          if(!option)throw new Error('Choose a listed feed or category for '+site.name+'.');
          const actor=site.id==='HQPorner'&&option.id==='feed:performer'?sourcePerformerSlug(String(form.get('performer')??'')):null;
          if(site.id==='HQPorner'&&option.id==='feed:performer'&&!actor)throw new Error('Enter a performer name or HQPorner profile URL.');
          const payload={metadataMappingId:watchMapping,name:(site.name+' '+option.name+(actor?' - '+actor:'')).slice(0,100),provider:site.id,category:actor?'performer:'+actor:option.id,panelId,intervalMinutes:interval};
          if(payload.name.length>100||payload.provider.length>100||payload.category.length>200||payload.panelId.length>200)
            throw new Error('A watcher setting exceeds the supported length for '+site.name+'.');
          return {key:watcherPayloadKey(payload),payload,state:'pending' as const};
        });
        if(new Set(planned.map(item=>item.key)).size!==planned.length)throw new Error('The selected sources produced duplicate watcher settings.');
        const existing=await api<{watchers:Watcher[]}>('/watchers',undefined,'GET');
        if(!Array.isArray(existing.watchers))throw new Error('Flow returned an invalid watcher list; no watchers were created.');
        items=planned.map(item=>existing.watchers.some(watcher=>watcherMatches(watcher,item.payload))?{...item,state:'present' as const}:item);
        setBatch({items});
      }else{
        // Resolve uncertain POST outcomes before sending anything again.
        const existing=await api<{watchers:Watcher[]}>('/watchers',undefined,'GET');
        if(!Array.isArray(existing.watchers))throw new Error('Flow returned an invalid watcher list; no retry was sent.');
        items=items.map(item=>{
          if(item.state==='created'||item.state==='present')return item;
          const found=existing.watchers.some(watcher=>watcherMatches(watcher,item.payload));
          if(found)return {...item,state:'present' as const,error:undefined};
          if(item.state==='blocked')return item;
          return {...item,state:'pending' as const,error:undefined};
        });
      }
      let current=items;
      const publish=(issue?:string)=>setBatch({items:current,issue});
      publish();
      if(current.some(item=>item.state==='present'))onChange();
      for(let index=0;index<current.length;index++){
        const item=current[index];
        if(item.state!=='pending')continue;
        current=current.map((candidate,candidateIndex)=>candidateIndex===index?{...candidate,state:'posting',error:undefined}:candidate);
        publish();
        try{
          await api('/watchers',item.payload,'POST');
          current=current.map((candidate,candidateIndex)=>candidateIndex===index?{...candidate,state:'created',error:undefined}:candidate);
          publish();onChange();
        }catch(error){
          const message=error instanceof Error?error.message:'Watcher creation failed.';
          try{
            const observed=await api<{watchers:Watcher[]}>('/watchers',undefined,'GET');
            if(!Array.isArray(observed.watchers))throw new Error('Flow returned an invalid watcher list.');
            const confirmed=observed.watchers.some(watcher=>watcherMatches(watcher,item.payload));
            const rejected=error instanceof ApiError&&error.status>=400&&error.status<500;
            current=current.map((candidate,candidateIndex)=>candidateIndex===index?{
              ...candidate,state:confirmed?'present':rejected?'blocked':'pending',error:confirmed?undefined:message,
            }:candidate);
            publish(confirmed?undefined:`${message} The watcher list was checked; this entry ${rejected?'needs correction':'is still missing'}.`);
            if(confirmed)onChange();
            if(confirmed&&current.every(candidate=>candidate.state==='created'||candidate.state==='present')){
              const created=current.filter(candidate=>candidate.state==='created').length,present=current.filter(candidate=>candidate.state==='present').length;
              setBatch(null);setAdding(false);onChange();
              toast.success(created?`Created ${created} watcher${created===1?'':'s'}${present?`; ${present} already existed`:''}.`:`All ${present} selected watchers already existed.`);
              return;
            }
          }catch(reconcileError){
            const detail=reconcileError instanceof Error?reconcileError.message:'Watcher status could not be checked.';
            current=current.map((candidate,candidateIndex)=>candidateIndex===index?{...candidate,state:'uncertain',error:message}:candidate);
            publish(`${message} The saved state could not be confirmed (${detail}). Retry will check the watcher list before sending again.`);
          }
          toast.error(message);
          return;
        }
      }
      const blocked=current.filter(item=>item.state==='blocked').length;
      const missing=current.filter(item=>item.state==='pending'||item.state==='uncertain'||item.state==='posting').length;
      if(!blocked&&!missing){
        const created=current.filter(item=>item.state==='created').length,present=current.filter(item=>item.state==='present').length;
        setBatch(null);setAdding(false);onChange();
        toast.success(created?`Created ${created} watcher${created===1?'':'s'}${present?`; ${present} already existed`:''}.`:`All ${present} selected watchers already existed.`);
      }else if(blocked)publish(`${blocked} watcher${blocked===1?' needs':'s need'} correction. Discard the batch to edit its settings; confirmed entries will be detected and skipped if you create it again.`);
      else publish(`${current.length-missing} of ${current.length} watchers are confirmed. Retry will submit only the remaining entries.`);
    }catch(error){toast.error(error instanceof Error?error.message:'Watcher creation failed.');if(batch)setBatch({...batch,issue:error instanceof Error?error.message:'Watcher status could not be checked.'});}
    finally{batchSubmitting.current=false;setBusy(false);}
  }
  return <div className="flex flex-col gap-4">
    <div className="flex flex-wrap items-center justify-between gap-3"><div><p className="text-sm font-medium">Release monitors</p><p className="text-xs text-muted-foreground">Watchers start from their creation baseline. Use transfers for earlier releases.</p></div><Dialog open={adding} onOpenChange={value=>{if(!value)categoryController.current?.abort();setAdding(value);}}><DialogTrigger asChild><Button size="sm" disabled={!panels.some(panel=>panel.enabled)}><Plus data-icon="inline-start"/>{batch?'Resume watcher batch':'Add watcher'}</Button></DialogTrigger><DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md"><DialogHeader><DialogTitle>{batch?'Resume watcher batch':'Add watcher'}</DialogTitle><DialogDescription>Choose a source, feed or category, destination, and scan interval. Watchers start from today onward.</DialogDescription></DialogHeader>{!panels.some(panel=>panel.enabled)?<Blank title="Connect a destination first" description="Add a Media Panel from Connections."/>:<form id="add-watcher" onSubmit={create}><fieldset disabled={busy||!!batch} className="min-w-0"><FieldGroup>
      <Field><FieldLabel htmlFor="watcher-source">Source</FieldLabel><Select name="provider" value={provider} onValueChange={value=>{setProvider(value);const site=watcherSites.find(item=>item.id===value);setCategory(site?.groups.flatMap(group=>group.targets)[0]?.id??'latest');setCategoryState(null);}}><SelectTrigger id="watcher-source" className="w-full"><SelectValue/></SelectTrigger><SelectContent><SelectGroup><SelectItem value="all">All supported sources</SelectItem></SelectGroup>{(['jav','other'] as const).map(type=><SelectGroup key={type}><SelectLabel>{type==='jav'?'JAV / distributors':'Other sites'}</SelectLabel>{watcherSites.filter(site=>site.type===type).map(site=><SelectItem key={site.id} value={site.id}>{site.name}</SelectItem>)}</SelectGroup>)}</SelectContent></Select></Field>
      {provider!=='all'&&<Field><FieldLabel htmlFor="watcher-category">Feed or category</FieldLabel><CategorySelect id="watcher-category" name="category" value={category} onChange={setCategory} disabled={categoryBusy||!staticCategories.length&&!dynamicForProvider.length} groups={[{name:'Feeds',items:staticCategories},{name:'Site categories',items:dynamicForProvider}]}/>{selectedSite?.dynamicCategories&&<div className="mt-1 flex flex-col gap-1"><Button type="button" size="sm" variant="ghost" className="w-fit" disabled={categoryBusy} onClick={()=>void loadSiteCategories()}>{categoryBusy?<LoaderCircle className="animate-spin" data-icon="inline-start"/>:<RefreshCw data-icon="inline-start"/>}{categoryBusy?'Loading site categories':'Load site categories'}</Button>{categoryState?.provider===provider&&categoryState.status==='failed'&&<p role="status" className="text-xs text-destructive">{categoryState.error}</p>}{categoryState?.provider===provider&&categoryState.status==='ready'&&<p role="status" className="text-xs text-muted-foreground">{dynamicForProvider.length} site categories loaded.</p>}</div>}</Field>}
      {provider==='HQPorner'&&category==='feed:performer'&&<Field><FieldLabel htmlFor="watcher-performer">Performer</FieldLabel><Input id="watcher-performer" name="performer" placeholder="Name or HQPorner profile URL" maxLength={2048} required/></Field>}
      <Field><FieldLabel htmlFor="watcher-panel">Destination</FieldLabel><Select name="panelId" value={watchPanel} onValueChange={value=>{setWatchPanel(value);setWatchMapping('');}}><SelectTrigger id="watcher-panel" className="w-full"><SelectValue placeholder="Choose a destination"/></SelectTrigger><SelectContent><SelectGroup>{panels.map(panel=><SelectItem key={panel.id} value={panel.id}>{panel.name}</SelectItem>)}</SelectGroup></SelectContent></Select></Field><MetadataMappingSelect panelId={watchPanel} value={watchMapping} onChange={setWatchMapping} id="watcher-metadata-mapping"/>
      <Field><FieldLabel htmlFor="watcher-interval">Scan interval</FieldLabel><Select value={intervalMinutes} onValueChange={setIntervalMinutes}><SelectTrigger id="watcher-interval" className="w-full"><SelectValue/></SelectTrigger><SelectContent><SelectGroup><SelectItem value="15">Every 15 minutes</SelectItem><SelectItem value="60">Every hour</SelectItem><SelectItem value="360">Every 6 hours</SelectItem><SelectItem value="1440">Every day</SelectItem><SelectItem value="10080">Every week</SelectItem></SelectGroup></SelectContent></Select></Field>
    </FieldGroup></fieldset></form>}{batch&&<Alert variant={batch.items.some(item=>item.state==='blocked')?'destructive':undefined} className="mt-3"><AlertTitle>Watcher batch progress</AlertTitle><AlertDescription><p aria-live="polite">{batch.items.filter(item=>item.state==='created'||item.state==='present').length} of {batch.items.length} watchers confirmed.</p>{batch.issue&&<p role="status" className="mt-1">{batch.issue}</p>}<ul className="mt-2 flex flex-col gap-1">{batch.items.map(item=><li key={item.key} className="flex flex-wrap items-center justify-between gap-2"><span>{item.payload.name}</span><span className="text-muted-foreground">{item.state==='created'?'Created':item.state==='present'?'Already present':item.state==='posting'?'Creating':item.state==='uncertain'?'Check required':item.state==='blocked'?'Needs correction':'Not created'}{item.error?': '+item.error:''}</span></li>)}</ul><Button type="button" variant="ghost" size="sm" className="mt-2" disabled={busy} onClick={()=>setBatch(null)}>Discard batch</Button></AlertDescription></Alert>}<DialogFooter><Button variant="outline" disabled={busy} onClick={()=>setAdding(false)}>Cancel</Button><Button form="add-watcher" disabled={busy||!panels.some(panel=>panel.enabled)||!!batch&&batch.items.every(item=>item.state==='created'||item.state==='present'||item.state==='blocked')}>{busy&&<LoaderCircle className="animate-spin" data-icon="inline-start"/>}{batch?'Retry missing watchers':`Create watcher${provider==='all'&&watcherSites.length>1?'s':''}`}</Button></DialogFooter></DialogContent></Dialog></div>
    <div className="flex flex-wrap items-center gap-2"><div className="relative min-w-48 flex-1 sm:max-w-sm"><Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-muted-foreground"/><Input aria-label="Search watchers" value={query} onChange={event=>setQuery(event.target.value)} className="h-9 pl-9" placeholder="Search watchers"/></div><Badge variant="outline">{watchers.length} total</Badge></div>
    <div className="hidden overflow-hidden rounded-md border xl:block"><Table><TableHeader><TableRow><TableHead>Watcher</TableHead><TableHead>Status</TableHead><TableHead>Baseline</TableHead><TableHead>Last scan</TableHead><TableHead>Interval</TableHead><TableHead className="text-right">Actions</TableHead></TableRow></TableHeader><TableBody>{filtered.map(w=><TableRow key={w.id}><TableCell><div className="font-medium">{w.name}</div><div className="text-xs text-muted-foreground">{w.provider} / {w.category}</div></TableCell><TableCell><Status value={!w.metadata_mapping_id?'mapping_required':w.enabled?'running':'paused'}/></TableCell><TableCell className="text-muted-foreground">{new Date(w.baseline*1000).toLocaleDateString()}</TableCell><TableCell className="text-muted-foreground">{time(w.last_scan)}</TableCell><TableCell>{w.interval_minutes/60}h</TableCell><TableCell><div className="flex justify-end gap-1"><WatcherMetadataMapping id={w.id} panelId={w.panel_id} onSaved={onChange}/><Button variant={w.enabled?'outline':'default'} size="sm" onClick={async()=>{await action('/watchers/'+w.id+'/control',{operation:w.enabled?'stop':'start'});onChange();}}>{w.enabled?<Square data-icon="inline-start"/>:<Play data-icon="inline-start"/>}{w.enabled?'Stop':'Start'}</Button><Button variant="ghost" size="sm" aria-label={'Scan '+w.name+' now'} disabled={!w.enabled} onClick={async()=>{await action('/watchers/'+w.id+'/control',{operation:'scan'});onChange();}}><RefreshCw data-icon="inline-start"/>Scan</Button></div></TableCell></TableRow>)}{!filtered.length&&<TableRow><TableCell colSpan={6} className="py-8 text-center text-muted-foreground">{watchers.length?'No watchers match this search.':'No watchers yet.'}</TableCell></TableRow>}</TableBody></Table></div>
    <div className="flex flex-col divide-y rounded-md border xl:hidden">{filtered.map(w=><article key={'mobile-'+w.id} className="flex min-w-0 flex-col gap-2 p-3"><div className="flex flex-wrap items-center justify-between gap-2"><div className="min-w-0"><p className="break-words text-sm font-medium">{w.name}</p><p className="text-xs text-muted-foreground">{w.provider} / {w.category}</p></div><Status value={!w.metadata_mapping_id?'mapping_required':w.enabled?'running':'paused'}/></div><dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs"><div><dt className="text-muted-foreground">Baseline</dt><dd>{new Date(w.baseline*1000).toLocaleDateString()}</dd></div><div><dt className="text-muted-foreground">Last scan</dt><dd>{time(w.last_scan)}</dd></div><div><dt className="text-muted-foreground">Interval</dt><dd>{w.interval_minutes/60} hours</dd></div><div className="break-all"><dt className="text-muted-foreground">Watcher ID</dt><dd className="font-mono">{w.id}</dd></div></dl><div className="flex flex-wrap gap-1 border-t pt-2"><WatcherMetadataMapping id={w.id} panelId={w.panel_id} onSaved={onChange}/><Button variant={w.enabled?'outline':'default'} size="sm" onClick={async()=>{await action('/watchers/'+w.id+'/control',{operation:w.enabled?'stop':'start'});onChange();}}>{w.enabled?<Square data-icon="inline-start"/>:<Play data-icon="inline-start"/>}{w.enabled?'Stop':'Start'}</Button><Button variant="outline" size="sm" aria-label={'Scan '+w.name+' now'} disabled={!w.enabled} onClick={async()=>{await action('/watchers/'+w.id+'/control',{operation:'scan'});onChange();}}><RefreshCw data-icon="inline-start"/>Scan</Button></div></article>)}{!filtered.length&&<p className="px-3 py-8 text-center text-xs text-muted-foreground">{watchers.length?'No watchers match this search.':'No watchers yet.'}</p>}</div>
  </div>;
}
export function ConnectionsView({data,onChange}:{data?:Connections;onChange:()=>void}){
  const settings=useResource<{dashboard:string}>('/settings');
  return <div className="flex flex-col gap-4">
    <div className="flex flex-wrap items-center justify-between gap-3"><p className="text-xs text-muted-foreground">Dashboard accounts and destination panels.</p><Button size="sm" disabled={!settings.data?.dashboard} onClick={()=>location.assign(new URL('/api/connect/start',location.href).href)}><Link2 data-icon="inline-start"/>Connect Nileframe</Button></div>
    {settings.data?.dashboard&&<div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-4">
      <div className="flex min-w-0 flex-col gap-1"><h2 className="text-sm font-medium">Sign in through Dashboard</h2>
        <p className="text-xs leading-relaxed text-muted-foreground">Dashboard administrators can enable Flow for accounts and panels after connecting this installation.</p></div>
      <Button variant="outline" size="sm" asChild><a href={settings.data.dashboard+'/?view=flow'} target="_blank" rel="noopener noreferrer">Manage Flow access<ArrowUpRight data-icon="inline-end"/></a></Button>
    </div>}
    <details className="rounded-md border px-3 py-2 text-sm">
      <summary className="cursor-pointer font-medium">Optional media deletion access</summary>
      <div className="mt-2 flex flex-col items-start gap-2 text-xs text-muted-foreground">
        <p>Use the original Dashboard account to allow deletion of media uploaded by Flow. This replaces that account’s access with the superadmin panels you select. Other panels on this account will be unavailable.</p>
        <p>After returning, choose Verify access on each panel and approve the new permission there. To return to upload and metadata access, use Connect Nileframe again.</p>
        <form method="get" action="/api/connect/start">
          <input type="hidden" name="permission" value="media-delete"/>
          <Button type="submit" variant="outline" size="sm" disabled={!settings.data?.dashboard}>Request deletion access</Button>
        </form>
      </div>
    </details>
    <div className="flex flex-wrap items-center gap-x-6 gap-y-2 rounded-md border bg-muted/20 px-3 py-2 text-xs"><span className="font-medium">Dashboard</span><code className="min-w-0 break-all text-muted-foreground">{settings.data?.dashboard||'NILEFRAME_DASHBOARD_URL is not configured'}</code><span className="text-muted-foreground">Authorize Flow once, then choose panels in the consent screen.</span></div>
    {data&&!data.connections.length&&<Blank title="No connected dashboard" description="Connect Nileframe to discover and authorize destination panels." icon={Link2}/>}
    {data?.connections.map(connection=>{const panels=data.panels.filter(panel=>panel.connection_id===connection.id);return <section key={connection.id} className="overflow-hidden rounded-md border"><header className="flex flex-wrap items-center justify-between gap-3 border-b bg-muted/20 px-3 py-2.5"><div className="min-w-0"><h2 className="text-sm font-medium">{connection.name}</h2><a className="break-all text-xs text-muted-foreground hover:text-primary" href={connection.dashboard} target="_blank" rel="noreferrer">{connection.dashboard}</a></div><div className="flex min-w-0 flex-wrap items-center gap-2">{connection.delegated&&<Badge variant="outline">Dashboard sign-in</Badge>}<Status value={connection.status}/>{connection.status!=='connected'&&<form action="/api/connect/start"><Button variant="outline" size="sm" type="submit"><RefreshCw data-icon="inline-start"/>Reconnect Dashboard</Button></form>}<Button variant="outline" size="sm" disabled={connection.status!=='connected'} onClick={async()=>{await action('/connections/'+connection.id+'/sync',{});onChange();}}><RefreshCw data-icon="inline-start"/>Sync panels</Button>{connection.status==='connected'?<DisconnectAccount id={connection.id} name={connection.name} onChange={onChange}/>:<DisconnectAccount id={connection.id} name={connection.name} onChange={onChange} removeFromFlow/>} </div></header>
      <div className="hidden xl:block"><Table><TableHeader><TableRow><TableHead>Destination panel</TableHead><TableHead>Origin</TableHead><TableHead>Access</TableHead><TableHead className="text-right">Controls</TableHead></TableRow></TableHeader><TableBody>{panels.map(panel=><TableRow key={panel.id}><TableCell><div className="font-medium">{panel.name}</div><code className="break-all text-[11px] text-muted-foreground">{panel.id}</code></TableCell><TableCell><code>{new URL(panel.origin).host}</code></TableCell><TableCell><Badge variant={panel.enabled?'secondary':'outline'}>{panel.enabled?panel.role:'Unavailable'}</Badge></TableCell><TableCell><div className="flex flex-wrap justify-end gap-1">{!!panel.enabled&&<><PanelAccessButton panelId={panel.id} onAuthorized={onChange} label="Verify access"/><Button variant="ghost" size="sm" asChild><Link href="/?view=metadata&tab=mappings">Metadata mappings</Link></Button></>}</div></TableCell></TableRow>)}{!panels.length&&<TableRow><TableCell colSpan={4} className="py-6 text-center text-muted-foreground">No destination panels found. Sync to refresh.</TableCell></TableRow>}</TableBody></Table></div>
      <div className="flex flex-col divide-y xl:hidden">{panels.map(panel=><article key={'mobile-'+panel.id} className="flex min-w-0 flex-col gap-2 p-3"><div className="flex flex-wrap items-center justify-between gap-2"><p className="min-w-0 break-words text-sm font-medium">{panel.name}</p><Badge variant={panel.enabled?'secondary':'outline'}>{panel.enabled?panel.role:'Unavailable'}</Badge></div><dl className="grid grid-cols-1 gap-1 text-xs sm:grid-cols-2"><div><dt className="text-muted-foreground">Origin</dt><dd><code>{new URL(panel.origin).host}</code></dd></div><div className="min-w-0"><dt className="text-muted-foreground">Panel ID</dt><dd className="break-all font-mono">{panel.id}</dd></div></dl>{!!panel.enabled&&<div className="flex flex-wrap gap-1 border-t pt-2"><PanelAccessButton panelId={panel.id} onAuthorized={onChange} label="Verify access"/><Button variant="ghost" size="sm" asChild><Link href="/?view=metadata&tab=mappings">Metadata mappings</Link></Button></div>}</article>)}{!panels.length&&<p className="px-3 py-6 text-center text-xs text-muted-foreground">No destination panels found. Sync to refresh.</p>}</div>
    </section>;})}
  </div>;
}
type WorkerAccount={id:string;login:string;repository:string|null;state:string;enabled:number;max_workers:number;visibility:string;
  capacity_protocol:0|1;capacityState:'ready'|'draining';canDispatch:boolean;capacityNote?:string;runner_slots?:number;
  reservationCount:number;reservations:{id:string;state:string;run_id:string|null;repository_id:string|null;slot:number|null;kind:string;purpose:string|null;
    created_at:number;updated_at:number;absence_count:number;absence_first_at:number|null;absence_last_at:number|null}[];
  retiredReservationCount:number;retiredReservations:{id:string;run_id:string|null;repository_id:string|null;slot:number|null;purpose:string|null;created_at:number;
    retired_at:number;retirement_reason:string;absence_count:number;absence_first_at:number|null;absence_last_at:number|null;
    retirement_evidence:{complete:boolean;workflowPath:string;repositories:{repositoryId:string;checkedAt:number;statusCounts:Record<string,number>}[]}|null}[];
  runs:{id:string;status:string;url:string}[];last_error:string|null;checked_at:number|null};
function ReservationDetails({account}:{account:WorkerAccount}){
  if(!account.reservationCount&&!account.retiredReservationCount)return null;
  return <details className="mt-2 rounded border bg-muted/20 px-2 py-1.5 text-xs">
    <summary className="cursor-pointer font-medium">Capacity reservations ({account.reservationCount} held)</summary>
    {account.reservationCount>0&&<p className="mt-2 text-muted-foreground">Held capacity includes unconfirmed dispatches. It does not mean this many workers are running.</p>}
    <ul className="mt-2 flex flex-col gap-2">
      {account.reservations.map(reservation=><li key={reservation.id} className="min-w-0 border-t pt-2">
        <div className="flex flex-wrap items-center gap-2"><code className="break-all">{reservation.id}</code><Status value={reservation.state}/></div>
        <p className="mt-1 text-muted-foreground">{reservation.purpose||reservation.kind} · repository {reservation.repository_id||'unknown'} · slot {reservation.slot??'unassigned'}</p>
        <p className="mt-1 text-muted-foreground">Run {reservation.run_id||'not linked'} · created {new Date(reservation.created_at*1000).toLocaleString()} · updated {new Date(reservation.updated_at*1000).toLocaleString()}</p>
        {reservation.absence_count>0&&<p className="mt-1 text-amber-700 dark:text-amber-300">{reservation.run_id?'Previous repository unavailable. Worker authorization expired. Flow will recheck in one minute.':'First inventory found no matching run. Flow will check again after 30 minutes.'}</p>}
      </li>)}
      {account.reservationCount>account.reservations.length&&<li className="border-t pt-2 text-muted-foreground">Showing {account.reservations.length} of {account.reservationCount}. Refresh the account to update its inventory.</li>}
      {account.retiredReservations.length>0&&<li className="border-t pt-2 font-medium">Recent releases (latest five)</li>}
      {account.retiredReservations.map(reservation=><li key={'retired-'+reservation.id} className="min-w-0 border-t pt-2">
        <div className="flex flex-wrap items-center gap-2"><code className="break-all">{reservation.id}</code><Status value="released"/></div>
        <p className="mt-1 text-muted-foreground">{reservation.purpose||'worker'} · repository {reservation.repository_id||'checked worker repositories'} · released {new Date(reservation.retired_at*1000).toLocaleString()}</p>
        <p className="mt-1 text-muted-foreground">{reservation.retirement_reason==='superseded_queued_run'?'The superseded queued run never received a job. GitHub confirmed it ended.':reservation.retirement_reason==='expired_previous_repository'?
          'The previous repository was unavailable twice after its worker authorization and six-hour run window expired.':
          'No matching run was found in two complete GitHub inventories at least 30 minutes apart, after the six-hour worker timeout.'} No transfer or media rows were changed.</p>
        {reservation.retirement_evidence?.complete&&<p className="mt-1 break-words text-muted-foreground">Checked {reservation.retirement_evidence.workflowPath}: {reservation.retirement_evidence.repositories.map(repo=>`repo ${repo.repositoryId} at ${new Date(repo.checkedAt*1000).toLocaleString()}`).join(' · ')}</p>}
      </li>)}
    </ul>
  </details>;
}
type ExecutionMode='github'|'server'|'paused'|'mixed'|'local-only';
type WorkerSettings={mode:ExecutionMode;limit:number;available:boolean;error:string|null;
  devices:{id:string;login:string;checked_at:number}[];runs:{purpose:string;run_id:string}[]};
type MemberWorkerStatus={memberScoped:true;panelCount:number;queued:number;running:number;failed:number};

export function WorkersView({member,onChange}:{member?:import('../lib/flow-access').DashboardMember;onChange:()=>void}){
  if(member&&!member.installationOwner)return <MemberWorkersView/>;
  return <OperatorWorkersView onChange={onChange}/>;
}
function MemberWorkersView(){
  const status=useResource<MemberWorkerStatus>('/member/workers/status',true,10000);
  const [retrying,setRetrying]=useState(false);
  async function retry(){
    if(retrying)return;setRetrying(true);
    try{const result=await api<{queued:number;failures:{error:string}[]}>('/jobs/retry-dashboard-blocked',{});
      if(result.failures.length)toast.error(result.failures[0].error);else toast.success(`${result.queued} transfer(s) requeued after panel verification.`);
      status.refresh();window.dispatchEvent(new Event('flow-refresh'));
    }catch(error){toast.error(error instanceof Error?error.message:'Could not retry transfers.');}finally{setRetrying(false);}
  }
  return <section className="min-w-0 rounded-lg border p-4">
    <h2 className="font-semibold">Workers for your panels</h2>
    <p className="mt-1 text-sm text-muted-foreground">Worker activity is shared across Flow. These counts include only your accessible panels.</p>
    <div className="mt-3 flex flex-wrap gap-2"><Button variant="outline" disabled={retrying} onClick={()=>void retry()}>{retrying?'Checking panel access…':'Retry connection-blocked transfers'}</Button><Button variant="outline" asChild><Link href="/?view=transfers">Manage your transfers</Link></Button></div>
    {status.data?<><p className="mt-3 text-xs text-muted-foreground">{status.data.panelCount} accessible panel{status.data.panelCount===1?'':'s'}</p>
      <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-3">
        <div className="rounded-md border p-3"><div className="text-xs text-muted-foreground">Queued</div><div className="text-lg font-semibold">{status.data.queued}</div></div>
        <div className="rounded-md border p-3"><div className="text-xs text-muted-foreground">Running</div><div className="text-lg font-semibold">{status.data.running}</div></div>
        <div className="rounded-md border p-3"><div className="text-xs text-muted-foreground">Needs attention</div><div className="text-lg font-semibold">{status.data.failed}</div></div>
      </div></>:status.error?<p className="mt-3 text-sm text-destructive">{status.error.message}</p>:<p className="mt-3 text-sm text-muted-foreground">Loading worker activity…</p>}
  </section>;
}
function OperatorWorkersView({onChange}:{onChange:()=>void}){
  const execution=useResource<WorkerSettings>('/server-workers',true,10000);
  const settings=execution.data;
  const external=settings?.mode==='github'||settings?.mode==='mixed'||settings?.mode==='local-only';
  const gitEnabled=settings?.mode==='github'||settings?.mode==='mixed';
  const localEnabled=settings?.mode==='local-only'||settings?.mode==='mixed';
  const [pair,setPair]=useState<{command:string;windowsCommand:string;launcher:string;expires:number;id:string}|null>(null);
  const [windows,setWindows]=useState(true);
  const command=pair?(windows?pair.windowsCommand:'python3.12 '+pair.command):'';
  async function configure(path:string,body:unknown){
    setPending('execution');setNotice('');
    try{
      const result=await api<{command:string;windowsCommand:string;launcher:string;expires:number;id:string}>('/server-workers'+path,body);
      setPair(path==='/pair'?result:null);
      execution.refresh();refresh();onChange();
    }catch(e){setNotice(e instanceof Error?e.message:'Could not update workers.');}
    finally{setPending('');}
  }
  function mode(value:ExecutionMode,limit=settings?.limit??1){void configure('',{mode:value,limit});}

  const {data,error,refresh}=useResource<{configured:boolean;retiring:number;accounts:WorkerAccount[]}>('/github/accounts');
  const [removing,setRemoving]=useState<WorkerAccount|null>(null);
  const [pending,setPending]=useState('');
  const [notice,setNotice]=useState('');
  const busy=!!pending;
  const popup=useRef<Window|null>(null);
  useEffect(()=>{
    const messages:Record<string,string>={
      'wrong-app':'These credentials belong to a GitHub App. Use the client ID and secret from GitHub Developer settings > OAuth Apps, redeploy and reconnect.',
      scope:'GitHub did not grant both repo and workflow. Check Authorized OAuth Apps in GitHub settings and reconnect.',
      cancelled:'GitHub authorization was cancelled.',
      exchange:'GitHub rejected the code exchange. Check the OAuth client ID, secret and callback URL.',
      failed:'GitHub could not confirm the authorized account. Check your OAuth App settings and reconnect.',
      retry:'GitHub connected, but repository setup did not finish. Review the worker message and retry Sync.',
      connected:'GitHub connected and the worker repository was verified.',
    };
    function show(status:string){
      if(!Object.hasOwn(messages,status))return;
      setNotice(messages[status]);refresh();
    }
    const url=new URL(window.location.href);
    const status=url.searchParams.get('github');
    if(status&&Object.hasOwn(messages,status)){
      url.searchParams.delete('github');
      history.replaceState(history.state,'',url);
      if(window.opener&&!window.opener.closed){
        window.opener.postMessage({type:'flow-github',status},window.location.origin);
        window.close();
      }
      show(status);
    }
    const receive=(e:MessageEvent)=>{
      if(e.origin===location.origin&&popup.current&&e.source===popup.current&&e.data?.type==='flow-github')show(e.data.status);
    };
    window.addEventListener('message',receive);
    return ()=>window.removeEventListener('message',receive);
  },[refresh]);
  function runControl(account:WorkerAccount,item:WorkerAccount['runs'][number]){
    return <div key={item.id} className="flex items-center justify-between gap-2 text-xs">
      <a href={item.url} target="_blank" rel="noreferrer" className="flex items-center gap-1 hover:text-primary"><code>#{item.id}</code><Status value={item.status}/></a>
      {item.status!=='completed'&&<Button size="sm" variant="outline" disabled={busy} aria-label={'Stop worker run '+item.id} onClick={()=>{
        if(window.confirm('Stop GitHub run #'+item.id+'? This interrupts its work. Pending tasks may start a replacement worker.'))
          void run('accounts/'+account.id+'/runs/'+item.id+'/stop');
      }}>Stop</Button>}
    </div>;
  }
  function connect(){
    setNotice('');
    popup.current=window.open('/api/github/connect','flow-github-connect','popup=yes,width=720,height=760,resizable=yes,scrollbars=yes');
    if(!popup.current)location.assign(new URL('/api/github/connect',location.href).href);
  }
  const active=(data?.accounts.reduce((count,account)=>count+account.runs.filter(run=>['queued','in_progress','requested','waiting','pending'].includes(run.status.toLowerCase())).length,0)??0)+(data?.retiring??0);
  const configuredSlots=data?.accounts.reduce((count,account)=>count+(account.enabled?account.max_workers:0),0)??0;
  const draining=data?.accounts.some(account=>account.capacityState==='draining')??false;
  useEffect(()=>{
    if(!gitEnabled||!data?.accounts.length)return;
    const check=()=>{if(!document.hidden)void api('/github/auto',{}).then(refresh).catch(()=>setNotice('GitHub status refresh failed. The displayed runs may be stale.'));};
    check();
    const timer=setInterval(check,30000);
    return ()=>clearInterval(timer);
  },[data?.accounts.length,gitEnabled,refresh]);
  async function run(path:string,body:unknown={},method='POST'){
    setPending(path);setNotice('');
    try{
      const result=await api<{state?:string;submitted?:string[];removed?:boolean;warning?:string}>('/github/'+path,body,method);
      if(result.state==='stopping')toast.info('Stop requested. Waiting for GitHub to confirm completion.');
      else if(result.state==='stopped')toast.success('GitHub confirmed the worker has stopped.');
      else if(result.state==='capacity')toast.info('No available slots or no work due.');
      else if(result.state==='pending')toast.info('A pool check is already running.');
      else toast.success(result.removed?'GitHub account removed':result.submitted?.length?'Worker dispatch requested':'Workers updated');
      if(result.warning)setNotice(result.warning);
      return true;
    }catch(error){setNotice(error instanceof Error?error.message:'Worker update failed');return false;}
    finally{setPending('');refresh();onChange();}
  }
  return <div className="flex flex-col gap-4">
    <ChromeDesktops/>
    <BrowsingWorker/>
    <section className="min-w-0 rounded-lg border text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
        <div><h2 className="font-semibold">Worker location</h2><p className="text-xs text-muted-foreground">Choose where Flow runs browsing, transfers, metadata and watcher scans.</p></div>
        <Status value={settings?.mode==='paused'?'paused':external?'external':settings?.mode==='server'?'this server':'loading'}/>
      </div>
      {execution.error&&<p className="p-4 text-destructive">{execution.error.message}</p>}
      {settings&&<div className="divide-y">
        <div className="flex flex-wrap items-center justify-between gap-3 p-4">
          <div><p className="font-medium">This server</p><p className="text-xs text-muted-foreground">{settings.available?'Uses the website host and its temporary disk.':'Requires the VPS runtime image or FLOW_SERVER_PYTHON.'}</p></div>
          <div className="flex items-center gap-3">
            {settings.mode==='server'&&<><span className="text-xs">{settings.runs.filter(r=>r.purpose==='transfer').length} transfers / {settings.runs.some(r=>r.purpose==='browse')?'browser running':'browser idle'}</span>
              <label className="text-xs">Transfer limit <select className="rounded border bg-background p-1" value={settings.limit} disabled={busy} onChange={e=>mode('server',Number(e.target.value))}>{[1,2,3,4,5].map(n=><option key={n}>{n}</option>)}</select></label></>}
            <Button size="sm" variant="outline" disabled={busy||(!settings.available&&settings.mode!=='server')} onClick={()=>mode(settings.mode==='server'?'paused':'server')}>{settings.mode==='server'?'Disable':'Use this server'}</Button>
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 p-4">
          <div><p className="font-medium">External workers</p><p className="text-xs text-muted-foreground">Turning this off pauses new work and disconnects Local hosted sessions. GitHub accounts stay connected.</p></div>
          <Button size="sm" variant="outline" disabled={busy} onClick={()=>mode(external?'paused':'local-only')}>{external?'Disable external workers':'Enable external workers'}</Button>
        </div>
        {external&&<div className="space-y-3 bg-muted/20 p-4">
          <label className="flex items-center gap-2"><input type="checkbox" checked={gitEnabled} disabled={busy} onChange={()=>mode(gitEnabled?(localEnabled?'local-only':'paused'):localEnabled?'mixed':'github')}/>GitHub Actions</label>
          <label className="flex items-center gap-2"><input type="checkbox" checked={localEnabled} disabled={busy} onChange={()=>mode(localEnabled?(gitEnabled?'github':'paused'):gitEnabled?'mixed':'local-only')}/>Local hosted</label>
          {localEnabled&&<>
            <p className="text-xs text-muted-foreground">The Windows launcher checks Python 3.12, Chrome and FFmpeg and installs missing dependencies. Each session adds one transfer slot for up to six hours. The first connected machine handles browsing. Close with Ctrl+C.</p>
            {settings.devices.map(device=><div key={device.id} className="flex flex-wrap items-center justify-between gap-2"><span>{device.login} / last seen {new Date(device.checked_at*1000).toLocaleTimeString()}</span><Button size="sm" variant="outline" disabled={busy} onClick={()=>configure('/disconnect',{id:device.id})}>Disconnect</Button></div>)}
            <Button size="sm" disabled={busy} onClick={()=>configure('/pair',{})}>Add local worker</Button>
            {pair&&!settings.devices.some(device=>device.id===pair.id)&&<div className="min-w-0 space-y-2 rounded-md border bg-background p-3">
              <div className="flex flex-wrap items-center justify-between gap-2"><select aria-label="Command platform" className="rounded border bg-background p-1" value={windows?'windows':'unix'} onChange={e=>setWindows(e.target.value==='windows')}><option value="windows">Windows PowerShell</option><option value="unix">Linux / macOS</option></select>
                <Button size="sm" variant="outline" onClick={async()=>{try{await navigator.clipboard.writeText(command);toast.success('Command copied');}catch{toast.error('Select and copy the command manually.');}}}>Copy command</Button></div>
              {windows&&pair.launcher&&<div className="space-y-2">
                <Button size="sm" onClick={()=>{
                  const url=URL.createObjectURL(new Blob([pair.launcher],{type:'application/octet-stream'}));
                  const link=document.createElement('a');link.href=url;link.download='Flow-Local.cmd';link.click();
                  setTimeout(()=>URL.revokeObjectURL(url),30000);
                }}>Download Windows launcher</Button>
                <p className="text-xs text-muted-foreground">Save in a private folder on a drive with space and double-click. Setup uses Windows Package Manager if needed. Runtime and temporary files stay beside the launcher. Delete the private launcher after pairing.</p>
              </div>}
              <p className="text-xs font-medium">{windows?'PowerShell setup command':'Manual command for Python 3.12 and Chrome'}</p>
              <textarea readOnly rows={4} aria-label="One-time command" className="w-full resize-y rounded bg-muted p-2 font-mono text-xs" onFocus={e=>e.target.select()} value={command}/>
              <p className="text-xs text-muted-foreground">Private one-time command. Expires at {new Date(pair.expires*1000).toLocaleTimeString()}. Keep the terminal open. Do not share the launcher or command.</p>
              <Button size="sm" variant="ghost" disabled={busy} onClick={()=>configure('/disconnect',{id:pair.id})}>Revoke command</Button>
            </div>}
          </>}
        </div>}
        {settings.error&&<p className="p-3 text-xs text-destructive">{settings.error}</p>}
      </div>}
    </section>
    {error&&<Alert variant="destructive"><AlertTitle>Worker refresh interrupted</AlertTitle><AlertDescription>{error.message} Retrying automatically.<Button onClick={refresh} variant="outline" size="sm">Retry</Button></AlertDescription></Alert>}
    {notice&&<Alert><AlertTitle>Workers</AlertTitle><AlertDescription>{notice}</AlertDescription></Alert>}
    <div className="flex flex-wrap items-center justify-between gap-3"><div><p className="text-sm font-medium">GitHub capacity {gitEnabled?null:"(disabled)"}</p><p className="text-xs text-muted-foreground">{active} active or queued / {configuredSlots} configured slots (up to 5 per account) · {data?.accounts.length??0} {data?.accounts.length===1?'account':'accounts'} · refreshes every 30 seconds{data?.retiring?` · ${data.retiring} retiring`:''}</p></div><div className="flex flex-wrap gap-2"><Button size="sm" disabled={!gitEnabled||!data?.configured||busy} onClick={connect}><Github data-icon="inline-start"/>Connect GitHub</Button><Button size="sm" variant="outline" disabled={busy||!gitEnabled||!data?.accounts.some(account=>account.canDispatch)} onClick={()=>run('auto')}><Play data-icon="inline-start"/>Run due work</Button><Button size="sm" variant="ghost" disabled={busy} onClick={()=>run('refresh')}><RefreshCw className={busy?'animate-spin':''} data-icon="inline-start"/>Refresh</Button></div></div>
    {gitEnabled&&draining&&<Alert><AlertTitle>Checking worker admission</AlertTitle><AlertDescription>Flow is verifying which slots can safely start workers. Unresolved reservations stay charged, while remaining verified capacity can be admitted. Existing transfers can continue.</AlertDescription></Alert>}
    {gitEnabled&&!data?.configured&&<p className="text-xs text-muted-foreground">Set GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET on the server to enable GitHub OAuth.</p>}
    <div className="hidden overflow-hidden rounded-md border xl:block"><Table><TableHeader><TableRow><TableHead>Account / repository</TableHead><TableHead>Status</TableHead><TableHead>Runs</TableHead><TableHead>Limit</TableHead><TableHead>Checked</TableHead><TableHead className="text-right">Controls</TableHead></TableRow></TableHeader><TableBody>{data?.accounts.map(account=>{
      const path='accounts/'+account.id+'/';
      return <TableRow key={account.id}><TableCell><div className="font-medium">{account.login}</div>{account.repository?<a href={'https://github.com/'+account.repository+'/actions'} target="_blank" rel="noreferrer" className="break-all text-xs text-muted-foreground hover:text-primary">{account.repository} · {account.visibility}</a>:<span className="text-xs text-muted-foreground">Waiting for repository sync</span>}{account.last_error&&<p className="mt-1 max-w-xs text-xs text-destructive">{account.last_error}</p>}{account.capacityNote&&<p className="mt-1 max-w-xs text-xs text-muted-foreground">{account.capacityNote}</p>}<ReservationDetails account={account}/></TableCell><TableCell><Status value={account.enabled?(account.capacityState==='draining'?'checking':account.state):'disabled'}/></TableCell><TableCell><div className="flex max-w-xs flex-col gap-1">{account.runs.map(item=>runControl(account,item))}{!account.runs.length&&<span className="text-xs text-muted-foreground">No recent runs</span>}</div></TableCell><TableCell><Select value={String(account.max_workers)} disabled={busy} onValueChange={value=>run(path+'control',{enabled:!!account.enabled,maxWorkers:Number(value)})}><SelectTrigger aria-label={'Maximum workers for '+account.login} className="h-8 w-16"><SelectValue/></SelectTrigger><SelectContent><SelectGroup>{[1,2,3,4,5].map(n=><SelectItem key={n} value={String(n)}>{n}</SelectItem>)}</SelectGroup></SelectContent></Select></TableCell><TableCell className="text-xs text-muted-foreground">{account.checked_at?new Date(account.checked_at*1000).toLocaleTimeString():'Waiting'}</TableCell><TableCell><div className="flex flex-wrap justify-end gap-1"><Button size="sm" variant="outline" disabled={busy||!gitEnabled||!account.canDispatch} onClick={()=>run(path+'dispatch')}><Play data-icon="inline-start"/>Start</Button><Button size="sm" variant="outline" disabled={busy} onClick={()=>run(path+'provision')}>{pending===path+'provision'?<LoaderCircle className="animate-spin" data-icon="inline-start"/>:'Sync'}</Button><Button size="sm" variant="ghost" disabled={busy} onClick={()=>run(path+'control',{enabled:!account.enabled})}>{account.enabled?'Disable':'Enable'}</Button><Button size="sm" variant="destructive" aria-label={'Remove '+account.login} disabled={busy} onClick={()=>setRemoving(account)}><Trash2 data-icon="inline-start"/>Remove</Button></div></TableCell></TableRow>;
    })}{!data?.accounts.length&&<TableRow><TableCell colSpan={6} className="py-8 text-center text-muted-foreground">{data?'No GitHub accounts connected.':'Loading GitHub accounts…'}</TableCell></TableRow>}</TableBody></Table></div>
    <div className="flex flex-col divide-y rounded-md border xl:hidden">{data?.accounts.map(account=>{const path='accounts/'+account.id+'/';return <article key={'mobile-'+account.id} className="flex min-w-0 flex-col gap-2.5 p-3"><div className="flex min-w-0 items-start justify-between gap-2"><div className="min-w-0"><p className="truncate text-sm font-medium">{account.login}</p>{account.repository?<a href={'https://github.com/'+account.repository+'/actions'} target="_blank" rel="noreferrer" className="block break-all text-xs text-muted-foreground hover:text-primary">{account.repository} · {account.visibility}</a>:<p className="text-xs text-muted-foreground">Waiting for repository sync</p>}</div><Status value={account.enabled?(account.capacityState==='draining'?'checking':account.state):'disabled'}/></div>{account.last_error&&<p className="text-xs text-destructive">{account.last_error}</p>}{account.capacityNote&&<p className="mt-1 max-w-xs text-xs text-muted-foreground">{account.capacityNote}</p>}<ReservationDetails account={account}/><div className="flex flex-wrap items-center justify-between gap-2 border-t pt-2"><span className="text-xs text-muted-foreground">Worker limit</span><Select value={String(account.max_workers)} disabled={busy} onValueChange={value=>run(path+'control',{enabled:!!account.enabled,maxWorkers:Number(value)})}><SelectTrigger aria-label={'Maximum workers for '+account.login} className="h-8 w-16"><SelectValue/></SelectTrigger><SelectContent><SelectGroup>{[1,2,3,4,5].map(n=><SelectItem key={n} value={String(n)}>{n}</SelectItem>)}</SelectGroup></SelectContent></Select><span className="ml-auto text-xs text-muted-foreground">Checked {account.checked_at?new Date(account.checked_at*1000).toLocaleTimeString():'waiting'}</span></div>{account.runs.length>0&&<div className="flex flex-wrap gap-2 border-t pt-2 text-xs">{account.runs.map(item=>runControl(account,item))}</div>}<div className="grid grid-cols-2 gap-1 border-t pt-2"><Button size="sm" variant="outline" disabled={busy||!gitEnabled||!account.canDispatch} onClick={()=>run(path+'dispatch')}><Play data-icon="inline-start"/>Start worker</Button><Button size="sm" variant="outline" disabled={busy} onClick={()=>run(path+'provision')}>{pending===path+'provision'?<LoaderCircle className="animate-spin" data-icon="inline-start"/>:'Sync'}</Button><Button size="sm" variant="ghost" disabled={busy} onClick={()=>run(path+'control',{enabled:!account.enabled})}>{account.enabled?'Disable':'Enable'}</Button><Button size="sm" variant="destructive" aria-label={'Remove '+account.login} disabled={busy} onClick={()=>setRemoving(account)}><Trash2 data-icon="inline-start"/>Remove</Button></div></article>})}{!data?.accounts.length&&<p className="px-3 py-8 text-center text-xs text-muted-foreground">{data?'No GitHub accounts connected.':'Loading GitHub accounts…'}</p>}</div>
    <Dialog open={!!removing} onOpenChange={open=>{if(!open&&!busy)setRemoving(null);}}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Remove GitHub account?</DialogTitle>
          <DialogDescription>Remove {removing?.login} from Flow and revoke its worker access. Flow will try to disable its worker workflow and cancel active runs. Transfer history and the GitHub repository are preserved. You can reconnect later.</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={()=>setRemoving(null)}>Cancel</Button>
          <Button variant="destructive" disabled={busy} onClick={async()=>{if(removing&&await run('accounts/'+removing.id,{},'DELETE'))setRemoving(null);}}>
            {busy?<LoaderCircle className="animate-spin" data-icon="inline-start"/>:<Trash2 data-icon="inline-start"/>}{busy?'Removing':'Remove account'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>;
}

export function MetadataView(props:{jobs:Job[];onTrace:(id:string)=>void;onChange:()=>void}){return <MetadataWorkspace {...props}/>;}

function SettingsDetails(){const {data,error,refresh}=useResource<{dashboard:string;callbackUrl:string}>('/settings');return <div className="flex flex-col gap-4"><div><p className="text-sm font-medium">Workspace settings</p><p className="text-xs text-muted-foreground">Server-managed connection details and session controls.</p></div>{error&&<Alert variant="destructive"><AlertTitle>Settings refresh interrupted</AlertTitle><AlertDescription>{error.message}<Button variant="outline" size="sm" onClick={refresh}>Retry</Button></AlertDescription></Alert>}<section className="overflow-hidden rounded-md border"><header className="border-b bg-muted/20 px-3 py-2.5"><h2 className="text-sm font-medium">Connectivity</h2><p className="text-xs text-muted-foreground">Configured by the Flow server.</p></header><div className="p-3"><FieldGroup className="gap-4"><Field><FieldLabel htmlFor="settings-dashboard">Dashboard URL</FieldLabel><Input id="settings-dashboard" readOnly value={data?.dashboard??''} className="h-9 font-mono text-xs"/><FieldDescription>Set NILEFRAME_DASHBOARD_URL on the server, then reconnect to change domains.</FieldDescription></Field><Field><FieldLabel htmlFor="settings-callback">Flow callback</FieldLabel><Input id="settings-callback" readOnly value={data?.callbackUrl??''} className="h-9 font-mono text-xs"/><FieldDescription>Registered automatically during approval.</FieldDescription></Field></FieldGroup></div></section><section className="flex flex-wrap items-center justify-between gap-3 rounded-md border px-3 py-3"><div><h2 className="text-sm font-medium">Persistent records</h2><p className="text-xs text-muted-foreground">Back up PostgreSQL and ENCRYPTION_KEY together.</p></div><Database className="size-4 text-muted-foreground"/></section><div className="flex justify-end"><Button variant="outline" size="sm" onClick={async()=>{if(await action('/logout',{}))location.reload();}}>Lock workspace</Button></div></div>;}
export function SettingsView(){return <><SettingsDetails/><WorkspaceReset/></>;}
