'use client';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowDownToLine, ArrowUpRight, Database, Fingerprint, GitFork as Github, Link2, LoaderCircle, Play, Plus, Radio, RefreshCw, Sparkles, Square, Trash2 } from 'lucide-react';
import { api, type Job, type Panel, type Watcher, useResource } from '@/lib/api';
import { toast } from 'sonner';
import { uploadFile } from '@/lib/upload';
import { MetadataReview } from './metadata-review';
import {PanelAccessButton,usePanelAccess} from './panel-access';
import type { Connections } from './flow-dashboard';
import { action, Blank, Status, time } from './transfer-table';
import { Alert, AlertDescription, AlertTitle } from './ui/alert';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from './ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from './ui/dialog';
import { Field, FieldDescription, FieldGroup, FieldLabel } from './ui/field';
import { Input } from './ui/input';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from './ui/select';

const providers=['JableTV','MissAV','SupJav','Hanime1','Huangguo'];
function PanelSelect({panels,name='panelId'}:{panels:Panel[];name?:string}){return <Select name={name} required defaultValue={panels[0]?.id}><SelectTrigger className="w-full"><SelectValue placeholder="Choose a destination" /></SelectTrigger><SelectContent><SelectGroup>{panels.map(p=><SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}</SelectGroup></SelectContent></Select>;}
export function NewTransfer({panels,onCreated}:{panels:Panel[];onCreated:()=>void}){
  const access=usePanelAccess();
  const submitting=useRef(false);
  const [open,setOpen]=useState(false),[busy,setBusy]=useState(false),[local,setLocal]=useState(false),[message,setMessage]=useState('');
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();if(submitting.current)return;submitting.current=true;setBusy(true);const form=new FormData(event.currentTarget);
    try{
      if(!await access.ensure(String(form.get('panelId'))))return;
      const result=local?await uploadFile(form,setMessage):await action('/jobs',Object.fromEntries(form));
      if(result){if(local)toast.success('File uploaded. Registration queued.');setOpen(false);onCreated();}
    }catch(error){toast.error(error instanceof Error?error.message:'Upload failed');}
    finally{submitting.current=false;setBusy(false);setMessage('');}
  }
  return <Dialog open={open} onOpenChange={busy?undefined:setOpen}><DialogTrigger asChild><Button><Plus data-icon="inline-start" />New transfer</Button></DialogTrigger><DialogContent><DialogHeader><DialogTitle>Add a transfer</DialogTitle><DialogDescription>Choose a video and the panel that will register and process it.</DialogDescription></DialogHeader>{access.notice}{!panels.length?<Blank title="Connect a destination first" description="Connect Nileframe from the Connections page to discover your panels." icon={Link2} />:<form id="new-transfer" onSubmit={submit}><fieldset disabled={busy} className="min-w-0"><FieldGroup><div className="flex gap-2"><Button type="button" disabled={busy} aria-pressed={!local} variant={local?'outline':'secondary'} onClick={()=>setLocal(false)}>Video URL</Button><Button type="button" disabled={busy} aria-pressed={local} variant={local?'secondary':'outline'} onClick={()=>setLocal(true)}>Local file</Button></div>
    {local?<Field><FieldLabel htmlFor="source-file">Video file</FieldLabel><Input type="file" name="file" id="source-file" accept=".mp4,.webm,.mkv,.avi,.m4v,.mov" required/><FieldDescription role="status">{message||'Keep this window open until the upload finishes.'}</FieldDescription></Field>:<Field><FieldLabel htmlFor="source-url">Video URL</FieldLabel><Input id="source-url" name="sourceUrl" type="url" placeholder="https://…" required /></Field>}<Field><FieldLabel htmlFor="video-title">Title</FieldLabel><Input id="video-title" name="title" maxLength={200} placeholder="Give this video a title" required /></Field><Field><FieldLabel htmlFor="reference-code">Reference code <span className="text-muted-foreground">auto-detected when possible</span></FieldLabel><Input id="reference-code" name="referenceCode" placeholder="ABC-001 or FC2-PPV-1234567" maxLength={255} /><FieldDescription>Leave blank to detect the code from the URL, title, or file name. Check and approve fetched fields in Metadata.</FieldDescription></Field><Field><FieldLabel>Destination</FieldLabel><PanelSelect panels={panels} /></Field>{!local&&<Field><FieldLabel>Quality</FieldLabel><Select name="quality" defaultValue="highest"><SelectTrigger className="w-full"><SelectValue /></SelectTrigger><SelectContent><SelectGroup>{['highest','1080','720','480','360','lowest'].map(q=><SelectItem key={q} value={q}>{q==='highest'?'Best available':q==='lowest'?'Smallest available':q+'p'}</SelectItem>)}</SelectGroup></SelectContent></Select></Field>}</FieldGroup></fieldset></form>}<DialogFooter><Button variant="outline" disabled={busy} onClick={()=>setOpen(false)}>Cancel</Button><Button form="new-transfer" disabled={busy||!panels.length}>{busy?<LoaderCircle className="animate-spin" data-icon="inline-start" />:<ArrowDownToLine data-icon="inline-start" />}{local?'Upload file':'Add to queue'}</Button></DialogFooter></DialogContent></Dialog>;
}
export function WatchersView({watchers,panels,onChange}:{watchers:Watcher[];panels:Panel[];onChange:()=>void}){
  const [busy,setBusy]=useState(false);
  async function create(event:FormEvent<HTMLFormElement>){event.preventDefault();setBusy(true);const form=new FormData(event.currentTarget);const provider=String(form.get('provider'));for(const p of provider==='all'?providers:[provider])await action('/watchers',{name:p+' latest',provider:p,category:'latest',panelId:form.get('panelId'),intervalMinutes:1440});setBusy(false);onChange();}
  return <div className="flex flex-col gap-5"><Alert><Radio /><AlertTitle>New releases from today</AlertTitle><AlertDescription>Watchers start when you press Start. Their baseline stays fixed at creation. Download previous history through manual transfers. Stop prevents new scans.</AlertDescription></Alert><div className="grid gap-4 lg:grid-cols-3">{watchers.map(w=><Card key={w.id}><CardHeader><CardDescription>{w.provider} / {w.category}</CardDescription><CardTitle>{w.name}</CardTitle><CardAction><Status value={w.enabled?'running':'paused'} /></CardAction></CardHeader><CardContent className="flex flex-col gap-3 text-xs text-muted-foreground"><p>From {new Date(w.baseline*1000).toLocaleDateString()}</p><p>Last scan: {time(w.last_scan)}</p><p>Every {w.interval_minutes/60} hours</p></CardContent><CardFooter className="gap-2"><Button variant={w.enabled?'outline':'default'} size="sm" onClick={async()=>{await action('/watchers/'+w.id+'/control',{operation:w.enabled?'stop':'start'});onChange();}}>{w.enabled?<Square data-icon="inline-start" />:<Play data-icon="inline-start" />}{w.enabled?'Stop':'Start'}</Button><Button variant="ghost" size="sm" disabled={!w.enabled} onClick={async()=>{await action('/watchers/'+w.id+'/control',{operation:'scan'});onChange();}}><RefreshCw data-icon="inline-start" />Scan now</Button></CardFooter></Card>)}</div><Card><CardHeader><CardTitle>Add a watcher</CardTitle><CardDescription>Choose one source or all maintained sources.</CardDescription></CardHeader><CardContent>{!panels.length?<Blank title="A destination is needed" description="Connect a panel before adding watchers." />:<form id="add-watcher" onSubmit={create}><FieldGroup><Field><FieldLabel>Source</FieldLabel><Select name="provider" defaultValue="all"><SelectTrigger className="w-full"><SelectValue /></SelectTrigger><SelectContent><SelectGroup><SelectItem value="all">All supported sources</SelectItem>{providers.map(p=><SelectItem key={p} value={p}>{p}</SelectItem>)}</SelectGroup></SelectContent></Select></Field><Field><FieldLabel>Destination</FieldLabel><PanelSelect panels={panels} /></Field></FieldGroup></form>}</CardContent><CardFooter><Button form="add-watcher" disabled={busy||!panels.length}><Plus data-icon="inline-start" />Add watcher{busy&&<LoaderCircle className="animate-spin" data-icon="inline-end" />}</Button></CardFooter></Card></div>;
}
export function ConnectionsView({data,onChange}:{data?:Connections;onChange:()=>void}){
  const settings=useResource<{dashboard:string}>('/settings');
  return <div className="flex flex-col gap-5"><Card><CardHeader><CardTitle>Nileframe Dashboard</CardTitle><CardDescription>Sign in once to discover and authorize your panels.</CardDescription><CardAction><Link2 className="size-5 text-muted-foreground" /></CardAction></CardHeader><CardContent><p className="text-sm text-muted-foreground">{settings.data?.dashboard||'Configure NILEFRAME_DASHBOARD_URL on the Flow server.'}</p><p className="mt-3 max-w-xl text-sm leading-relaxed text-muted-foreground">No client IDs to copy. Nileframe registers Flow when you approve the connection. Choose selected panels or all accessible panels on the approval screen.</p></CardContent><CardFooter><Button disabled={!settings.data?.dashboard} onClick={()=>location.assign(new URL('/api/connect/start',location.href).href)}><Link2 data-icon="inline-start" />Connect Nileframe<ArrowUpRight data-icon="inline-end" /></Button></CardFooter></Card>{data?.connections.map(connection=><Card key={connection.id}><CardHeader><CardTitle>{connection.name}</CardTitle><CardDescription>{connection.dashboard}</CardDescription><CardAction><Status value={connection.status} /></CardAction></CardHeader><CardContent><div className="grid gap-3 md:grid-cols-2">{data.panels.filter(p=>p.connection_id===connection.id).map(p=><div key={p.id} className="flex items-center justify-between gap-3 rounded-xl border p-4"><div><p className="text-sm font-medium">{p.name}</p><p className="mt-1 text-xs text-muted-foreground">{new URL(p.origin).host}</p></div><Badge variant="outline">{p.enabled?p.role:'Unavailable'}</Badge>{!!p.enabled&&<PanelAccessButton panelId={p.id} onAuthorized={onChange} label="Verify access"/>}</div>)}</div></CardContent><CardFooter className="gap-2"><Button variant="outline" size="sm" onClick={async()=>{await action('/connections/'+connection.id+'/sync',{});onChange();}}><RefreshCw data-icon="inline-start" />Sync panels</Button><Button variant="ghost" size="sm" onClick={async()=>{await action('/connections/'+connection.id,undefined,'DELETE');onChange();}}>Disconnect</Button></CardFooter></Card>)}</div>;
}
type WorkerAccount={id:string;login:string;repository:string|null;state:string;enabled:number;max_workers:number;visibility:string;
  runs:{id:string;status:string;url:string}[];last_error:string|null;checked_at:number|null};
