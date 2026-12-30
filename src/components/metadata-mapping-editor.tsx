'use client';

import {useEffect,useRef,useState,type ReactNode} from 'react';
import {ArrowLeft,Check,ChevronDown,Globe2,Search,X} from 'lucide-react';
import {api,ApiError,type Panel} from '@/lib/api';
import {mappingSections,mappingCoversSite,type MappingRule,type MetadataPlatform} from '@/lib/metadata-platforms';
import {
  coveredSites,initialPlatforms,scopeRules,siteName,sourcePlatforms,unsupportedReason,
  type MappingOptions,type MetadataMappingProfile,
} from '@/lib/mapping-editor';
import {Alert,AlertDescription,AlertTitle} from './ui/alert';
import {Badge} from './ui/badge';
import {Button} from './ui/button';
import {Card,CardContent,CardHeader,CardDescription,CardTitle} from './ui/card';
import {Checkbox} from './ui/checkbox';
import {Field,FieldGroup,FieldLabel,FieldSet,FieldLegend} from './ui/field';
import {Input} from './ui/input';
import {MappingFields} from './metadata-mapping-fields';
import {Skeleton} from './ui/skeleton';

type EditorProps={
  panel:Panel;site:string;profiles:MetadataMappingProfile[];profile:MetadataMappingProfile|null;
  options?:MappingOptions;unavailable:boolean;tools:ReactNode;
  onSaved:(profile:MetadataMappingProfile)=>void;onCancel:()=>void;
};

