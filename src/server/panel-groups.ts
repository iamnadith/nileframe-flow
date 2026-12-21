import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import {destination} from './connections';
import {boundedJson,now} from './security';
import type {ContextEnv,Env} from './types';

export const groupSources=[
  {id:'director',label:'Director'}, {id:'series',label:'Series'}, {id:'label',label:'Label'},
  {id:'releaseYear',label:'Release year'}, {id:'releaseDate',label:'Release date'},
  {id:'language',label:'Language (verified source)'}, {id:'referenceCode',label:'Reference code'},
  {id:'studio',label:'Studio'}, {id:'performers',label:'Performers'}, {id:'tags',label:'Tags'},
] as const;
type Source=typeof groupSources[number]['id'];
type Mappings=Partial<Record<Source,string>>;
type Stored={mappings:Mappings;version:number;catalog_revision:number|null};
type Metadata={patch?:Record<string,unknown>;projectData?:Record<string,unknown>};
type TargetJob={panel_id:string;reference_code:string};
export type MappedGroupWarning={field:`customGroups.${string}`;source:Source;reason:'invalid_group_value'};
export type MappedGroupUpdate={customGroups?:Record<string,string[]>;groupCatalogRevision?:number;mappingVersion?:number;warnings?:MappedGroupWarning[]};
const groupId=z.string().regex(/^custom-[a-z0-9-]{1,64}$/);
const source=z.enum(groupSources.map(value=>value.id));
const mappingInput=z.partialRecord(source,groupId);
const assignmentValue=z.string().trim().min(1).max(100).refine(value=>!['.','..'].includes(value)&&!/[\u0000-\u001f,/\\]/.test(value)&&value.isWellFormed(),'Invalid custom group value.');
export const customGroupAssignmentsInput=z.preprocess((value,context)=>{
  if(value&&typeof value==='object'&&Object.keys(value).some(key=>['__proto__','constructor','prototype'].includes(key)))
    context.addIssue({code:'custom',message:'Invalid custom group keys.'});
  return value;
},z.record(groupId,z.array(assignmentValue).max(50))).refine(value=>Object.keys(value).length<=40,'Too many custom groups.');
const groupShape=z.object({id:groupId,label:z.string().min(1).max(50),slug:z.string().max(64).optional(),
  scope:z.enum(['both','photo','video']),source:z.literal('custom').default('custom'),enabled:z.boolean().default(true),removed:z.boolean().default(false)});
const catalogShape=z.object({revision:z.number().int().nonnegative(),groups:z.array(groupShape).max(40)});
type Catalog=z.infer<typeof catalogShape>;
function fail(message:string):never{throw new HTTPException(409,{message});}

async function configuration(env:Env,panelId:string){
  return await env.DB.prepare('SELECT mappings,version,catalog_revision FROM panel_group_mappings WHERE panel_id=?').bind(panelId).first<Stored>()??{mappings:{},version:0,catalog_revision:null};
}
function canonicalMappings(value:Mappings):Mappings{
  return Object.fromEntries(groupSources.flatMap(({id})=>value[id]?[[id,value[id]]]:[]));
}
function validateTargets(catalog:Catalog,mappings:Mappings,explicit:Record<string,string[]>={}){
  const available=new Set(catalog.groups.map(group=>group.id));
  for(const id of [...Object.values(mappings),...Object.keys(explicit)])
    if(!id||!available.has(id))fail('A mapped group is disabled, removed or unavailable for videos. Refresh the panel groups.');
}
async function groupCatalog(env:Env,panelId:string):Promise<Catalog|null>{
  const panel=await destination(env,panelId);
  const response=await fetch(panel.url+'/api/v1/integrations/groups',{headers:{authorization:'Bearer '+panel.token,'X-Nileframe-Installation':panel.installationId},
    cache:'no-store',redirect:'manual',signal:AbortSignal.timeout(12000)});
  if(response.status===404){await response.body?.cancel();return null;}
  if(!response.ok){
    await response.body?.cancel();
    throw new HTTPException(response.status===401||response.status===403?409:502,{message:response.status===401||response.status===403?
      'The Media Panel connection needs metadata authorization.':'The panel could not provide its custom groups. Retry shortly.'});
  }
  const reader=response.body?.getReader();let content='',size=0;
  if(!reader)throw new HTTPException(502,{message:'The panel returned an empty group catalog.'});
  try{
    const decoder=new TextDecoder();
    for(;;){const chunk=await reader.read();if(chunk.done)break;size+=chunk.value.byteLength;
      if(size>128000){await reader.cancel();throw new HTTPException(502,{message:'The panel group catalog is too large.'});}
      content+=decoder.decode(chunk.value,{stream:true});}
    content+=decoder.decode();
  }finally{reader.releaseLock();}
  let value:unknown;
  try{value=JSON.parse(content);}catch{throw new HTTPException(502,{message:'The panel returned an invalid group catalog.'});}
  const parsed=catalogShape.safeParse(value);
  if(!parsed.success||new Set(parsed.data.groups.map(group=>group.id)).size!==parsed.data.groups.length)
    throw new HTTPException(502,{message:'The panel returned an invalid group catalog.'});
  return {revision:parsed.data.revision,groups:parsed.data.groups.filter(group=>group.enabled&&!group.removed&&(group.scope==='video'||group.scope==='both'))};
}

