'use client';
import {ChromeLink} from './browser-verification';
import {AssignedMappings,useSiteMappings} from './metadata-mappings';

import {useEffect,useRef,useState,type FormEvent} from 'react';
import {ArrowDownToLine,ArrowLeft,ArrowRight,ArrowUpRight,CheckCheck,ChevronDown,Clock3,Film,Globe2,Layers3,LoaderCircle,Play,RefreshCw,Search,Workflow,X} from 'lucide-react';
import {toast} from 'sonner';
import {useMember} from './sign-in';
import {api,useResource,type Job,type Panel} from '@/lib/api';
import {sourceCatalog} from '@/lib/source-catalog';
import {waitForSourcePage} from '@/lib/source-page-poll';
import {mappingCoversSite} from '@/lib/metadata-platforms';
import {configurationPresetId} from '@/lib/transfer-configuration';
import {cn} from '@/lib/utils';
import {CategorySelect} from './category-select';
import {SourceDetailsDialog,type SourceDetailsState} from './source-details-dialog';
import type {MetadataCandidate} from '@/server/metadata-auto-policy';
import {TransferTable} from './transfer-table';
import {usePanelAccess} from './panel-access';
import {Alert,AlertDescription,AlertTitle} from './ui/alert';
import {Badge} from './ui/badge';
import {Button} from './ui/button';
import {Checkbox} from './ui/checkbox';
import {Empty,EmptyContent,EmptyDescription,EmptyHeader,EmptyMedia,EmptyTitle} from './ui/empty';
import {Field,FieldGroup,FieldLabel} from './ui/field';
import {InputGroup,InputGroupAddon,InputGroupButton,InputGroupInput} from './ui/input-group';
import {Select,SelectContent,SelectGroup,SelectItem,SelectLabel,SelectTrigger,SelectValue} from './ui/select';
import {Skeleton} from './ui/skeleton';
import {Tabs,TabsContent,TabsList,TabsTrigger} from './ui/tabs';
import {Table,TableBody,TableCell,TableHead,TableHeader,TableRow} from './ui/table';

type SourceSite={id:string;name:string;type:'jav'|'other';available:boolean;availabilityReason?:string;dynamicCategories:boolean;qualityMode:'variants'|'provider-default'|'none';watchable:boolean;groups:{id:string;name:string;targets:{id:string;name:string}[]}[]};
type Criteria={provider:string;category:string;page:number;offset:number;query:string};
export type SourceVideo={streams?:string[];id:string;url:string;title:string;thumbnail:string;duration:string;referenceCode:string;publishedAt?:number|null;metadata?:MetadataCandidate;javMetadata?:MetadataCandidate;quality?:{status:'not_checked'|'available'|'unavailable';options:string[]}};
type SourceCategory={id:string;name:string;url:string};
type SourcePage=Criteria&{id:string;status:'queued'|'running'|'ready'|'failed';items:SourceVideo[];categories?:SourceCategory[];hasNext:boolean;nextOffset:number|null;error:string|null;updatedAt:number};
export type Quality='highest'|'lowest'|'provider-default'|`${number}`;
type Selection={pageId:string;videoId:string;url:string;title:string;provider:string;quality?:Quality};
type QualityCheck={taskId?:string;status:'queued'|'running'|'available'|'unavailable'|'failed';options:string[];checkedAt?:number;error?:string};
type BrowseRunner={state:'offline'|'queued'|'starting'|'running'|'verification'|'stalled'|'blocked';verificationId?:string;idleSeconds:number;lastActivityAt?:number|null;lastSeenAt?:number|null;idleUntil?:number|null;runUrl?:string;canStart:boolean;message?:string};
const qualities:{value:Quality;label:string}[]=[{value:'highest',label:'Best available'},{value:'2160',label:'2160p'},{value:'1080',label:'1080p'},{value:'720',label:'720p'},{value:'480',label:'480p'},{value:'360',label:'360p'},{value:'lowest',label:'Smallest available'}];
const qualityName=(value:Quality)=>value==='highest'?'Best available':value==='lowest'?'Smallest available':value==='provider-default'?'Site default':value+'p';
const selectionLimit=50;
const detailSites=new Set(['HQPorner','JOSPorn','JoysPorn','RexPorn','FullPorn','Porn00','PornHD8K','FullPorner','CzechVideo','JAVGuru']);
const listingKey=(value:Criteria)=>JSON.stringify([value.provider,value.category,value.page,value.offset,value.query]);
const qualityKey=(value:Pick<Selection,'provider'|'url'>)=>JSON.stringify([value.provider,value.url]);

