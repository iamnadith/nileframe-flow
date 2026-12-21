'use client';

import {useState,type FormEvent} from 'react';
import {ArrowLeft,ArrowRight,BookOpen,Clapperboard,ExternalLink,Fingerprint,LibraryBig,RefreshCw,Search,UserRound} from 'lucide-react';
import {useResource} from '@/lib/api';
import {Alert,AlertDescription,AlertTitle} from './ui/alert';
import {Badge} from './ui/badge';
import {Button} from './ui/button';
import {Card,CardAction,CardContent,CardDescription,CardFooter,CardHeader,CardTitle} from './ui/card';
import {Dialog,DialogContent,DialogDescription,DialogHeader,DialogTitle} from './ui/dialog';
import {Empty,EmptyDescription,EmptyHeader,EmptyMedia,EmptyTitle} from './ui/empty';
import {Field,FieldGroup,FieldLabel} from './ui/field';
import {Input} from './ui/input';
import {Select,SelectContent,SelectGroup,SelectItem,SelectTrigger,SelectValue} from './ui/select';
import {Skeleton} from './ui/skeleton';
import {Table,TableBody,TableCell,TableHead,TableHeader,TableRow} from './ui/table';
import {Status} from './transfer-table';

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
  return <>
    <Card>
      <CardHeader><CardTitle>One connected library</CardTitle><CardDescription>Follow actors, studios, series and tags to their releases and exact media assets.</CardDescription><CardAction><LibraryBig className="size-5 text-muted-foreground"/></CardAction></CardHeader>
      <CardContent>
        <form onSubmit={submit}><FieldGroup className="grid gap-4 md:grid-cols-[minmax(0,1fr)_12rem_auto] md:items-end">
          <Field><FieldLabel htmlFor="library-search">Search your library</FieldLabel><Input id="library-search" value={search} onChange={event=>setSearch(event.target.value)} placeholder="Reference code, actor, studio or alias" maxLength={120}/></Field>
          <Field><FieldLabel htmlFor="library-kind">Browse</FieldLabel><Select value={kind} onValueChange={value=>{setKind(value);setPage(0);}}><SelectTrigger id="library-kind" className="w-full"><SelectValue/></SelectTrigger><SelectContent><SelectGroup>{kinds.map(([id,name])=><SelectItem key={id} value={id}>{name}</SelectItem>)}</SelectGroup></SelectContent></Select></Field>
          <Button type="submit"><Search data-icon="inline-start"/>Search</Button>
        </FieldGroup></form>
      </CardContent>
      <CardFooter><p className="text-xs text-muted-foreground">Verified Romanized names are preferred. Original provider names remain visible when an alias is unavailable. Each provider identity stays distinct until explicitly mapped.</p></CardFooter>
    </Card>
    <CatalogResults key={path} path={path} page={page} setPage={setPage} open={setDetail}/>
    <Dialog open={!!detail} onOpenChange={open=>{if(!open)setDetail(null);}}><DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-3xl"><DialogHeader><DialogTitle>{detail?.type==='entity'?'Library identity':'Release and media assets'}</DialogTitle><DialogDescription>Provider identities and persistent asset links keep every record traceable.</DialogDescription></DialogHeader>{detail&&<LibraryDetail key={detail.type+':'+detail.id} detail={detail} open={setDetail} onTrace={jobId=>{setDetail(null);onTrace(jobId);}}/>}</DialogContent></Dialog>
  </>;
}

