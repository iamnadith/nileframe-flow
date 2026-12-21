'use client';

import {useState,type FormEvent} from 'react';
import {ArrowLeft,ArrowRight,ExternalLink,LibraryBig,RefreshCw,Search} from 'lucide-react';
import {useResource} from '@/lib/api';
import {Alert,AlertDescription,AlertTitle} from './ui/alert';
import {Badge} from './ui/badge';
import {Button} from './ui/button';
import {Dialog,DialogContent,DialogDescription,DialogHeader,DialogTitle} from './ui/dialog';
import {Empty,EmptyDescription,EmptyHeader,EmptyMedia,EmptyTitle} from './ui/empty';
import {Field,FieldGroup,FieldLabel} from './ui/field';
import {Input} from './ui/input';
import {Select,SelectContent,SelectGroup,SelectItem,SelectTrigger,SelectValue} from './ui/select';
import {Skeleton} from './ui/skeleton';
import {Table,TableBody,TableCell,TableHead,TableHeader,TableRow} from './ui/table';
import {Status} from './transfer-table';
import {MetadataCast} from './metadata-cast';

type Entity={id:string;kind:string;provider:string;sourceId:string;name:string;originalName?:string;aliases:string[];movieCount:number;sourceUrl?:string;imageUrl?:string;englishAvailable?:boolean;displayLanguage?:'en'|'original';nameProvenance?:{provider:string;sourceId:string;sourceUrl:string;fetchedAt:string}};
type Movie={referenceCode:string;title:string;titleAvailable?:boolean;englishTitleAvailable?:boolean;titleLanguage?:'en'|'original'|null;assetCount:number;performers:Entity[];studio?:Entity;patch?:Record<string,unknown>;projectData?:Record<string,unknown>};
type Asset={jobId:string;assetId:string;uploadId:string;mediaId:string|null;panelId:string;status:string;metadataStatus:string;title:string;createdAt:number;metadataVersion?:number;indexedVersion?:number};
type Catalog={counts:{movies:number;assets:number;entities:number;performers:number};movies:Movie[];entities:Entity[];hasMore:boolean};
type Detail={type:'movie';id:string}|{type:'entity';id:string};
type Details={movie?:Movie;entity?:Entity;movies?:Movie[];entities?:Entity[];assets:Asset[]};
const kinds=[['all','All records'],['performer','Actors'],['studio','Studios'],['series','Series'],['tag','Tags'],['director','Directors'],['label','Labels']];
const labels:Record<string,string>={performer:'Actor',studio:'Studio',series:'Series',tag:'Tag',director:'Director',label:'Label'};
const latinAliases=(entity:Entity)=>(entity.aliases??[]).filter(alias=>alias!==entity.name&&!/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(alias));
const missingEnglishName=(entity:Entity)=>entity.englishAvailable===false||entity.displayLanguage==='original';
const fieldLabels:Record<string,string>={title:'Title',performers:'Actors',studio:'Studio',categories:'Categories',tags:'Tags',releaseDate:'Release date',durationMinutes:'Runtime',director:'Director',series:'Series',label:'Label'};
const stringList=(value:unknown)=>Array.isArray(value)?value.filter((item):item is string=>typeof item==='string'&&!!item.trim()):[];
const urlField=(value:string|undefined)=>{try{const url=new URL(value??'');return url.protocol==='https:'&&!url.username&&!url.password?url.href:null;}catch{return null;}};

