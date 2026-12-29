'use client';
import {useState,type FormEvent} from 'react';
import {MediaMetadataMapping} from './metadata-mappings';
import {BookOpen,ExternalLink,Languages,LoaderCircle,RefreshCw} from 'lucide-react';
import {api,type Job,useResource} from '@/lib/api';
import {normalizeReferenceCode} from '@/lib/reference-code';
import {conflictingRoute} from '@/lib/metadata-state';
import {Status} from './transfer-table';
import {Alert,AlertDescription,AlertTitle} from './ui/alert';
import {Button} from './ui/button';
import {Badge} from './ui/badge';
import {Dialog,DialogContent,DialogDescription,DialogHeader,DialogTitle,DialogTrigger,DialogFooter} from './ui/dialog';
import {Field,FieldGroup,FieldLabel,FieldDescription,FieldSet,FieldLegend} from './ui/field';
import {Input} from './ui/input';
import {Textarea} from './ui/textarea';
import {MetadataCast} from './metadata-cast';
import {MetadataTextSources} from './metadata-text-sources';
import {MetadataReleaseIdentity,ambiguousRelease} from './metadata-release-identity';
import {Select,SelectContent,SelectGroup,SelectItem,SelectTrigger,SelectValue} from './ui/select';

type Review={
  candidates:{id:string;provider:string;reference_code:string;status:string;data:string;provenance:string;created_at:number}[];
  job:{reference_code:string;metadata:string;metadata_status:string;metadata_receipt:string|null;metadata_version:number;metadata_synced_version:number};
  task?:{status:string;error:string|null};
};
type RecordData={patch?:Record<string,unknown>;provenance?:Record<string,unknown>;projectData?:Record<string,unknown>};
type Snapshot={key:string;version:number;record:RecordData;provenance:Record<string,unknown>};
type Presentation={language?:string;originalLanguage?:string;original?:Record<string,unknown>;untranslatedFields?:string[];translatedFields?:string[];notes?:string[]};
const metadataLabels:Record<string,string>={title:'Title',referenceCode:'Release',performers:'Actors',studio:'Studio',categories:'Categories',tags:'Tags',releaseDate:'Release date',durationMinutes:'Runtime',director:'Director',series:'Series',label:'Label'};
const fields=[['title','Title'],['studio','Studio'],['performers','Performers'],['tags','Tags'],['contentType','Content types'],['caption','Caption'],['semanticDescription','Description']];
const lists=['performers','tags','contentType'];
function parsed<T>(value:string|null|undefined,fallback:T):T{try{return value?JSON.parse(value)??fallback:fallback;}catch{return fallback;}}
export function MetadataReview({job,onChange}:{job:Job;onChange:()=>void}){
  const [open,setOpen]=useState(false);
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild><Button variant="ghost" size="sm">Review</Button></DialogTrigger>
    <DialogContent className="flex max-h-[90dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl">
      <DialogHeader className="border-b px-5 py-4"><DialogTitle>{job.reference_code||job.title}</DialogTitle><DialogDescription className="break-all">Asset {job.asset_id} / {job.media_id?'Media '+job.media_id:'Waiting for registration'}</DialogDescription></DialogHeader>
      <div className="flex min-h-0 flex-col gap-4 overflow-y-auto p-5">{open&&<><MediaMetadataMapping jobId={job.id} onSaved={onChange}/><Editor job={job} done={()=>{setOpen(false);onChange();}} onChange={onChange}/></>}</div>
    </DialogContent>
  </Dialog>;
}
function Editor({job,done,onChange}:{job:Job;done:()=>void;onChange:()=>void}){
  const {data,error,refresh}=useResource<Review>('/jobs/'+job.id+'/metadata',true,60000);
  if(!data?.job)return <p role="status">{error?.message||'Reading metadata...'}</p>;
  return <LoadedEditor key={data.job.reference_code} job={job} data={data} done={done} refresh={()=>{refresh();onChange();}}/>;
}
function LoadedEditor({job,data,done,refresh}:{job:Job;data:Review;done:()=>void;refresh:()=>void}){
  const path='/jobs/'+job.id+'/metadata';
  const [source,setSource]=useState<string|null>(null),[saving,setSaving]=useState(false),[failure,setFailure]=useState('');
  const [draft,setDraft]=useState<Snapshot|null>(null);
  const [code,setCode]=useState(data.job.reference_code);
  const mismatch=conflictingRoute({...job,reference_code:data.job.reference_code});
  const active=data.candidates.filter(value=>value.status!=='rejected'&&normalizeReferenceCode(value.reference_code)===normalizeReferenceCode(data.job.reference_code));
  const previous=parsed<RecordData>(data.job.metadata,{});
  const currentFields=Object.keys(previous.patch??{}).filter(field=>field!=='referenceCode');
  const freshReview=data.task?.status==='review'?active.find(value=>value.status!=='rejected'&&value.status!=='approved'):undefined;
  const selected=source??freshReview?.id??(currentFields.length?'current':active.find(value=>value.status==='approved')?.id??active[0]?.id??'current');
  const match=active.find(value=>value.id===selected);
  const liveRecord=match?parsed<RecordData>(match.data,{}):previous;
  const snapshot=draft??{key:selected+':'+data.job.metadata_version,version:data.job.metadata_version,record:liveRecord,provenance:match?parsed<Record<string,unknown>>(match.provenance,{}):{...previous.provenance}};
  const record=snapshot.record;
  const releaseConflict=ambiguousRelease(record.projectData);
  const presentation=(record.projectData?.presentation??{}) as Presentation;
  const synopsis=(record.projectData?.translations as {semanticDescription?:{text?:unknown;panelPreview?:unknown}}|undefined)?.semanticDescription;
  const completeness=(record.projectData?.completeness??{}) as {missingFields?:unknown[]};
  const unavailable=Array.isArray(completeness.missingFields)?completeness.missingFields.filter((field):field is string=>typeof field==='string'):[];
  const originals=Object.entries(presentation.original??{}).filter(([,value])=>typeof value==='string'&&value||Array.isArray(value)&&value.length);
  const missing=Array.isArray(presentation.untranslatedFields)?presentation.untranslatedFields.filter(value=>typeof value==='string'):[];
  const excludedTags=Array.isArray(record.projectData?.excludedTags)?[...new Set(record.projectData.excludedTags.flatMap(value=>value&&typeof value==='object'&&'value' in value&&typeof value.value==='string'?[value.value]:[]))]:[];
  const approved=!freshReview&&currentFields.length>0&&['approved','synced','conflict','partial'].includes(data.job.metadata_status);
  const receipt=parsed<{ignored?:string[];applied?:string[];conflicts?:Record<string,{current?:unknown}>;warnings?:{field?:string;source?:string;reason?:string}[]}>(data.job.metadata_receipt,{});
  const errors=parsed<{provider?:string;error?:string}[]>(data.task?.error,[]);
  const pending=data.task?.status==='queued'||data.task?.status==='running';
  async function lookup(event:FormEvent<HTMLFormElement>){
    event.preventDefault();setSaving(true);setFailure('');
    try{
      if(code.trim()&&normalizeReferenceCode(code)!==normalizeReferenceCode(data.job.reference_code))
        await api('/jobs/'+job.id+'/reference-code',{referenceCode:code.trim(),expectedVersion:data.job.metadata_version});
      await api(path+'/enrich',{});
      refresh();
    }catch(error){setFailure(error instanceof Error?error.message:'Metadata lookup failed');}
    finally{setSaving(false);}
  }
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();setSaving(true);setFailure('');
    const form=new FormData(event.currentTarget),patch={...record.patch};
    const provenance={...snapshot.provenance};
    delete patch.categories;delete provenance.categories;
    for(const [key]of fields){
      const value=String(form.get(key)||'').trim();
      if(!value){delete patch[key];delete provenance[key];continue;}
      const previousValue=patch[key];
      const incoming=lists.includes(key)
        ?Array.isArray(previousValue)&&value===previousValue.join(', ').trim()
          ?previousValue
          :value.split(',').map(value=>value.trim()).filter(Boolean)
        :value;
      if(JSON.stringify(incoming)!==JSON.stringify(patch[key]))delete provenance[key];
      patch[key]=incoming;
    }
    if(data.job.reference_code)patch.referenceCode=data.job.reference_code;
    try{
      await api(path+'/approve',{candidateId:match?.id,expectedVersion:snapshot.version,patch,provenance,projectData:record.projectData??{}});
      done();
    }catch(error){setFailure(error instanceof Error?error.message:'Metadata approval failed');}
    finally{setSaving(false);}
  }
  function editField(key:string,label:string){
    let value=record.patch?.[key]??(key==='title'?job.title:'');
    if(key==='title'&&typeof value==='string'&&normalizeReferenceCode(value)===normalizeReferenceCode(data.job.reference_code))value='';
    const props={id:'edit-'+key,name:key,defaultValue:Array.isArray(value)?value.join(', '):typeof value==='string'?value:''};
    return <Field key={key} className={key==='title'?'sm:col-span-2':undefined}><FieldLabel htmlFor={props.id}>{label}</FieldLabel>{['caption','semanticDescription','performers','title'].includes(key)?<Textarea {...props} rows={key==='title'?2:3} maxLength={key==='performers'?128*82:key==='title'?255:1000}/>:<Input {...props} maxLength={key==='studio'?255:1000}/>}</Field>;
  }
  return <>
    {mismatch&&<Alert><AlertTitle>Check the Release</AlertTitle><AlertDescription>The source address identifies {mismatch}. This record uses {data.job.reference_code}. Verify the video before changing its Release. Automatic approval is paused for this mismatch.</AlertDescription></Alert>}
    <div className="flex flex-wrap items-center gap-2"><Status value={freshReview?'review':data.job.metadata_status}/>{data.task&&<span className="text-xs text-muted-foreground">Lookup / {data.task.status}</span>}{presentation.language==='en'&&<Badge variant="outline"><Languages data-icon="inline-start"/>English</Badge>}</div>
    <form onSubmit={lookup} className="rounded-md border bg-muted/20 p-3"><FieldSet><FieldLegend variant="label">Metadata lookup</FieldLegend><FieldGroup className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end"><Field><FieldLabel htmlFor="metadata-reference">Release</FieldLabel><Input id="metadata-reference" value={code} onChange={event=>setCode(event.target.value)} maxLength={255} placeholder="Leave blank to resolve from the source"/></Field><Button variant="outline" disabled={saving}>{pending?<LoaderCircle className="animate-spin" data-icon="inline-start"/>:<RefreshCw data-icon="inline-start"/>}{!code.trim()?'Resolve source and fetch':code.trim()===data.job.reference_code?'Fetch metadata':'Save release and fetch'}</Button></FieldGroup><FieldDescription>Changing the release clears earlier Flow approvals and requests fresh metadata for this exact asset.</FieldDescription></FieldSet></form>
    {pending&&<p role="status" className="text-sm text-muted-foreground">A worker will fetch metadata for this Release. Results appear here automatically.</p>}
    <MetadataReleaseIdentity projectData={record.projectData}/>
    {Array.isArray(errors)&&errors.length>0&&(approved||active.length>0?<details className="rounded-md border px-3 py-2 text-xs text-muted-foreground"><summary className="cursor-pointer font-medium">Sources checked ? Partial availability ({errors.length} unavailable)</summary><div className="mt-2 flex flex-col gap-1"><p>Matching metadata is available below. Unavailable sources do not block review or synchronization.</p>{errors.map((error,index)=><p key={index}>{error.provider||'Provider'} / {error.error||'Lookup failed'}</p>)}</div></details>:<Alert variant="destructive"><AlertTitle>Metadata lookup needs attention</AlertTitle><AlertDescription><p>No matching metadata record is available. Check the Release and retry the lookup, or enter fields manually.</p>{errors.map((error,index)=><p key={index}>{error.provider||'Provider'} / {error.error||'Lookup failed'}</p>)}</AlertDescription></Alert>)}
    {data.task?.status==='no_match'&&<Alert><AlertTitle>No matching metadata found</AlertTitle><AlertDescription>Check the Release, retry the lookup, or enter the fields manually.</AlertDescription></Alert>}
    {!releaseConflict&&(active.length>0||approved)&&<Alert><AlertTitle>{approved?'Metadata approved': 'Metadata is ready for review'}</AlertTitle><AlertDescription>{approved?(job.media_id?'Flow will synchronize the approved fields to this exact media record.':'The metadata is approved. Synchronization waits for this asset to be registered by Media Panel.'):'Check the provider fields below and choose Apply and sync to send them to this media record.'}{approved&&job.error==='panel_approval_required'&&<p>Transfer is waiting for panel upload access. Approve access from Transfers or Connections to continue.</p>}</AlertDescription></Alert>}
    {presentation.language!=='en'&&currentFields.length>0&&<Alert><AlertTitle>English metadata refresh available</AlertTitle><AlertDescription>This record predates English metadata support. Fetch metadata again to request English provider fields. Original names stay available for reference.</AlertDescription></Alert>}
    {presentation.language==='en'&&missing.length>0&&<Alert><AlertTitle>Some English fields are unavailable</AlertTitle><AlertDescription><p>{missing.map(field=>metadataLabels[field]??field).join(', ')}. Flow keeps accurate original source values when a verified English value is unavailable. The video title and Release stay separate.</p><p>Actor and studio names use verified provider aliases when available.</p></AlertDescription></Alert>}
    {unavailable.length>0&&<Alert><AlertTitle>Some metadata is unavailable</AlertTitle><AlertDescription>{unavailable.map(field=>metadataLabels[field]??field).join(', ')}. The checked sources have not supplied these fields.</AlertDescription></Alert>}
    {Array.isArray(presentation.notes)&&presentation.notes.length>0&&<p className="text-sm text-muted-foreground">{presentation.notes.filter(note=>typeof note==='string').map(note=>note==='edition_specific_title'?'The provider title may describe a particular product edition. Review the release before applying it.':note.replaceAll('_',' ')).join(' ')}</p>}
    {typeof synopsis?.panelPreview==='string'&&typeof synopsis.text==='string'&&<details className="rounded-md border p-3"><summary className="cursor-pointer text-sm font-medium">Full machine-translated synopsis</summary><p className="mt-2 break-words text-sm">{synopsis.text}</p></details>}
    {data.job.metadata_synced_version===data.job.metadata_version&&receipt.applied?.includes('referenceCode')&&['pending','review','no_match','lookup_failed'].includes(data.job.metadata_status)&&<p className="text-sm text-muted-foreground">The Release reached Media Panel. Verified fields sync automatically when available.</p>}
    {receipt.ignored&&receipt.ignored.length>0&&<p className="text-sm">Fields not synchronized / {receipt.ignored.join(', ')}</p>}
    {receipt.warnings?.filter(warning=>warning.reason==='invalid_group_value').map((warning,index)=><p key={index} className="text-sm text-muted-foreground">{metadataLabels[warning.source??'']??warning.source??'A source field'} could not fit its mapped group. Other eligible metadata synchronized. Edit the source value or remove that group mapping.</p>)}
    {Object.entries(receipt.conflicts||{}).map(([key,value])=><p className="text-sm text-destructive" key={key}>Panel edit preserved for {key} / {JSON.stringify(value.current)}</p>)}
    {failure&&<Alert variant="destructive"><AlertTitle>Metadata update failed</AlertTitle><AlertDescription>{failure}</AlertDescription></Alert>}
    {draft&&snapshot.version!==data.job.metadata_version&&<Alert><AlertTitle>New metadata is available</AlertTitle><AlertDescription>Your unsaved edits are preserved. Reload the current record before approving a newer version.<Button type="button" size="sm" variant="outline" onClick={()=>setDraft(null)}>Reload metadata</Button></AlertDescription></Alert>}
    <SourceComparison record={record}/>
    <ReviewFacts projectData={record.projectData} patch={record.patch}/>
    {job.error==='dashboard_authorization_required'&&<p className="text-sm text-muted-foreground">Synchronization is waiting for the Dashboard connection. Reconnect the account in Connections; saved Media Panel approval is retained.</p>}
    {excludedTags.length>0&&<details className="rounded-md border p-3 text-xs text-muted-foreground"><summary className="cursor-pointer font-medium text-foreground">Excluded source labels ({excludedTags.length})</summary><p className="mt-2">Technical formats and retail labels are excluded from automatic tags. Original source values remain available for review.</p><p className="mt-2 break-words">{excludedTags.slice(0,80).join(', ')}</p></details>}
    <Field><FieldLabel htmlFor="candidate">Source</FieldLabel><Select value={selected} onValueChange={value=>{setSource(value);setDraft(null);}}><SelectTrigger id="candidate" className="w-full"><SelectValue/></SelectTrigger><SelectContent><SelectGroup><SelectItem value="current">Current Flow metadata</SelectItem>{active.map(value=><SelectItem key={value.id} value={value.id}>{value.provider} / {value.reference_code}{value.status==='approved'?' / approved':''}</SelectItem>)}</SelectGroup></SelectContent></Select><FieldDescription>Blank fields leave the panel value unchanged. Source genres sync as tags; categories stay under Media Panel control.</FieldDescription></Field>
    <form key={snapshot.key} onSubmit={submit} onChange={()=>{if(!draft){setSource(selected);setDraft(snapshot);}}}>
      <FieldGroup>
        <FieldSet><FieldLegend variant="label">Release details</FieldLegend><FieldGroup className="grid gap-4 sm:grid-cols-2">{fields.filter(([key])=>['title','studio','contentType'].includes(key)).map(([key,label])=>editField(key,label))}</FieldGroup></FieldSet>
        <FieldSet className="border-t pt-4"><FieldLegend variant="label">Cast and tags</FieldLegend><FieldDescription>Separate list values with commas. Every credited performer remains available in the full cast below.</FieldDescription><FieldGroup>{fields.filter(([key])=>['performers','tags'].includes(key)).map(([key,label])=>editField(key,label))}</FieldGroup></FieldSet>
        <FieldSet className="border-t pt-4"><FieldLegend variant="label">Source text</FieldLegend><FieldGroup>{fields.filter(([key])=>['caption','semanticDescription'].includes(key)).map(([key,label])=>editField(key,label))}</FieldGroup></FieldSet>
      </FieldGroup>
      <DialogFooter className="mt-5 border-t pt-4"><Button asChild variant="outline"><a href={'/?view=library&q='+encodeURIComponent(data.job.reference_code)}><BookOpen data-icon="inline-start"/>View in library</a></Button><Button disabled={saving||releaseConflict||selected!=='current'&&!match||snapshot.version!==data.job.metadata_version}>{saving&&<LoaderCircle className="animate-spin" data-icon="inline-start"/>}Apply and sync</Button></DialogFooter>
    </form>
    <MetadataCast projectData={record.projectData}/>
    <MetadataTextSources projectData={record.projectData}/>
    {originals.length>0&&<details className="rounded-md border p-3"><summary className="cursor-pointer text-xs font-medium">Original provider metadata{presentation.originalLanguage?' / '+presentation.originalLanguage:''}</summary><dl className="mt-3 flex flex-col gap-3">{originals.map(([field,value])=><div key={field}><dt className="text-xs capitalize text-muted-foreground">{field}</dt><dd className="mt-1 break-words text-sm">{Array.isArray(value)?value.join(', '):String(value)}</dd></div>)}</dl></details>}
    <FieldSources provenance={snapshot.provenance}/>
  </>;
}

