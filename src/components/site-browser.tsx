'use client';

import {useEffect,useRef,useState,type FormEvent} from 'react';
import {ArrowDownToLine,ArrowLeft,ArrowRight,ArrowUpRight,CheckCheck,Clock3,Film,Globe2,Layers3,LoaderCircle,Play,RefreshCw,Search,Workflow,X} from 'lucide-react';
import {toast} from 'sonner';
import {api,useResource,type Job,type Panel} from '@/lib/api';
import {cn} from '@/lib/utils';
import {TransferTable} from './transfer-table';
import {usePanelAccess} from './panel-access';
import {Alert,AlertDescription,AlertTitle} from './ui/alert';
import {Badge} from './ui/badge';
import {Button} from './ui/button';
import {Card,CardAction,CardContent,CardDescription,CardFooter,CardHeader,CardTitle} from './ui/card';
import {Checkbox} from './ui/checkbox';
import {Empty,EmptyContent,EmptyDescription,EmptyHeader,EmptyMedia,EmptyTitle} from './ui/empty';
import {Field,FieldGroup,FieldLabel} from './ui/field';
import {Input} from './ui/input';
import {Select,SelectContent,SelectGroup,SelectItem,SelectLabel,SelectTrigger,SelectValue} from './ui/select';
import {Skeleton} from './ui/skeleton';
import {Tabs,TabsContent,TabsList,TabsTrigger} from './ui/tabs';

type SourceSite={id:string;name:string;groups:{id:string;name:string;targets:{id:string;name:string}[]}[]};
type Criteria={provider:string;category:string;page:number;offset:number;query:string};
type SourceVideo={id:string;url:string;title:string;thumbnail:string;duration:string;referenceCode:string};
type SourcePage=Criteria&{id:string;status:'queued'|'running'|'ready'|'failed';items:SourceVideo[];hasNext:boolean;nextOffset:number|null;error:string|null;updatedAt:number};
type Selection={pageId:string;videoId:string;title:string;provider:string};
type Quality='highest'|'1080'|'720'|'480'|'360'|'lowest';
type BrowseRunner={state:'offline'|'starting'|'running';idleSeconds:number;lastActivityAt?:number|null;lastSeenAt?:number|null;idleUntil?:number|null;runUrl?:string;canStart:boolean;message?:string};
const qualities:{value:Quality;label:string}[]=[{value:'highest',label:'Best available'},{value:'1080',label:'1080p'},{value:'720',label:'720p'},{value:'480',label:'480p'},{value:'360',label:'360p'},{value:'lowest',label:'Smallest available'}];
const selectionLimit=50;
const listingKey=(value:Criteria)=>JSON.stringify([value.provider,value.category,value.page,value.offset,value.query]);

