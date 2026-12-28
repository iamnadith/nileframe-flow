'use client';
import {useEffect,useRef,useState} from 'react';
import {api} from '@/lib/api';
import {sourceCatalog,type SourceTarget} from '@/lib/source-catalog';
import {MetadataMappingSelect} from './metadata-mappings';
import {Button} from './ui/button';
import {Input} from './ui/input';
import {Checkbox} from './ui/checkbox';
import {Field,FieldLabel,FieldDescription} from './ui/field';

export type SiteSelection={provider:string;categoryMode:'all'|'selected';categories:string[];metadataMappingId:string};
export function SourceTargetSelector({value,onChange,panelId,onWorkers,showMappings=true,context='watcher'}:{value:SiteSelection[];onChange:(value:SiteSelection[])=>void;panelId:string;onWorkers?:()=>void;showMappings?:boolean;context?:'watcher'|'transfer'}){
  const sites=sourceCatalog.filter(site=>site.available&&site.watchable||value.some(row=>row.provider===site.id));
  function updateSite(provider:string,patch:Partial<SiteSelection>){onChange(value.map(site=>site.provider===provider?{...site,...patch}:site));}
  return <div className="flex min-w-0 flex-col gap-4">
    <fieldset className="flex flex-col gap-3"><legend className="mb-2 text-sm font-medium">Platforms</legend><div className="flex flex-wrap gap-x-5 gap-y-3">{sites.map(site=><label key={site.id} className="flex items-center gap-2 text-sm"><Checkbox checked={value.some(row=>row.provider===site.id)} disabled={!site.available||!site.watchable} onCheckedChange={checked=>onChange(checked?[...value,{provider:site.id,categoryMode:'selected',categories:[],metadataMappingId:''}]:value.filter(row=>row.provider!==site.id))}/>{site.name}</label>)}</div></fieldset>
    {value.map(selection=><div className="flex min-w-0 flex-col gap-3 rounded-md border p-4" key={selection.provider}><h3 className="text-sm font-medium">{selection.provider}</h3>{showMappings&&<Field><FieldLabel htmlFor={'source-mapping-'+selection.provider}>Metadata preset</FieldLabel><MetadataMappingSelect id={'source-mapping-'+selection.provider} panelId={panelId} siteId={selection.provider} value={selection.metadataMappingId} onChange={metadataMappingId=>updateSite(selection.provider,{metadataMappingId})} disabled={!panelId}/></Field>}<WatcherCategories context={context} selection={selection} update={patch=>updateSite(selection.provider,patch)} onWorkers={onWorkers}/></div>)}
  </div>;
}

type CategoryPage={id:string;provider:string;category:string;status:string;categories?:SourceTarget[];error?:string|null};
function WatcherCategories({selection,update,onWorkers,context}:{context:'watcher'|'transfer';selection:SiteSelection;update:(patch:Partial<SiteSelection>)=>void;onWorkers?:()=>void}){
  const site=sourceCatalog.find(site=>site.id===selection.provider)??{id:selection.provider,name:selection.provider,dynamicCategories:false,groups:[]};
  const [dynamic,setDynamic]=useState<SourceTarget[]>([]),[query,setQuery]=useState(''),[error,setError]=useState(''),[loading,setLoading]=useState(false);
  const request=useRef<AbortController|null>(null);
  useEffect(()=>()=>request.current?.abort(),[]);
  async function load(refresh=false){
    request.current?.abort();const controller=new AbortController();request.current=controller;setLoading(true);setError('');
    try{
      let page=(await api<{page:CategoryPage}>('/browse/categories',{provider:site.id,refresh},'POST',controller.signal)).page;
      for(let attempt=0;attempt<80;attempt++){
        if(page.provider!==site.id||page.category!=='__categories__')throw new Error('The category response did not match this platform.');
        if(page.status!=='queued'&&page.status!=='running')break;
        await new Promise<void>((resolve,reject)=>{const timer=setTimeout(resolve,1500);controller.signal.addEventListener('abort',()=>{clearTimeout(timer);reject(new Error('Cancelled'));},{once:true});});
        page=(await api<{page:CategoryPage}>('/browse/pages/'+encodeURIComponent(page.id),undefined,'GET',controller.signal)).page;
      }
      if(page.provider!==site.id||page.category!=='__categories__'||page.status!=='ready'||!page.categories?.length)throw new Error(page.error??'Categories are not ready. Retry after the worker finishes.');
      if(!controller.signal.aborted)setDynamic(page.categories);
    }catch(error){if(!controller.signal.aborted)setError((error as Error).message);}finally{if(!controller.signal.aborted)setLoading(false);}
  }
  const categories=[...new Map([...selection.categories.map(id=>({id,name:id})),...site.groups.flatMap(group=>group.targets).filter(row=>row.id!=='feed:performer'),...dynamic].map(row=>[row.id,row])).values()];
  const visible=categories.filter(row=>(row.name+' '+row.id).toLowerCase().includes(query.toLowerCase()));
  return <div className="flex min-w-0 flex-col gap-3"><Field><FieldLabel htmlFor={'category-mode-'+site.id}>Categories</FieldLabel><select id={'category-mode-'+site.id} className="h-9 rounded-md border bg-background px-3 text-sm" value={selection.categoryMode} onChange={event=>update({categoryMode:event.target.value as SiteSelection['categoryMode']})}><option value="selected">Selected categories</option><option value="all">All categories</option></select><FieldDescription>{selection.categoryMode==='all'?(context==='transfer'?'Browse any available category or feed from this platform.':'All verified categories become targets when saved. Reload categories and save again to update membership.'):selection.categories.length+' selected; choices remain selected while searching.'}</FieldDescription></Field>
    {site.dynamicCategories&&<div className="flex flex-wrap items-center gap-2"><Button type="button" size="sm" variant="outline" disabled={loading} onClick={()=>void load(false)}>{loading?'Loading categories…':'Load categories'}</Button><Button type="button" size="sm" variant="ghost" disabled={loading} onClick={()=>void load(true)}>Refresh from source</Button></div>}
    {error&&<p role="alert" className="text-xs text-destructive">{error}{onWorkers&&<Button type="button" size="sm" variant="link" onClick={onWorkers}>Open Workers</Button>}</p>}
    {selection.categoryMode==='selected'&&<><Input aria-label={'Search '+site.name+' categories'} placeholder="Search categories and feeds" value={query} onChange={event=>setQuery(event.target.value)}/><div className="grid max-h-56 grid-cols-1 gap-3 overflow-y-auto rounded-md border p-3 sm:grid-cols-2">{visible.map(category=><label key={category.id} className="flex min-w-0 items-center gap-2 text-sm"><Checkbox checked={selection.categories.includes(category.id)} onCheckedChange={checked=>update({categories:checked?[...selection.categories,category.id]:selection.categories.filter(id=>id!==category.id)})}/><span className="break-words">{category.name}</span></label>)}{!visible.length&&<p className="text-xs text-muted-foreground">No categories match. Load the source categories or change the search.</p>}</div></>}
  </div>;
}