export function MetadataLibrary({onTrace}:{onTrace:(jobId:string)=>void}){
  const [query,setQuery]=useState(()=>typeof window==='undefined'?'':new URLSearchParams(window.location.search).get('q')??'');
  const [search,setSearch]=useState(query),[kind,setKind]=useState(()=>{
    const value=typeof window==='undefined'?'all':new URLSearchParams(window.location.search).get('kind')??'all';
    return kinds.some(([id])=>id===value)?value:'all';
  }),[page,setPage]=useState(0),[detail,setDetail]=useState<Detail|null>(null);
  const path='/library?'+new URLSearchParams({q:query,...(kind==='all'?{}:{kind}),page:String(page)});
  function submit(event:FormEvent<HTMLFormElement>){event.preventDefault();setQuery(search.trim());setPage(0);}
  return <div className="flex min-w-0 flex-col gap-5" data-slot="metadata-library">
    <header className="flex flex-col gap-1"><h2 className="text-base font-semibold tracking-tight">Metadata library</h2><p className="text-sm text-muted-foreground">Search releases, provider identities and their linked media.</p></header>
    <form onSubmit={submit} className="rounded-md border bg-card p-3"><FieldGroup className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_11rem_auto] sm:items-end">
      <Field><FieldLabel htmlFor="library-search">Search your library</FieldLabel><Input id="library-search" value={search} onChange={event=>setSearch(event.target.value)} placeholder="Reference code, name or alias" maxLength={120}/></Field>
      <Field><FieldLabel htmlFor="library-kind">Browse</FieldLabel><Select value={kind} onValueChange={value=>{setKind(value);setPage(0);}}><SelectTrigger id="library-kind" className="w-full"><SelectValue/></SelectTrigger><SelectContent><SelectGroup>{kinds.map(([id,name])=><SelectItem key={id} value={id}>{name}</SelectItem>)}</SelectGroup></SelectContent></Select></Field>
      <Button type="submit"><Search data-icon="inline-start"/>Search</Button>
    </FieldGroup></form>
    <CatalogResults key={path} path={path} page={page} setPage={setPage} open={setDetail}/>
    <Dialog open={!!detail} onOpenChange={open=>{if(!open)setDetail(null);}}><DialogContent className="flex max-h-[90dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl">
      <DialogHeader className="border-b px-5 py-4"><DialogTitle>{detail?.type==='entity'?'Library identity':'Release and media assets'}</DialogTitle><DialogDescription>Source identities, metadata and exact media links.</DialogDescription></DialogHeader>
      <div className="min-h-0 overflow-y-auto p-5">{detail&&<LibraryDetail key={detail.type+':'+detail.id} detail={detail} open={setDetail} onTrace={jobId=>{setDetail(null);onTrace(jobId);}}/>}</div>
    </DialogContent></Dialog>
  </div>;
}