export function BrowsingWorker(){
  const member=useMember();
  const runner=useResource<BrowseRunner>('/browse/runner',true,10000);
  const [busy,setBusy]=useState(false),[failure,setFailure]=useState('');
  const [submitted,setSubmitted]=useState<{before:BrowseRunner|undefined;value:BrowseRunner}|null>(null);
  const controller=useRef<AbortController|null>(null);
  useEffect(()=>()=>{controller.current?.abort();},[]);
  const submittedCurrent=submitted&&runner.data===submitted.before?submitted.value:null;
  const status=submittedCurrent??runner.data;
  const state=busy?'starting':status?.state;
  const message=status?.message?.trim()||(state==='offline'&&!status?.canStart?'Enable a worker in Workers to start a browsing session.':state==='starting'?'Waiting for GitHub runner capacity and startup.':state==='running'?'Browsing runner ready.':'Start a runner, or browse a page to start one automatically.');
  let runUrl:string|undefined;
  try{const url=new URL(status?.runUrl??'');if(url.origin==='https://github.com'&&!url.username&&!url.password&&/\/actions\/runs\/\d+\/?$/.test(url.pathname))runUrl=url.href;}catch{}
  const [requested,setRequested]=useState(false);
  useEffect(()=>{
    if(!requested)return;
    const timer=setTimeout(()=>setRequested(false),status?.verificationId?0:300000);
    return()=>clearTimeout(timer);
  },[requested,status?.verificationId]);
  async function start(desktop=false){
    if(controller.current||(!status?.canStart&&!desktop))return;
    const request=new AbortController();controller.current=request;setBusy(true);setFailure('');
    try{
      const result=await api<BrowseRunner>('/browse/runner',desktop?{desktop:true}:{},'POST',request.signal);
      if(desktop)setRequested(true);
      if(request.signal.aborted)return;
      setSubmitted({before:runner.data,value:result});runner.refresh();
    }catch(error){if(!request.signal.aborted)setFailure(error instanceof Error?error.message:'The browsing worker could not be started.');}
    finally{if(controller.current===request){controller.current=null;if(!request.signal.aborted)setBusy(false);}}
  }
  return <section aria-label="Browsing worker" className="flex flex-col gap-3 rounded-md border bg-background px-3 py-3">
    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 flex-1 flex-col gap-1.5"><div className="flex flex-wrap items-center gap-2"><Workflow className="size-4 text-muted-foreground"/><span className="text-sm font-medium">Browsing worker</span><Badge variant={state==='running'?'secondary':'outline'} aria-live="polite">{state==='starting'&&<LoaderCircle className="animate-spin" data-icon="inline-start"/>}{state==='verification'?'Verification required':state==='running'?'Running':state==='starting'?'Starting':state==='offline'?'Offline':state==='queued'?'Queued':state==='stalled'?'Stalled':state==='blocked'?'Blocked':'Checking runner'}</Badge>{status&&<span role="status" className="text-xs text-muted-foreground">{message}</span>}</div><p className="text-xs text-muted-foreground">One worker · stops after 1 hour without browsing. New browsing activity extends the session.</p></div>
      <div className="flex flex-wrap gap-2">{!member&&status&&!status.verificationId&&(status.canStart||state==='running'||state==='starting')&&<Button type="button" size="sm" variant="outline" disabled={busy||requested} onClick={()=>void start(true)}>{requested?'Waiting for Chrome':state==='running'?'Test runner input':'Start and test runner'}</Button>}{status?.verificationId&&<ChromeLink id={status.verificationId} label="Open worker view"/>}{runUrl&&<Button asChild variant="ghost" size="sm"><a href={runUrl} target="_blank" rel="noopener noreferrer">View runner<ArrowUpRight data-icon="inline-end"/></a></Button>}<Button type="button" variant="outline" size="sm" disabled={busy||!!runner.error||!status?.canStart} onClick={()=>void start()}>{state==='starting'?<LoaderCircle className="animate-spin" data-icon="inline-start"/>:<Play data-icon="inline-start"/>}{state==='verification'?'Waiting for verification':state==='starting'?'Starting browsing worker':state==='running'?'Browsing worker active':'Start browsing worker'}</Button></div>
    </div>
    {(runner.error||failure)&&<Alert variant="destructive"><AlertTitle>Browsing worker unavailable</AlertTitle><AlertDescription><p>{failure||runner.error?.message} Cached videos and your current selection are preserved.</p><Button type="button" variant="outline" size="sm" onClick={()=>{setFailure('');runner.refresh();}}><RefreshCw data-icon="inline-start"/>Retry runner status</Button></AlertDescription></Alert>}
  </section>;
}

function Poster({video,selected,onToggle,disabled}:{video:SourceVideo;selected:boolean;onToggle:()=>void;disabled:boolean}){
  const [failed,setFailed]=useState('');
  return <button type="button" aria-label={'Toggle selection for '+video.title} aria-pressed={selected} disabled={disabled} onClick={onToggle} className={cn('group relative flex aspect-video w-full items-center justify-center overflow-hidden rounded-sm border bg-muted outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',selected&&'ring-2 ring-primary/40')}>
    {video.thumbnail&&failed!==video.thumbnail?
      // External posters load directly in the browser, without a server image proxy.
      // eslint-disable-next-line @next/next/no-img-element
      <img src={video.thumbnail} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={()=>setFailed(video.thumbnail)} className="size-full object-cover transition-opacity duration-150 motion-safe:group-hover:opacity-80"/>:
      <Film className="size-5 text-muted-foreground"/>}
    {selected&&<Badge className="absolute right-1 bottom-1"><CheckCheck data-icon="inline-start"/><span className="sr-only">Selected</span></Badge>}
  </button>;
}

import {transferGroup as group,isTransferPending,hasTransferAttention} from '@/lib/transfer-state';
export function TransferWorkspace({configuration,panels,jobs,onTrace,onChange,onWorkers,initialTab}:{configuration?:import('@/lib/transfer-configuration').TransferConfiguration;onWorkers:()=>void;panels:Panel[];jobs:Job[];onTrace:(id:string)=>void;onChange:()=>void;initialTab?:'browse'|'queue'}){
  const [tab,setTab]=useState<string>(initialTab??'browse');
  const [filter,setFilter]=useState(''),[status,setStatus]=useState('pending');
  const groups=[{id:'active',label:'Active'},{id:'queued',label:'Queued'},{id:'attention',label:'Needs attention'},{id:'paused',label:'Paused'},{id:'completed',label:'Transferred'},{id:'cancelled',label:'Cancelled'}];
  const filtered=jobs.filter(job=>(status==='all'||status==='pending'&&isTransferPending(job)||(status==='attention'?hasTransferAttention(job):group(job)===status))&&[job.title,job.reference_code,job.media_id,job.id,job.asset_id,job.upload_id].some(value=>value?.toLowerCase().includes(filter.trim().toLowerCase())));
  return <Tabs value={tab} onValueChange={setTab} className="min-w-0 gap-4">
    <TabsList aria-label="Transfers view" variant="line">
      <TabsTrigger value="browse"><Globe2 data-icon="inline-start"/>Browse sites</TabsTrigger>
      <TabsTrigger value="queue"><Layers3 data-icon="inline-start"/>Transfers<Badge variant="secondary">{jobs.filter(isTransferPending).length}</Badge></TabsTrigger>
    </TabsList>
    <TabsContent value="browse" forceMount className="data-[state=inactive]:hidden"><SiteBrowser configuration={configuration} onWorkers={onWorkers} panels={panels} onQueued={()=>{onChange();setTab('queue');}}/></TabsContent>
    <TabsContent value="queue" className="flex min-w-0 flex-col gap-4">
      <dl className="flow-counts grid overflow-hidden rounded-md border">{groups.map(item=><div key={item.id} className="flex min-w-0 flex-col gap-1 px-3 py-3"><dt className="text-xs text-muted-foreground">{item.label}</dt><dd className="text-lg font-semibold tabular-nums">{jobs.filter(job=>item.id==='attention'?hasTransferAttention(job):group(job)===item.id).length}</dd></div>)}</dl>
      <FieldGroup className="grid items-end gap-3 sm:grid-cols-[minmax(0,1fr)_190px]">
        <Field><FieldLabel htmlFor="transfer-search" className="sr-only">Search transfers</FieldLabel><InputGroup><InputGroupAddon><Search/></InputGroupAddon><InputGroupInput id="transfer-search" placeholder="Search title, reference, asset or media ID" value={filter} onChange={event=>setFilter(event.target.value)}/>{filter&&<InputGroupAddon align="inline-end"><InputGroupButton aria-label="Clear transfer search" onClick={()=>setFilter('')}><X/></InputGroupButton></InputGroupAddon>}</InputGroup></Field>
        <Field><FieldLabel htmlFor="transfer-status" className="sr-only">Filter transfer status</FieldLabel><Select value={status} onValueChange={setStatus}><SelectTrigger id="transfer-status" aria-label="Filter transfer status" className="w-full"><SelectValue/></SelectTrigger><SelectContent><SelectGroup><SelectItem value="pending">Transfer queue</SelectItem><SelectItem value="all">All transfers</SelectItem>{groups.map(item=><SelectItem key={item.id} value={item.id}>{item.label}</SelectItem>)}</SelectGroup></SelectContent></Select></Field>
      </FieldGroup>
      <TransferTable jobs={filtered} onTrace={onTrace} onChange={onChange} title={status==='pending'?'Transfer queue':'Transfer history'} extra={<span className="text-xs text-muted-foreground">{filtered.length} of {jobs.length} shown</span>}/>
    </TabsContent>
  </Tabs>;
}

