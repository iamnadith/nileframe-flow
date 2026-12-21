'use client';
import {useState,type FormEvent} from 'react';
import {BookOpen,Languages,LoaderCircle,RefreshCw} from 'lucide-react';
import {api,type Job,useResource} from '@/lib/api';
import {normalizeReferenceCode} from '@/lib/reference-code';
import {Status} from './transfer-table';
import {Alert,AlertDescription,AlertTitle} from './ui/alert';
import {Button} from './ui/button';
import {Badge} from './ui/badge';
import {Dialog,DialogContent,DialogDescription,DialogHeader,DialogTitle,DialogTrigger,DialogFooter} from './ui/dialog';
import {Field,FieldGroup,FieldLabel,FieldDescription} from './ui/field';
import {Input} from './ui/input';
import {Textarea} from './ui/textarea';
import {Select,SelectContent,SelectGroup,SelectItem,SelectTrigger,SelectValue} from './ui/select';

type Review={
  candidates:{id:string;provider:string;reference_code:string;status:string;data:string;provenance:string;created_at:number}[];
  job:{reference_code:string;metadata:string;metadata_status:string;metadata_receipt:string|null;metadata_version:number;metadata_synced_version:number};
  task?:{status:string;error:string|null};
};
type RecordData={patch?:Record<string,unknown>;provenance?:Record<string,unknown>;projectData?:Record<string,unknown>};
type Snapshot={key:string;version:number;record:RecordData;provenance:Record<string,unknown>};
type Presentation={language?:string;originalLanguage?:string;original?:Record<string,unknown>;untranslatedFields?:string[];translatedFields?:string[];notes?:string[]};
const metadataLabels:Record<string,string>={title:'Title',performers:'Actors',studio:'Studio',categories:'Categories',tags:'Tags',releaseDate:'Release date',durationMinutes:'Runtime',director:'Director',series:'Series',label:'Label'};
const fields=[['title','Title'],['studio','Studio'],['performers','Performers'],['tags','Tags'],['categories','Categories'],['contentType','Content types'],['caption','Caption'],['semanticDescription','Description']];
const lists=['performers','tags','categories','contentType'];
function parsed<T>(value:string|null|undefined,fallback:T):T{try{return value?JSON.parse(value)??fallback:fallback;}catch{return fallback;}}
export function MetadataReview({job,onChange}:{job:Job;onChange:()=>void}){
  const [open,setOpen]=useState(false);
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild><Button variant="ghost" size="sm">Review</Button></DialogTrigger>
    <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
      <DialogHeader><DialogTitle>{job.reference_code||job.title}</DialogTitle><DialogDescription className="break-all">Asset {job.asset_id} / {job.media_id?'Media '+job.media_id:'Waiting for registration'}</DialogDescription></DialogHeader>
      {open&&<Editor job={job} done={()=>{setOpen(false);onChange();}} onChange={onChange}/>}
    </DialogContent>
  </Dialog>;
}
function Editor({job,done,onChange}:{job:Job;done:()=>void;onChange:()=>void}){
  const {data,error,refresh}=useResource<Review>('/jobs/'+job.id+'/metadata');
  if(!data?.job)return <p role="status">{error?.message||'Reading metadata...'}</p>;
  return <LoadedEditor key={data.job.reference_code} job={job} data={data} done={done} refresh={()=>{refresh();onChange();}}/>;
}
function LoadedEditor({job,data,done,refresh}:{job:Job;data:Review;done:()=>void;refresh:()=>void}){
  const path='/jobs/'+job.id+'/metadata';
  const [source,setSource]=useState<string|null>(null),[saving,setSaving]=useState(false),[failure,setFailure]=useState('');
  const [draft,setDraft]=useState<Snapshot|null>(null);
  const [code,setCode]=useState(data.job.reference_code);
  const active=data.candidates.filter(value=>value.status!=='rejected'&&normalizeReferenceCode(value.reference_code)===normalizeReferenceCode(data.job.reference_code));
  const previous=parsed<RecordData>(data.job.metadata,{});
  const currentFields=Object.keys(previous.patch??{}).filter(field=>field!=='referenceCode');
  const selected=source??(currentFields.length?'current':active.find(value=>value.status==='approved')?.id??active[0]?.id??'current');
  const match=active.find(value=>value.id===selected);
  const liveRecord=match?parsed<RecordData>(match.data,{}):previous;
  const snapshot=draft??{key:selected+':'+data.job.metadata_version,version:data.job.metadata_version,record:liveRecord,provenance:match?parsed<Record<string,unknown>>(match.provenance,{}):{...previous.provenance}};
  const record=snapshot.record;
  const presentation=(record.projectData?.presentation??{}) as Presentation;
  const completeness=(record.projectData?.completeness??{}) as {missingFields?:unknown[]};
  const unavailable=Array.isArray(completeness.missingFields)?completeness.missingFields.filter((field):field is string=>typeof field==='string'):[];
  const originals=Object.entries(presentation.original??{}).filter(([,value])=>typeof value==='string'&&value||Array.isArray(value)&&value.length);
  const missing=Array.isArray(presentation.untranslatedFields)?presentation.untranslatedFields.filter(value=>typeof value==='string'):[];
  const approved=currentFields.length>0&&['approved','synced','conflict','partial'].includes(data.job.metadata_status);
  const receipt=parsed<{ignored?:string[];applied?:string[];conflicts?:Record<string,{current?:unknown}>}>(data.job.metadata_receipt,{});
  const errors=parsed<{provider?:string;error?:string}[]>(data.task?.error,[]);
  const pending=data.task?.status==='queued'||data.task?.status==='running';
  async function lookup(event:FormEvent<HTMLFormElement>){
    event.preventDefault();setSaving(true);setFailure('');
    try{
      if(normalizeReferenceCode(code)!==normalizeReferenceCode(data.job.reference_code))
        await api('/jobs/'+job.id+'/reference-code',{referenceCode:code.trim(),expectedVersion:data.job.metadata_version});
      else await api(path+'/enrich',{});
      refresh();
    }catch(error){setFailure(error instanceof Error?error.message:'Metadata lookup failed');}
    finally{setSaving(false);}
  }
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();setSaving(true);setFailure('');
    const form=new FormData(event.currentTarget),patch={...record.patch};
    const provenance={...snapshot.provenance};
    for(const [key]of fields){
      const value=String(form.get(key)||'').trim();
      if(!value){delete patch[key];delete provenance[key];continue;}
      const incoming=lists.includes(key)?value.split(',').map(value=>value.trim()).filter(Boolean):value;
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
  return <>
    <div className="flex flex-wrap items-center gap-2"><Status value={data.job.metadata_status}/>{data.task&&<span className="text-sm text-muted-foreground">Lookup / {data.task.status}</span>}{presentation.language==='en'&&<Badge variant="outline"><Languages data-icon="inline-start"/>English</Badge>}</div>
    <form onSubmit={lookup}><FieldGroup><Field><FieldLabel htmlFor="metadata-reference">Reference code</FieldLabel><Input id="metadata-reference" value={code} onChange={event=>setCode(event.target.value)} maxLength={255} placeholder="ABC-001 or FC2-PPV-1234567" required/><FieldDescription>Changing the code clears earlier Flow approvals and requests fresh metadata for this exact asset.</FieldDescription></Field><Button variant="outline" disabled={saving||!code.trim()}>{pending?<LoaderCircle className="animate-spin" data-icon="inline-start"/>:<RefreshCw data-icon="inline-start"/>}{code.trim()===data.job.reference_code?'Fetch metadata':'Save code and fetch'}</Button></FieldGroup></form>
    {pending&&<p role="status" className="text-sm text-muted-foreground">A GitHub worker will fetch metadata for this reference code. Results appear here automatically.</p>}
    {Array.isArray(errors)&&errors.length>0&&<Alert variant={approved||active.length?'default':'destructive'}><AlertTitle>{approved||active.length?'Some providers were unavailable':'Metadata lookup needs attention'}</AlertTitle><AlertDescription>{(approved||active.length>0)&&<p>Another provider returned a matching record. These provider warnings do not remove the metadata shown below.</p>}{errors.map((error,index)=><p key={index}>{error.provider||'Provider'} / {error.error||'Lookup failed'}</p>)}</AlertDescription></Alert>}
    {data.task?.status==='no_match'&&<Alert><AlertTitle>No matching metadata found</AlertTitle><AlertDescription>Check the reference code, retry the lookup, or enter the fields manually.</AlertDescription></Alert>}
    {(active.length>0||approved)&&<Alert><AlertTitle>{approved?'Metadata approved': 'Metadata is ready for review'}</AlertTitle><AlertDescription>{approved?(job.media_id?'Flow will synchronize the approved fields to this exact media record.':'The metadata is approved. Synchronization waits for this asset to be registered by Media Panel.'):'Check the provider fields below and choose Approve for sync to send them to this media record.'}{approved&&job.error==='panel_approval_required'&&<p>Transfer is waiting for panel upload access. Approve access from Transfers or Connections to continue.</p>}</AlertDescription></Alert>}
    {presentation.language!=='en'&&currentFields.length>0&&<Alert><AlertTitle>English metadata refresh available</AlertTitle><AlertDescription>This record predates English metadata support. Fetch metadata again to request English provider fields. Original names stay available for reference.</AlertDescription></Alert>}
    {presentation.language==='en'&&missing.length>0&&<Alert><AlertTitle>Some English fields are unavailable</AlertTitle><AlertDescription><p>{missing.map(field=>metadataLabels[field]??field).join(', ')}. Flow keeps accurate original source values when a verified English value is unavailable. The video title and reference code stay separate.</p><p>Actor and studio names use verified provider aliases when available.</p></AlertDescription></Alert>}
    {unavailable.length>0&&<Alert><AlertTitle>Some metadata is unavailable</AlertTitle><AlertDescription>{unavailable.map(field=>metadataLabels[field]??field).join(', ')}. The checked sources have not supplied these fields.</AlertDescription></Alert>}
    {Array.isArray(presentation.notes)&&presentation.notes.length>0&&<p className="text-sm text-muted-foreground">{presentation.notes.filter(note=>typeof note==='string').map(note=>note==='edition_specific_title'?'The provider title may describe a particular product edition. Review the release before applying it.':note.replaceAll('_',' ')).join(' ')}</p>}
    {data.job.metadata_synced_version===data.job.metadata_version&&receipt.applied?.includes('referenceCode')&&['pending','review','no_match','lookup_failed'].includes(data.job.metadata_status)&&<p className="text-sm text-muted-foreground">The reference code reached Media Panel. Provider fields still require review and approval.</p>}
    {receipt.ignored&&receipt.ignored.length>0&&<p className="text-sm">Skipped by panel settings / {receipt.ignored.join(', ')}</p>}
    {Object.entries(receipt.conflicts||{}).map(([key,value])=><p className="text-sm text-destructive" key={key}>Panel edit preserved for {key} / {JSON.stringify(value.current)}</p>)}
    {failure&&<Alert variant="destructive"><AlertTitle>Metadata update failed</AlertTitle><AlertDescription>{failure}</AlertDescription></Alert>}
    {draft&&snapshot.version!==data.job.metadata_version&&<Alert><AlertTitle>New metadata is available</AlertTitle><AlertDescription>Your unsaved edits are preserved. Reload the current record before approving a newer version.<Button type="button" size="sm" variant="outline" onClick={()=>setDraft(null)}>Reload metadata</Button></AlertDescription></Alert>}
    <Field><FieldLabel htmlFor="candidate">Source</FieldLabel><Select value={selected} onValueChange={value=>{setSource(value);setDraft(null);}}><SelectTrigger id="candidate" className="w-full"><SelectValue/></SelectTrigger><SelectContent><SelectGroup><SelectItem value="current">Current Flow metadata</SelectItem>{active.map(value=><SelectItem key={value.id} value={value.id}>{value.provider} / {value.reference_code}{value.status==='approved'?' / approved':''}</SelectItem>)}</SelectGroup></SelectContent></Select><FieldDescription>Separate list values with commas. Blank fields leave the panel value unchanged.</FieldDescription></Field>
    {originals.length>0&&<details className="rounded-lg border p-4"><summary className="cursor-pointer text-sm font-medium">Original provider metadata{presentation.originalLanguage?' / '+presentation.originalLanguage:''}</summary><dl className="mt-3 flex flex-col gap-3">{originals.map(([field,value])=><div key={field}><dt className="text-xs capitalize text-muted-foreground">{field}</dt><dd className="mt-1 break-words text-sm">{Array.isArray(value)?value.join(', '):String(value)}</dd></div>)}</dl></details>}
    <form key={snapshot.key} onSubmit={submit} onChange={()=>{if(!draft){setSource(selected);setDraft(snapshot);}}}>
      <FieldGroup className="grid gap-4 sm:grid-cols-2">{fields.map(([key,label])=>{
        let value=record.patch?.[key]??(key==='title'?job.title:'');
        if(key==='title'&&typeof value==='string'&&normalizeReferenceCode(value)===normalizeReferenceCode(data.job.reference_code))value='';
        const props={id:'edit-'+key,name:key,defaultValue:Array.isArray(value)?value.join(', '):typeof value==='string'?value:''};
        return <Field key={key}><FieldLabel htmlFor={props.id}>{label}</FieldLabel>{['caption','semanticDescription'].includes(key)?<Textarea {...props} maxLength={1000}/>:<Input {...props} maxLength={key==='title'||key==='studio'?255:1000}/>}</Field>;
      })}</FieldGroup>
      <DialogFooter className="mt-6"><Button asChild variant="outline"><a href={'/?view=library&q='+encodeURIComponent(data.job.reference_code)}><BookOpen data-icon="inline-start"/>View in library</a></Button><Button disabled={saving||selected!=='current'&&!match||snapshot.version!==data.job.metadata_version}>{saving&&<LoaderCircle className="animate-spin" data-icon="inline-start"/>}Approve for sync</Button></DialogFooter>
    </form>
  </>;
}