export function WorkersView({onChange}:{onChange:()=>void}){
  const {data,error,refresh}=useResource<{configured:boolean;retiring:number;accounts:WorkerAccount[]}>('/github/accounts');
  const [removing,setRemoving]=useState<WorkerAccount|null>(null);
  const [pending,setPending]=useState('');
  const [notice,setNotice]=useState('');
  const busy=!!pending;
  const popup=useRef<Window|null>(null);
  useEffect(()=>{
    const messages:Record<string,string>={
      'wrong-app':'These credentials belong to a GitHub App. Use the client ID and secret from GitHub Developer settings > OAuth Apps, redeploy and reconnect.',
      scope:'GitHub did not grant both repo and workflow. Check Authorized OAuth Apps in GitHub settings and reconnect.',
      cancelled:'GitHub authorization was cancelled.',
      exchange:'GitHub rejected the code exchange. Check the OAuth client ID, secret and callback URL.',
      failed:'GitHub could not confirm the authorized account. Check your OAuth App settings and reconnect.',
      retry:'GitHub connected, but repository setup did not finish. Review the worker message and retry Sync.',
      connected:'GitHub connected and the worker repository was verified.',
    };
    function show(status:string){
      if(!Object.hasOwn(messages,status))return;
      setNotice(messages[status]);refresh();
    }
    const url=new URL(window.location.href);
    const status=url.searchParams.get('github');
    if(status&&Object.hasOwn(messages,status)){
      url.searchParams.delete('github');
      history.replaceState(history.state,'',url);
      if(window.opener&&!window.opener.closed){
        window.opener.postMessage({type:'flow-github',status},window.location.origin);
        window.close();
      }
      show(status);
    }
    const receive=(e:MessageEvent)=>{
      if(e.origin===location.origin&&popup.current&&e.source===popup.current&&e.data?.type==='flow-github')show(e.data.status);
    };
    window.addEventListener('message',receive);
    return ()=>window.removeEventListener('message',receive);
  },[refresh]);
  function connect(){
    setNotice('');
    popup.current=window.open('/api/github/connect','flow-github-connect','popup=yes,width=720,height=760,resizable=yes,scrollbars=yes');
    if(!popup.current)location.assign(new URL('/api/github/connect',location.href).href);
  }
  const active=(data?.accounts.reduce((n,a)=>n+a.runs.length,0)??0)+(data?.retiring??0);
  useEffect(()=>{
    if(!data?.accounts.length)return;
    const check=()=>{if(!document.hidden)void api('/github/refresh',{}).catch(()=>{});};
    check();
    const timer=setInterval(check,30000);
    return ()=>clearInterval(timer);
  },[data?.accounts.length]);
  async function run(path:string,body:unknown={},method='POST'){
    setPending(path);setNotice('');
    try{
      const result=await api<{state?:string;submitted?:string[];removed?:boolean;warning?:string}>('/github/'+path,body,method);
      if(result.state==='capacity')toast.info('No available slots or no work due.');
      else if(result.state==='pending')toast.info('A pool check is already running.');
      else toast.success(result.removed?'GitHub account removed':result.submitted?.length?'Worker dispatch requested':'Workers updated');
      if(result.warning)setNotice(result.warning);
      return true;
    }catch(error){setNotice(error instanceof Error?error.message:'Worker update failed');return false;}
    finally{setPending('');refresh();onChange();}
  }
  return <div className="flex flex-col gap-5">
    {error&&<Alert variant="destructive"><AlertTitle>Worker refresh interrupted</AlertTitle><AlertDescription>{error.message} Retrying automatically.<Button onClick={refresh} variant="outline" size="sm">Retry</Button></AlertDescription></Alert>}
    {notice&&<Alert><AlertTitle>GitHub</AlertTitle><AlertDescription>{notice}</AlertDescription></Alert>}
    <Card>
      <CardHeader><CardTitle>GitHub Actions</CardTitle>
        <CardDescription>{active} of 5 transfer slots active or queued across {data?.accounts.length??0} accounts. Run status refreshes every 30 seconds.</CardDescription>
        <CardAction><Badge variant="secondary">{active} / 5</Badge></CardAction>
      </CardHeader>
      <CardContent>
        <div className="mb-4 flex gap-1">{[0,1,2,3,4].map(i=><span key={i} className={'h-1.5 flex-1 rounded-full transition-colors '+(i<active?'bg-primary':'bg-muted')}/>)}</div>
        <p className="text-sm text-muted-foreground">{!data?'Loading GitHub accounts...':data.configured?'Connect an account to find its Flow fork or create one automatically. Forks and their Actions logs are public.':'Set GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET on the server to enable GitHub OAuth.'}</p>
        {!!data?.retiring&&<p className="mt-3 text-sm text-muted-foreground">{data.retiring} slot(s) reserved while removed workers stop.</p>}
      </CardContent>
      <CardFooter className="flex-wrap gap-2">
        <Button disabled={!data?.configured||busy} onClick={connect}><Github/>Connect GitHub</Button>
        <Button variant="outline" disabled={busy||!data?.accounts.length} onClick={()=>run('auto')}><Play/>Run due work</Button>
        <Button variant="ghost" disabled={busy} onClick={()=>run('refresh')}><RefreshCw className={busy?'animate-spin':''}/>Refresh</Button>
      </CardFooter>
    </Card>
    <div className="grid gap-4 md:grid-cols-2">{data?.accounts.map(account=>{
      const path='accounts/'+account.id+'/';
      return <Card key={account.id}>
        <CardHeader><CardTitle>{account.login}</CardTitle>
          <CardDescription>{account.repository?<a href={'https://github.com/'+account.repository+'/actions'} target="_blank" rel="noreferrer" className="break-all hover:underline">{account.repository} ({account.visibility})</a>:'Waiting for repository sync'}</CardDescription>
          <CardAction><Status value={account.enabled?account.state:'disabled'}/></CardAction>
        </CardHeader>
        <CardContent className="space-y-3">
          {account.last_error&&<p className="text-sm text-destructive">{account.last_error}</p>}
          <div className="flex items-center justify-between gap-3 text-sm"><span>Worker limit</span>
            <Select value={String(account.max_workers)} disabled={busy} onValueChange={value=>run(path+'control',{enabled:!!account.enabled,maxWorkers:Number(value)})}>
              <SelectTrigger aria-label={'Maximum workers for '+account.login}><SelectValue/></SelectTrigger>
              <SelectContent>{[1,2,3,4,5].map(n=><SelectItem key={n} value={String(n)}>{n}</SelectItem>)}</SelectContent>
            </Select>
          </div>
          {account.runs.map(r=><a key={r.id} href={r.url} target="_blank" rel="noreferrer" className="flex justify-between text-sm hover:underline">Run #{r.id}<Status value={r.status}/></a>)}
          <p className="text-xs text-muted-foreground">{account.checked_at?'Checked '+new Date(account.checked_at*1000).toLocaleTimeString():'Waiting for run status'}</p>
        </CardContent>
        <CardFooter className="flex-wrap gap-2">
          <Button size="sm" disabled={busy||!account.enabled||account.state!=='ready'} onClick={()=>run(path+'dispatch')}><Play/>Start worker</Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={()=>run(path+'provision')}>{pending===path+'provision'?<><LoaderCircle className="animate-spin"/>Syncing</>:'Sync'}</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={()=>run(path+'control',{enabled:!account.enabled})}>{account.enabled?'Disable':'Enable'}</Button>
          <Button size="sm" variant="destructive" aria-label={'Remove '+account.login} disabled={busy} onClick={()=>setRemoving(account)}><Trash2 data-icon="inline-start"/>Remove</Button>
        </CardFooter>
      </Card>;
    })}</div>
    <Dialog open={!!removing} onOpenChange={open=>{if(!open&&!busy)setRemoving(null);}}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Remove GitHub account?</DialogTitle>
          <DialogDescription>Remove {removing?.login} from Flow and revoke its worker access. Flow will try to disable its worker workflow and cancel active runs. Transfer history and the GitHub repository are preserved. You can reconnect later.</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={()=>setRemoving(null)}>Cancel</Button>
          <Button variant="destructive" disabled={busy} onClick={async()=>{if(removing&&await run('accounts/'+removing.id,{},'DELETE'))setRemoving(null);}}>
            {busy?<LoaderCircle className="animate-spin" data-icon="inline-start"/>:<Trash2 data-icon="inline-start"/>}{busy?'Removing':'Remove account'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>;
}

export function MetadataView({jobs,onTrace,onChange}:{jobs:Job[];onTrace:(id:string)=>void;onChange:()=>void}){
  return <Card>
    <CardHeader>
      <CardTitle>Reference & provenance</CardTitle>
      <CardDescription>Review exact matches and preserve independent panel edits.</CardDescription>
      <CardAction><Fingerprint className="size-5 text-muted-foreground" /></CardAction>
    </CardHeader>
    <CardContent>
      {!jobs.length?<Blank title="Your metadata library starts here" description="Add a reference code to a transfer. Provider matches stay attached to that exact asset." icon={Fingerprint} />:
        <ul className="divide-y">
          {jobs.map(job=><li key={job.id} className="grid min-w-0 items-center gap-3 py-4 first:pt-0 sm:grid-cols-[minmax(0,1fr)_auto]">
            <div className="min-w-0">
              <button className="block max-w-full truncate text-left text-sm font-medium hover:underline" onClick={()=>onTrace(job.id)}>{job.title}</button>
              <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                {job.reference_code?<code className="break-all text-foreground">{job.reference_code}</code>:<span>Add a reference code in Review</span>}
                <Status value={(job as Job&{metadata_status?:string}).metadata_status||(job.reference_code?'pending':'missing_code')}/>
                <span>{job.media_id?'Media '+job.media_id:'Asset '+job.asset_id.slice(0,8)}</span>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {job.reference_code&&<Button variant="outline" size="sm" onClick={async()=>{await action('/jobs/'+job.id+'/metadata/enrich',{});onChange();}}><Sparkles data-icon="inline-start" />Find metadata</Button>}
              <MetadataReview job={job} onChange={onChange}/>
            </div>
          </li>)}
        </ul>}
    </CardContent>
    <CardFooter><p className="text-xs text-muted-foreground">Reference codes identify releases. Upload and media IDs identify exact files.</p></CardFooter>
  </Card>;
}

export function SettingsView(){const {data,error,refresh}=useResource<{dashboard:string;callbackUrl:string}>('/settings');return <Card>{error&&<CardContent><Alert variant="destructive"><AlertTitle>Settings refresh interrupted</AlertTitle><AlertDescription>{error.message}<Button variant="outline" onClick={refresh}>Retry</Button></AlertDescription></Alert></CardContent>}<CardHeader><CardTitle>Universal connectivity</CardTitle><CardDescription>One Dashboard URL, configured on the server.</CardDescription></CardHeader><CardContent className="flex flex-col gap-5"><FieldGroup><Field><FieldLabel>Dashboard URL</FieldLabel><Input readOnly value={data?.dashboard??''} /><FieldDescription>Set NILEFRAME_DASHBOARD_URL in the environment. To change domains, update it and reconnect.</FieldDescription></Field><Field><FieldLabel>Flow callback</FieldLabel><Input readOnly value={data?.callbackUrl??''} /><FieldDescription>Registered automatically during approval.</FieldDescription></Field></FieldGroup><Alert><Database /><AlertTitle>Persistent records</AlertTitle><AlertDescription>Back up your PostgreSQL database and ENCRYPTION_KEY together.</AlertDescription></Alert></CardContent><CardFooter><Button variant="outline" onClick={async()=>{if(await action('/logout',{}))location.reload();}}>Lock workspace</Button></CardFooter></Card>;}