export function SiteBrowser({configuration,panels,onQueued,onWorkers}:{configuration?:import('@/lib/transfer-configuration').TransferConfiguration;onWorkers:()=>void;panels:Panel[];onQueued:()=>void}){
  const access=usePanelAccess();
  const member=useMember();
  const catalog=useResource<{sites:SourceSite[];workerReady:boolean}>('/browse/catalog',true,30000);
  const mappingProfiles=useResource<{profiles:{id:string;panelId:string;system:string;platforms?:string[]}[]}>('/metadata-mappings',!!configuration,15000);
  const initialProvider=configuration?.settings.siteMode==='ask'?'':configuration?.settings.sites[0]??'JableTV';
  const initialCategory=configuration?.settings.sourceTargets?.[initialProvider]?.categoryMode==='selected'
    ?configuration.settings.sourceTargets[initialProvider].categories[0]??'latest'
    :sourceCatalog.find(site=>site.id===initialProvider)?.groups[0]?.targets[0]?.id??'latest';
  const [criteria,setCriteria]=useState<Criteria>({provider:initialProvider,category:initialCategory,page:1,offset:0,query:''});
  const [draft,setDraft]=useState('');
  const [pages,setPages]=useState<Record<string,SourcePage>>({});
  const [task,setTask]=useState<SourcePage|null>(null);
  const [history,setHistory]=useState<Criteria[]>([]);
  const [pending,setPending]=useState(false);
  const [dynamicCategories,setDynamicCategories]=useState<Record<string,SourceCategory[]>>({});
  const [categoryStates,setCategoryStates]=useState<Record<string,{status:'loading'|'ready'|'failed';error?:string}>>({});
  const [loadError,setLoadError]=useState('');
  const [transferError,setTransferError]=useState('');
  const [selected,setSelected]=useState<Record<string,Selection>>({});
  const [siteMappings,setSiteMappings]=useState<Record<string,string>>({});
  const [panelId,setPanelId]=useState(panels[0]?.id??'');
  const lookup=useSiteMappings(panelId,!configuration);
  const [quality,setQuality]=useState<Quality>((configuration?.settings.quality==='ask'?undefined:configuration?.settings.quality) as Quality??'highest');
  const [qualityConfirmed,setQualityConfirmed]=useState(configuration?.settings.quality!=='ask');
  const [qualityCache,setQualityCache]=useState<Record<string,QualityCheck>>({});
  const [detailsCache,setDetailsCache]=useState<Record<string,SourceDetailsState>>({});
  const [detailsTarget,setDetailsTarget]=useState<{video:SourceVideo;value:Selection}|null>(null);
  const [detailQuality,setDetailQuality]=useState<Quality>('highest');
  const [selectedExpanded,setSelectedExpanded]=useState(false);
  const [transferring,setTransferring]=useState(false);
  const controller=useRef<AbortController|null>(null);
  const categoryRequests=useRef(new Map<string,AbortController>());
  const qualityRequests=useRef(new Map<string,AbortController>());
  const detailRequests=useRef(new Map<string,AbortController>());
  const timer=useRef<ReturnType<typeof setTimeout>|null>(null);
  const sequence=useRef(0);
  const initialPanel=useRef(!!panels[0]);
  useEffect(()=>{
    if(!initialPanel.current&&panels.length){initialPanel.current=true;setPanelId(panels[0].id);}
  },[panels]);
  useEffect(()=>()=>{sequence.current++;controller.current?.abort();if(timer.current)clearTimeout(timer.current);
    for(const request of categoryRequests.current.values())request.abort();
    for(const request of qualityRequests.current.values())request.abort();
    for(const request of detailRequests.current.values())request.abort();
  },[]);

  const key=listingKey(criteria);
  function sourceAllowed(provider:string){
    if(!configuration)return true;
    if(configuration.settings.sites.length&&!configuration.settings.sites.includes(provider))return false;
    return configuration.settings.panelIds.every(panel=>{
      const preset=configurationPresetId(configuration.settings,panel,provider);
      const profile=mappingProfiles.data?.profiles.find(value=>value.id===preset&&value.panelId===panel);
      return !!profile&&mappingCoversSite(profile,provider);
    });
  }
  const allowedSites=(catalog.data?.sites??[]).filter(value=>sourceAllowed(value.id));
  const site=allowedSites.find(value=>value.id===criteria.provider);
  const categoryPolicy=configuration?.settings.sourceTargets?.[criteria.provider];
  const categoryAllowed=(category:string)=>categoryPolicy?.categoryMode!=='selected'||categoryPolicy.categories.includes(category);
  const performerMode=criteria.provider==='HQPorner'&&criteria.category==='feed:performer';
  const performerNeeded=performerMode&&!criteria.query;
  const current=pages[key];
  const visible=current?.items??[];
  const request=task&&listingKey(task)===key?task:null;
  const selections=Object.values(selected);
  const selectedSites=selections.length?[...new Set(selections.map(value=>value.provider))]:[criteria.provider];
  const visibleCategories=(dynamicCategories[criteria.provider]??[]).filter(value=>categoryAllowed(value.id));
  const categoryGroups=[...(site?.groups??[]).map(group=>({name:group.name,items:group.targets.filter(target=>categoryAllowed(target.id))})),
    {name:'Site categories',items:visibleCategories},
    {name:'Saved categories',items:categoryPolicy?.categoryMode==='selected'?categoryPolicy.categories.filter(id=>!site?.groups.some(group=>group.targets.some(target=>target.id===id))&&!visibleCategories.some(target=>target.id===id)).map(id=>({id,name:id})):[]}];
  const selectedOnPage=visible.filter(video=>!!selected[video.id]).length;
  const allOnPage=visible.length>0&&selectedOnPage===visible.length;
  const selectedSources=new Set(selections.map(value=>value.provider)).size;
  const validPanel=panels.some(panel=>panel.id===panelId);
  const queryLabel=criteria.query?'Search results for "'+criteria.query+'"':criteria.category==='latest'?'Latest videos':site?.groups.flatMap(group=>group.targets).find(target=>target.id===criteria.category)?.name??visibleCategories.find(item=>item.id===criteria.category)?.name??'Category videos';
  const effectiveQuality=(value:Selection)=>{
    const selectedSite=catalog.data?.sites.find(item=>item.id===value.provider);
    return value.quality??(selectedSite?.qualityMode==='provider-default'?'provider-default':quality);
  };
  const qualityNeedsReview=selections.some(value=>{
    const selectedSite=catalog.data?.sites.find(item=>item.id===value.provider),chosen=effectiveQuality(value);
    if(!selectedSite?.dynamicCategories||!/^[1-9][0-9]{2,3}$/.test(chosen))return false;
    const check=qualityCache[qualityKey(value)];
    return check?.status!=='available'||!check.options.includes(chosen)||!check.checkedAt||Date.now()-check.checkedAt>600000;
  });
  function itemQualityOptions(value:Selection){
    const selectedSite=catalog.data?.sites.find(item=>item.id===value.provider);
    if(!selectedSite?.dynamicCategories)return qualities;
    if(selectedSite.qualityMode==='provider-default')return [{value:'provider-default' as const,label:'Site default'}];
    const check=qualityCache[qualityKey(value)];
    if(check?.status==='available'&&check.options.some(option=>/^[1-9][0-9]{2,3}$/.test(option)))
      return [{value:'highest' as const,label:'Best available'},...check.options.filter(option=>/^[1-9][0-9]{2,3}$/.test(option)).map(option=>({value:option as Quality,label:option+'p'})),{value:'lowest' as const,label:'Smallest available'}];
    return [{value:'highest' as const,label:'Best available'}];
  }

  async function load(next:Criteria,refresh=false){
    if(!sourceAllowed(next.provider)){setLoadError('Choose a configured site with a compatible preset for every destination.');return;}
    const policy=configuration?.settings.sourceTargets?.[next.provider];
    if(policy?.categoryMode==='selected'&&!policy.categories.includes(next.category)&&!next.query.trim()){
      setLoadError('Choose a category saved in this transfer configuration.');return;
    }
    if(next.provider==='HQPorner'&&next.category==='feed:performer'&&!next.query.trim()){setLoadError('Enter a performer name or profile URL, then search.');return;}
    const version=++sequence.current;
    controller.current?.abort();
    if(timer.current)clearTimeout(timer.current);
    const activeController=new AbortController();controller.current=activeController;
    setCriteria(next);setLoadError('');setTask(null);setPending(true);
    const active=()=>sequence.current===version&&!activeController.signal.aborted;
    function accept(page:SourcePage){
      if(!active())return;
      if(listingKey(page)!==listingKey(next))throw new Error('The listing did not match the requested site and page. Please retry.');
      setTask(page);
      if(page.status==='ready'){
        setPages(previous=>({...previous,[listingKey(next)]:page}));
        setPending(false);
      }else if(page.status==='failed'){
        setLoadError(page.error||'The site could not be loaded. Retry this page.');setPending(false);
      }else timer.current=setTimeout(()=>void poll(page.id),1500);
    }
    async function poll(id:string){
      try{
        const result=await api<{page:SourcePage}>('/browse/pages/'+encodeURIComponent(id),undefined,'GET',activeController.signal);
        accept(result.page);
      }catch(error){if(active()){setLoadError(error instanceof Error?error.message:'The site could not be loaded.');setPending(false);}}
    }
    try{
      const result=await api<{page:SourcePage}>('/browse/pages',{...next,refresh},'POST',activeController.signal);
      accept(result.page);
    }catch(error){if(active()){setLoadError(error instanceof Error?error.message:'The site could not be loaded.');setPending(false);}}
  }
  async function loadCategories(provider:string,refresh=false){
    const selectedSite=catalog.data?.sites.find(value=>value.id===provider);
    if(!selectedSite?.dynamicCategories||!selectedSite.available)return;
    if(!refresh&&categoryStates[provider]?.status==='ready'&&dynamicCategories[provider]?.length)return;
    if(categoryRequests.current.has(provider))return;
    const activeController=new AbortController();categoryRequests.current.set(provider,activeController);
    setCategoryStates(previous=>({...previous,[provider]:{status:'loading'}}));
    const active=()=>!activeController.signal.aborted&&categoryRequests.current.get(provider)===activeController;
    try{
      const result=await api<{page:SourcePage}>('/browse/categories',{provider,refresh},'POST',activeController.signal);
      let page=result.page;
      page=await waitForSourcePage(page,activeController.signal,candidate=>{if(candidate.provider!==provider||candidate.category!=='__categories__')throw new Error('The category response did not match the selected site.');});
      if(!active())return;
      if(page.status!=='ready'||!page.categories?.length)throw new Error(page.error||'The site did not return categories. Retry the category list.');
      setDynamicCategories(previous=>({...previous,[provider]:page.categories??[]}));
      setCategoryStates(previous=>({...previous,[provider]:{status:'ready'}}));
    }catch(error){
      if(active())setCategoryStates(previous=>({...previous,[provider]:{status:'failed',error:error instanceof Error?error.message:'The category list could not be loaded.'}}));
    }finally{if(categoryRequests.current.get(provider)===activeController)categoryRequests.current.delete(provider);}
  }
  async function checkQuality(value:Selection){
    const key=qualityKey(value);
    if(qualityRequests.current.has(key))return;
    const activeController=new AbortController();qualityRequests.current.set(key,activeController);
    const active=()=>!activeController.signal.aborted&&qualityRequests.current.get(key)===activeController;
    setQualityCache(previous=>({...previous,[key]:{status:'queued',options:[]}}));
    try{
      let page=(await api<{page:SourcePage}>('/browse/quality',{pageId:value.pageId,videoId:value.videoId},'POST',activeController.signal)).page;
      const valid=(candidate:SourcePage)=>candidate.provider===value.provider&&candidate.category==='__quality__'&&candidate.items.length===1&&candidate.items[0].id===value.videoId&&candidate.items[0].url===value.url;
      page=await waitForSourcePage(page,activeController.signal,candidate=>{if(!valid(candidate))throw new Error('The quality response did not match the selected video.');},pending=>setQualityCache(previous=>({...previous,[key]:{taskId:pending.id,status:pending.status as 'queued'|'running',options:[]}})));
      if(!active())return;
      if(page.status!=='ready')throw new Error(page.error||'The source quality check failed. Retry it.');
      const result=page.items[0].quality;
      if(!result||result.status==='not_checked')throw new Error('The source did not confirm its available qualities. Retry it.');
      setQualityCache(previous=>({...previous,[key]:{taskId:page.id,status:result.status==='available'?'available':'unavailable',options:result.options,checkedAt:Date.now()}}));
    }catch(error){
      if(active())setQualityCache(previous=>({...previous,[key]:{status:'failed',options:[],error:error instanceof Error?error.message:'The quality check failed.'}}));
    }finally{if(qualityRequests.current.get(key)===activeController)qualityRequests.current.delete(key);}
  }
  async function loadDetails(value:Selection,refresh=false){
    const key=qualityKey(value),cached=detailsCache[key];
    if(detailRequests.current.has(key)||!refresh&&cached?.status==='ready'&&cached.checkedAt&&Date.now()-cached.checkedAt<600000)return;
    const request=new AbortController();detailRequests.current.set(key,request);
    const active=()=>!request.signal.aborted&&detailRequests.current.get(key)===request;
    setDetailsCache(previous=>({...previous,[key]:{...previous[key],status:'queued',error:undefined}}));
    try{
      let page=(await api<{page:SourcePage}>('/browse/details',{pageId:value.pageId,videoId:value.videoId,refresh},'POST',request.signal)).page;
      const valid=(candidate:SourcePage)=>candidate.provider===value.provider&&candidate.category==='__details__'&&candidate.items.length===1&&candidate.items[0].id===value.videoId&&candidate.items[0].url===value.url;
      page=await waitForSourcePage(page,request.signal,candidate=>{if(!valid(candidate))throw new Error('The details did not match the selected source video.');},pending=>setDetailsCache(previous=>({...previous,[key]:{...previous[key],status:pending.status as 'queued'|'running'}})));
      if(!active())return;
      if(page.status!=='ready')throw new Error(page.error||'The source details could not be loaded. Retry this video.');
      const video=page.items[0];
      setDetailsCache(previous=>({...previous,[key]:{status:'ready',video,checkedAt:Date.now()}}));
      if(video.quality&&video.quality.status!=='not_checked')setQualityCache(previous=>({...previous,[key]:{taskId:page.id,status:video.quality!.status==='available'?'available':'unavailable',options:video.quality!.options,checkedAt:Date.now()}}));
    }catch(error){if(active())setDetailsCache(previous=>({...previous,[key]:{...previous[key],status:'failed',error:error instanceof Error?error.message:'The source details could not be loaded.'}}));}
    finally{if(detailRequests.current.get(key)===request)detailRequests.current.delete(key);}
  }
  function openDetails(video:SourceVideo){
    if(!current)return;
    const value={pageId:current.id,videoId:video.id,url:video.url,title:video.title,provider:criteria.provider};
    setDetailsTarget({video,value});setDetailQuality(selected[video.id]?.quality??(site?.qualityMode==='provider-default'?'provider-default':quality));
    void loadDetails(value);
  }
  function selectDetails(){
    if(!detailsTarget||transferring)return;
    const value=detailsTarget.value;
    if(!selected[value.videoId]&&selections.length>=selectionLimit){toast.info('Select up to 50 videos in one transfer.');return;}
    setSelected(previous=>({...previous,[value.videoId]:{...value,quality:detailQuality}}));
    setDetailsTarget(null);setTransferError('');
  }
  function chooseSite(provider:string){
    setDraft('');setHistory([]);
    const selectedSite=catalog.data?.sites.find(value=>value.id===provider);
    if(!selectedSite?.available||!sourceAllowed(provider))return;
    const targets=selectedSite.groups.flatMap(group=>group.targets);
    const policy=configuration?.settings.sourceTargets?.[provider];
    const category=policy?.categoryMode==='selected'?(policy.categories[0]??'latest'):targets.find(target=>target.id==='latest')?.id??targets.find(target=>target.id==='feed:latest')?.id??targets[0]?.id??'latest';
    void load({provider,category,query:'',page:1,offset:0});
    void loadCategories(provider);
  }
  function chooseCategory(category:string){
    setDraft('');setHistory([]);
    if(criteria.provider==='HQPorner'&&category==='feed:performer'){
      sequence.current++;controller.current?.abort();if(timer.current)clearTimeout(timer.current);
      setCriteria({...criteria,category,query:'',page:1,offset:0});setTask(null);setPending(false);setLoadError('');return;
    }
    void load({...criteria,category,query:'',page:1,offset:0});
  }
  function search(event:FormEvent<HTMLFormElement>){
    event.preventDefault();setHistory([]);
    const category=criteria.category.startsWith('category:')&&draft.trim()?(site?.groups.flatMap(group=>group.targets).find(target=>target.id==='feed:latest'||target.id==='latest')?.id??'latest'):criteria.category;
    void load({...criteria,category,query:draft.trim(),page:1,offset:0});
  }
  function toggle(video:SourceVideo,checked:boolean){
    if(site?.qualityMode==='none')return openDetails(video);
    if(transferring||!current)return;
    if(checked&&selections.length>=selectionLimit){toast.info('Select up to 50 videos in one transfer.');return;}
    setSelected(previous=>{
      const next={...previous};
      if(checked)next[video.id]={...next[video.id],pageId:next[video.id]?.pageId??current.id,videoId:video.id,url:video.url,title:video.title,provider:criteria.provider};
      else delete next[video.id];
      return next;
    });
  }
  function togglePage(checked:boolean){
    if(site?.qualityMode==='none')return;
    if(!current||transferring)return;
    const remaining=selectionLimit-selections.length;
    const missing=visible.filter(video=>!selected[video.id]);
    if(checked&&missing.length>remaining){toast.info('You can select up to 50 videos. Transfer this selection before adding another page.');return;}
    setSelected(previous=>{
      const next={...previous};
      for(const video of visible){
        if(checked)next[video.id]={pageId:next[video.id]?.pageId??current.id,videoId:video.id,url:video.url,title:video.title,provider:criteria.provider,quality:next[video.id]?.quality};
        else delete next[video.id];
      }
      return next;
    });
  }
  function nextPage(){
    if(!current)return;
    setHistory(previous=>[...previous,criteria]);
    void load({...criteria,page:current.nextOffset!==null?criteria.page:criteria.page+1,offset:current.nextOffset??0});
  }
  function previousPage(){
    const previous=history.at(-1);
    if(!previous)return;
    setHistory(value=>value.slice(0,-1));void load(previous);
  }
  async function transfer(){
    if(!selections.length||!validPanel||transferring)return;
    if(!configuration&&selectedSites.some(site=>!lookup.resolve(site,siteMappings[site]))){setTransferError('Choose a saved metadata mapping for each selected source and destination panel.');return;}
    if(!qualityConfirmed&&selections.some(value=>value.quality===undefined)){setTransferError('Choose a quality for this transfer.');return;}
    if(qualityNeedsReview){setTransferError('Check the current qualities for every selected fixed resolution before queuing transfers.');return;}
    setTransferring(true);setTransferError('');
    try{
      const destinations=configuration?.settings.panelIds.length?configuration.settings.panelIds:[panelId];
      for(const destinationId of destinations)if(!await access.ensure(destinationId))return;
      const queued:Job[]=[];
      for(const destinationId of destinations){
      const result=await api<{jobs:Job[]}>('/browse/transfers',{configurationId:configuration?.id,configurationRevision:configuration?.revision,...(!configuration?{siteMappings:Object.fromEntries(selectedSites.map(site=>[site,lookup.resolve(site,siteMappings[site])?.id]))}:{}),items:selections.map(value=>({pageId:value.pageId,videoId:value.videoId,quality:effectiveQuality(value)})),panelId:destinationId,quality});
      if(!result.jobs.length)throw new Error('No videos were queued. Your selection has been kept.');
      queued.push(...result.jobs);}
      setSelected({});if(configuration?.settings.quality==='ask')setQualityConfirmed(false);toast.success(queued.length+' transfers queued');onQueued();
    }catch(error){setTransferError(error instanceof Error?error.message:'The selection could not be queued.');}
    finally{setTransferring(false);}
  }

  return <div className="flex min-w-0 flex-col gap-3">{access.notice}
    <BrowsingWorker/>
    {configuration&&<p className="text-xs text-muted-foreground">This configuration limits sites and normal category browsing. Search uses the source website search page; it may return videos outside the selected category. Each actual source uses its saved metadata preset for every destination.</p>}
    <section aria-label="Source catalog" className="min-w-0 overflow-hidden rounded-md border bg-background">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b px-3 py-2.5"><div className="flex min-w-0 items-center gap-2"><Globe2 className="size-4 shrink-0 text-muted-foreground"/><h2 className="text-sm font-medium">Source catalog</h2><Badge variant="outline">{allowedSites.length} {allowedSites.length===1?'site':'sites'}</Badge></div><Button size="sm" variant="outline" disabled={!catalog.data||pending||performerNeeded||!site} onClick={()=>{void load(criteria,!!current);void loadCategories(criteria.provider);}}>{pending?<LoaderCircle className="animate-spin" data-icon="inline-start"/>:<RefreshCw data-icon="inline-start"/>}{current?'Refresh videos':'Load videos'}</Button></header>
      <form onSubmit={search} className="p-3">
        <FieldGroup className="grid items-end gap-3 sm:grid-cols-2 xl:grid-cols-[160px_200px_minmax(0,1fr)_auto]">
          <Field><FieldLabel htmlFor="source-site">Site</FieldLabel><Select value={site?criteria.provider:''} onValueChange={chooseSite} disabled={!catalog.data}><SelectTrigger id="source-site" aria-label="Site" className="w-full"><SelectValue placeholder="Choose a site"/></SelectTrigger><SelectContent>{(['jav','other'] as const).map(type=><SelectGroup key={type}><SelectLabel>{type==='jav'?'JAV / distributors':'Other sites'}</SelectLabel>{allowedSites.filter(value=>value.type===type).map(value=><SelectItem key={value.id} value={value.id} title={value.availabilityReason} aria-label={value.available?value.name:`${value.name} unavailable: ${value.availabilityReason??'Source is unavailable.'}`} disabled={!value.available}>{value.available?value.name:`${value.name} · ${value.availabilityReason??'Unavailable'}`}</SelectItem>)}</SelectGroup>)}</SelectContent></Select></Field>
          <Field><FieldLabel htmlFor="source-category">Category</FieldLabel><CategorySelect id="source-category" value={criteria.category} onChange={chooseCategory} disabled={!site?.available} groups={categoryGroups}/>{site?.dynamicCategories&&<div className="mt-1 flex flex-col items-start gap-1"><Button type="button" size="sm" variant="ghost" className="w-fit" disabled={categoryStates[criteria.provider]?.status==='loading'} onClick={()=>void loadCategories(criteria.provider,true)}><RefreshCw data-icon="inline-start"/>{categoryStates[criteria.provider]?.status==='loading'?'Loading categories':'Refresh categories'}</Button>{categoryStates[criteria.provider]?.status==='failed'&&<p role="status" className="text-xs text-destructive">{categoryStates[criteria.provider]?.error}</p>}</div>}</Field>
          <Field><FieldLabel htmlFor="site-search">{performerMode?'Performer':'Search videos'}</FieldLabel><InputGroup><InputGroupAddon><Search/></InputGroupAddon><InputGroupInput id="site-search" placeholder={performerMode?'Performer name or profile URL':'Title or Release'} value={draft} maxLength={performerMode?2048:120} onChange={event=>setDraft(event.target.value)}/>{draft&&<InputGroupAddon align="inline-end"><InputGroupButton aria-label="Clear video search" onClick={()=>setDraft('')}><X/></InputGroupButton></InputGroupAddon>}</InputGroup></Field>
          <Button type="submit" variant="outline" disabled={!catalog.data||performerMode&&!draft.trim()}><Search data-icon="inline-start"/>Search</Button>
        </FieldGroup>
      </form>
    </section>

    {catalog.error&&<Alert variant="destructive"><AlertTitle>Sources could not be refreshed</AlertTitle><AlertDescription>{catalog.error.message}<Button size="sm" variant="outline" onClick={catalog.refresh}>Retry sources</Button></AlertDescription></Alert>}
    {catalog.data&&!catalog.data.workerReady&&<Alert><Workflow/><AlertTitle>Connect a worker to load new pages</AlertTitle><AlertDescription>Cached pages and your selection stay available.{member?' Ask a workspace administrator to connect a worker.':<Button size="sm" variant="outline" onClick={onWorkers}>Open Workers<ArrowUpRight data-icon="inline-end"/></Button>}</AlertDescription></Alert>}
    {loadError&&<Alert variant="destructive"><AlertTitle>Site refresh interrupted</AlertTitle><AlertDescription>{loadError} Your current selection has been kept.<Button size="sm" variant="outline" disabled={pending} onClick={()=>void load(criteria,true)}>Retry page</Button></AlertDescription></Alert>}
    {pending&&<Alert aria-live="polite"><LoaderCircle className="animate-spin"/><AlertTitle>{request?.status==='running'?'Loading site videos':'Waiting for a worker'}</AlertTitle><AlertDescription>{current?'Refreshing this page. Your current videos and selection stay available.':'Your browsing worker is fetching this page. Videos will appear automatically.'}</AlertDescription></Alert>}

    <section aria-label="Source videos" className="min-w-0 overflow-hidden rounded-md border bg-background">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2.5"><div className="flex min-w-0 flex-wrap items-center gap-2"><h2 className="text-sm font-medium">{site?.name??criteria.provider}</h2><span className="text-xs text-muted-foreground">/ {queryLabel}</span></div><span className="text-xs tabular-nums text-muted-foreground">{current?current.items.length+(current.items.length===1?' video':' videos'):'No page loaded'} · Page {criteria.page}{criteria.offset>0?' · more videos':''}</span></header>
      {current&&visible.length>0&&<div className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2"><Field orientation="horizontal" className="w-fit"><Checkbox id="select-page" aria-label="Select all on page" checked={allOnPage?true:selectedOnPage?'indeterminate':false} disabled={transferring||pending} onCheckedChange={checked=>togglePage(checked===true)}/><FieldLabel htmlFor="select-page">Select all on page</FieldLabel></Field><span className="text-xs text-muted-foreground">{selectedOnPage} of {visible.length} selected</span></div>}
      {!current&&pending?<div className="flex flex-col gap-0">{[1,2,3,4,5].map(index=><div key={index} className="flex items-center gap-3 border-b p-3 last:border-b-0"><Skeleton className="size-4"/><Skeleton className="hidden h-12 w-20 rounded-sm sm:block"/><div className="flex flex-1 flex-col gap-2"><Skeleton className="h-3 w-3/4"/><Skeleton className="h-3 w-24"/></div></div>)}</div>:visible.length>0?<><div className="hidden min-w-0 overflow-hidden xl:block"><Table>
        <TableHeader><TableRow><TableHead className="w-10 pl-3"><span className="sr-only">Select video</span></TableHead><TableHead className="hidden w-24 sm:table-cell"><span className="sr-only">Preview</span></TableHead><TableHead>Video</TableHead><TableHead className="hidden w-24 md:table-cell">Duration</TableHead><TableHead className="w-32 pr-3 text-right"><span className="sr-only">Source actions</span></TableHead></TableRow></TableHeader>
        <TableBody>{visible.map(video=><TableRow key={video.id} data-video-id={video.id} data-state={selected[video.id]?'selected':undefined}>
          <TableCell className="pl-3"><Checkbox id={'source-video-'+video.id} aria-label={'Select '+video.title} checked={!!selected[video.id]} disabled={site?.qualityMode==='none'||transferring||pending||!selected[video.id]&&selections.length>=selectionLimit} onCheckedChange={checked=>toggle(video,checked===true)}/></TableCell>
          <TableCell className="hidden sm:table-cell"><div className="w-20"><Poster video={video} selected={!!selected[video.id]} onToggle={()=>toggle(video,!selected[video.id])} disabled={site?.qualityMode==='none'||transferring||pending||!selected[video.id]&&selections.length>=selectionLimit}/></div></TableCell>
          <TableCell className="w-full min-w-32 max-w-96 whitespace-normal py-2.5"><div className="flex min-w-0 flex-col gap-1.5"><label htmlFor={'source-video-'+video.id} className="line-clamp-2 cursor-pointer break-words font-medium leading-relaxed">{video.title}</label><div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground"><code>{video.referenceCode||'No Release'}</code><span>·</span><span>{criteria.provider}</span>{video.duration&&<span className="inline-flex items-center gap-1 md:hidden"><Clock3 className="size-3"/>{video.duration}</span>}</div></div></TableCell>
          <TableCell className="hidden md:table-cell"><span className="text-xs tabular-nums text-muted-foreground">{video.duration||'—'}</span></TableCell>
          <TableCell className="pr-3"><div className="flex items-center justify-end gap-1">{detailSites.has(criteria.provider)&&<Button type="button" size="sm" variant="ghost" aria-label={'Details for '+video.title} disabled={transferring} onClick={()=>openDetails(video)}>Details</Button>}<Button variant="ghost" size="icon-sm" asChild><a href={video.url} target="_blank" rel="noreferrer" aria-label={'Open source for '+video.title}><ArrowUpRight/></a></Button></div></TableCell>
        </TableRow>)}</TableBody>
      </Table></div><div className="flex min-w-0 flex-col divide-y xl:hidden">{visible.map(video=><article key={'mobile-'+video.id} data-video-id={video.id} className="flex min-w-0 flex-col gap-2 p-3"><div className="flex min-w-0 items-start gap-2"><Checkbox id={'mobile-source-video-'+video.id} aria-label={'Select '+video.title} checked={!!selected[video.id]} disabled={site?.qualityMode==='none'||transferring||pending||!selected[video.id]&&selections.length>=selectionLimit} onCheckedChange={checked=>toggle(video,checked===true)}/><label htmlFor={'mobile-source-video-'+video.id} className="min-w-0 flex-1 cursor-pointer break-words text-sm font-medium">{video.title}</label>{detailSites.has(criteria.provider)&&<Button type="button" size="sm" variant="ghost" aria-label={'Details for '+video.title} disabled={transferring} onClick={()=>openDetails(video)}>Details</Button>}<Button variant="ghost" size="icon-sm" asChild><a href={video.url} target="_blank" rel="noreferrer" aria-label={'Open source for '+video.title}><ArrowUpRight/></a></Button></div><div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground"><code className="break-all">{video.referenceCode||'No Release'}</code><span>{criteria.provider}</span>{video.duration&&<span>{video.duration}</span>}</div>{video.thumbnail&&<div className="w-28 max-w-full"><Poster video={video} selected={!!selected[video.id]} onToggle={()=>toggle(video,!selected[video.id])} disabled={site?.qualityMode==='none'||transferring||pending||!selected[video.id]&&selections.length>=selectionLimit}/></div>}</article>)}</div></>:<Empty><EmptyHeader><EmptyMedia variant="icon"><Film/></EmptyMedia><EmptyTitle>{performerNeeded?'Choose a performer':current?'No videos on this page':'No source page loaded'}</EmptyTitle><EmptyDescription>{performerNeeded?'Enter a performer name or profile URL, then search.':current?'Try another category, search, or return to the previous page.':'Choose a site and load its videos to select a transfer.'}</EmptyDescription></EmptyHeader><EmptyContent><Button variant="outline" disabled={!catalog.data||pending||performerNeeded||!site} onClick={()=>void load(criteria)}><Search data-icon="inline-start"/>{current?'Reload page':'Browse this site'}</Button></EmptyContent></Empty>}
      <footer className="flex items-center justify-between gap-2 border-t px-3 py-2"><Button size="sm" variant="ghost" disabled={!history.length||pending} onClick={previousPage}><ArrowLeft data-icon="inline-start"/>Previous page</Button><span className="text-xs tabular-nums text-muted-foreground">{criteria.page}{criteria.offset>0?' · '+(criteria.offset+1)+' onward':''}</span><Button size="sm" variant="ghost" disabled={!current||!current.hasNext&&current.nextOffset===null||pending} onClick={nextPage}>Next page<ArrowRight data-icon="inline-end"/></Button></footer>
    </section>

    <section aria-label="Transfer selection" className={cn('overflow-hidden rounded-md border bg-background shadow-sm',selections.length>0&&'xl:sticky xl:bottom-3')}>
      <header className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2.5"><div className="flex flex-wrap items-center gap-2"><CheckCheck className="size-4 text-muted-foreground"/><h2 className="text-sm font-medium" aria-live="polite">{selections.length} selected</h2>{selectedSources>1&&<Badge variant="secondary">{selectedSources} sites</Badge>}<span className="text-xs text-muted-foreground">/ {selectionLimit} maximum</span></div>{selections.length>0&&<Button variant="ghost" size="sm" disabled={transferring} onClick={()=>{setSelected({});setTransferError('');}}><X data-icon="inline-start"/>Clear selection</Button>}</header>
      {selections.length>0&&<div className="border-b px-3 py-2">
        <Button type="button" variant="ghost" size="sm" aria-expanded={selectedExpanded} aria-controls="selected-video-review" onClick={()=>setSelectedExpanded(value=>!value)}>
          <ChevronDown className={cn('transition-transform',selectedExpanded&&'rotate-180')} data-icon="inline-start"/>
          {selectedExpanded?'Hide selected videos':'Review selected videos'}
          <Badge variant="secondary">{selections.length}</Badge>
        </Button>
        {selectedExpanded&&<div id="selected-video-review" role="region" aria-label="Selected videos" className="mt-2 max-h-[60dvh] overflow-y-auto rounded-md border">
          <ul className="divide-y">
            {selections.map(value=>{
              const selectedSite=catalog.data?.sites.find(item=>item.id===value.provider);
              const checked=qualityCache[qualityKey(value)];
              const fixedQuality=selectedSite?.dynamicCategories&&selectedSite.qualityMode==='variants';
              const chosen=effectiveQuality(value);
              return <li key={value.videoId} data-selected-video-id={value.videoId} className="flex min-w-0 flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 flex-1">
                  <p className="break-words text-sm font-medium">{value.title}</p>
                  <p role="status" aria-label={'Quality status for '+value.title} className="mt-0.5 text-xs text-muted-foreground">{selectedSite?.name??value.provider} · {fixedQuality?(checked?.status==='available'?`${checked.options.length} qualities verified`:checked?.status==='unavailable'?'Quality unavailable':checked?.status==='failed'?'Quality check failed':'Quality not checked'):qualityName(chosen)}</p>
                  {checked?.error&&<p className="mt-1 text-xs text-destructive">{checked.error}</p>}
                </div>
                <div className="flex min-w-0 flex-wrap items-center gap-2 sm:justify-end">
                  {fixedQuality&&checked?.status==='available'&&<Select value={value.quality??quality} disabled={transferring} onValueChange={next=>setSelected(previous=>({...previous,[value.videoId]:{...previous[value.videoId],quality:next as Quality}}))}>
                    <SelectTrigger aria-label={'Quality for '+value.title} className="w-full min-w-36 sm:w-40"><SelectValue/></SelectTrigger>
                    <SelectContent><SelectGroup>{itemQualityOptions(value).map(option=><SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectGroup></SelectContent>
                  </Select>}
                  {fixedQuality&&<Button type="button" size="sm" variant="outline" aria-label={(checked?.status==='failed'||checked?.status==='unavailable'?'Retry':'Check')+' qualities for '+value.title} disabled={transferring||checked?.status==='queued'||checked?.status==='running'} onClick={()=>void checkQuality(value)}>
                    {(checked?.status==='queued'||checked?.status==='running')?<LoaderCircle className="animate-spin" data-icon="inline-start"/>:<RefreshCw data-icon="inline-start"/>}
                    {checked?.status==='queued'||checked?.status==='running'?'Checking qualities':checked?.status==='failed'||checked?.status==='unavailable'?'Retry qualities':'Check qualities'}
                  </Button>}
                  {!fixedQuality&&<Badge variant="outline">{qualityName(chosen)}</Badge>}
                  <Button type="button" variant="ghost" size="icon-sm" aria-label={'Remove '+value.title+' from selection'} disabled={transferring} onClick={()=>setSelected(previous=>{const next={...previous};delete next[value.videoId];return next;})}><X/></Button>
                </div>
              </li>;
            })}
          </ul>
        </div>}
      </div>}
      <div className="p-3"><FieldGroup className="grid items-end gap-3 sm:grid-cols-2 xl:grid-cols-[minmax(0,1fr)_200px_auto]">
        <Field><FieldLabel htmlFor="browse-destination">Destination panel</FieldLabel><Select value={panelId} disabled={transferring||!panels.length||!!configuration} onValueChange={value=>{setPanelId(value);}}><SelectTrigger id="browse-destination" aria-label="Destination panel" className="w-full"><SelectValue placeholder="Choose a Media Panel"/></SelectTrigger><SelectContent><SelectGroup>{panels.map(panel=><SelectItem key={panel.id} value={panel.id}>{panel.name}</SelectItem>)}</SelectGroup></SelectContent></Select></Field>
        {!configuration&&<AssignedMappings sites={selectedSites} lookup={lookup} selections={siteMappings} onSelect={(site,id)=>setSiteMappings(current=>({...current,[site]:id}))}/>}<Field><FieldLabel htmlFor="browse-quality">Quality</FieldLabel><Select value={qualityConfirmed?quality:''} disabled={transferring||!!configuration&&configuration.settings.quality!=='ask'} onValueChange={value=>{setQuality(value as Quality);setQualityConfirmed(true);}}><SelectTrigger id="browse-quality" aria-label="Quality" className="w-full"><SelectValue placeholder="Choose quality for this transfer"/></SelectTrigger><SelectContent><SelectGroup>{qualities.map(value=><SelectItem key={value.value} value={value.value}>{value.label}</SelectItem>)}</SelectGroup></SelectContent></Select></Field>
        <Button className="sm:col-span-2 xl:col-span-1" disabled={!selections.length||!validPanel||transferring} onClick={transfer}>{transferring?<LoaderCircle className="animate-spin" data-icon="inline-start"/>:<ArrowDownToLine data-icon="inline-start"/>}{transferring?'Queuing transfers':'Transfer selected'}</Button>
      </FieldGroup>{!panels.length&&<p className="mt-2 text-xs text-muted-foreground">Connect and authorize a Media Panel in Connections to choose a destination.</p>}</div>
    </section>
    {site?.qualityMode==='none'&&<p className="text-sm text-muted-foreground">External playback only. Open the source page to view available players.</p>}
    {detailsTarget&&<SourceDetailsDialog open onOpenChange={open=>{if(!open)setDetailsTarget(null);}} source={catalog.data?.sites.find(value=>value.id===detailsTarget.value.provider)?.name??detailsTarget.value.provider} video={detailsTarget.video} details={detailsCache[qualityKey(detailsTarget.value)]} quality={detailQuality} onQualityChange={setDetailQuality} onRefresh={()=>void loadDetails(detailsTarget.value,true)} onSelect={selectDetails} selected={!!selected[detailsTarget.value.videoId]} externalOnly={site?.qualityMode==='none'} disabled={transferring}/>}
    {transferError&&<Alert variant="destructive"><AlertTitle>Transfer was not queued</AlertTitle><AlertDescription>{transferError} Your selection has been kept. Retry using Transfer selected.</AlertDescription></Alert>}
  </div>;
}
