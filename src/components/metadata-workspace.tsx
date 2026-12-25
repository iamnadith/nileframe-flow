'use client';
import {useMemo,useState} from 'react';
import {RefreshCw} from 'lucide-react';
import {toast} from 'sonner';
import {api,type Job,useResource} from '@/lib/api';
import {MetadataReview} from './metadata-review';
import {Button} from './ui/button';
import {Input} from './ui/input';
import {Badge} from './ui/badge';
import {Checkbox} from './ui/checkbox';
import {Field,FieldGroup,FieldLabel} from './ui/field';
import {Select,SelectContent,SelectGroup,SelectItem,SelectTrigger,SelectValue} from './ui/select';
import {Table,TableBody,TableCell,TableHead,TableHeader,TableRow} from './ui/table';

const metadataState=(job:Job)=>['queued','running','review'].includes(job.lookup_status??'')?job.lookup_status!:job.metadata_status??'pending';
const labels:Record<string,string>={queued:'Fetch queued',running:'Fetching sources',review:'Needs review',pending:'Not fetched',approved:'Sync queued',synced:'Synced',partial:'Synced; metadata gaps remain',conflict:'Panel edits preserved',lookup_failed:'Lookup needs attention',no_match:'No match'};

export function MetadataWorkspace({jobs:initialJobs,onTrace,onChange:notify}:{jobs:Job[];onTrace:(id:string)=>void;onChange:()=>void}){
 const media=useResource<{jobs:Job[]}>('/jobs?scope=metadata');
 const jobs=(media.data?.jobs??initialJobs).filter(job=>!!job.media_id&&['registered','processing','completed'].includes(job.stage));
 const onChange=()=>{media.refresh();notify();};
 const [query,setQuery]=useState(''),[filter,setFilter]=useState('all'),[selected,setSelected]=useState<string[]>([]),[busy,setBusy]=useState(false);
 const preferences=useResource<{autoFetchNew:boolean}>('/metadata/preferences',true,30000);
 const [settingBusy,setSettingBusy]=useState(false);
 const rows=useMemo(()=>jobs.filter(job=>(filter==='all'||metadataState(job)===filter)&&[job.reference_code,job.metadata_title,job.title,job.asset_id,job.media_id].join(' ').toLowerCase().includes(query.toLowerCase())),[jobs,query,filter]);
 const eligible=rows.filter(job=>!!job.reference_code||/^https?:\/\//.test(job.source_url)),selectedJobs=jobs.filter(job=>selected.includes(job.id)&&(!!job.reference_code||/^https?:\/\//.test(job.source_url)));
 async function fetchSelected(){
  if(busy||!selectedJobs.length)return;setBusy(true);
  let failed=0;
  // A bounded sequence avoids an unbounded burst of provider jobs or API calls.
  for(const job of selectedJobs){try{await api('/jobs/'+job.id+'/metadata/enrich',{});}catch{failed++;}}
  setBusy(false);setSelected([]);onChange();
  if(failed)toast.error(`${failed} lookup requests could not be queued. Other requests were saved.`);else toast.success(`Metadata requested for ${selectedJobs.length} media.`);
 }
 const state=(job:Job)=>{const label=labels[metadataState(job)]??metadataState(job);return ['synced','partial'].includes(job.metadata_status??'')&&['queued','running'].includes(job.lookup_status??'')?'Synced - '+(job.lookup_status==='queued'?'update queued':'updating'):label;};
 const toggle=(id:string,value:boolean)=>setSelected(previous=>value?[...new Set([...previous,id])]:previous.filter(item=>item!==id));
 return <section className="flex min-w-0 flex-col gap-4" aria-label="Media metadata workspace">
  <div className="flex flex-wrap items-start justify-between gap-3"><div><h2 className="text-base font-semibold">Media metadata</h2><p className="text-xs text-muted-foreground">Verified source results sync automatically to the exact media. Review records whenever you want to correct fields.</p></div><Button variant="outline" disabled={busy||!selectedJobs.length} onClick={()=>void fetchSelected()}><RefreshCw data-icon="inline-start" className={busy?'animate-spin':undefined}/>Fetch selected{selectedJobs.length?` (${selectedJobs.length})`:''}</Button></div>
  <FieldGroup className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_13rem]"><Field><FieldLabel htmlFor="metadata-search" className="sr-only">Search metadata records</FieldLabel><Input id="metadata-search" placeholder="Search code or video title" value={query} onChange={event=>setQuery(event.target.value)}/></Field><Field><FieldLabel className="sr-only">Metadata state</FieldLabel><Select value={filter} onValueChange={setFilter}><SelectTrigger aria-label="Filter metadata status"><SelectValue/></SelectTrigger><SelectContent><SelectGroup><SelectItem value="all">All metadata</SelectItem>{[...new Set(jobs.map(metadataState))].map(value=><SelectItem key={value} value={value}>{labels[value]??value.replaceAll('_',' ')}</SelectItem>)}</SelectGroup></SelectContent></Select></Field></FieldGroup>
  <div className="flex items-center gap-2 text-xs text-muted-foreground"><Checkbox aria-label="Select visible media" checked={eligible.length>0&&eligible.every(job=>selected.includes(job.id))} onCheckedChange={value=>setSelected(value===true?[...new Set([...selected,...eligible.map(job=>job.id)])]:selected.filter(id=>!eligible.some(job=>job.id===id)))}/><span>{rows.length} media</span>{selectedJobs.length>0&&<Button variant="ghost" size="sm" onClick={()=>setSelected([])}>Clear selection</Button>}</div>
  <div className="hidden overflow-hidden rounded-md border lg:block"><Table><TableHeader><TableRow><TableHead className="w-10"><span className="sr-only">Selection</span></TableHead><TableHead>Reference code</TableHead><TableHead>Video</TableHead><TableHead>Metadata</TableHead><TableHead className="text-right">Review</TableHead></TableRow></TableHeader><TableBody>{rows.map(job=><TableRow key={job.id}><TableCell><Checkbox aria-label={'Select '+(job.reference_code||job.title)} disabled={(!job.reference_code&&!/^https?:\/\//.test(job.source_url))||busy} checked={selected.includes(job.id)} onCheckedChange={value=>toggle(job.id,value===true)}/></TableCell><TableCell className="font-mono text-xs">{job.reference_code||'Code needed'}</TableCell><TableCell className="max-w-96 whitespace-normal"><button className="line-clamp-2 text-left text-sm font-medium hover:underline" onClick={()=>onTrace(job.id)}>{job.metadata_title||job.title}</button></TableCell><TableCell><Badge variant="outline">{state(job)}</Badge></TableCell><TableCell className="text-right"><MetadataReview job={job} onChange={onChange}/></TableCell></TableRow>)}</TableBody></Table></div>
  <div className="flex flex-col divide-y rounded-md border lg:hidden">{rows.map(job=><article key={job.id} className="flex min-w-0 flex-col gap-2 p-3"><div className="flex items-center gap-2"><Checkbox aria-label={'Select '+(job.reference_code||job.title)} disabled={(!job.reference_code&&!/^https?:\/\//.test(job.source_url))||busy} checked={selected.includes(job.id)} onCheckedChange={value=>toggle(job.id,value===true)}/><code className="text-xs">{job.reference_code||'Code needed'}</code><Badge variant="outline" className="ml-auto">{state(job)}</Badge></div><button className="text-left text-sm font-medium" onClick={()=>onTrace(job.id)}>{job.metadata_title||job.title}</button><div className="flex justify-end"><MetadataReview job={job} onChange={onChange}/></div></article>)}</div>
  {!rows.length&&<p className="py-8 text-center text-sm text-muted-foreground">{jobs.length?'No media match these filters.':'Registered videos from connected panels will appear here.'}</p>}
  <p className="text-xs text-muted-foreground">Metadata sync preserves manual edits. Fields unavailable from verified sources stay explicitly missing for optional review.</p>
  <Field orientation="horizontal" className="rounded-md border p-3"><Checkbox id="metadata-auto-new" checked={preferences.data?.autoFetchNew??true} disabled={!preferences.data||settingBusy} onCheckedChange={async value=>{setSettingBusy(true);try{await api('/metadata/preferences',{autoFetchNew:value===true},'PUT');preferences.refresh();onChange();}catch(error){toast.error(error instanceof Error?error.message:'Could not save metadata preference.');}finally{setSettingBusy(false);}}}/><div><FieldLabel htmlFor="metadata-auto-new">Fetch metadata once for new media</FieldLabel><p className="text-xs text-muted-foreground">Use Fetch selected for later updates. Verified results and saved edits sync automatically, even with this setting off.</p></div></Field>
 </section>;
}
