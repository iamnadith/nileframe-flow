'use client';
import {useMember} from './sign-in';
import {TransferDeletionButton} from './transfer-deletion';


import {useState,type ReactNode} from 'react';
import Link from 'next/link';
import {ArrowDownToLine,ArrowUpFromLine,ArrowUpRight,Check,CheckCircle2,CircleDot,Clock3,Copy,FileVideo,Layers3,LoaderCircle,Pause,Play,RefreshCw,TriangleAlert} from 'lucide-react';
import {toast} from 'sonner';
import {api,type Job,useResource} from '@/lib/api';
import {transferGroup,hasTransferAttention} from '@/lib/transfer-state';
import {PanelAccessButton} from './panel-access';
import {Alert,AlertDescription} from './ui/alert';
import {Badge} from './ui/badge';
import {Button} from './ui/button';
import {Empty,EmptyDescription,EmptyHeader,EmptyMedia,EmptyTitle} from './ui/empty';
import {Progress} from './ui/progress';
import {Skeleton} from './ui/skeleton';
import {Table,TableBody,TableCell,TableHead,TableHeader,TableRow} from './ui/table';
import {Tabs,TabsContent,TabsList,TabsTrigger} from './ui/tabs';

export const size=(bytes:number)=>bytes>=1024**3?(bytes/1024**3).toFixed(2)+' GB':bytes>=1024**2?(bytes/1024**2).toFixed(1)+' MB':bytes>=1024?(bytes/1024).toFixed(0)+' KB':bytes+' B';
export const time=(value:number|null)=>value?new Date(value*1000).toLocaleString():'Not yet';
export async function action(path:string,data?:unknown,method?:string){try{const result=await api(path,data,method);toast.success('Updated');return result;}catch(error){toast.error(error instanceof Error?error.message:'Request failed');return null;}}
export function Blank({title,description,icon:Icon=Layers3}:{title:string;description:string;icon?:typeof Layers3}){return <Empty><EmptyHeader><EmptyMedia variant="icon"><Icon/></EmptyMedia><EmptyTitle>{title}</EmptyTitle><EmptyDescription>{description}</EmptyDescription></EmptyHeader></Empty>;}
export function Status({value}:{value:string}){
  const finished=['completed','transferred','synced','ready'].includes(value),busy=['running','processing','connected'].includes(value),warning=['partial','awaiting_panel_approval','needs_review','no_match'].includes(value);
  return <Badge data-state-tone={finished?'success':warning?'warning':undefined} variant={['failed','blocked','conflict'].includes(value)?'destructive':finished||busy?'secondary':'outline'}>{finished?<CheckCircle2 data-icon="inline-start" className="text-success"/>:busy?<CircleDot data-icon="inline-start" className="text-primary"/>:warning?<TriangleAlert data-icon="inline-start" className="text-warning"/>:value==='paused'?<Pause data-icon="inline-start"/>:null}{value.replaceAll('_',' ')}</Badge>;
}
export function transferProgress(job:Pick<Job,'status'|'stage'|'bytes'|'uploaded_bytes'|'total_bytes'|'segments_done'|'segments_total'>&{error?:string|null}):{label:string;detail:string;value:number|null}{
  const total=job.total_bytes,downloaded=Math.max(0,job.bytes||0),uploaded=Math.max(0,job.uploaded_bytes||0);
  if(job.status==='queued'&&['queued','downloading'].includes(job.stage)&&sourceFailureText(job.error))
    return {label:'Retry queued',detail:'Waiting for a worker to retry the source.',value:null};
  if(job.status==='failed'&&['queued','downloading'].includes(job.stage))return {label:'Download failed',detail:'The source did not finish downloading. Retry is required.',value:null};
  if(job.error==='processing_failed')return {label:'Transfer complete',detail:'Registered - processing failed in Media Panel',value:null};
  if(job.status==='completed')return {label:'Media ready',detail:'Registered and processed',value:null};
  if(job.stage==='completed')return {label:'Media processed',detail:job.error?'Metadata synchronization needs attention':'Final metadata synchronization pending',value:null};
  const later:Record<string,[string,string]>={uploaded:['Uploaded','Waiting for registration'],registering:['Registering','Media Panel is registering this asset'],registered:['Transfer complete','Registered · Media Panel processing pending'],processing:['Transfer complete','Registered · Media Panel processing pending']};
  if(later[job.stage])return {label:later[job.stage][0],detail:later[job.stage][1],value:null};
  if(job.stage==='uploading'){
    const value=total?Math.min(100,uploaded/total*100):null;
    return {label:total&&uploaded>=total?'Confirming upload':'Uploading',detail:total&&uploaded>=total?'All bytes sent - waiting for upload receipt':size(uploaded)+(total?' / '+size(total)+' - '+Math.floor(value!)+'%':' uploaded'),value};
  }
  if(job.stage==='downloaded')return {label:'Download ready',detail:size(downloaded)+' - upload pending',value:null};
  if(job.stage==='downloading'&&job.segments_total&&job.segments_done!=null){
    const value=Math.min(100,job.segments_done/job.segments_total*100);
    return {label:value===100?'Preparing file':'Downloading',detail:job.segments_done+' / '+job.segments_total+' segments - '+Math.floor(value)+'%',value};
  }
  if(job.stage==='downloading'&&!downloaded&&!total)return {label:'Preparing download',detail:'Waiting for source progress',value:null};
  if(job.stage==='downloading')return {label:'Downloading',detail:size(downloaded)+(total?' / '+size(total)+' - '+Math.floor(Math.min(100,downloaded/total*100))+'%':' downloaded'),value:total?Math.min(100,downloaded/total*100):null};
  return {label:'Queued',detail:'Waiting for a transfer worker',value:null};
}
export function TransferProgress({job}:{job:Job}){
  const progress=transferProgress(job),Icon=job.status==='completed'?CheckCircle2:job.stage==='downloading'?ArrowDownToLine:job.stage==='uploading'?ArrowUpFromLine:['processing','registering'].includes(job.stage)?LoaderCircle:Clock3;
  return <div className="flex min-w-40 max-w-64 flex-col gap-1.5" aria-label="Transfer progress"><span className="flex items-center gap-1.5 text-xs font-medium"><Icon className="size-3.5 shrink-0 text-muted-foreground"/>{progress.label}</span>{progress.value!==null&&<Progress value={progress.value} aria-label={progress.label+' progress'} aria-valuenow={progress.value} aria-valuetext={progress.detail}/>}<span className="text-xs tabular-nums text-muted-foreground">{progress.detail}</span></div>;
}