const discard='Discard your unsaved mapping changes?';
export function MappingEditor({panel,site,profile,profiles,options,unavailable,tools,onSaved,onCancel}:EditorProps){
  const initial=initialPlatforms(profile,site);
  const legacyCopy=profile?.system==='by-source';
  const [system,setSystem]=useState<'jav'|'source'>(initial.includes('jav')?'jav':'source');
  const [name,setName]=useState<string|null>(profile?profile.name+(legacyCopy?' copy':''):null);
  const [websites,setWebsites]=useState<MetadataPlatform[]>(initial.filter(id=>id!=='jav'));
  const [lookup,setLookup]=useState<string[]|null>(profile?.providers.length?profile.providers:null);
  const providers=system==='jav'?lookup??options?.providers.map(item=>item.id)??[]:[];
  const platforms:MetadataPlatform[]=system==='jav'?['jav']:websites;
  const [rules,setRules]=useState<MappingRule[]>(()=>scopeRules(profile?.mappings??[],initial,providers));
  const [dirty,setDirty]=useState(false);
  const [busy,setBusy]=useState(false);
  const [problem,setProblem]=useState('');
  const [conflict,setConflict]=useState(false);
  const submitLock=useRef(false);
  const creationId=useRef<string | undefined>(undefined);
  const notice=useRef<HTMLDivElement>(null);
  const jav=system==='jav';
  const choices=jav?options?.providers??[]:sourcePlatforms;
  const selected:string[]=jav?providers:websites;
  const all=choices.length>0&&selected.length===choices.length;
  const sections=mappingSections(platforms,providers);
  const mixed=platforms.length>1;
  const suggestedName=jav?'JAV release lookup':!websites.length?'':all?'All websites':websites.length===1?siteName(websites[0]):siteName(websites[0])+' + '+(websites.length-1)+' more';
  const title=name??suggestedName;
  const uncovered=platforms.filter(platform=>!rules.some(row=>row.platform==='common'||row.platform===platform));
  const invalid=options?rules.flatMap(row=>{
    const reason=unsupportedReason(row,platforms,providers,options.targets);
    return reason?[{row,reason}]:[];
  }):[];
  const covered=coveredSites({system,platforms});
  const assignIfEmpty=covered.filter(({id})=>!profiles.some(item=>item.id!==profile?.id&&mappingCoversSite(item,id))&&!profiles.some(item=>item.defaultSites?.includes(id))).map(item=>item.id);
  const lostDefaults=legacyCopy?[]:profile?.defaultSites?.filter(id=>!covered.some(item=>item.id===id))??[];
  const changedElsewhere=profile&&!legacyCopy&&!profiles.some(item=>item.id===profile.id&&item.revision===profile.revision);

  useEffect(()=>{
    if(!dirty&&!busy)return;
    function guard(event:Event){
      if(event.type==='beforeunload'||busy||!window.confirm(discard))event.preventDefault();
    }
    window.addEventListener('beforeunload',guard);
    window.addEventListener('flow-before-navigation',guard);
    return ()=>{window.removeEventListener('beforeunload',guard);window.removeEventListener('flow-before-navigation',guard);};
  },[dirty,busy]);
  function cancel(){if(!busy&&(!dirty||window.confirm(discard)))onCancel();}
  function update(next:MappingRule[]){setRules(next);setDirty(true);setProblem('');}
  function choose(values:string[]){
    if(jav){setLookup(values);update(scopeRules(rules,platforms,values));}
    else{
      const sites=sourcePlatforms.filter(item=>values.includes(item.id)).map(item=>item.id);
      setWebsites(sites);update(scopeRules(rules,sites,[]));
    }
  }
  function changeSystem(value:'jav'|'source'){
    if(value===system)return;
    setSystem(value);
    const ids=value==='jav'?lookup??options?.providers.map(item=>item.id)??[]:[];
    update(scopeRules(rules,value==='jav'?['jav']:websites,ids));
  }
  function report(message:string){
    setProblem(message);
    requestAnimationFrame(()=>notice.current?.focus());
  }
  async function save(copy=false){
    if(!options||unavailable||submitLock.current)return;
    if(!selected.length)return report(jav?'Select a lookup provider first.':'Select at least one website.');
    if(!title.trim())return report('Enter a mapping name.');
    if(invalid.length)return report('Review the unavailable fields before saving.');
    if(!rules.length)return report('Choose a panel destination for at least one source field.');
    if(uncovered.length)return report('Add a shared field or map a field for '+uncovered.map(siteName).join(', ')+'.');
    const editing=profile&&!legacyCopy&&!copy?profile:null;
    if(lostDefaults.length&&editing&&!window.confirm('Remove this mapping as the default for '+lostDefaults.map(siteName).join(', ')+'?'))return;
    submitLock.current=true;setBusy(true);setProblem('');
    if(!editing)creationId.current??=crypto.randomUUID?.();
    try{
      const result=await api<{profile:MetadataMappingProfile}>('/metadata-mappings'+(editing?'/'+editing.id:''),{
        panelId:panel.id,name:copy?(title.slice(0,115)+' copy'):title,system,providers,contentType:'porn',platforms,
        platformMode:all?'all':'selected',mappings:rules,groupCatalogRevision:options.groupCatalogRevision,
        assignIfEmpty:copy?[]:assignIfEmpty,...(editing?{revision:editing.revision}:{creationId:creationId.current}),
      },editing?'PUT':'POST');
      onSaved(result.profile);
    }catch(cause){
      if(cause instanceof ApiError&&cause.status===409&&/another session/.test(cause.message)){creationId.current=undefined;setConflict(true);}
      report(cause instanceof Error?cause.message:'The mapping could not be saved.');
    }finally{setBusy(false);submitLock.current=false;}
  }
  const fields=options?{rules,options,platforms,providers,disabled:busy,onChange:update}:null;
  return <section className="flex min-w-0 flex-col gap-4 [&_button]:scroll-my-28" aria-label="Mapping editor">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Button variant="ghost" size="sm" onClick={cancel} disabled={busy}><ArrowLeft data-icon="inline-start"/>Back to mappings</Button>
      {tools}
    </div>
    <Card><CardHeader><CardTitle>{profile&&!legacyCopy?'Edit mapping':'Add mapping'}</CardTitle>
      <CardDescription className="wrap-anywhere">Destination · {panel.name}</CardDescription>
    </CardHeader>
    <CardContent>
      <FieldGroup className="min-w-0">
        {profile&&!profile.platforms&&<Alert><AlertDescription>{legacyCopy?'This combined mapping stays unchanged. Save a separate copy for each source type.':'Saving upgrades this legacy mapping to explicit source fields. Queued transfers keep the prior version.'}</AlertDescription></Alert>}
        <div className="grid min-w-0 gap-4 @xl/workspace:grid-cols-2">
          <Field className="min-w-0 gap-1.5"><FieldLabel htmlFor="mapping-name">Mapping name</FieldLabel>
            <Input id="mapping-name" placeholder="Name this mapping" value={title} disabled={busy} onChange={event=>{setName(event.target.value);setDirty(true);}} maxLength={120}/>
          </Field>
          <FieldSet className="min-w-0 gap-1.5" disabled={busy}><FieldLegend variant="label">Metadata source</FieldLegend>
            <div className="flex min-w-0 flex-wrap gap-1.5">
              <Button variant={!jav?'secondary':'outline'} className="flex-1" aria-pressed={!jav} onClick={()=>changeSystem('source')}><Globe2 data-icon="inline-start"/>Websites</Button>
              <Button variant={jav?'secondary':'outline'} className="flex-1" aria-pressed={jav} onClick={()=>changeSystem('jav')}><Search data-icon="inline-start"/>JAV lookup</Button>
            </div>
          </FieldSet>
        </div>
        <FieldSet className="min-w-0 gap-2.5" disabled={busy}>
          <FieldLegend variant="label">{jav?'JAV providers':'Source websites'} · {selected.length} selected</FieldLegend>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="max-w-prose text-xs leading-relaxed text-muted-foreground">{jav?'For JableTV, MissAV, SupJav and local files. The lookup uses the selected providers.':'Use fields from the video page. JAV.guru supplies its own page metadata.'}</p>
            <Button size="sm" variant="outline" disabled={busy||!choices.length} onClick={()=>choose(all?[]:choices.map(item=>item.id))}>{all?'Clear selection':'Select all'}</Button>
          </div>
          <FieldGroup className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,8.5rem),1fr))] gap-2">
            {choices.map(item=><FieldLabel key={item.id} htmlFor={'platform-'+item.id} className="w-full cursor-pointer items-center rounded-lg border px-2.5 py-2 text-xs font-medium">
              <Checkbox id={'platform-'+item.id} checked={selected.includes(item.id)} disabled={busy} onCheckedChange={checked=>choose(checked?[...selected,item.id]:selected.filter(value=>value!==item.id))}/>
              {item.label}
            </FieldLabel>)}
          </FieldGroup>
        </FieldSet>
        {options&&<details className="text-xs">
          <summary className="cursor-pointer font-medium">Panel fields and library groups · {options.targets.length}</summary>
          <div className="mt-2 flex flex-wrap gap-1.5">{options.targets.map(item=><Badge key={item.id} variant="outline" className="h-auto max-w-full whitespace-normal wrap-anywhere">{item.label}</Badge>)}</div>
          {options.unavailableTargets?.map(item=><p className="mt-1 text-muted-foreground" key={item.id}>{item.id} · {item.reason}</p>)}
          <p className="mt-2 text-muted-foreground">Panel superadmins can add or remove library groups. Fields refresh when you return.</p>
        </details>}
      </FieldGroup>
    </CardContent></Card>
    {!options&&!unavailable&&<Skeleton className="h-48"/>}
    {!!invalid.length&&<Alert variant="destructive">
      <AlertTitle>Review {invalid.length} unavailable {invalid.length===1?'field':'fields'}</AlertTitle>
      <AlertDescription>Restore the previous selection, sync panel fields, or remove these assignments.
        {invalid.map(({row,reason},index)=><div key={index} className="flex w-full min-w-0 flex-wrap items-center justify-between gap-2">
          <span className="wrap-anywhere">{row.platform==='common'?'Shared':siteName(row.platform!)} · {row.source} → {row.target} · {reason}</span>
          <Button variant="outline" size="sm" disabled={busy} onClick={()=>update(rules.filter(item=>item!==row))}><X data-icon="inline-start"/>Remove</Button>
        </div>)}
      </AlertDescription>
    </Alert>}
    {fields&&selected.length>0&&<>
      <Card><CardHeader><CardTitle>{mixed?'Shared fields':jav?'Lookup fields':siteName(platforms[0])+' fields'}</CardTitle>
        <CardDescription>{mixed?'These fields work across all selected websites. Add exceptions below.':jav?'Some fields are available from only the providers shown.':'Choose where each field should go. A video can omit optional fields.'}</CardDescription>
      </CardHeader><CardContent>
        <MappingFields {...fields} fields={sections.shared} scope="common"/>
      </CardContent></Card>
      {sections.sites.map(({platform,extra,shared})=>{
        const explicit=rules.filter(row=>row.platform===platform);
        const overrides=explicit.filter(row=>shared.some(field=>field.id===row.source));
        if(!mixed&&!explicit.length)return null;
        return <Card key={platform} size="sm" aria-label={siteName(platform)+' exceptions'}>
          <CardHeader><CardTitle>{siteName(platform)}</CardTitle>
            <CardDescription>{extra.length?extra.length+' additional fields':'All fields are shared'} · {explicit.length} site {explicit.length===1?'assignment':'assignments'}</CardDescription>
          </CardHeader>
          <CardContent className="flex min-w-0 flex-col gap-4">
            {extra.length>0&&<MappingFields {...fields} fields={extra} scope={platform}/>}
            <details className="group" open={overrides.length>0?true:undefined}>
              <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-sm font-medium">
                <span>Override shared fields for {siteName(platform)}</span><ChevronDown className="size-4 shrink-0 group-open:rotate-180"/>
              </summary>
              <p className="my-3 text-xs leading-relaxed text-muted-foreground">Choose a destination to replace its shared field for this site. Remove the exception to restore the shared value.</p>
              <MappingFields {...fields} fields={shared} scope={platform}/>
            </details>
          </CardContent>
        </Card>;
      })}
    </>}
    {problem&&<div ref={notice} tabIndex={-1} className="scroll-my-28">
      <Alert variant="destructive"><AlertTitle>Mapping not saved</AlertTitle><AlertDescription>{problem}</AlertDescription></Alert>
    </div>}
    {(conflict||changedElsewhere)&&<Alert><AlertTitle>This mapping was changed elsewhere</AlertTitle><AlertDescription>Keep your edits as a separate mapping or cancel and reopen the latest revision.
      <Button size="sm" variant="outline" disabled={busy||unavailable} onClick={()=>void save(true)}>Save as copy</Button>
    </AlertDescription></Alert>}
    {!!lostDefaults.length&&<p className="text-xs text-destructive">Saving removes defaults for {lostDefaults.map(siteName).join(', ')}.</p>}
    <div className="sticky bottom-0 flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl border bg-card p-3 shadow-sm">
      <div className="flex min-w-0 flex-col gap-1 text-xs">
        <span className="font-medium">{rules.length} {rules.length===1?'assignment':'assignments'}</span>
        <span className="hidden text-muted-foreground @lg/workspace:block">{assignIfEmpty.length?'Fills '+assignIfEmpty.length+' unassigned '+(assignIfEmpty.length===1?'source':'sources')+'. ':''}Existing transfers keep their saved revision.</span>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" disabled={busy} onClick={cancel}>Cancel</Button>
        <Button disabled={busy||!options||unavailable||!!changedElsewhere||conflict} onClick={()=>void save()}><Check data-icon="inline-start"/>{busy?'Saving…':'Save mapping'}</Button>
      </div>
    </div>
  </section>;
}