function SourceComparison({record}:{record:RecordData}){
  const raw=record.projectData?.originals;
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return null;
  const sources=Object.entries(raw).filter(([,value])=>value&&typeof value==='object'&&!Array.isArray(value)).slice(0,20);
  const valueText=(value:unknown)=>typeof value==='string'||typeof value==='number'?String(value):Array.isArray(value)?value.filter(item=>typeof item==='string').join(', '):'';
  const fields=['title','semanticDescription','performers','studio','tags','director','series','label','releaseDate'].filter(field=>sources.some(([,values])=>valueText((values as Record<string,unknown>)[field])));
  if(!fields.length)return null;
  return <details className="rounded-md border p-3"><summary className="cursor-pointer text-sm font-medium">Compare source values ({sources.length} platforms)</summary><p className="mt-2 text-xs text-muted-foreground">Compare the proposed English fields with the original provider values. Source agreement is evidence, not a guarantee; unavailable or conflicting values remain for review.</p><div className="mt-3 flex flex-col gap-4">{fields.map(field=><section key={field} className="flex min-w-0 flex-col gap-2"><h4 className="text-xs font-medium">{metadataLabels[field]??field}</h4><p className="break-words text-sm"><span className="text-xs text-muted-foreground">Proposed: </span>{valueText(record.patch?.[field]??record.projectData?.[field])||'Not selected'}</p><dl className="flex flex-col gap-1">{sources.flatMap(([provider,values])=>{const text=valueText((values as Record<string,unknown>)[field]);return text?[<div key={provider} className="grid min-w-0 gap-1 text-xs sm:grid-cols-[7rem_minmax(0,1fr)]"><dt className="text-muted-foreground">{provider}</dt><dd className="break-words">{text.slice(0,3000)}</dd></div>]:[];})}</dl></section>)}</div></details>;
}