function sourceFailureText(code?:string|null){
  const labels:Record<string,string>={download_incomplete:'The video stream ended early or returned inconsistent sizes',source_browser_closed:'The source browser closed during the transfer',source_navigation_interrupted:'Source navigation was interrupted',source_download_failed:'Source download failed',source_browser_missing:'Worker browser runtime is missing',source_page_unavailable:'Source page is unavailable',source_access_challenge:'Source requires browser access verification',source_access_blocked:'Source blocked this worker without offering verification',source_control_missing:'Source download control did not load',source_link_missing:'Source did not return a download link',source_storage_insufficient:'Worker storage is insufficient',source_not_video:'Source returned a non-video response',source_timeout:'Source request timed out',source_connection_failed:'Worker could not connect to the source',source_quality_unavailable:'Selected quality is no longer available',source_ambiguous_media:'Source returned conflicting file links',source_http_500:'Source server failed (500)',source_http_502:'Source gateway failed (502)',source_http_503:'Source is temporarily unavailable (503)',source_http_504:'Source gateway timed out (504)',source_http_failed:'Source video request failed',source_resolve_403:'Source denied access while looking up the video link (403)',source_redirect_403:'Video server denied the redirected download (403)',source_http_403:'Source denied the video request (403)',source_http_404:'Source video was not found (404)',source_http_410:'Source video is no longer available (410)',source_http_429:'Source rate limit reached (429)'};
  return code?labels[code]:undefined;
}
function FollowupAttention({job}:{job:Job}){
  if(!hasTransferAttention(job))return null;
  const reconnect=job.error==='dashboard_authorization_required';
  return <p className="mt-1 max-w-64 break-words text-xs text-destructive">{reconnect?'Flow could not confirm this panel connection':job.error==='processing_failed'?'Media Panel processing failed':job.error==='panel_approval_required'?'Panel access needs confirmation':sourceFailureText(job.error)||job.error||'Follow-up needs attention'} · {reconnect?<Link className="underline" href="/?view=connections" onClick={event=>{if(!event.metaKey&&!event.ctrlKey&&!event.shiftKey&&!event.altKey&&event.button===0){event.preventDefault();history.pushState(null,'','/?view=connections');window.dispatchEvent(new Event('flow-navigation'));}}}>Connections</Link>:'Open Trace for recovery'}</p>;
}
export function TransferTable({jobs,onTrace,onChange,title,extra}:{jobs:Job[];onTrace:(id:string)=>void;onChange:()=>void;title:string;extra?:ReactNode}){
  const member=useMember();
  const [pending,setPending]=useState<Record<string,boolean>>({});
  async function control(job:Job,operation:'pause'|'retry'|'cancel'){
    if(pending[job.id])return;
    setPending(value=>({...value,[job.id]:true}));
    try{await action('/jobs/'+job.id+'/control',{operation});onChange();}finally{setPending(value=>({...value,[job.id]:false}));}
  }
  async function retryDashboardBlocked(){
    if(pending.dashboard)return;
    setPending(value=>({...value,dashboard:true}));
    try{
      const result=await api<{queued:number;checked:number;failures:{panelId:string;error:string}[]}>('/jobs/retry-dashboard-blocked',{});
      if(result.failures.length)toast.error(`${result.queued?`Requeued ${result.queued}; `:''}${result.failures.length} panel connection${result.failures.length===1?' could':'s could'} not be confirmed. ${result.failures[0].error}`);
      else if(result.queued)toast.success(`Requeued ${result.queued} transfer${result.queued===1?'':'s'} after checking panel access.`);
      else toast.message('No blocked Dashboard transfers were found.');
      onChange();
    }catch(error){toast.error(error instanceof Error?error.message:'Could not retry blocked transfers.');}
    finally{setPending(value=>({...value,dashboard:false}));}
  }
  const hasDashboardBlocked=jobs.some(job=>['blocked','failed'].includes(job.status)&&job.error==='dashboard_authorization_required');
  return <section aria-label={title} className="min-w-0 overflow-hidden rounded-md border bg-background">
    <header className="flex min-h-12 flex-wrap items-center justify-between gap-2 border-b px-3 py-2"><div className="flex items-center gap-2"><h2 className="text-sm font-medium">{title}</h2><Badge variant="outline">{jobs.length}</Badge></div><div className="flex flex-wrap items-center gap-2">{hasDashboardBlocked&&<Button type="button" variant="outline" size="sm" disabled={pending.dashboard} onClick={()=>void retryDashboardBlocked()}>{pending.dashboard?<LoaderCircle className="animate-spin" data-icon="inline-start"/>:<RefreshCw data-icon="inline-start"/>}Retry blocked transfers</Button>}{extra}</div></header>
    {!jobs.length?<Blank title="No transfers to show" description="Add a transfer or adjust your filters to see it here." icon={ArrowDownToLine}/>:<>
    <div className="hidden min-w-0 overflow-hidden xl:block"><Table>
      <TableHeader><TableRow><TableHead className="pl-3">Media</TableHead><TableHead>Status</TableHead><TableHead>Transfer progress</TableHead><TableHead className="hidden xl:table-cell">Metadata</TableHead><TableHead className="hidden lg:table-cell">Updated</TableHead><TableHead className="pr-3 text-right">Actions</TableHead></TableRow></TableHeader>
      <TableBody>{jobs.map(job=><TableRow key={job.id} data-job-id={job.id}>
        <TableCell className="max-w-64 py-3 pl-3 sm:max-w-80"><button className="flex min-w-0 max-w-full items-center gap-2.5 rounded-sm text-left outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring" onClick={()=>onTrace(job.id)} aria-label={'Open transfer '+job.title}><span className="hidden size-8 shrink-0 items-center justify-center rounded-md border bg-muted/30 sm:flex"><FileVideo className="size-4 text-muted-foreground"/></span><span className="flex min-w-0 flex-col gap-1"><span className="truncate font-medium">{job.title}</span><span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground"><code>{job.reference_code||'No release'}</code><span aria-hidden="true">·</span><code title={job.asset_id}>asset {job.asset_id.slice(0,8)}</code></span></span></button></TableCell>
        <TableCell><Status value={transferGroup(job)==='completed'&&job.status!=='completed'?'transferred':job.error==='panel_approval_required'?'awaiting_panel_approval':job.status}/></TableCell><TableCell className="whitespace-normal"><TransferProgress job={job}/><FollowupAttention job={job}/></TableCell>
        <TableCell className="hidden xl:table-cell">{job.metadata_status?<Status value={job.metadata_status}/>:<span className="text-xs text-muted-foreground">Not requested</span>}</TableCell>
        <TableCell className="hidden lg:table-cell"><time className="text-xs tabular-nums text-muted-foreground" dateTime={job.updated_at?new Date(job.updated_at*1000).toISOString():undefined} title={time(job.updated_at)}>{job.updated_at?new Date(job.updated_at*1000).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'}):'—'}</time></TableCell>
        <TableCell className="pr-3"><div className="flex justify-end gap-0.5">{['queued','running'].includes(job.status)&&<Button variant="ghost" size="icon-sm" disabled={pending[job.id]} aria-label={'Pause '+job.title} onClick={()=>void control(job,'pause')}>{pending[job.id]?<LoaderCircle className="animate-spin"/>:<Pause/>}</Button>}{job.error==='panel_approval_required'&&<PanelAccessButton panelId={job.panel_id} onAuthorized={onChange}/>} {['paused','failed'].includes(job.status)&&job.error!=='panel_approval_required'&&<Button variant="ghost" size="icon-sm" disabled={pending[job.id]} aria-label={'Retry '+job.title} onClick={()=>void control(job,'retry')}>{pending[job.id]?<LoaderCircle className="animate-spin"/>:job.status==='paused'?<Play/>:<RefreshCw/>}</Button>}{job.status==='manual_upload'&&<Button variant="ghost" size="sm" disabled={pending[job.id]} onClick={()=>void control(job,'cancel')}>Cancel upload</Button>}{!member&&<TransferDeletionButton job={job} onChange={onChange}/>}<Button variant="ghost" size="icon-sm" aria-label={'Trace '+job.title} onClick={()=>onTrace(job.id)}><ArrowUpRight/></Button></div></TableCell>
      </TableRow>)}</TableBody>
    </Table></div>
    <div className="flex min-w-0 flex-col divide-y border-t xl:hidden">{jobs.map(job=><article key={'mobile-'+job.id} data-job-id={job.id} className="flex min-w-0 flex-col gap-2.5 p-3"><div className="flex min-w-0 items-start justify-between gap-2"><button className="min-w-0 break-words text-left text-sm font-medium hover:text-primary hover:underline" onClick={()=>onTrace(job.id)}>{job.title}</button><Status value={transferGroup(job)==='completed'&&job.status!=='completed'?'transferred':job.error==='panel_approval_required'?'awaiting_panel_approval':job.status}/></div><div className="flex flex-wrap gap-2">{job.reference_code&&<Badge variant="outline" className="max-w-full"><code className="break-all">{job.reference_code}</code></Badge>}<code className="break-all text-[11px] text-muted-foreground">Asset {job.asset_id}</code></div><TransferProgress job={job}/><FollowupAttention job={job}/><dl className="grid min-w-0 grid-cols-1 gap-x-3 gap-y-1 border-t pt-2 text-xs sm:grid-cols-2"><div><dt className="text-muted-foreground">Metadata</dt><dd>{job.metadata_status?<Status value={job.metadata_status}/>:<span>Not requested</span>}</dd></div><div><dt className="text-muted-foreground">Updated</dt><dd className="tabular-nums">{job.updated_at?new Date(job.updated_at*1000).toLocaleString():'Not yet'}</dd></div><div><dt className="text-muted-foreground">Upload ID</dt><dd className="break-all font-mono">{job.upload_id}</dd></div><div><dt className="text-muted-foreground">Media ID</dt><dd className="break-all font-mono">{job.media_id||'Not registered'}</dd></div></dl><div className="flex flex-wrap gap-1 border-t pt-2">{['queued','running'].includes(job.status)&&<Button variant="outline" size="sm" disabled={pending[job.id]} aria-label={'Pause '+job.title} onClick={()=>void control(job,'pause')}>{pending[job.id]?<LoaderCircle className="animate-spin" data-icon="inline-start"/>:<Pause data-icon="inline-start"/>}Pause</Button>}{job.error==='panel_approval_required'&&<PanelAccessButton panelId={job.panel_id} onAuthorized={onChange}/>} {['paused','failed'].includes(job.status)&&job.error!=='panel_approval_required'&&<Button variant="outline" size="sm" disabled={pending[job.id]} aria-label={'Retry '+job.title} onClick={()=>void control(job,'retry')}>{pending[job.id]?<LoaderCircle className="animate-spin" data-icon="inline-start"/>:job.status==='paused'?<Play data-icon="inline-start"/>:<RefreshCw data-icon="inline-start"/>}Retry</Button>}{job.status==='manual_upload'&&<Button variant="ghost" size="sm" disabled={pending[job.id]} onClick={()=>void control(job,'cancel')}>Cancel upload</Button>}{!member&&<TransferDeletionButton job={job} onChange={onChange}/>}<Button variant="ghost" size="sm" aria-label={'Trace '+job.title} onClick={()=>onTrace(job.id)}><ArrowUpRight data-icon="inline-start"/>Trace</Button></div></article>)}</div>
    </>}
    <footer className="flex flex-wrap items-center justify-between gap-2 border-t px-3 py-2 text-xs text-muted-foreground"><span>{jobs.length} {jobs.length===1?'transfer':'transfers'}</span><span>Download → upload → register → process</span></footer>
  </section>;
}

export function TraceView({id}:{id:string}){
  const {data,error}=useResource<{archived?:boolean;deletedAt?:number;job:Job&{sha256:string|null;object_key:string|null;metadata_revision:number|null};events:{id:number;kind:string;data:string;created_at:number}[]}>('/jobs/'+id+'?view=trace');
  if(error)return <Alert variant="destructive"><AlertDescription>{error.message}</AlertDescription></Alert>;if(!data)return <Skeleton className="h-64"/>;
  async function copy(value:unknown){try{await navigator.clipboard.writeText(String(value));toast.success('Copied');}catch{toast.error('Copy unavailable. Select and copy the value.');}}
  return <div className="flex min-w-0 flex-col gap-4">
    {data.archived&&<Alert><AlertDescription>Deleted in Media Panel. This is retained audit history, not an active media record.</AlertDescription></Alert>}
    <div className="flex flex-wrap items-start justify-between gap-3 rounded-md border p-3"><div className="flex min-w-0 flex-1 flex-col gap-2"><p className="break-words text-sm font-medium">{data.job.title}</p><div className="flex flex-wrap gap-2"><Status value={data.job.status}/>{data.job.reference_code&&<Badge variant="outline">{data.job.reference_code}</Badge>}</div></div>{!data.archived&&<TransferProgress job={data.job}/>}</div>
    {data.job.error&&<Alert variant="destructive"><AlertDescription>{data.job.error==='panel_approval_required'?<><p>Authorize this panel to continue. Uploaded data and existing receipts are preserved.</p><PanelAccessButton panelId={data.job.panel_id} onAuthorized={()=>location.reload()}/></>:data.job.error}</AlertDescription></Alert>}
    <Tabs defaultValue="journey" className="min-w-0 gap-4"><TabsList variant="line"><TabsTrigger value="journey">Journey</TabsTrigger><TabsTrigger value="identity">Identity & receipts</TabsTrigger></TabsList>
      <TabsContent value="journey"><ol className="flex flex-col gap-0">{data.events.map((event,index)=><li key={event.id} className="relative flex gap-3 pb-5 last:pb-0"><div className="relative flex w-6 shrink-0 justify-center"><span className="relative flex size-6 items-center justify-center rounded-full border bg-background"><Check className="size-3 text-muted-foreground"/></span>{index<data.events.length-1&&<span className="absolute top-7 bottom-0 w-px bg-border"/>}</div><div className="flex min-w-0 flex-1 flex-col gap-1"><div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1"><p className="text-sm font-medium capitalize">{event.kind.replaceAll('_',' ')}</p><span className="text-xs tabular-nums text-muted-foreground">{time(event.created_at)}</span></div><details className="text-xs text-muted-foreground"><summary className="w-fit cursor-pointer rounded-sm py-1 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">Event {event.id} · View receipt</summary><pre className="mt-2 max-h-56 overflow-auto rounded-md border bg-muted/20 p-2 whitespace-pre-wrap break-all font-mono text-xs">{event.data}</pre></details></div></li>)}</ol>{!data.events.length&&<Blank title="No events yet" description="Transfer receipts will appear as this asset moves through the queue."/>}</TabsContent>
      <TabsContent value="identity"><dl className="grid min-w-0 grid-cols-1 overflow-hidden rounded-md border sm:grid-cols-2">{[['Asset ID',data.job.asset_id],['Upload ID',data.job.upload_id],['Media ID',data.job.media_id],['Object key',data.job.object_key],['Downloaded bytes',data.job.bytes],['Uploaded bytes',data.job.uploaded_bytes??0],['SHA-256',data.job.sha256],['Metadata revision',data.job.metadata_revision],['Source URL',data.job.source_url]].map(([label,value])=><div key={label} className="min-w-0 border-b p-3 last:border-b-0 sm:odd:border-r"><dt className="mb-1.5 flex items-center justify-between gap-2 text-xs text-muted-foreground">{label}{value!==null&&value!==undefined&&<Button variant="ghost" size="icon-sm" aria-label={'Copy '+label} onClick={()=>void copy(value)}><Copy/></Button>}</dt><dd className="break-all font-mono text-xs">{value??'Awaiting receipt'}</dd></div>)}</dl></TabsContent>
    </Tabs>
  </div>;
}