function CatalogResults({path,page,setPage,open}:{path:string;page:number;setPage:(page:number)=>void;open:(detail:Detail)=>void}){
  const {data,error,refresh}=useResource<Catalog>(path,true,30000);
  if(!data&&!error)return <Loading/>;
  return <>
    {error&&<Alert variant="destructive"><AlertTitle>Library refresh interrupted</AlertTitle><AlertDescription>{error.message}<Button variant="outline" size="sm" onClick={refresh}><RefreshCw data-icon="inline-start"/>Retry</Button></AlertDescription></Alert>}
    {data&&<>
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">{[['Releases',data.counts.movies,Clapperboard],['Tracked assets',data.counts.assets,Fingerprint],['Actors',data.counts.performers,UserRound],['Linked identities',data.counts.entities,BookOpen]].map(([label,value,Icon])=>{
        const CountIcon=Icon as typeof BookOpen;
        return <Card key={String(label)} size="sm"><CardHeader><CardDescription>{String(label)}</CardDescription><CardTitle>{Number(value).toLocaleString()}</CardTitle><CardAction><CountIcon className="size-4 text-muted-foreground"/></CardAction></CardHeader></Card>;
      })}</div>
      {!data.movies.length&&!data.entities.length?<Empty><EmptyHeader><EmptyMedia variant="icon"><LibraryBig/></EmptyMedia><EmptyTitle>No matching library records</EmptyTitle><EmptyDescription>Approve fetched metadata to build your library, or try another reference code or alias.</EmptyDescription></EmptyHeader></Empty>:<>
        {data.movies.length>0&&<section className="flex flex-col gap-3" aria-label="Matching releases"><h2 className="text-lg font-medium">Releases</h2><div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">{data.movies.map(movie=><MovieCard key={movie.referenceCode} movie={movie} open={open}/>)}</div></section>}
        {data.entities.length>0&&<section className="flex flex-col gap-3" aria-label="Matching identities"><h2 className="text-lg font-medium">People and collections</h2><div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">{data.entities.map(entity=><Card key={entity.id} size="sm"><CardHeader><CardDescription>{labels[entity.kind]??entity.kind}</CardDescription><CardTitle><Button variant="link" className="h-auto justify-start whitespace-normal p-0 text-left" onClick={()=>open({type:'entity',id:entity.id})}>{entity.name}</Button></CardTitle></CardHeader><CardContent className="flex flex-col gap-2">{missingEnglishName(entity)&&<Badge variant="outline" className="w-fit">Original name</Badge>}<p className="text-xs text-muted-foreground">{entity.provider} / {entity.sourceId}</p>{latinAliases(entity).length>0&&<p className="line-clamp-2 text-xs text-muted-foreground">Also known as {latinAliases(entity).join(', ')}</p>}</CardContent><CardFooter><span className="text-xs text-muted-foreground">{entity.movieCount} linked {Number(entity.movieCount)===1?'release':'releases'}</span></CardFooter></Card>)}</div></section>}
      </>}
      <div className="flex items-center justify-between gap-3"><Button variant="outline" disabled={page===0} onClick={()=>setPage(page-1)}><ArrowLeft data-icon="inline-start"/>Previous</Button><p className="text-xs text-muted-foreground">Page {page+1}</p><Button variant="outline" disabled={!data.hasMore} onClick={()=>setPage(page+1)}>Next<ArrowRight data-icon="inline-end"/></Button></div>
    </>}
  </>;
}

function MovieCard({movie,open}:{movie:Movie;open:(detail:Detail)=>void}){
  return <Card size="sm"><CardHeader><CardDescription>{movie.referenceCode}</CardDescription><CardTitle><Button variant="link" className="h-auto justify-start whitespace-normal p-0 text-left" onClick={()=>open({type:'movie',id:movie.referenceCode})}>{movie.title||'Title unavailable'}</Button></CardTitle></CardHeader><CardContent className="flex flex-col gap-3">{movie.titleLanguage==='original'&&<Badge variant="outline" className="w-fit">Original title</Badge>}{movie.studio&&<Button variant="ghost" size="sm" className="w-fit justify-start" onClick={()=>open({type:'entity',id:movie.studio!.id})}>{movie.studio.name}</Button>}<div className="flex flex-wrap gap-2">{movie.performers?.map(actor=><Badge key={actor.id} variant="outline" asChild><button title={missingEnglishName(actor)?'Original provider name; verified Romanized alias unavailable':undefined} onClick={()=>open({type:'entity',id:actor.id})}>{actor.name}</button></Badge>)}</div></CardContent><CardFooter><p className="text-xs text-muted-foreground">{movie.assetCount} tracked {movie.assetCount===1?'asset':'assets'}</p></CardFooter></Card>;
}

