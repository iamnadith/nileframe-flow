'use client';
import {useState} from 'react';
import {useResource,type Job,type Panel} from '@/lib/api';
import {TransferTable} from './transfer-table';
import {NewTransfer} from './flow-views';
import {Button} from './ui/button';
import {Input} from './ui/input';
import {Badge} from './ui/badge';
import {Alert,AlertTitle,AlertDescription} from './ui/alert';
import {Field,FieldLabel} from './ui/field';
import {Select,SelectContent,SelectGroup,SelectItem,SelectTrigger,SelectValue} from './ui/select';

type Props={panels:Panel[];onTrace:(id:string)=>void;onChange:()=>void;};
type QueueCounts=Record<'total'|'pending'|'active'|'queued'|'attention'|'paused'|'completed'|'cancelled',number>;
export function TransfersView({panels,onTrace,onChange}:Props){
  const [page,setPage]=useState(1),[status,setStatus]=useState('all'),[search,setSearch]=useState('');
  const query=new URLSearchParams({view:'transfers',page:String(page),status,search});
  const files=useResource<{jobs:Job[];total:number;pageSize:number;counts:QueueCounts}>('/jobs?'+query.toString());
  const groups=[['active','Active'],['queued','Queued'],['attention','Needs attention'],['paused','Paused'],['completed','Transferred'],['cancelled','Cancelled']] as const;
  const total=files.data?.total??0,pageSize=files.data?.pageSize??25,pages=Math.max(1,Math.ceil(total/pageSize));
  return <section aria-label="All transfer files" className="flex min-w-0 flex-col gap-4">
    <div className="flex flex-wrap items-center justify-between gap-2"><div><h2 className="text-sm font-medium">All transfers</h2><p className="mt-1 text-xs text-muted-foreground">Files from Browse, watchers and manual transfers.</p></div><div className="flex flex-wrap items-center gap-2"><Badge variant="outline">{files.data?.counts.total??0} {files.data?.counts.total===1?'file':'files'}</Badge><NewTransfer panels={panels} onCreated={()=>{setPage(1);files.refresh();onChange();}}/></div></div>
    <dl className="flow-counts grid overflow-hidden rounded-md border">{groups.map(([id,label])=><div key={id} className="flex min-w-0 flex-col gap-1 px-3 py-3"><dt className="text-xs text-muted-foreground">{label}</dt><dd className="text-lg font-semibold tabular-nums">{files.data?.counts[id]??0}</dd></div>)}</dl>
    {files.error&&<Alert variant="destructive"><AlertTitle>File list interrupted</AlertTitle><AlertDescription>{files.error.message}<Button onClick={files.refresh} variant="outline">Retry</Button></AlertDescription></Alert>}
    <div className="grid items-end gap-3 sm:grid-cols-[minmax(0,1fr)_190px]"><Field><FieldLabel htmlFor="queue-search">Search transfers</FieldLabel><Input id="queue-search" placeholder="Title, release, asset or media ID" value={search} onChange={event=>{setSearch(event.target.value);setPage(1);}}/></Field><Field><FieldLabel htmlFor="queue-status">Status</FieldLabel><Select value={status} onValueChange={value=>{setStatus(value);setPage(1);}}><SelectTrigger id="queue-status" aria-label="Filter transfer status"><SelectValue/></SelectTrigger><SelectContent><SelectGroup><SelectItem value="all">All transfers</SelectItem><SelectItem value="pending">Transfer queue</SelectItem>{groups.map(([id,label])=><SelectItem key={id} value={id}>{label}</SelectItem>)}</SelectGroup></SelectContent></Select></Field></div>
    {!files.data&&!files.error?<p role="status" className="text-sm text-muted-foreground">Loading transfers…</p>:<TransferTable jobs={files.data?.jobs??[]} onTrace={onTrace} onChange={()=>{files.refresh();onChange();}} title="Transfer files" extra={<span className="text-xs text-muted-foreground">{total?((page-1)*pageSize+1)+'–'+Math.min(page*pageSize,total):0} of {total}</span>}/>}
    <nav aria-label="Transfer pagination" className="flex flex-wrap items-center justify-between gap-3"><p className="text-xs text-muted-foreground">Page {page} of {pages}</p><div className="flex gap-2"><Button variant="outline" disabled={page<=1} onClick={()=>setPage(page-1)}>Previous page</Button><Button variant="outline" disabled={!files.data||page>=pages} onClick={()=>setPage(page+1)}>Next page</Button></div></nav>
  </section>;
}
