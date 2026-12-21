'use client';
import type { ReactNode } from 'react';
import { ArrowDownToLine, ArrowUpRight, Check, CircleDot, Layers3, Pause, Play } from 'lucide-react';
import { toast } from 'sonner';
import { api, type Job, useResource } from '@/lib/api';
import {PanelAccessButton} from './panel-access';
import { Alert, AlertDescription } from './ui/alert';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from './ui/card';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from './ui/empty';
import { Progress } from './ui/progress';
import { Skeleton } from './ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs';
export const size=(bytes:number)=>bytes>=1024**3?(bytes/1024**3).toFixed(2)+' GB':bytes>=1024**2?(bytes/1024**2).toFixed(1)+' MB':bytes>=1024?(bytes/1024).toFixed(0)+' KB':bytes+' B';
export const time=(value:number|null)=>value?new Date(value*1000).toLocaleString():'Not yet';
export async function action(path:string,data?:unknown,method?:string){try{const result=await api(path,data,method);toast.success('Updated');return result;}catch(error){toast.error(error instanceof Error?error.message:'Request failed');return null;}}
export function Blank({title,description,icon:Icon=Layers3}:{title:string;description:string;icon?:typeof Layers3}){return <Empty><EmptyHeader><EmptyMedia variant="icon"><Icon /></EmptyMedia><EmptyTitle>{title}</EmptyTitle><EmptyDescription>{description}</EmptyDescription></EmptyHeader></Empty>;}
export function Status({value}:{value:string}){return <Badge variant={value==='completed'?'default':value==='failed'?'destructive':['running','connected'].includes(value)?'secondary':'outline'}>{['running','processing'].includes(value)&&<CircleDot data-icon="inline-start" />}{value.replaceAll('_',' ')}</Badge>;}
export function transferProgress(job:Pick<Job,'status'|'stage'|'bytes'|'uploaded_bytes'|'total_bytes'>):{label:string;detail:string;value:number|null}{
  const total=job.total_bytes,downloaded=Math.max(0,job.bytes||0),uploaded=Math.max(0,job.uploaded_bytes||0);
  if(job.status==='completed')return {label:'Media ready',detail:'Registered and processed',value:null};
  if(job.stage==='completed')return {label:'Syncing metadata',detail:'Media registered - final synchronization pending',value:null};
  const later:Record<string,[string,string]>={uploaded:['Uploaded','Waiting for registration'],registering:['Registering','Media Panel is registering this asset'],registered:['Registered','Waiting for media processing'],processing:['Processing','Media Panel is processing this asset']};
  if(later[job.stage])return {label:later[job.stage][0],detail:later[job.stage][1],value:null};
  if(job.stage==='uploading'){
    const value=total?Math.min(100,uploaded/total*100):null;
    return {label:total&&uploaded>=total?'Confirming upload':'Uploading',detail:total&&uploaded>=total?'All bytes sent - waiting for upload receipt':size(uploaded)+(total?' / '+size(total)+' - '+Math.floor(value!)+'%':' uploaded'),value};
  }
  if(job.stage==='downloaded')return {label:'Download ready',detail:size(downloaded)+' - upload pending',value:null};
  if(job.stage==='downloading')return {label:'Downloading',detail:size(downloaded)+(total?' / '+size(total)+' - '+Math.floor(Math.min(100,downloaded/total*100))+'%':' downloaded'),value:total?Math.min(100,downloaded/total*100):null};
  return {label:'Queued',detail:'Waiting for a transfer worker',value:null};
}
export function TransferProgress({job}:{job:Job}){
  const progress=transferProgress(job);
  return <div className="flex min-w-36 max-w-52 flex-col gap-2"><span className="text-xs font-medium">{progress.label}</span>{progress.value!==null&&<Progress value={progress.value} aria-label={progress.label+' progress'} aria-valuenow={progress.value} aria-valuetext={progress.detail}/>}<span className="text-[10px] tabular-nums text-muted-foreground">{progress.detail}</span></div>;
}
export function TransferTable({jobs,onTrace,onChange,title,extra}:{jobs:Job[];onTrace:(id:string)=>void;onChange:()=>void;title:string;extra?:ReactNode}){
  return <Card><CardHeader><CardTitle>{title}</CardTitle><CardDescription>Download, upload, registration, and processing in one place.</CardDescription><CardAction>{extra}</CardAction></CardHeader><CardContent className="px-0">{!jobs.length?<Blank title="A clear queue" description="Add a manual transfer or start a watcher to bring your first video into Flow." icon={ArrowDownToLine} />:<Table><TableHeader><TableRow><TableHead className="pl-6">Media</TableHead><TableHead>Status</TableHead><TableHead>Progress</TableHead><TableHead className="hidden md:table-cell">Reference</TableHead><TableHead className="pr-6 text-right">Actions</TableHead></TableRow></TableHeader><TableBody>{jobs.map(job=><TableRow key={job.id}><TableCell className="max-w-72 pl-6"><button className="flex items-center gap-3 text-left" onClick={()=>onTrace(job.id)}><span className="grid size-9 shrink-0 place-items-center rounded-lg border bg-muted/40"><Play className="size-3.5" /></span><span className="flex min-w-0 flex-col gap-1"><span className="truncate font-medium">{job.title}</span><span className="text-[10px] text-muted-foreground">{job.id.slice(0,8)} · {job.stage}</span></span></button></TableCell><TableCell><Status value={job.error==='panel_approval_required'?'awaiting_panel_approval':job.status} /></TableCell><TableCell><TransferProgress job={job}/></TableCell><TableCell className="hidden md:table-cell"><code className="text-xs text-muted-foreground">{job.reference_code||'—'}</code></TableCell><TableCell className="pr-6 text-right"><div className="flex justify-end gap-1">{['queued','running'].includes(job.status)&&<Button variant="ghost" size="icon-sm" aria-label={'Pause '+job.title} onClick={async()=>{await action('/jobs/'+job.id+'/control',{operation:'pause'});onChange();}}><Pause /></Button>}{job.error==='panel_approval_required'&&<PanelAccessButton panelId={job.panel_id} onAuthorized={onChange}/>}
{['paused','failed'].includes(job.status)&&job.error!=='panel_approval_required'&&<Button variant="ghost" size="icon-sm" aria-label={'Retry '+job.title} onClick={async()=>{await action('/jobs/'+job.id+'/control',{operation:'retry'});onChange();}}><Play /></Button>}<Button variant="ghost" size="icon-sm" aria-label={'Trace '+job.title} onClick={()=>onTrace(job.id)}><ArrowUpRight /></Button></div></TableCell></TableRow>)}</TableBody></Table>}</CardContent><CardFooter><p className="text-[10px] text-muted-foreground">{jobs.length} transfers · Media Panel owns registration and processing.</p></CardFooter></Card>;
}
export function TraceView({id}:{id:string}){
  const {data,error}=useResource<{job:Job&{sha256:string|null;object_key:string|null;metadata_revision:number|null};events:{id:number;kind:string;data:string;created_at:number}[]}>('/jobs/'+id);
  if(error)return <Alert variant="destructive"><AlertDescription>{error.message}</AlertDescription></Alert>;if(!data)return <Skeleton className="h-64" />;
  return <Tabs defaultValue="journey"><TabsList><TabsTrigger value="journey">Journey</TabsTrigger><TabsTrigger value="identity">Identity & receipts</TabsTrigger></TabsList><TabsContent value="journey" className="pt-4"><div className="flex flex-col gap-5"><TransferProgress job={data.job}/>{data.events.map(event=><div key={event.id} className="flex gap-4"><span className="grid size-7 shrink-0 place-items-center rounded-full border"><Check className="size-3" /></span><div className="flex min-w-0 flex-col gap-1"><p className="text-sm font-medium capitalize">{event.kind.replaceAll('_',' ')}</p><p className="text-[10px] text-muted-foreground">{time(event.created_at)} · Event {event.id}</p><code className="break-all text-[10px] text-muted-foreground">{event.data}</code></div></div>)}{data.job.error&&<Alert variant="destructive"><AlertDescription>{data.job.error==='panel_approval_required'?<><p>Media Panel is waiting for upload approval. No download has started.</p><PanelAccessButton panelId={data.job.panel_id} onAuthorized={()=>location.reload()}/></>:data.job.error}</AlertDescription></Alert>}</div></TabsContent><TabsContent value="identity" className="pt-4"><dl className="flex flex-col gap-4">{[['Asset ID',data.job.asset_id],['Upload ID',data.job.upload_id],['Media ID',data.job.media_id],['Object key',data.job.object_key],['Downloaded bytes',data.job.bytes],['Uploaded bytes',data.job.uploaded_bytes??0],['SHA-256',data.job.sha256],['Metadata revision',data.job.metadata_revision],['Source URL',data.job.source_url]].map(([label,value])=><div key={label}><dt className="text-xs text-muted-foreground">{label}</dt><dd className="mt-1 break-all font-mono text-xs">{value??'Awaiting receipt'}</dd></div>)}</dl></TabsContent></Tabs>;
}