/** Resolve only catalog-backed assignments; this function never creates groups. */
export async function mappedGroups(env:Env,job:TargetJob,metadata:Metadata):Promise<MappedGroupUpdate>{
  const config=await configuration(env,job.panel_id),mappings=mappingInput.parse(config.mappings);
  const explicit=metadata.patch?.customGroups===undefined?{}:customGroupAssignmentsInput.parse(metadata.patch.customGroups);
  if(!Object.keys(mappings).length&&!Object.keys(explicit).length)return {};
  const catalog=await groupCatalog(env,job.panel_id);
  if(!catalog)fail('This Media Panel version cannot synchronize custom groups. Update the panel or disable the mappings.');
  validateTargets(catalog,mappings,explicit);
  const patch=metadata.patch??{},project=metadata.projectData??{},values:Record<string,string[]>={},warnings:MappedGroupWarning[]=[];
  for(const {id} of groupSources){
    const target=mappings[id];if(!target||Object.hasOwn(explicit,target))continue;
    let value:unknown=id==='referenceCode'?job.reference_code:
      ['studio','performers','tags'].includes(id)?patch[id]:project[id];
    if(id==='releaseYear'&&value===undefined&&typeof project.releaseDate==='string'&&/^\d{4}-\d{2}-\d{2}/.test(project.releaseDate))value=project.releaseDate.slice(0,4);
    if(value===null||value===undefined||value==='')continue;
    const list=(Array.isArray(value)?value:typeof value==='number'&&Number.isSafeInteger(value)?[String(value)]:[value])
      .filter(item=>typeof item!=='string'||item.trim()!=='');
    if(!list.length)continue;
    const normalized=z.array(assignmentValue).max(50).safeParse(list);
    if(!normalized.success){warnings.push({field:`customGroups.${target}`,source:id,reason:'invalid_group_value'});continue;}
    values[target]=[...new Set(normalized.data.map(item=>item.normalize('NFC')))];
  }
  for(const [id,items] of Object.entries(explicit))values[id]=[...new Set(items.map(item=>item.normalize('NFC')))];
  return {...(Object.keys(values).length?{customGroups:values,groupCatalogRevision:catalog.revision}:{}),mappingVersion:config.version,...(warnings.length?{warnings}:{})};
}

export async function assertGroupMapping(env:Env,panelId:string,version:number){
  if((await configuration(env,panelId)).version!==version)fail('Metadata group mappings changed while synchronization was running. Retry this asset.');
}