function CatalogResults({path,page,setPage,open}:{path:string;page:number;setPage:(page:number)=>void;open:(detail:Detail)=>void}){
  const {data,error,refresh}=useResource<Catalog>(path,true,30000);
  if(!data&&!error)return <Loading/>;
  return <>
    {error&&<Alert variant="destructive"><AlertTitle>Library refresh interrupted</AlertTitle><AlertDescription>{error.message}<Button variant="outline" size="sm" onClick={refresh}><RefreshCw data-icon="inline-start"/>Retry</Button></AlertDescription></Alert>}
    {data&&<>
      <dl className="flex flex-wrap gap-x-6 gap-y-2 text-xs text-muted-foreground" aria-label="Library totals">{[['Releases',data.counts.movies],['Tracked assets',data.counts.assets],['Actors',data.counts.performers],['Provider identities',data.counts.entities]].map(([label,value])=><div key={String(label)} className="flex items-baseline gap-2"><dt>{label}</dt><dd className="font-medium tabular-nums text-foreground">{Number(value).toLocaleString()}</dd></div>)}</dl>
      {!data.movies.length&&!data.entities.length?<Empty className="rounded-md border"><EmptyHeader><EmptyMedia variant="icon"><LibraryBig/></EmptyMedia><EmptyTitle>No matching library records</EmptyTitle><EmptyDescription>Approve fetched metadata to build your library, or try another reference code or alias.</EmptyDescription></EmptyHeader></Empty>:<>
        {data.movies.length>0&&<section className="flex min-w-0 flex-col gap-2" aria-label="Matching releases"><SectionHeading title="Releases" count={data.movies.length}/><ReleaseTable movies={data.movies} open={open}/></section>}
        {data.entities.length>0&&<section className="flex min-w-0 flex-col gap-2" aria-label="Matching identities"><SectionHeading title="People and collections" count={data.entities.length}/><EntityTable entities={data.entities} open={open}/><p className="text-xs text-muted-foreground">Provider identities remain separate. Original names are retained when a verified English name is unavailable.</p></section>}
      </>}
      <div className="flex items-center justify-between gap-3 border-t pt-3"><p className="text-xs text-muted-foreground">Page {page+1}</p><div className="flex items-center gap-2"><Button size="sm" variant="outline" disabled={page===0} onClick={()=>setPage(page-1)}><ArrowLeft data-icon="inline-start"/>Previous</Button><Button size="sm" variant="outline" disabled={!data.hasMore} onClick={()=>setPage(page+1)}>Next<ArrowRight data-icon="inline-end"/></Button></div></div>
    </>}
  </>;
}
function SectionHeading({title,count}:{title:string;count:number}){return <div className="flex items-center gap-2"><h3 className="text-sm font-medium">{title}</h3><Badge variant="secondary">{count}</Badge></div>;}
function ReleaseTable({movies,open}:{movies:Movie[];open:(detail:Detail)=>void}){
  return <div className="min-w-0 overflow-hidden rounded-md border"><Table><TableHeader><TableRow><TableHead>Release</TableHead><TableHead className="hidden md:table-cell">Cast / studio</TableHead><TableHead className="hidden sm:table-cell">Metadata</TableHead><TableHead className="text-right">Assets</TableHead></TableRow></TableHeader><TableBody>{movies.map(movie=>{
    const completeness=movie.projectData?.completeness as {missingFields?:unknown;partialEnglishFields?:unknown}|undefined;
    const missing=stringList(completeness?.missingFields),partial=stringList(completeness?.partialEnglishFields);
    return <TableRow key={movie.referenceCode}>
      <TableCell className="max-w-80 whitespace-normal align-top"><div className="flex flex-col items-start gap-1"><span className="font-mono text-xs text-muted-foreground">{movie.referenceCode}</span><Button variant="link" className="h-auto max-w-full justify-start whitespace-normal p-0 text-left" onClick={()=>open({type:'movie',id:movie.referenceCode})}>{movie.title||'Title unavailable'}</Button>{movie.titleLanguage==='original'&&<Badge variant="outline">Original title</Badge>}</div></TableCell>
      <TableCell className="hidden max-w-56 whitespace-normal align-top md:table-cell"><div className="flex flex-wrap items-start gap-x-2 gap-y-1">{movie.performers?.slice(0,3).map(actor=><Button key={actor.id} variant="link" size="sm" className="h-auto p-0" title={missingEnglishName(actor)?'Original provider name; verified English name unavailable':undefined} onClick={()=>open({type:'entity',id:actor.id})}>{actor.name}</Button>)}{movie.performers?.length>3&&<span className="text-xs text-muted-foreground">+{movie.performers.length-3} more</span>}</div>{movie.studio&&<Button variant="link" size="sm" className="mt-1 h-auto max-w-full whitespace-normal p-0 text-left text-muted-foreground" onClick={()=>open({type:'entity',id:movie.studio!.id})}>{movie.studio.name}</Button>}</TableCell>
      <TableCell className="hidden align-top sm:table-cell"><div className="flex flex-col items-start gap-1">{missing.length>0?<Badge variant="outline">{missing.length} missing {missing.length===1?'field':'fields'}</Badge>:<span className="text-xs text-muted-foreground">{completeness?'Checked fields present':'Not assessed'}</span>}{partial.length>0&&<span className="text-xs text-muted-foreground">{partial.length} language {partial.length===1?'gap':'gaps'}</span>}</div></TableCell>
      <TableCell className="text-right align-top font-mono text-xs tabular-nums">{movie.assetCount}</TableCell>
    </TableRow>;
  })}</TableBody></Table></div>;
}
function EntityTable({entities,open}:{entities:Entity[];open:(detail:Detail)=>void}){
  return <div className="min-w-0 overflow-hidden rounded-md border"><Table><TableHeader><TableRow><TableHead>Name</TableHead><TableHead className="hidden sm:table-cell">Type</TableHead><TableHead className="hidden md:table-cell">Provider identity</TableHead><TableHead className="text-right">Releases</TableHead></TableRow></TableHeader><TableBody>{entities.map(entity=><TableRow key={entity.id}>
    <TableCell className="max-w-72 whitespace-normal"><div className="flex flex-wrap items-center gap-2"><Button variant="link" className="h-auto max-w-full justify-start whitespace-normal p-0 text-left" onClick={()=>open({type:'entity',id:entity.id})}>{entity.name}</Button>{missingEnglishName(entity)&&<Badge variant="outline">Original name</Badge>}</div>{latinAliases(entity).length>0&&<p className="mt-1 line-clamp-1 text-xs text-muted-foreground">{latinAliases(entity).join(', ')}</p>}<p className="mt-1 text-xs text-muted-foreground sm:hidden">{labels[entity.kind]??entity.kind} / {entity.provider}</p></TableCell>
    <TableCell className="hidden text-muted-foreground sm:table-cell">{labels[entity.kind]??entity.kind}</TableCell><TableCell className="hidden max-w-48 whitespace-normal text-xs text-muted-foreground md:table-cell">{entity.provider}<span className="mt-1 block break-all font-mono">{entity.sourceId}</span></TableCell><TableCell className="text-right font-mono text-xs tabular-nums">{entity.movieCount}</TableCell>
  </TableRow>)}</TableBody></Table></div>;
}
function LibraryDetail({detail,open,onTrace}:{detail:Detail;open:(detail:Detail)=>void;onTrace:(jobId:string)=>void}){
  const path=detail.type==='entity'?'/library/entities/'+encodeURIComponent(detail.id):'/library/movies/'+encodeURIComponent(detail.id);
  const {data,error,refresh}=useResource<Details>(path,true,15000);
  if(!data&&!error)return <Loading/>;
  return <div className="flex min-w-0 flex-col gap-5">
    {error&&<Alert variant="destructive"><AlertTitle>Could not refresh this record</AlertTitle><AlertDescription>{error.message}<Button variant="outline" size="sm" onClick={refresh}>Retry</Button></AlertDescription></Alert>}
    {data?.entity&&<>
      <div className="flex flex-col gap-3"><div className="flex flex-wrap items-center gap-2"><Badge variant="secondary">{labels[data.entity.kind]??data.entity.kind}</Badge>{missingEnglishName(data.entity)&&<Badge variant="outline">English name unavailable</Badge>}</div><h2 className="break-words text-lg font-semibold tracking-tight">{data.entity.name}</h2><p className="break-all font-mono text-xs text-muted-foreground">{data.entity.provider} / {data.entity.sourceId}</p>{missingEnglishName(data.entity)&&<p className="text-sm text-muted-foreground">Original provider name. A verified Romanized alias is not available yet.</p>}<div className="flex flex-wrap gap-2">{urlField(data.entity.nameProvenance?.sourceUrl)&&<Button variant="outline" size="sm" asChild><a href={urlField(data.entity.nameProvenance?.sourceUrl)!} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">English name source<ExternalLink data-icon="inline-end"/></a></Button>}{urlField(data.entity.sourceUrl)&&<Button variant="outline" size="sm" asChild><a href={urlField(data.entity.sourceUrl)!} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">Provider identity<ExternalLink data-icon="inline-end"/></a></Button>}</div>{data.entity.aliases?.length>0&&<details className="rounded-md border p-3"><summary className="cursor-pointer text-xs font-medium">Original names and aliases</summary><p className="mt-2 break-words text-sm text-muted-foreground">{data.entity.aliases.join(', ')}</p></details>}</div>
      {!!data.movies?.length&&<section className="flex min-w-0 flex-col gap-2"><SectionHeading title="Linked releases" count={data.movies.length}/><ReleaseTable movies={data.movies} open={open}/></section>}
    </>}
    {data?.movie&&<>
      <header className="flex flex-col gap-2"><span className="font-mono text-xs text-muted-foreground">{data.movie.referenceCode}</span><h2 className="break-words text-lg font-semibold tracking-tight">{data.movie.title||'Title unavailable'}</h2><p className="text-xs text-muted-foreground">{data.movie.assetCount} linked media {data.movie.assetCount===1?'asset':'assets'}</p></header>
      <ReleaseFields movie={data.movie}/><MetadataCast projectData={data.movie.projectData}/>
      {data.entities&&data.entities.length>0&&<section className="flex flex-col gap-3" aria-label="Linked provider identities"><h3 className="text-xs font-medium text-muted-foreground">Provider identities</h3>{kinds.slice(1).map(([kind,name])=>{
        const matches=data.entities!.filter(entity=>entity.kind===kind);
        return matches.length>0&&<div key={kind} className="flex flex-col gap-2"><h4 className="text-xs text-muted-foreground">{name}</h4><div className="flex flex-wrap gap-2">{matches.map(entity=><Badge key={entity.id} variant="outline" asChild><button onClick={()=>open({type:'entity',id:entity.id})}>{entity.name}</button></Badge>)}</div></div>;
      })}</section>}
    </>}
    {data&&<section className="flex min-w-0 flex-col gap-2" aria-label="Exact media assets"><SectionHeading title="Media assets" count={data.assets?.length??0}/>{data.assets?.length>0?<div className="overflow-hidden rounded-md border"><Table><TableHeader><TableRow><TableHead>Asset and registration</TableHead><TableHead>Transfer</TableHead><TableHead>Metadata</TableHead><TableHead><span className="sr-only">Trace</span></TableHead></TableRow></TableHeader><TableBody>{data.assets.map(asset=><TableRow key={asset.assetId}><TableCell className="min-w-52 max-w-72 whitespace-normal"><p className="break-all font-mono text-xs">{asset.assetId}</p><p className="mt-1 break-all text-xs text-muted-foreground">{asset.mediaId?'Media '+asset.mediaId:'Awaiting registration'}</p><p className="mt-1 break-all text-xs text-muted-foreground">Upload {asset.uploadId}</p></TableCell><TableCell className="align-top"><Status value={asset.status}/></TableCell><TableCell className="align-top"><Status value={asset.metadataStatus}/></TableCell><TableCell className="align-top"><Button size="sm" variant="outline" onClick={()=>onTrace(asset.jobId)}>Trace<ArrowRight data-icon="inline-end"/></Button></TableCell></TableRow>)}</TableBody></Table></div>:<p className="text-sm text-muted-foreground">No currently tracked assets for this identity.</p>}</section>}
  </div>;
}
function ReleaseFields({movie}:{movie:Movie}){
  const project=movie.projectData??{},patch=movie.patch??{};
  const presentation=project.presentation as {untranslatedFields?:string[];original?:{title?:string}}|undefined;
  const completeness=project.completeness as {missingFields?:string[];partialEnglishFields?:string[]}|undefined;
  const missing=stringList(completeness?.missingFields);
  const facts=[['Release date',project.releaseDate],['Runtime',project.durationMinutes??project.duration??project.runtime],['Studio',patch.studio??project.studio],['Series',project.series],['Director',project.director],['Label',project.label]];
  return <>
    <dl className="grid grid-cols-2 gap-x-5 gap-y-4 rounded-md border bg-muted/20 p-3 sm:grid-cols-3">{facts.map(([label,value])=>{const supplied=typeof value==='string'&&!!value||typeof value==='number';return <div key={String(label)} className="min-w-0"><dt className="text-xs text-muted-foreground">{String(label)}</dt><dd className="mt-1 break-words text-sm">{supplied?String(value):<span className="text-muted-foreground">Unavailable</span>}{label==='Runtime'&&typeof value==='number'?' minutes':''}</dd></div>;})}</dl>
    {['caption','semanticDescription'].map(field=>typeof patch[field]==='string'&&patch[field]&&<section key={field} className="flex flex-col gap-1"><h3 className="text-xs font-medium text-muted-foreground">{field==='caption'?'Caption':'Description'}</h3><p className="whitespace-pre-line break-words text-sm leading-relaxed">{String(patch[field])}</p></section>)}
    <div className="grid gap-4 sm:grid-cols-2">{['tags','contentType'].map(field=><section key={field} className="flex flex-col gap-2" aria-label={field==='contentType'?'Content types':fieldLabels[field]}><h3 className="text-xs font-medium text-muted-foreground">{field==='contentType'?'Content types':fieldLabels[field]}</h3>{stringList(patch[field]).length>0?<div className="flex flex-wrap gap-1.5">{stringList(patch[field]).map(value=><Badge key={value} variant="outline">{value}</Badge>)}</div>:<p className="text-xs text-muted-foreground">Not supplied by the checked providers.</p>}</section>)}</div>
    {missing.length>0&&<Alert><AlertTitle>Some metadata is unavailable</AlertTitle><AlertDescription>{missing.map(field=>fieldLabels[field]??field).join(', ')}. These fields were not supplied by the checked sources.</AlertDescription></Alert>}
    {stringList(completeness?.partialEnglishFields).length>0&&<p className="text-xs text-muted-foreground">Some source values are retained in their original language: {stringList(completeness?.partialEnglishFields).map(field=>fieldLabels[field]??field).join(', ')}.</p>}
    {presentation?.untranslatedFields?.includes('title')&&<Alert><AlertTitle>English title unavailable</AlertTitle><AlertDescription>{movie.title?(movie.titleLanguage==='original'?'The actual title is shown in its original language.':'The actual title is preserved from its source.'):'The checked sources have not supplied an accurate video title yet.'} The reference code stays separate.</AlertDescription></Alert>}
    {(presentation?.original?.title||project.originalTitle)&&<details className="rounded-md border p-3"><summary className="cursor-pointer text-xs font-medium">Original title</summary><p className="mt-2 break-words text-sm">{String(presentation?.original?.title||project.originalTitle)}</p></details>}
  </>;
}
function Loading(){return <div role="status" aria-label="Reading metadata library" className="flex flex-col gap-3"><Skeleton className="h-5 w-52"/><Skeleton className="h-10"/><Skeleton className="h-14"/><Skeleton className="h-14"/></div>;}