function BrowsingWorker(){
  const runner=useResource<BrowseRunner>('/browse/runner',true,10000);
  const [busy,setBusy]=useState(false),[failure,setFailure]=useState('');
  const [submitted,setSubmitted]=useState<{before:BrowseRunner|undefined;value:BrowseRunner}|null>(null);
  const controller=useRef<AbortController|null>(null);
  useEffect(()=>()=>{controller.current?.abort();},[]);
  const submittedCurrent=submitted&&runner.data===submitted.before?submitted.value:null;
  const status=submittedCurrent??runner.data;
  const state=busy?'starting':status?.state;
  const message=status?.message?.trim()||(state==='offline'&&!status?.canStart?'Connect and sync a GitHub account in Workers to start a browsing session.':state==='starting'?'Waiting for GitHub runner capacity and startup.':state==='running'?'Browsing runner ready.':'Start a runner, or browse a page to start one automatically.');
  let runUrl:string|undefined;
  try{const url=new URL(status?.runUrl??'');if(url.origin==='https://github.com'&&!url.username&&!url.password&&/\/actions\/runs\/\d+\/?$/.test(url.pathname))runUrl=url.href;}catch{}
  async function start(){
    if(controller.current||!status?.canStart||state!=='offline')return;
    const request=new AbortController();controller.current=request;setBusy(true);setFailure('');
    try{
      const result=await api<BrowseRunner>('/browse/runner',{},'POST',request.signal);
      if(request.signal.aborted)return;
      setSubmitted({before:runner.data,value:result});runner.refresh();
    }catch(error){if(!request.signal.aborted)setFailure(error instanceof Error?error.message:'The browsing worker could not be started.');}
    finally{if(controller.current===request){controller.current=null;if(!request.signal.aborted)setBusy(false);}}
  }
  return <section aria-label="Browsing worker" className="mb-5 flex flex-col gap-3">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-col gap-1.5"><div className="flex flex-wrap items-center gap-2"><span className="text-sm font-medium">Browsing worker</span><Badge variant={state==='running'?'secondary':'outline'} aria-live="polite">{state==='starting'&&<LoaderCircle className="animate-spin" data-icon="inline-start"/>}{state==='running'?'Running':state==='starting'?'Starting':state==='offline'?'Offline':'Checking runner'}</Badge></div>{status&&<p role="status" className="text-xs text-muted-foreground">{message}</p>}<p className="text-xs text-muted-foreground">One worker keeps browsing responsive. It stops after 1 hour without browsing. New browsing activity extends the session.</p></div>
      <div className="flex flex-wrap gap-2">{runUrl&&<Button asChild variant="ghost" size="sm"><a href={runUrl} target="_blank" rel="noopener noreferrer">View runner<ArrowUpRight data-icon="inline-end"/></a></Button>}<Button type="button" variant="outline" size="sm" disabled={busy||!!runner.error||!status?.canStart||state!=='offline'} onClick={()=>void start()}>{state==='starting'?<LoaderCircle className="animate-spin" data-icon="inline-start"/>:<Play data-icon="inline-start"/>}{state==='starting'?'Starting browsing worker':state==='running'?'Browsing worker active':'Start browsing worker'}</Button></div>
    </div>
    {(runner.error||failure)&&<Alert variant="destructive"><AlertTitle>Browsing worker unavailable</AlertTitle><AlertDescription><p>{failure||runner.error?.message} Cached videos and your current selection are preserved.</p><Button type="button" variant="outline" size="sm" onClick={()=>{setFailure('');runner.refresh();}}><RefreshCw data-icon="inline-start"/>Retry runner status</Button></AlertDescription></Alert>}
  </section>;
}

function Poster({video,selected,onToggle,disabled}:{video:SourceVideo;selected:boolean;onToggle:()=>void;disabled:boolean}){
  const [failed,setFailed]=useState('');
  return <button type="button" aria-label={'Toggle selection for '+video.title} aria-pressed={selected} disabled={disabled} onClick={onToggle} className="group relative flex aspect-video w-full items-center justify-center overflow-hidden bg-muted outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
    {video.thumbnail&&failed!==video.thumbnail?
      // External posters load directly in the browser, without a server image proxy.
      // eslint-disable-next-line @next/next/no-img-element
      <img src={video.thumbnail} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={()=>setFailed(video.thumbnail)} className="size-full object-cover transition-transform duration-300 motion-safe:group-hover:scale-105"/>:
      <span className="flex flex-col items-center gap-3 text-muted-foreground"><Film className="size-7"/><span className="text-[10px] uppercase tracking-widest">{video.referenceCode||'Video preview'}</span></span>}
    {video.duration&&<Badge variant="secondary" className="absolute right-3 bottom-3"><Clock3 data-icon="inline-start"/>{video.duration}</Badge>}
    {selected&&<Badge className="absolute top-3 left-3"><CheckCheck data-icon="inline-start"/>Selected</Badge>}
  </button>;
}