export const panelGroupRoutes=new Hono<ContextEnv>();
panelGroupRoutes.get('/panels/:id/metadata-groups',async c=>{
  const id=c.req.param('id'),config=await configuration(c.env,id),catalog=await groupCatalog(c.env,id);
  return c.json({supported:catalog!==null,revision:catalog?.revision??null,groups:catalog?.groups??[],
    mappings:config.mappings,version:config.version,sources:groupSources});
});
panelGroupRoutes.put('/panels/:id/metadata-groups',async c=>{
  const raw=await boundedJson(c.req.raw);
  for(const value of [raw,raw&&typeof raw==='object'?(raw as Record<string,unknown>).mappings:undefined])
    if(value&&typeof value==='object'&&Object.keys(value).some(key=>['__proto__','constructor','prototype'].includes(key)))
      throw new HTTPException(400,{message:'Invalid group mapping keys.'});
  const input=z.object({revision:z.number().int().nonnegative().nullable(),expectedVersion:z.number().int().nonnegative(),mappings:mappingInput}).strict().parse(raw);
  const id=c.req.param('id'),previous=await configuration(c.env,id);
  if(previous.version!==input.expectedVersion)fail('Group mappings changed in another session. Refresh before saving.');
  const mappings=canonicalMappings(input.mappings),targets=Object.values(mappings);
  if(new Set(targets).size!==targets.length)throw new HTTPException(400,{message:'Choose a separate custom group for each metadata field.'});
  if(targets.length){
    const catalog=await groupCatalog(c.env,id);
    if(!catalog)fail('Update this Media Panel before configuring custom groups.');
    if(catalog.revision!==input.revision)fail('The panel group catalog changed. Refresh before saving.');
    validateTargets(catalog,mappings);
  }else await destination(c.env,id);
  if(JSON.stringify(canonicalMappings(previous.mappings))===JSON.stringify(mappings)&&previous.catalog_revision===input.revision)
    return c.json({saved:true,version:previous.version,affectedJobs:0,queuedJobs:0});
  const change=crypto.randomUUID(),version=input.expectedVersion+1,time=now();
  const [saved,jobs]=await c.env.DB.batch([
    c.env.DB.prepare(`INSERT INTO panel_group_mappings(panel_id,mappings,version,catalog_revision,change_id,updated_at)
      SELECT ?,?::text::jsonb,?,?,?,? WHERE EXISTS(SELECT 1 FROM panels WHERE id=? AND enabled=1)
        AND (?=0 OR EXISTS(SELECT 1 FROM panel_group_mappings WHERE panel_id=? AND version=?))
      ON CONFLICT(panel_id) DO UPDATE SET mappings=excluded.mappings,version=panel_group_mappings.version+1,
        catalog_revision=excluded.catalog_revision,change_id=excluded.change_id,updated_at=excluded.updated_at
      WHERE panel_group_mappings.version=? RETURNING version`)
      .bind(id,JSON.stringify(mappings),version,input.revision,change,time,id,input.expectedVersion,id,input.expectedVersion,input.expectedVersion),
    c.env.DB.prepare(`UPDATE jobs SET metadata=jsonb_set(jsonb_set(metadata::jsonb,'{requestId}',to_jsonb(gen_random_uuid()::text)),'{groupMappingVersion}',to_jsonb(?::bigint))::text,
      metadata_version=metadata_version+1,metadata_status='approved',updated_at=?,
      status=CASE WHEN status='failed' AND error='panel_approval_required' THEN 'blocked'
        WHEN media_id IS NOT NULL AND status IN ('completed','failed') THEN 'queued' ELSE status END,
      attempts=CASE WHEN media_id IS NOT NULL AND status IN ('completed','failed') THEN 0 ELSE attempts END,
      available_at=CASE WHEN media_id IS NOT NULL AND status IN ('queued','completed','failed') THEN ? ELSE available_at END,
      error=CASE WHEN media_id IS NOT NULL AND status IN ('completed','failed') AND coalesce(error,'')<>'panel_approval_required' THEN NULL ELSE error END
      WHERE panel_id=? AND status<>'cancelled' AND metadata_status IN ('approved','synced','partial','conflict')
        AND EXISTS(SELECT 1 FROM panel_group_mappings WHERE panel_id=? AND change_id=?) RETURNING status`)
      .bind(version,time,time,id,id,change),
  ]);
  if(!saved.meta.changes)fail('Group mappings changed in another session. Refresh before saving.');
  return c.json({saved:true,version,affectedJobs:jobs.meta.changes,queuedJobs:jobs.results.filter(job=>job.status==='queued').length});
});