function ReviewFacts({projectData,patch}:{projectData?:Record<string,unknown>;patch?:Record<string,unknown>}){
  const project=projectData??{};
  const facts=[['Director',project.director],['Series',project.series],['Label',project.label],['Release date',project.releaseDate],['Runtime',project.durationMinutes??project.duration??project.runtime],['Studio',patch?.studio??project.studio]].filter(([,value])=>typeof value==='number'||typeof value==='string'&&!!value.trim());
  if(!facts.length)return null;
  return <section className="flex flex-col gap-2" aria-label="Source release facts"><h3 className="text-xs font-medium text-muted-foreground">Source release facts</h3><dl className="grid grid-cols-2 gap-x-4 gap-y-3 rounded-md border p-3 sm:grid-cols-3">{facts.map(([label,value])=>{const supplied=typeof value==='string'&&!!value||typeof value==='number';return <div key={String(label)} className="min-w-0"><dt className="text-xs text-muted-foreground">{String(label)}</dt><dd className="mt-1 break-words text-sm">{supplied?String(value):<span className="text-muted-foreground">Unavailable</span>}{label==='Runtime'&&typeof value==='number'?' minutes':''}</dd></div>;})}</dl></section>;
}

function FieldSources({provenance}:{provenance:Record<string,unknown>}){
  const entries=Object.entries(provenance).filter(([,value])=>value!==null&&typeof value==='object'&&!Array.isArray(value));
  if(!entries.length)return null;
  return <details className="rounded-md border p-3"><summary className="cursor-pointer text-xs font-medium">Field provenance ({entries.length})</summary><dl className="mt-3 flex flex-col gap-3">{entries.map(([field,value])=>{
    const proof=value as Record<string,unknown>;
    let href:string|undefined;
    try{const url=new URL(typeof proof.sourceUrl==='string'?proof.sourceUrl:'');if(url.protocol==='https:'&&!url.username&&!url.password)href=url.href;}catch{}
    return <div key={field} className="grid min-w-0 gap-1 text-xs sm:grid-cols-[8rem_minmax(0,1fr)]"><dt className="font-medium">{metadataLabels[field]??field}</dt><dd className="min-w-0 break-words text-muted-foreground">{href?<a href={href} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer" className="inline-flex items-center gap-1 text-primary hover:underline [&_svg]:size-3">{typeof proof.provider==='string'?proof.provider:'Provider source'}<ExternalLink aria-hidden="true"/></a>:typeof proof.provider==='string'?proof.provider:'Source record'}{typeof proof.sourceId==='string'&&<span className="mt-1 block break-all font-mono">{proof.sourceId}</span>}{typeof proof.fetchedAt==='string'&&<span className="mt-1 block">Fetched {proof.fetchedAt}</span>}</dd></div>;
  })}</dl></details>;
}