export function TransfersView({panels,jobs,onTrace,onChange,onWorkers}:{onWorkers:()=>void;panels:Panel[];jobs:Job[];onTrace:(id:string)=>void;onChange:()=>void}){
  const [tab,setTab]=useState('browse');
  const [filter,setFilter]=useState('');
  return <Tabs value={tab} onValueChange={setTab} className="min-w-0 gap-5">
    <TabsList aria-label="Transfers view">
      <TabsTrigger value="browse"><Globe2 data-icon="inline-start"/>Browse sites</TabsTrigger>
      <TabsTrigger value="queue"><Layers3 data-icon="inline-start"/>Transfer queue<Badge variant="secondary">{jobs.length}</Badge></TabsTrigger>
    </TabsList>
    <TabsContent value="browse" forceMount className="data-[state=inactive]:hidden"><SiteBrowser onWorkers={onWorkers} panels={panels} onQueued={()=>{onChange();setTab('queue');}}/></TabsContent>
    <TabsContent value="queue" className="flex flex-col gap-4">
      <Field className="max-w-md"><FieldLabel htmlFor="transfer-search" className="sr-only">Search transfers</FieldLabel><Input id="transfer-search" placeholder="Search title, reference code, or media ID" value={filter} onChange={event=>setFilter(event.target.value)}/></Field>
      <TransferTable jobs={jobs.filter(job=>[job.title,job.reference_code,job.media_id,job.id].some(value=>value?.toLowerCase().includes(filter.toLowerCase())))} onTrace={onTrace} onChange={onChange} title="All transfers"/>
    </TabsContent>
  </Tabs>;
}