function LibraryDetail({detail,open,onTrace}:{detail:Detail;open:(detail:Detail)=>void;onTrace:(jobId:string)=>void}){
  const path=detail.type==='entity'?'/library/entities/'+encodeURIComponent(detail.id):'/library/movies/'+encodeURIComponent(detail.id);
  const {data,error,refresh}=useResource<Details>(path,true,15000);
  if(!data&&!error)return <Loading/>;
  return <div className="flex flex-col gap-5">
    {error&&<Alert variant="destructive"><AlertTitle>Could not refresh this record</AlertTitle><AlertDescription>{error.message}<Button variant="outline" size="sm" onClick={refresh}>Retry</Button></AlertDescription></Alert>}
    {data?.entity&&<>
      {urlField(data.entity.nameProvenance?.sourceUrl)&&<Button variant="outline" size="sm" asChild className="w-fit"><a href={urlField(data.entity.nameProvenance?.sourceUrl)!} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">English name source<ExternalLink data-icon="inline-end"/></a></Button>}
      <div className="flex flex-col gap-3"><Badge variant="secondary">{labels[data.entity.kind]??data.entity.kind}</Badge><h2 className="text-xl font-medium">{data.entity.name}</h2>{missingEnglishName(data.entity)&&<p className="text-sm text-muted-foreground">Original provider name. A verified Romanized alias is not available yet.</p>}<p className="break-all text-xs text-muted-foreground">{data.entity.provider} / {data.entity.sourceId}</p>{data.entity.aliases?.length>0&&<details className="rounded-lg border p-3"><summary className="cursor-pointer text-sm font-medium">Original names and aliases</summary><p className="mt-2 break-words text-sm text-muted-foreground">{data.entity.aliases.join(', ')}</p></details>}{urlField(data.entity.sourceUrl)&&<Button variant="outline" size="sm" asChild className="w-fit"><a href={urlField(data.entity.sourceUrl)!} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">Provider identity<ExternalLink data-icon="inline-end"/></a></Button>}</div>
      <div className="grid gap-4 sm:grid-cols-2">{data.movies?.map(movie=><MovieCard key={movie.referenceCode} movie={movie} open={open}/>)}</div>
    </>}
    {data?.movie&&<>
      <div className="flex flex-col gap-2"><Badge variant="outline">{data.movie.referenceCode}</Badge><h2 className="text-xl font-medium">{data.movie.title||'Title unavailable'}</h2><p className="text-sm text-muted-foreground">{data.movie.assetCount} separate media {data.movie.assetCount===1?'asset':'assets'} linked to this release.</p></div>
      <ReleaseFields movie={data.movie}/>
      {data.entities&&data.entities.length>0&&<div className="flex flex-col gap-4">{kinds.slice(1).map(([kind,name])=>{
        const matches=data.entities!.filter(entity=>entity.kind===kind);
        return matches.length>0&&<div key={kind} className="flex flex-col gap-2"><h3 className="text-sm font-medium">{name}</h3><div className="flex flex-wrap gap-2">{matches.map(entity=><Badge key={entity.id} variant="outline" asChild><button onClick={()=>open({type:'entity',id:entity.id})}>{entity.name}</button></Badge>)}</div></div>;
      })}</div>}
    </>}
    {data&&<section className="flex flex-col gap-3" aria-label="Exact media assets"><h3 className="text-sm font-medium">Media assets</h3>{data.assets?.length>0?<Table><TableHeader><TableRow><TableHead>Asset and registration</TableHead><TableHead>Transfer</TableHead><TableHead>Metadata</TableHead><TableHead><span className="sr-only">Trace</span></TableHead></TableRow></TableHeader><TableBody>{data.assets.map(asset=><TableRow key={asset.assetId}><TableCell className="min-w-48"><p className="break-all font-mono text-xs">{asset.assetId}</p><p className="mt-1 break-all text-xs text-muted-foreground">{asset.mediaId?'Media '+asset.mediaId:'Awaiting registration'}</p><p className="mt-1 break-all text-xs text-muted-foreground">Upload {asset.uploadId}</p></TableCell><TableCell><Status value={asset.status}/></TableCell><TableCell><Status value={asset.metadataStatus}/></TableCell><TableCell><Button size="sm" variant="outline" onClick={()=>onTrace(asset.jobId)}>Trace<ArrowRight data-icon="inline-end"/></Button></TableCell></TableRow>)}</TableBody></Table>:<p className="text-sm text-muted-foreground">No currently tracked assets for this identity.</p>}</section>}
  </div>;
}

function ReleaseFields({movie}:{movie:Movie}){
  const project=movie.projectData??{},patch=movie.patch??{};
  const presentation=project.presentation as {untranslatedFields?:string[];original?:{title?:string}}|undefined;
  const completeness=project.completeness as {missingFields?:string[];partialEnglishFields?:string[]}|undefined;
  const missing=stringList(completeness?.missingFields);
  const facts=[['Release date',project.releaseDate],['Runtime',project.durationMinutes??project.duration??project.runtime],['Studio',patch.studio??project.studio],['Series',project.series],['Director',project.director],['Label',project.label]];
  return <>
    <dl className="grid gap-4 sm:grid-cols-3">{facts.filter(([,value])=>typeof value==='string'&&value||typeof value==='number').map(([label,value])=><div key={String(label)}><dt className="text-xs text-muted-foreground">{String(label)}</dt><dd className="mt-1 text-sm">{String(value)}{label==='Runtime'&&typeof value==='number'?' minutes':''}</dd></div>)}</dl>
    {['caption','semanticDescription'].map(field=>typeof patch[field]==='string'&&patch[field]&&<p key={field} className="text-sm leading-relaxed">{String(patch[field])}</p>)}
    {['categories','tags','contentType'].map(field=><section key={field} className="flex flex-col gap-2" aria-label={field==='contentType'?'Content types':fieldLabels[field]}><h3 className="text-sm font-medium">{field==='contentType'?'Content types':fieldLabels[field]}</h3>{stringList(patch[field]).length>0?<div className="flex flex-wrap gap-2">{stringList(patch[field]).map(value=><Badge key={value} variant="outline">{value}</Badge>)}</div>:<p className="text-sm text-muted-foreground">Not supplied by the checked providers.</p>}</section>)}
    {missing.length>0&&<Alert><AlertTitle>Some metadata is unavailable</AlertTitle><AlertDescription>{missing.map(field=>fieldLabels[field]??field).join(', ')}. These fields were not supplied by the checked sources.</AlertDescription></Alert>}
    {stringList(completeness?.partialEnglishFields).length>0&&<p className="text-sm text-muted-foreground">Some source values are retained in their original language: {stringList(completeness?.partialEnglishFields).map(field=>fieldLabels[field]??field).join(', ')}.</p>}
    {presentation?.untranslatedFields?.includes('title')&&<Alert><AlertTitle>English title unavailable</AlertTitle><AlertDescription>{movie.title?(movie.titleLanguage==='original'?'The actual title is shown in its original language.':'The actual title is preserved from its source.'):'The checked sources have not supplied an accurate video title yet.'} The reference code stays separate.</AlertDescription></Alert>}
    {(presentation?.original?.title||project.originalTitle)&&<details className="rounded-lg border p-3"><summary className="cursor-pointer text-sm font-medium">Original title</summary><p className="mt-2 break-words text-sm">{String(presentation?.original?.title||project.originalTitle)}</p></details>}
  </>;
}

function Loading(){return <div role="status" aria-label="Reading metadata library" className="grid gap-4 sm:grid-cols-2"><Skeleton className="h-36"/><Skeleton className="h-36"/></div>;}
