'use client';
import {useState,type FormEvent} from 'react';
import {toast} from 'sonner';
import {api,useResource,type Panel,type Watcher} from '@/lib/api';
import {AssignedMappings,useSiteMappings} from './metadata-mappings';
import {SourceTargetSelector,type SiteSelection} from './source-target-selector';
import {Button} from './ui/button';
import {Input} from './ui/input';
import {Badge} from './ui/badge';
import {Field,FieldLabel} from './ui/field';
import {Dialog,DialogContent,DialogHeader,DialogTitle,DialogDescription,DialogFooter} from './ui/dialog';
import {Alert,AlertTitle,AlertDescription} from './ui/alert';

type Settings={name:string;panelId:string;intervalMinutes:number;quality:string;sites:SiteSelection[];undatedArrivals?:boolean};
type Configuration={id:string;name:string;revision:number;enabled:number;settings:Settings;targets:{watcherId:string;provider:string;category:string;active:number;baseline:number;scanError?:string|null}[]};
type Legacy=Watcher&{quality?:string};
type Props={panels:Panel[];onChange:()=>void;onWorkers?:()=>void};
export function WatcherConfigurationsView({panels,onChange,onWorkers}:Props){
  const resource=useResource<{configurations:Configuration[];legacy:Legacy[]}>('/watcher-configurations');
  const [editing,setEditing]=useState<{configuration?:Configuration;legacy?:Legacy}|null>(null),[busy,setBusy]=useState<string|null>(null);
  async function control(value:Configuration,operation:'start'|'stop'|'scan'){
    setBusy(value.id);try{await api('/watcher-configurations/'+value.id+'/control',{revision:value.revision,operation});resource.refresh();onChange();}catch(error){toast.error((error as Error).message);resource.refresh();}finally{setBusy(null);}
  }
  return <section className="flex min-w-0 flex-col gap-4" aria-label="Watcher configurations">
    <div className="flex flex-wrap items-center justify-between gap-3"><p className="text-sm text-muted-foreground">Save platforms, categories and a metadata preset for each source. New targets discover onward from today (UTC).</p><Button onClick={()=>setEditing({})}>New watcher</Button></div>
    {resource.error&&<Alert variant="destructive"><AlertTitle>Watchers unavailable</AlertTitle><AlertDescription>{resource.error.message}<Button variant="outline" onClick={resource.refresh}>Retry</Button></AlertDescription></Alert>}
    {!resource.data&&!resource.error&&<p role="status">Loading watcher configurations…</p>}
    {resource.data&&!resource.data.configurations.length&&<p className="rounded-md border p-5 text-sm text-muted-foreground">No saved watcher configurations. Create one or adopt an existing watcher below.</p>}
    <div className="flex flex-col divide-y rounded-md border">{resource.data?.configurations.map(value=><article className="flex min-w-0 flex-col gap-3 p-4" key={value.id}>
      <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="min-w-0 break-words text-sm font-medium">{value.name}</h2><Badge variant="outline">{value.enabled?'Started':'Stopped'}</Badge></div>
      {value.settings.undatedArrivals&&<p className="text-xs text-muted-foreground">Undated arrivals enabled for latest and category feeds on supported sites.</p>}
      <p className="text-xs text-muted-foreground">{value.settings.sites.map(site=>site.provider+' · '+(site.categoryMode==='all'?'All categories':site.categories.length+' selected')).join(' / ')} · {value.targets.filter(target=>target.active).length} targets · Every {value.settings.intervalMinutes} minutes · {value.settings.quality} · {panels.find(panel=>panel.id===value.settings.panelId)?.name??'Unavailable destination'}</p>
      {value.targets.some(target=>target.active&&target.scanError)&&<p className="text-xs text-destructive">{[...new Set(value.targets.filter(target=>target.active&&target.scanError).map(target=>target.scanError))].join('; ')}</p>}
      <div className="flex flex-wrap gap-2"><Button size="sm" variant="outline" onClick={()=>setEditing({configuration:value})}>Edit</Button><Button size="sm" disabled={busy===value.id} onClick={()=>void control(value,value.enabled?'stop':'start')}>{value.enabled?'Stop':'Start'}</Button><Button size="sm" variant="outline" disabled={busy===value.id||!value.enabled} onClick={()=>void control(value,'scan')}>Scan now</Button></div>
    </article>)}</div>
    {!!resource.data?.legacy.length&&<div className="flex flex-col gap-3"><h2 className="text-sm font-medium">Earlier watchers</h2><p className="text-xs text-muted-foreground">Edit an earlier watcher to adopt it into a configuration. Its original identity, baseline, discoveries and transfers are retained.</p>{resource.data.legacy.map(value=><div key={value.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border p-3"><div className="min-w-0 text-sm"><p className="break-words">{value.name}</p><p className="break-words text-xs text-muted-foreground">{value.provider} · {value.category} · {value.enabled?'Started':'Stopped'}</p></div><Button size="sm" variant="outline" onClick={()=>setEditing({legacy:value})}>Edit and adopt</Button></div>)}</div>}
    {editing&&<WatcherConfigurationEditor key={editing.configuration?.id??editing.legacy?.id??'new'} {...editing} panels={panels} onWorkers={onWorkers} onClose={()=>setEditing(null)} onSaved={()=>{setEditing(null);resource.refresh();onChange();}}/>}
  </section>;
}
function WatcherConfigurationEditor({configuration,legacy,panels,onClose,onSaved,onWorkers}:{configuration?:Configuration;legacy?:Legacy;panels:Panel[];onClose:()=>void;onSaved:()=>void;onWorkers?:()=>void}){
  const [value,setValue]=useState<Settings>(configuration?.settings??(legacy?{name:legacy.name,panelId:legacy.panel_id,intervalMinutes:legacy.interval_minutes,quality:legacy.quality??'highest',sites:[{provider:legacy.provider,categoryMode:'selected',categories:[legacy.category],metadataMappingId:legacy.metadata_mapping_id??''}]}:{name:'',panelId:'',intervalMinutes:1440,quality:'highest',sites:[]}));
  const [saving,setSaving]=useState(false),[error,setError]=useState('');
  const lookup=useSiteMappings(value.panelId);
  const sites=value.sites.map(site=>({...site,metadataMappingId:lookup.resolve(site.provider,site.metadataMappingId)?.id??''}));
  async function save(event:FormEvent){event.preventDefault();setSaving(true);setError('');try{
    await api('/watcher-configurations'+(configuration?'/'+configuration.id:''),{...value,sites,...(configuration?{revision:configuration.revision}:{}),...(legacy?{adoptWatcherId:legacy.id}:{})},configuration?'PUT':'POST');onSaved();
  }catch(error){setError((error as Error).message);}finally{setSaving(false);}}
  return <Dialog open onOpenChange={open=>{if(!open&&!saving)onClose();}}><DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-3xl"><form className="flex min-w-0 flex-col gap-5" onSubmit={save}>
    <DialogHeader><DialogTitle>{configuration?'Edit watcher':legacy?'Adopt watcher':'New watcher'}</DialogTitle><DialogDescription>Choose multiple platforms and categories. Preset changes apply to future jobs. Existing jobs keep their authored metadata snapshot.</DialogDescription></DialogHeader>
    <div className="grid gap-4 sm:grid-cols-2"><Field><FieldLabel htmlFor="watcher-name">Name</FieldLabel><Input id="watcher-name" value={value.name} required maxLength={100} onChange={event=>setValue({...value,name:event.target.value})}/></Field>
      <Field><FieldLabel htmlFor="watcher-panel">Destination panel</FieldLabel><select id="watcher-panel" className="h-9 w-full rounded-md border bg-background px-3 text-sm" value={value.panelId} required onChange={event=>setValue({...value,panelId:event.target.value,sites:value.sites.map(site=>({...site,metadataMappingId:''}))})}><option value="">Choose destination</option>{panels.filter(panel=>panel.enabled).map(panel=><option key={panel.id} value={panel.id}>{panel.name}</option>)}</select></Field>
      <Field><FieldLabel htmlFor="watcher-interval">Scan interval (minutes)</FieldLabel><Input id="watcher-interval" type="number" min={15} max={10080} required value={value.intervalMinutes} onChange={event=>setValue({...value,intervalMinutes:Number(event.target.value)})}/></Field>
      <Field><FieldLabel htmlFor="watcher-quality">Quality</FieldLabel><select id="watcher-quality" className="h-9 w-full rounded-md border bg-background px-3 text-sm" value={value.quality} onChange={event=>setValue({...value,quality:event.target.value})}>{[...new Set(['highest','lowest','provider-default','4320','2160','1440','1080','720','480',value.quality])].map(quality=><option key={quality} value={quality}>{quality}</option>)}</select></Field>
    </div>
    {!!sites.length&&<AssignedMappings sites={sites.map(site=>site.provider)} lookup={lookup} selections={Object.fromEntries(sites.map(site=>[site.provider,site.metadataMappingId]))} onSelect={(provider,id)=>setValue(previous=>({...previous,sites:previous.sites.map(site=>site.provider===provider?{...site,metadataMappingId:id}:site)}))}/>}
    <SourceTargetSelector showMappings={false} value={value.sites} onChange={sites=>setValue(previous=>({...previous,sites}))} panelId={value.panelId} onWorkers={onWorkers}/>
    <label className="flex items-start gap-2 rounded-md border p-3 text-sm">
      <input type="checkbox" className="mt-1" checked={value.undatedArrivals??false} onChange={event=>setValue({...value,undatedArrivals:event.target.checked})}/>
      <span>Queue new arrivals without a publication date
        <span className="mt-1 block text-xs text-muted-foreground">For latest and chronological category feeds on HQPorner, JOSPorn, JoysPorn, RexPorn and FullPorn. The first successful scan saves a baseline. Later scans queue only unseen videos above a match from the previous first page. If no match remains, Flow saves a new baseline without queuing undated videos. Leave this off to require a date.</span>
      </span>
    </label>
    {error&&<Alert variant="destructive"><AlertTitle>Could not save watcher</AlertTitle><AlertDescription>{error} Your draft is retained.</AlertDescription></Alert>}
    <p className="text-xs text-muted-foreground">Stop an active scan before editing. Unchanged targets keep their original baseline. Removed targets are disabled and their history remains. All categories uses the verified list available when you save.</p>
    <DialogFooter><Button type="button" variant="outline" disabled={saving} onClick={onClose}>Cancel</Button><Button type="submit" disabled={saving||!value.sites.length||sites.some(site=>!site.metadataMappingId||site.categoryMode==='selected'&&!site.categories.length)}>{saving?'Saving…':'Save watcher'}</Button></DialogFooter>
  </form></DialogContent></Dialog>;
}