function SiteBrowser({panels,onQueued,onWorkers}:{onWorkers:()=>void;panels:Panel[];onQueued:()=>void}){
  const access=usePanelAccess();
  const catalog=useResource<{sites:SourceSite[];workerReady:boolean}>('/browse/catalog',true,30000);
  const [criteria,setCriteria]=useState<Criteria>({provider:'JableTV',category:'latest',page:1,offset:0,query:''});
  const [draft,setDraft]=useState('');
  const [pages,setPages]=useState<Record<string,SourcePage>>({});
  const [task,setTask]=useState<SourcePage|null>(null);
  const [history,setHistory]=useState<Criteria[]>([]);
  const [pending,setPending]=useState(false);
  const [loadError,setLoadError]=useState('');
  const [transferError,setTransferError]=useState('');
  const [selected,setSelected]=useState<Record<string,Selection>>({});
  const [panelId,setPanelId]=useState(panels[0]?.id??'');
  const [quality,setQuality]=useState<Quality>('highest');
  const [transferring,setTransferring]=useState(false);
  const controller=useRef<AbortController|null>(null);
  const timer=useRef<ReturnType<typeof setTimeout>|null>(null);
  const sequence=useRef(0);
  const initialPanel=useRef(!!panels[0]);
  useEffect(()=>{
    if(!initialPanel.current&&panels.length){initialPanel.current=true;setPanelId(panels[0].id);}
  },[panels]);
  useEffect(()=>()=>{sequence.current++;controller.current?.abort();if(timer.current)clearTimeout(timer.current);},[]);

  const key=listingKey(criteria);
  const site=catalog.data?.sites.find(value=>value.id===criteria.provider);
  const current=pages[key];
  const visible=current?.items??[];
  const request=task&&listingKey(task)===key?task:null;
  const selections=Object.values(selected);
  const selectedOnPage=visible.filter(video=>!!selected[video.id]).length;
  const allOnPage=visible.length>0&&selectedOnPage===visible.length;
  const selectedSources=new Set(selections.map(value=>value.provider)).size;
  const validPanel=panels.some(panel=>panel.id===panelId);
  const queryLabel=criteria.query?'Search results for “'+criteria.query+'”':criteria.category==='latest'?'Latest videos':site?.groups.flatMap(group=>group.targets).find(target=>target.id===criteria.category)?.name??'Category videos';

  async function load(next:Criteria,refresh=false){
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
  function chooseSite(provider:string){
    setDraft('');setHistory([]);
    void load({provider,category:'latest',query:'',page:1,offset:0});
  }
  function chooseCategory(category:string){
    setDraft('');setHistory([]);
    void load({...criteria,category,query:'',page:1,offset:0});
  }
  function search(event:FormEvent<HTMLFormElement>){
    event.preventDefault();setHistory([]);
    void load({...criteria,query:draft.trim(),page:1,offset:0});
  }
  function toggle(video:SourceVideo,checked:boolean){
    if(transferring||!current)return;
    if(checked&&selections.length>=selectionLimit){toast.info('Select up to 50 videos in one transfer.');return;}
    setSelected(previous=>{
      const next={...previous};
      if(checked)next[video.id]={pageId:current.id,videoId:video.id,title:video.title,provider:criteria.provider};
      else delete next[video.id];
      return next;
    });
  }
  function togglePage(checked:boolean){
    if(!current||transferring)return;
    const remaining=selectionLimit-selections.length;
    const missing=visible.filter(video=>!selected[video.id]);
    if(checked&&missing.length>remaining){toast.info('You can select up to 50 videos. Transfer this selection before adding another page.');return;}
    setSelected(previous=>{
      const next={...previous};
      for(const video of visible){
        if(checked)next[video.id]={pageId:current.id,videoId:video.id,title:video.title,provider:criteria.provider};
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
    setTransferring(true);setTransferError('');
    try{
      if(!await access.ensure(panelId))return;
      const result=await api<{jobs:Job[]}>('/browse/transfers',{items:selections.map(({pageId,videoId})=>({pageId,videoId})),panelId,quality});
      if(!result.jobs.length)throw new Error('No videos were queued. Your selection has been kept.');
      setSelected({});toast.success(result.jobs.length+' transfer'+(result.jobs.length===1?'':'s')+' queued');onQueued();
    }catch(error){setTransferError(error instanceof Error?error.message:'The selection could not be queued.');}
    finally{setTransferring(false);}
  }

  return <div className="flex min-w-0 flex-col gap-5">{access.notice}
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><Globe2 className="size-4"/>Explore your sources</CardTitle>
        <CardDescription>Choose a site, browse its videos, and send your selection to a Media Panel. Older videos are available through pagination.</CardDescription>
        <CardAction><Badge variant="outline">{catalog.data?.sites.length??5} sites</Badge></CardAction>
      </CardHeader>
      <CardContent>
        <BrowsingWorker/>
        <form onSubmit={search}>
          <FieldGroup className="grid items-end gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_minmax(0,1.5fr)_auto]">
            <Field><FieldLabel htmlFor="source-site">Site</FieldLabel>
              <Select value={criteria.provider} onValueChange={chooseSite} disabled={!catalog.data}>
                <SelectTrigger id="source-site" aria-label="Site" className="w-full"><SelectValue placeholder="Choose a site"/></SelectTrigger>
                <SelectContent><SelectGroup>{catalog.data?.sites.map(value=><SelectItem key={value.id} value={value.id}>{value.name}</SelectItem>)}</SelectGroup></SelectContent>
              </Select>
            </Field>
            <Field><FieldLabel htmlFor="source-category">Category</FieldLabel>
              <Select value={criteria.category} onValueChange={chooseCategory} disabled={!site}>
                <SelectTrigger id="source-category" aria-label="Category" className="w-full"><SelectValue placeholder="Choose a category"/></SelectTrigger>
                <SelectContent position="popper">
                  {!site?.groups.some(group=>group.targets.some(target=>target.id==='latest'))&&<SelectGroup><SelectLabel>Browse</SelectLabel><SelectItem value="latest">Latest videos</SelectItem></SelectGroup>}
                  {site?.groups.map(group=><SelectGroup key={group.id}><SelectLabel>{group.name}</SelectLabel>{group.targets.map(target=><SelectItem key={target.id} value={target.id}>{target.name}</SelectItem>)}</SelectGroup>)}
                </SelectContent>
              </Select>
            </Field>
            <Field><FieldLabel htmlFor="site-search">Search videos</FieldLabel><Input id="site-search" placeholder="Title or reference code" value={draft} maxLength={120} onChange={event=>setDraft(event.target.value)}/></Field>
            <Button type="submit" disabled={!catalog.data}><Search data-icon="inline-start"/>Search</Button>
          </FieldGroup>
        </form>
      </CardContent>
      <CardFooter className="flex-wrap justify-between gap-3">
        <p className="text-xs text-muted-foreground">Listings are loaded by your connected GitHub worker.</p>
        <Button variant="outline" disabled={!catalog.data||pending} onClick={()=>void load(criteria,!!current)}>
          {pending?<LoaderCircle className="animate-spin" data-icon="inline-start"/>:<RefreshCw data-icon="inline-start"/>}{current?'Refresh videos':'Load videos'}
        </Button>
      </CardFooter>
    </Card>

    {catalog.error&&<Alert variant="destructive"><AlertTitle>Sources could not be refreshed</AlertTitle><AlertDescription>{catalog.error.message}<Button size="sm" variant="outline" onClick={catalog.refresh}>Retry sources</Button></AlertDescription></Alert>}
    {catalog.data&&!catalog.data.workerReady&&<Alert><Workflow/><AlertTitle>Connect a worker to load new pages</AlertTitle><AlertDescription>Open Workers to connect and sync a GitHub account. Cached pages and your current selection stay available.<Button size="sm" variant="outline" onClick={onWorkers}>Open Workers<ArrowUpRight data-icon="inline-end"/></Button></AlertDescription></Alert>}
    {loadError&&<Alert variant="destructive"><AlertTitle>Site refresh interrupted</AlertTitle><AlertDescription>{loadError} Your current selection has been kept.<Button size="sm" variant="outline" disabled={pending} onClick={()=>void load(criteria,true)}>Retry page</Button></AlertDescription></Alert>}
    {pending&&<Alert aria-live="polite"><LoaderCircle className="animate-spin"/><AlertTitle>{request?.status==='running'?'Loading site videos':'Waiting for a worker'}</AlertTitle><AlertDescription>{current?'Refreshing this page. Your current videos and selection stay available.':'Your GitHub worker will fetch this page. The list will appear here automatically.'}</AlertDescription></Alert>}

    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-center gap-3"><span className="grid size-9 place-items-center rounded-lg border bg-muted/40"><Film className="size-4"/></span><div><h2 className="font-medium">{site?.name??criteria.provider}<span className="text-muted-foreground"> / {queryLabel}</span></h2><p className="text-xs text-muted-foreground">{current?current.items.length+' videos on this page':'Pick a source to start browsing'}</p></div></div>
      <Badge variant="outline">Page {criteria.page}{criteria.offset>0?' · more videos':''}</Badge>
    </div>

    {current&&visible.length>0&&<div className="flex flex-wrap items-center justify-between gap-3">
      <Field orientation="horizontal" className="w-fit"><Checkbox id="select-page" aria-label="Select all on page" checked={allOnPage?true:selectedOnPage?'indeterminate':false} disabled={transferring||pending} onCheckedChange={checked=>togglePage(checked===true)}/><FieldLabel htmlFor="select-page">Select all on page</FieldLabel></Field>
      <span className="text-xs text-muted-foreground">{selectedOnPage} of {visible.length} selected on this page</span>
    </div>}

    {!current&&pending?<div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">{[1,2,3,4,5,6].map(index=><Card key={index} className="overflow-hidden"><Skeleton className="aspect-video w-full rounded-none"/><CardHeader><Skeleton className="h-4 w-20"/><Skeleton className="h-5 w-4/5"/></CardHeader><CardContent><Skeleton className="h-3 w-1/3"/></CardContent></Card>)}</div>:
      visible.length>0?<div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">{visible.map(video=><article key={video.id} data-video-id={video.id}>
        <Card className={cn('h-full overflow-hidden',selected[video.id]&&'ring-2 ring-primary/40')}>
          <CardContent className="px-0"><Poster video={video} selected={!!selected[video.id]} onToggle={()=>toggle(video,!selected[video.id])} disabled={transferring||pending||!selected[video.id]&&selections.length>=selectionLimit}/></CardContent>
          <CardHeader className="min-w-0">
            <CardDescription>{video.referenceCode||criteria.provider}</CardDescription>
            <CardTitle className="min-w-0"><label htmlFor={'source-video-'+video.id} className="line-clamp-2 cursor-pointer break-words">{video.title}</label></CardTitle>
            <CardAction><Checkbox id={'source-video-'+video.id} aria-label={'Select '+video.title} checked={!!selected[video.id]} disabled={transferring||pending||!selected[video.id]&&selections.length>=selectionLimit} onCheckedChange={checked=>toggle(video,checked===true)}/></CardAction>
          </CardHeader>
          <CardFooter className="mt-auto justify-between gap-2"><span className="text-xs text-muted-foreground">{criteria.provider}</span><Button variant="ghost" size="sm" asChild><a href={video.url} target="_blank" rel="noreferrer" aria-label={'Open source for '+video.title}>Source<ArrowUpRight data-icon="inline-end"/></a></Button></CardFooter>
        </Card>
      </article>)}</div>:
      <Card><CardContent><Empty><EmptyHeader><EmptyMedia variant="icon"><Film/></EmptyMedia><EmptyTitle>{current?'No videos on this page':'Find your next transfer'}</EmptyTitle><EmptyDescription>{current?'Try another category, search, or return to the previous page.':'Choose a site and load its videos. Select individual videos or a whole page before transferring.'}</EmptyDescription></EmptyHeader><EmptyContent><Button variant="outline" disabled={!catalog.data||pending} onClick={()=>void load(criteria)}><Search data-icon="inline-start"/>{current?'Reload page':'Browse this site'}</Button></EmptyContent></Empty></CardContent></Card>}

    <div className="flex items-center justify-between gap-3">
      <Button variant="outline" disabled={!history.length||pending} onClick={previousPage}><ArrowLeft data-icon="inline-start"/>Previous page</Button>
      <p className="text-xs tabular-nums text-muted-foreground">Page {criteria.page}{criteria.offset>0?' · '+(criteria.offset+1)+' onward':''}</p>
      <Button variant="outline" disabled={!current||!current.hasNext&&current.nextOffset===null||pending} onClick={nextPage}>Next page<ArrowRight data-icon="inline-end"/></Button>
    </div>

    <Card className="overflow-hidden">
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2"><span aria-live="polite">{selections.length} selected</span>{selectedSources>1&&<Badge variant="secondary">{selectedSources} sites</Badge>}</CardTitle>
        <CardDescription>Selections stay with you across sites and pages. Transfer up to 50 videos at a time.</CardDescription>
        {selections.length>0&&<CardAction><Button variant="ghost" size="sm" disabled={transferring} onClick={()=>{setSelected({});setTransferError('');}}><X data-icon="inline-start"/>Clear selection</Button></CardAction>}
      </CardHeader>
      <CardContent>
        <FieldGroup className="grid gap-4 sm:grid-cols-2">
          <Field><FieldLabel htmlFor="browse-destination">Destination panel</FieldLabel><Select value={panelId} disabled={transferring||!panels.length} onValueChange={setPanelId}><SelectTrigger id="browse-destination" aria-label="Destination panel" className="w-full"><SelectValue placeholder="Choose a Media Panel"/></SelectTrigger><SelectContent><SelectGroup>{panels.map(panel=><SelectItem key={panel.id} value={panel.id}>{panel.name}</SelectItem>)}</SelectGroup></SelectContent></Select></Field>
          <Field><FieldLabel htmlFor="browse-quality">Quality</FieldLabel><Select value={quality} disabled={transferring} onValueChange={value=>setQuality(value as Quality)}><SelectTrigger id="browse-quality" aria-label="Quality" className="w-full"><SelectValue/></SelectTrigger><SelectContent><SelectGroup>{qualities.map(value=><SelectItem key={value.value} value={value.value}>{value.label}</SelectItem>)}</SelectGroup></SelectContent></Select></Field>
        </FieldGroup>
      </CardContent>
      <CardFooter className="flex-wrap justify-between gap-3"><p className="max-w-md text-xs text-muted-foreground">{!panels.length?'Connect and authorize a Media Panel in Connections to choose a destination.':'Each selected video keeps its own source, reference code, and transfer record.'}</p><Button disabled={!selections.length||!validPanel||transferring} onClick={transfer}>{transferring?<LoaderCircle className="animate-spin" data-icon="inline-start"/>:<ArrowDownToLine data-icon="inline-start"/>}{transferring?'Queuing transfers':'Transfer selected'}</Button></CardFooter>
    </Card>
    {transferError&&<Alert variant="destructive"><AlertTitle>Transfer was not queued</AlertTitle><AlertDescription>{transferError} Your selection has been kept. Retry using Transfer selected.</AlertDescription></Alert>}
  </div>;
}
