'use client';

import {ArrowDownToLine,ArrowUpRight,LoaderCircle,RefreshCw} from 'lucide-react';
import type {Quality,SourceVideo} from './site-browser';
import {Alert,AlertDescription,AlertTitle} from './ui/alert';
import {Badge} from './ui/badge';
import {Button} from './ui/button';
import {Dialog,DialogContent,DialogDescription,DialogFooter,DialogHeader,DialogTitle} from './ui/dialog';
import {Field,FieldLabel} from './ui/field';
import {Select,SelectContent,SelectGroup,SelectItem,SelectTrigger,SelectValue} from './ui/select';
import {Skeleton} from './ui/skeleton';

export type SourceDetailsState={status:'queued'|'running'|'ready'|'failed';video?:SourceVideo;checkedAt?:number;error?:string};
type Props={externalOnly?:boolean;open:boolean;onOpenChange:(open:boolean)=>void;source:string;video:SourceVideo;details?:SourceDetailsState;
  quality:Quality;onQualityChange:(quality:Quality)=>void;onRefresh:()=>void;onSelect:()=>void;selected:boolean;disabled:boolean};

export function SourceDetailsDialog({externalOnly,open,onOpenChange,source,video,details,quality,onQualityChange,onRefresh,onSelect,selected,disabled}:Props){
  const item=details?.video??video,patch={...item.javMetadata?.patch,...item.metadata?.patch},project={...item.javMetadata?.projectData,...item.metadata?.projectData};
  const title=patch?.title||item.title,description=patch?.semanticDescription||patch?.caption;
  const cast=patch?.performers??[],tags=patch?.tags??[],loading=!details||details.status==='queued'||details.status==='running';
  const numeric=[...new Set((item.quality?.options??[]).filter(value=>/^[1-9][0-9]{2,3}$/.test(value)))].sort((a,b)=>Number(b)-Number(a));
  const options:{value:Quality;label:string}[]=[{value:'highest',label:'Best available'},...numeric.map(value=>({value:value as Quality,label:value+'p'})),{value:'lowest',label:'Smallest available'},...(item.quality?.options.includes('provider-default')?[{value:'provider-default' as const,label:'Site default'}]:[])];
  const chosen=options.some(value=>value.value===quality);
  const publication=typeof project.publishedAt==='number'?project.publishedAt:item.publishedAt;
  const date=publication?new Date(publication*1000).toLocaleDateString(undefined,{year:'numeric',month:'short',day:'numeric',timeZone:'UTC'}):'';
  const sourceLabel=typeof project.sourcePublicationLabel==='string'?project.sourcePublicationLabel:'';
  const duration=item.duration||(typeof project.duration==='string'?project.duration:video.duration);
  return <Dialog open={open} onOpenChange={onOpenChange}><DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
    <DialogHeader><DialogTitle>Source details</DialogTitle><DialogDescription>{externalOnly?'Review the source information and external playback options.':'Review the source information and choose a quality before adding this video.'}</DialogDescription></DialogHeader>
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex min-w-0 flex-col gap-2"><Badge variant="outline" className="w-fit">{source}</Badge><h2 className="break-words text-base font-medium">{title}</h2></div>
      {loading&&<Alert aria-live="polite"><LoaderCircle className="animate-spin"/><AlertTitle>{details?.status==='running'?'Loading source details':'Waiting for browsing worker'}</AlertTitle><AlertDescription>The current video and your transfer selection stay available.</AlertDescription></Alert>}
      {details?.status==='failed'&&<Alert variant="destructive"><AlertTitle>Source details could not be refreshed</AlertTitle><AlertDescription>{details.error||'Retry this source page.'}</AlertDescription></Alert>}
      {loading&&!details?.video?<div className="flex flex-col gap-3" aria-label="Loading source metadata"><Skeleton className="h-4 w-full"/><Skeleton className="h-4 w-3/4"/><Skeleton className="h-16 w-full"/></div>:<>
        {description&&description!==title&&<p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">{description}</p>}
        <dl className="grid min-w-0 gap-3 sm:grid-cols-3">
          <div className="min-w-0"><dt className="text-xs text-muted-foreground">Duration</dt><dd className="mt-1 break-words text-sm">{duration||'Not listed'}</dd></div>
          <div className="min-w-0"><dt className="text-xs text-muted-foreground">Source publication</dt><dd className="mt-1 break-words text-sm">{date||sourceLabel||'Not listed'}{date&&sourceLabel&&sourceLabel!==date&&<span className="block text-xs text-muted-foreground">{sourceLabel}</span>}</dd></div>
          <div className="min-w-0"><dt className="text-xs text-muted-foreground">Studio</dt><dd className="mt-1 break-words text-sm">{patch?.studio||'Not listed'}</dd></div>
        </dl>
        <section aria-label="Credited cast" className="flex min-w-0 flex-col gap-2"><h3 className="text-sm font-medium">Credited cast</h3>{cast.length?<div className="flex flex-wrap gap-1.5">{cast.map(name=><Badge variant="secondary" key={name} className="max-w-full whitespace-normal break-words">{name}</Badge>)}</div>:<p className="text-sm text-muted-foreground">No cast is listed in this source record.</p>}</section>
        <section aria-label="Source tags" className="flex min-w-0 flex-col gap-2"><h3 className="text-sm font-medium">Tags</h3>{tags.length?<div className="flex flex-wrap gap-1.5">{tags.map(tag=><Badge variant="outline" key={tag} className="max-w-full whitespace-normal break-words">{tag}</Badge>)}</div>:<p className="text-sm text-muted-foreground">No tags are listed in this source record.</p>}</section>
      </>}
      {item.javMetadata&&<section className="text-sm"><strong>JAV release {item.referenceCode}</strong>
        {['releaseDate','director','series'].map(key=>typeof project[key]==='string'?<p key={key}>{key==='releaseDate'?'Release date':key==='director'?'Director':'Series'} {project[key]}</p>:null)}
        <p className="text-xs text-muted-foreground">{[...new Set(Object.values(item.javMetadata.provenance).map(entry=>entry.provider))].join(', ')}</p>
      </section>}
      {item.streams?.length?<p className="text-sm">External providers &middot; {item.streams.join(', ')}</p>:null}
      {externalOnly?<p className="text-sm">Open the source to check external playback. No direct file is available.</p>:<Field><FieldLabel htmlFor="source-detail-quality">Transfer quality</FieldLabel><Select value={chosen?quality:undefined} onValueChange={value=>onQualityChange(value as Quality)} disabled={disabled||loading}><SelectTrigger id="source-detail-quality" aria-label="Source detail quality" className="w-full"><SelectValue placeholder="Choose an available quality"/></SelectTrigger><SelectContent><SelectGroup>{options.map(value=><SelectItem key={value.value} value={value.value}>{value.label}</SelectItem>)}</SelectGroup></SelectContent></Select></Field>}
      {!externalOnly&&item.quality?.status==='unavailable'&&<p className="text-xs text-muted-foreground">This source did not expose individual resolutions. Best available will resolve again when the transfer starts.</p>}
    </div>
    <DialogFooter className="flex-wrap"><Button type="button" size="sm" variant="ghost" disabled={loading||disabled} onClick={onRefresh}><RefreshCw data-icon="inline-start"/>Refresh details</Button><Button asChild size="sm" variant="outline"><a href={video.url} target="_blank" rel="noopener noreferrer">Open source<ArrowUpRight data-icon="inline-end"/></a></Button>{!externalOnly&&<Button type="button" size="sm" disabled={disabled||loading||details?.status!=='ready'||!chosen} onClick={onSelect}><ArrowDownToLine data-icon="inline-start"/>{selected?'Update selection':'Add to selection'}</Button>}</DialogFooter>
  </DialogContent></Dialog>;
}
