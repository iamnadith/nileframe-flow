'use client';
import {useState,type FormEvent} from 'react';
import {type Job,useResource} from '@/lib/api';
import {action,Status} from './transfer-table';
import {Button} from './ui/button';
import {Dialog,DialogContent,DialogDescription,DialogHeader,DialogTitle,DialogTrigger,DialogFooter} from './ui/dialog';
import {Field,FieldGroup,FieldLabel,FieldDescription} from './ui/field';
import {Input} from './ui/input';
import {Textarea} from './ui/textarea';
import {Select,SelectContent,SelectGroup,SelectItem,SelectTrigger,SelectValue} from './ui/select';

type Review={
  candidates:{id:string;provider:string;reference_code:string;data:string;provenance:string;created_at:number}[];
  job:{metadata:string;metadata_status:string;metadata_receipt:string|null;metadata_version:number};
  task?:{status:string;error:string|null}
};
const fields=[
  ['title','Title'],['studio','Studio'],['performers','Performers'],['tags','Tags'],
  ['categories','Categories'],['contentType','Content types'],['caption','Caption'],['semanticDescription','Description']
];
const lists=['performers','tags','categories','contentType'];
export function MetadataReview({job,onChange}:{job:Job;onChange:()=>void}) {
  const [open,setOpen]=useState(false);
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild><Button variant="ghost" size="sm">Review</Button></DialogTrigger>
    <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
      <DialogHeader><DialogTitle>{job.reference_code||job.title}</DialogTitle>
        <DialogDescription className="break-all">Asset {job.asset_id} · {job.media_id?'Media '+job.media_id:'Waiting for registration'}</DialogDescription>
      </DialogHeader>
      {open&&<Editor job={job} done={()=>{setOpen(false);onChange();}}/>}
    </DialogContent>
  </Dialog>
}
function Editor({job,done}:{job:Job;done:()=>void}) {
  const path='/jobs/'+job.id+'/metadata';
  const {data,error}=useResource<Review>(path);
  const [source,setSource]=useState('manual'),[saving,setSaving]=useState(false);
  if(!data)return <p role="status">{error?.message||'Reading metadata…'}</p>;
  const match=data.candidates.find(item=>item.id===source);
  const previous=JSON.parse(data.job.metadata);
  const record=match?JSON.parse(match.data):previous;
  const receipt=JSON.parse(data.job.metadata_receipt||'{}');
  const version=data.job.metadata_version;
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    const form=new FormData(event.currentTarget);
    const patch:Record<string,unknown>={...record.patch};
    const provenance=match?JSON.parse(match.provenance):{...previous.provenance};
    for(const [key] of fields){
      const value=String(form.get(key)||'').trim();
      if(!value){delete patch[key];delete provenance[key];continue;}
      const incoming=lists.includes(key)?value.split(',').map(x=>x.trim()).filter(Boolean):value;
      if(JSON.stringify(incoming)!==JSON.stringify(patch[key]))delete provenance[key];
      patch[key]=incoming;
    }
    setSaving(true);
    const result=await action(path+'/approve',{candidateId:match?.id,expectedVersion:Number(form.get('version')),patch,provenance,projectData:{...previous.projectData,...record.projectData}});
    setSaving(false);if(result)done();
  }
  return <>
    <div className="flex flex-wrap items-center gap-2"><Status value={data.job.metadata_status}/>{data.task&&<span className="text-sm text-muted-foreground">Lookup · {data.task.status}</span>}</div>
    {receipt.ignored?.length>0&&<p className="text-sm">Skipped by panel settings · {receipt.ignored.join(', ')}</p>}
    {Object.entries(receipt.conflicts||{}).map(([key,conflict])=><p className="text-sm text-destructive" key={key}>Panel edit preserved for {key} · {JSON.stringify((conflict as {current:unknown}).current)}</p>)}
    <Field><FieldLabel htmlFor="candidate">Source</FieldLabel>
      <Select value={source} onValueChange={setSource}><SelectTrigger id="candidate" className="w-full"><SelectValue/></SelectTrigger>
        <SelectContent><SelectGroup><SelectItem value="manual">Current Flow metadata</SelectItem>
          {data.candidates.map(item=><SelectItem key={item.id} value={item.id}>{item.provider} · {item.reference_code} · {new Date(item.created_at*1000).toLocaleString()}</SelectItem>)}
        </SelectGroup></SelectContent>
      </Select>
      <FieldDescription>Separate list values with commas. Blank fields leave the panel value unchanged.</FieldDescription>
    </Field>
    <form key={source} onSubmit={submit}>
      <input type="hidden" name="version" defaultValue={version}/>
      <FieldGroup className="grid gap-4 sm:grid-cols-2">
        {fields.map(([key,label])=>{
          const value=record.patch?.[key];
          const props={id:'edit-'+key,name:key,defaultValue:Array.isArray(value)?value.join(', '):value||''};
          return <Field key={key}><FieldLabel htmlFor={props.id}>{label}</FieldLabel>
            {['caption','semanticDescription'].includes(key)?<Textarea {...props} maxLength={1000}/>:<Input {...props}/>}
          </Field>
        })}
      </FieldGroup>
      <DialogFooter className="mt-6"><Button disabled={saving||source!=='manual'&&!match}>Approve for sync</Button></DialogFooter>
    </form>
  </>
}
