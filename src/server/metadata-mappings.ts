import {sourceCatalog} from '../lib/source-catalog';
import {mappingCoversSite,effectiveMapping} from '../lib/metadata-platforms';
import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import {groupCatalog,customGroupAssignmentsInput} from './panel-groups';
import {boundedJson,externalJson,now,origin} from './security';
import {tagKey} from '../lib/metadata-tags';
import {editorialPatch} from './metadata-auto-policy';
import type {ContextEnv,Env} from './types';
import {metadataPlatformIds,metadataPlatforms,fieldsForMetadataPlatform,metadataPlatformForUrl,commonMetadataFields} from '../lib/metadata-platforms';

export const metadataProviderIds=['avchecker','r18dev','libredmm','javtrailers','javlibrary','javdb','javbus','javguru','javdatabase','javmost','jav321','avdanyu','fc2','10musume','pacopacomama'] as const;
export const metadataSourceFields=[
  {id:'title',type:'text'},{id:'description',type:'text'},{id:'caption',type:'text'},{id:'performers',type:'list'},
  {id:'tags',type:'list'},{id:'contentType',type:'list'},{id:'genres',type:'list'},{id:'categories',type:'list'},
  {id:'studio',type:'text'},{id:'release',type:'text'},{id:'director',type:'text'},
  {id:'series',type:'text'},{id:'label',type:'text'},{id:'releaseDate',type:'text'},
  {id:'releaseYear',type:'text'},{id:'language',type:'text'},{id:'duration',type:'text'},{id:'durationMinutes',type:'number'},
  {id:'publishedAt',type:'number'},{id:'sourcePublicationLabel',type:'text'},{id:'originalTitle',type:'text'},
] as const;
const source=z.enum(metadataSourceFields.map(field=>field.id));
const builtinTypes:Record<string,string>={title:'text',semanticDescription:'text',caption:'text',performers:'list',tags:'list',categories:'list',contentType:'list',studio:'text',release:'text'};
const target=z.string().refine(value=>Object.hasOwn(builtinTypes,value)||/^group:custom-[a-z0-9-]{1,64}$/.test(value),'Choose a supported destination field.');
export const metadataMappingDefinition=z.object({
  name:z.string().trim().min(1).max(120),panelId:z.string().min(1).max(200),
  system:z.enum(['jav','source','by-source']),providers:z.array(z.enum(metadataProviderIds)).max(metadataProviderIds.length),
  contentType:z.literal('porn').optional(),platforms:z.array(z.enum(metadataPlatformIds)).min(1).max(metadataPlatformIds.length).optional(),platformMode:z.enum(['all','selected']).optional(),
  mappings:z.array(z.object({source,target,platform:z.enum(['common',...metadataPlatformIds]).optional()}).strict()).min(1).max(500),groupCatalogRevision:z.number().int().nonnegative().nullable(),
}).strict().superRefine((value,ctx)=>{
  if(value.system!=='source'&&!value.providers.length)ctx.addIssue({code:'custom',message:'Select JAV providers.',path:['providers']});
  if(value.system==='source'&&value.providers.length)ctx.addIssue({code:'custom',message:'Source-page metadata does not use JAV providers.',path:['providers']});
  if(new Set(value.providers).size!==value.providers.length)ctx.addIssue({code:'custom',message:'Duplicate providers.',path:['providers']});
  if(new Set(value.mappings.map(row=>(row.platform??'legacy')+':'+row.target)).size!==value.mappings.length)ctx.addIssue({code:'custom',message:'Map each destination once per platform.',path:['mappings']});
  if(!value.platforms&&(value.platformMode||value.contentType||value.mappings.some(row=>row.platform)))ctx.addIssue({code:'custom',message:'Choose sites for these fields.',path:['platforms']});
  if(value.platforms){
    if(new Set(value.platforms).size!==value.platforms.length)ctx.addIssue({code:'custom',message:'Select each platform once.',path:['platforms']});
    if(value.system==='by-source'||value.system==='jav'&&(value.platforms.length!==1||value.platforms[0]!=='jav')||value.system==='source'&&value.platforms.includes('jav'))ctx.addIssue({code:'custom',message:'Choose either JAV or Other websites for this preset.',path:['platforms']});
    for(const platform of value.platforms)if(!value.mappings.some(row=>row.platform===platform||row.platform==='common'))ctx.addIssue({code:'custom',message:'Map at least one field for every selected platform.',path:['mappings']});
    for(const row of value.mappings){
      const fields=row.platform==='common'?commonMetadataFields(value.platforms,value.providers):row.platform&&value.platforms.includes(row.platform)?fieldsForMetadataPlatform(row.platform,value.providers):[];
      if(!fields.some(field=>field.id===row.source))ctx.addIssue({code:'custom',message:'Choose a supported field from a selected platform.',path:['mappings']});
    }
  }
  for(const row of value.mappings){
    const kind=metadataSourceFields.find(field=>field.id===row.source)!.type;
    if(!row.target.startsWith('group:')&&kind!==builtinTypes[row.target])ctx.addIssue({code:'custom',message:'Source and destination field types differ.',path:['mappings']});
  }
});
export const metadataMappingSnapshotInput=metadataMappingDefinition.safeExtend({id:z.uuid(),revision:z.number().int().positive()});
export type MetadataMappingSnapshot=z.infer<typeof metadataMappingSnapshotInput>;
type Row={id:string;name:string;panel_id:string;revision:number;definition:unknown};
function decode(row:Row){
  const definition=row.definition as Record<string,unknown>,mappings=Array.isArray(definition.mappings)?definition.mappings.map(value=>{
    if(!value||typeof value!=='object'||Array.isArray(value))return value;
    const mapping=value as Record<string,unknown>;
    return {...mapping,source:mapping.source==='referenceCode'?'release':mapping.source,target:mapping.target==='referenceCode'?'release':mapping.target};
  }):definition.mappings;
  return metadataMappingSnapshotInput.parse({...definition,mappings,id:row.id,name:row.name,panelId:row.panel_id,revision:row.revision});
}
function hold(message:string):never{throw new HTTPException(409,{message});}
export async function metadataMappingOptions(env:Env,panelId:string,includeGroups=true,allowPartial=true){
  const panel=await env.DB.prepare('SELECT origin FROM panels WHERE id=? AND enabled=1').bind(panelId).first<{origin:string}>();
  if(!panel)hold('Choose an available Media Panel.');
  // Capabilities are public by the Panel protocol. Group values and all writes
  // retain their separate authenticated and locally approved integration paths.
  const capabilities=z.object({metadataFields:z.array(z.string()),metadataLimits:z.record(z.string(),z.unknown()).optional()}).passthrough().parse(await externalJson(origin(panel.origin,env)+'/api/v1/integrations/capabilities',{cache:'no-store'}));
  let catalog:Awaited<ReturnType<typeof groupCatalog>>=null;
  const warnings:string[]=[];
  if(includeGroups)try{catalog=await groupCatalog(env,panelId);}catch(error){if(!allowPartial)throw error;warnings.push('Panel custom groups could not be loaded. Built-in fields remain available; retry discovery to restore groups.');}
  const referenceEnabled=(capabilities as Record<string,unknown>).referenceEnabled;
  const releaseEnabled=referenceEnabled===true||(referenceEnabled!==false&&(capabilities.metadataFields.includes('release')||capabilities.metadataFields.includes('referenceCode')));
  return {panelId,sources:metadataSourceFields.filter(field=>field.id!=='release'||releaseEnabled).map(field=>({...field,label:({release:'Release',releaseDate:'Release date',releaseYear:'Release year',duration:'Runtime (source)',durationMinutes:'Duration (minutes)'} as Record<string,string>)[field.id]??field.id[0].toUpperCase()+field.id.slice(1)})),providers:metadataProviderIds.map(id=>({id,label:({r18dev:'R18.dev',libredmm:'LibreDMM',javtrailers:'JavTrailers',javlibrary:'JAVLibrary',javdb:'JavDB',javbus:'JavBus',jav321:'JAV321',avdanyu:'AVDanyu',fc2:'FC2','10musume':'10Musume',pacopacomama:'Pacopacomama'} as Record<string,string>)[id]??id[0].toUpperCase()+id.slice(1)})),systems:[{id:'jav',label:'JAV'},{id:'source',label:'Other websites'}],
    unavailableTargets:[...(releaseEnabled?[]:[{id:'release',reason:'The panel has not explicitly advertised that Release is enabled.'}]),...['hidden','excludeFromFeeds'].filter(id=>capabilities.metadataFields.includes(id)).map(id=>({id,reason:'No fetched boolean source field is available to map to this panel control.'}))],
    targets:[...Object.entries(builtinTypes).filter(([id])=>id==='release'?releaseEnabled:capabilities.metadataFields.includes(id)).map(([id,type])=>({id,label:({release:'Release',semanticDescription:'Description'} as Record<string,string>)[id]??id[0].toUpperCase()+id.slice(1),type})),...(catalog?.groups??[]).map(group=>({id:'group:'+group.id,label:group.label,type:'list'}))],
    groupCatalogRevision:catalog?.revision??null,groups:catalog?.groups??[],capabilities,warnings,platforms:metadataPlatforms};
}
async function validateLive(env:Env,value:z.infer<typeof metadataMappingDefinition>){
  const options=await metadataMappingOptions(env,value.panelId,value.mappings.some(row=>row.target.startsWith('group:')),false);
  for(const row of value.mappings){
    if(row.target.startsWith('group:')){
      if(value.groupCatalogRevision!==options.groupCatalogRevision)hold('The panel group catalog changed. Refresh mappings.');
      if(!options.groups.some(group=>group.id===row.target.slice(6)))hold('A selected group is disabled or unavailable for videos.');
    }else if(!options.targets.some(target=>target.id===row.target))hold('The panel no longer supports a mapped destination.');
  }
}
export async function metadataMappingSnapshot(env:Env,panelId:string,id:string){
  const row=await env.DB.prepare('SELECT * FROM metadata_mapping_profiles WHERE id=? AND panel_id=?').bind(id,panelId).first<Row>();
  if(!row)hold('mapping_required: Select an existing metadata mapping for this destination.');
  const snapshot=decode(row);await validateLive(env,snapshot);return snapshot;
}
export async function assertMetadataMappingSnapshot(env:Env,jobId:string,snapshot:MetadataMappingSnapshot){
  const current=await env.DB.prepare('SELECT metadata_mapping_snapshot AS snapshot FROM jobs WHERE id=?').bind(jobId).first<{snapshot:unknown}>();
  if(!current||JSON.stringify(current.snapshot)!==JSON.stringify(JSON.parse(JSON.stringify(snapshot)))){
    // jsonb key ordering is not significant.
    const stable=(value:unknown):string=>Array.isArray(value)?'['+value.map(stable).join(',')+']':value&&typeof value==='object'?'{'+Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>JSON.stringify(k)+':'+stable(v)).join(',')+'}':JSON.stringify(value);
    if(!current||stable(current.snapshot)!==stable(snapshot))hold('The metadata mapping snapshot changed. Retry this asset.');
  }
}
export async function applyMetadataMapping(env:Env,job:{id:string;panel_id:string;reference_code:string;source_url?:string},metadata:{patch?:Record<string,unknown>;provenance?:Record<string,unknown>;projectData?:Record<string,unknown>}){
  const row=await env.DB.prepare('SELECT metadata_mapping_snapshot AS snapshot FROM jobs WHERE id=?').bind(job.id).first<{snapshot:unknown}>();
  const parsed=metadataMappingSnapshotInput.safeParse(row?.snapshot);
  if(!parsed.success||parsed.data.panelId!==job.panel_id){
    await env.DB.prepare("UPDATE jobs SET metadata_status='mapping_required' WHERE id=? AND metadata_mapping_snapshot IS NULL").bind(job.id).run();
    hold('mapping_required: Select a metadata mapping before synchronizing this media.');
  }
  const snapshot=parsed.data;
  const platform=metadataPlatformForUrl(job.source_url??'');
  if(snapshot.platforms&&!snapshot.platforms.includes(platform))hold('mapping_required: This preset does not cover the media source platform.');
  const mappings=effectiveMapping(snapshot.mappings,platform);
  const explicit=metadata.patch?.customGroups;
  if(explicit&&typeof explicit==='object'&&!Array.isArray(explicit)){
    const selected=new Set(mappings.filter(row=>row.target.startsWith('group:')).map(row=>row.target.slice(6)));
    customGroupAssignmentsInput.parse(Object.fromEntries(Object.entries(explicit).filter(([id])=>selected.has(id))));
  }
  await validateLive(env,snapshot);
  const patch:Record<string,unknown>={},provenance:Record<string,unknown>={},customGroups:Record<string,string[]>={};
  const authored=metadata.patch??{},project=metadata.projectData??{},warnings:{field:string;source:string;reason:string}[]=[];
  for(const mapping of mappings){
    const key=mapping.source==='description'?'semanticDescription':mapping.source;
    const groupId=mapping.target.startsWith('group:')?mapping.target.slice(6):null;
    const explicitGroups=authored.customGroups&&typeof authored.customGroups==='object'&&!Array.isArray(authored.customGroups)?authored.customGroups as Record<string,unknown>:{};
    const explicitGroup=!!groupId&&Object.hasOwn(explicitGroups,groupId);
    let value=mapping.source==='release'?job.reference_code:authored[key]??project[key];
    if(mapping.source==='genres')value=project.genres??authored.tags;
    if(mapping.source==='releaseYear'&&value===undefined&&typeof project.releaseDate==='string')value=/^\d{4}/.exec(project.releaseDate)?.[0];
    if(['tags','genres','categories'].includes(mapping.source)&&Array.isArray(value)&&value.every(item=>typeof item==='string')){
      const canonical=new Map<string,string>();for(const item of value){const key=tagKey(item);if(key&&!canonical.has(key))canonical.set(key,item.normalize('NFKC').trim().replace(/\s+/g,' '));}value=[...canonical.values()];
    }
    if(explicitGroup)value=explicitGroups[groupId!];
    const sourceProof=metadata.provenance?.[key]??(project.fieldProvenance as Record<string,unknown>|undefined)?.[key];
    const manual=explicitGroup||!!sourceProof&&typeof sourceProof==='object'&&(sourceProof as {provider?:unknown}).provider==='manual';
    if(value===undefined||value===null||!manual&&(value===''||Array.isArray(value)&&!value.length)){warnings.push({field:mapping.target.startsWith('group:')?'customGroups.'+mapping.target.slice(6):mapping.target,source:mapping.source,reason:'source_field_unavailable'});continue;}
    if(mapping.target.startsWith('group:')){
      const values=(Array.isArray(value)?value:[value]).map(item=>typeof item==='number'&&Number.isFinite(item)?String(item):item);
      const group=mapping.target.slice(6),checked=customGroupAssignmentsInput.safeParse({[group]:values});
      if(!checked.success){warnings.push({field:'customGroups.'+group,source:mapping.source,reason:'invalid_group_value'});continue;}
      if(JSON.stringify({...customGroups,[group]:checked.data[group]}).length>32000){warnings.push({field:'customGroups.'+group,source:mapping.source,reason:'invalid_group_value'});continue;}
      customGroups[group]=checked.data[group];
    }else{
      const field=editorialPatch.shape[mapping.target as keyof typeof editorialPatch.shape].safeParse(value);
      if(!field.success){warnings.push({field:mapping.target,source:mapping.source,reason:'invalid_field_value'});continue;}
      patch[mapping.target]=field.data;
      const proof=metadata.provenance?.[key]??(project.fieldProvenance as Record<string,unknown>|undefined)?.[key];
      if(proof)provenance[mapping.target]=proof;
    }
  }
  if(Object.keys(customGroups).length)patch.customGroups=customGroups;
  return {patch:editorialPatch.parse(patch),provenance,snapshot,mappingVersion:snapshot.revision,
    ...(Object.keys(customGroups).length?{groupCatalogRevision:snapshot.groupCatalogRevision!}:{}),warnings};
}
export const metadataMappingRoutes=new Hono<ContextEnv>();
metadataMappingRoutes.get('/metadata-mappings/options',async c=>{const panelId=z.string().min(1).parse(c.req.query('panelId'));return c.json(await metadataMappingOptions(c.env,panelId));});
metadataMappingRoutes.get('/metadata-mappings',async c=>{
  const panelId=c.req.query('panelId');
  const rows=panelId?await c.env.DB.prepare('SELECT * FROM metadata_mapping_profiles WHERE panel_id=? ORDER BY name,id').bind(panelId).all<Row>():await c.env.DB.prepare('SELECT * FROM metadata_mapping_profiles ORDER BY name,id').all<Row>();
  const defaults=await c.env.DB.prepare('SELECT site,profile_id FROM metadata_site_defaults WHERE (?::text IS NULL OR panel_id=?)').bind(panelId??null,panelId??null).all<{site:string;profile_id:string}>();
  return c.json({profiles:rows.results.map(row=>({...decode(row),defaultSites:defaults.results.filter(item=>item.profile_id===row.id).map(item=>item.site)}))});
});
metadataMappingRoutes.get('/metadata-mappings/:id',async c=>{const row=await c.env.DB.prepare('SELECT * FROM metadata_mapping_profiles WHERE id=?').bind(c.req.param('id')).first<Row>();if(!row)throw new HTTPException(404,{message:'Mapping not found.'});return c.json({profile:decode(row)});});
metadataMappingRoutes.put('/metadata-mappings/:id/default',async c=>{
  const {panelId,site,revision}=z.object({panelId:z.string().min(1),site:z.string(),revision:z.number().int().positive()}).strict().parse(await boundedJson(c.req.raw));
  if(site!=='local'&&!sourceCatalog.some(entry=>entry.id===site))hold('Unknown source website.');
  const profile=await metadataMappingSnapshot(c.env,panelId,c.req.param('id'));
  if(!mappingCoversSite(profile,site==='local'?'JableTV':site))hold('This mapping does not cover that source.');
  const result=await c.env.DB.prepare(`INSERT INTO metadata_site_defaults(panel_id,site,profile_id)
    SELECT panel_id,?,id FROM metadata_mapping_profiles WHERE id=? AND panel_id=? AND revision=?
    ON CONFLICT(panel_id,site) DO UPDATE SET profile_id=excluded.profile_id RETURNING profile_id`)
    .bind(site,profile.id,panelId,revision).first();
  if(!result)hold('This mapping changed. Refresh the map before assigning it.');
  return c.json({ok:true});
});
// Defaults are routing state. Never copy them into an immutable job snapshot.
const assignmentRequest=z.array(z.string().min(1).max(100)).max(sourceCatalog.length+1).optional();
const draft=metadataMappingDefinition.safeExtend({assignIfEmpty:assignmentRequest});
const createMapping=draft.safeExtend({creationId:z.uuid().optional()});
const updateMapping=draft.safeExtend({revision:z.number().int().positive()});
async function saveMapping(env:Env,input:unknown,existingId?:string){
  const value=existingId?{...updateMapping.parse(input),creationId:undefined}:{...createMapping.parse(input),revision:undefined};
  const {revision,creationId,assignIfEmpty=[],...definition}=value;
  const sites=[...sourceCatalog.map(item=>item.id),'local'].filter(site=>mappingCoversSite(definition,site));
  if(assignIfEmpty.some(site=>!sites.includes(site)))hold('Choose only source websites this mapping covers.');
  const id=existingId??creationId??crypto.randomUUID();
  if(existingId){
    const watcher=await env.DB.prepare(`SELECT provider FROM watchers WHERE metadata_mapping_id=?
      AND provider NOT IN (SELECT jsonb_array_elements_text(?::jsonb)) LIMIT 1`).bind(id,JSON.stringify(sites)).first();
    if(watcher)hold('A watcher still uses this mapping for a website you removed. Reassign it before saving.');
  }
  await validateLive(env,definition);
  const write=existingId
    ? 'UPDATE metadata_mapping_profiles SET name=?,definition=?::jsonb,revision=revision+1,updated_at=? WHERE id=? AND panel_id=? AND revision=?'
    : 'INSERT INTO metadata_mapping_profiles(id,panel_id,name,definition,created_at,updated_at) VALUES(?,?,?,?::jsonb,?,?) ON CONFLICT(id) DO NOTHING';
  const params=existingId
    ? [value.name,JSON.stringify(definition),now(),id,value.panelId,revision!]
    : [id,value.panelId,value.name,JSON.stringify(definition),now(),now()];
  // Both modifications depend on the optimistic write succeeding. Concurrent
  // assignments always win over an automatic assignment from this editor.
  const changed=await env.DB.prepare(`WITH saved AS (${write} RETURNING id,panel_id,revision),
    removed AS (DELETE FROM metadata_site_defaults d USING saved s WHERE d.profile_id=s.id
      AND d.site NOT IN (SELECT jsonb_array_elements_text(?::jsonb))),
    assigned AS (INSERT INTO metadata_site_defaults(panel_id,site,profile_id)
      SELECT panel_id,requested.site,id FROM saved CROSS JOIN jsonb_array_elements_text(?::jsonb) requested(site)
      ON CONFLICT(panel_id,site) DO NOTHING)
    SELECT revision FROM saved`).bind(...params,JSON.stringify(sites),JSON.stringify(assignIfEmpty)).first<{revision:number}>();
  // A response may disappear after COMMIT. The same creation token with the
  // same definition is a replay, never a second profile or a new assignment.
  if(!changed&&creationId){
    const first=await env.DB.prepare('SELECT revision FROM metadata_mapping_profiles WHERE id=? AND panel_id=? AND definition=?::jsonb')
      .bind(id,value.panelId,JSON.stringify(definition)).first<{revision:number}>();
    if(first)return {...definition,id,revision:first.revision};
  }
  if(!changed)hold('This mapping changed in another session. Reload before saving, or save your draft as a copy.');
  return {...definition,id,revision:changed.revision};
}
metadataMappingRoutes.post('/metadata-mappings',async c=>c.json({profile:await saveMapping(c.env,await boundedJson(c.req.raw,98304))},201));
metadataMappingRoutes.put('/metadata-mappings/:id',async c=>c.json({profile:await saveMapping(c.env,await boundedJson(c.req.raw,98304),c.req.param('id'))}));
metadataMappingRoutes.delete('/metadata-mappings/:id',async c=>{
  const value=z.object({revision:z.number().int().positive()}).strict().parse(await boundedJson(c.req.raw));
  if(await c.env.DB.prepare('SELECT id FROM watchers WHERE metadata_mapping_id=? LIMIT 1').bind(c.req.param('id')).first())hold('This mapping is selected by a watcher. Choose another mapping there before deleting.');
  if(await c.env.DB.prepare("SELECT id FROM transfer_configurations WHERE EXISTS(SELECT 1 FROM metadata_mapping_profiles m WHERE m.id=? AND transfer_configurations.settings->'metadataMappingIds' @> jsonb_build_object(m.panel_id,?::text)) LIMIT 1").bind(c.req.param('id'),c.req.param('id')).first())hold('This mapping is selected by a transfer configuration. Choose another mapping there before deleting.');
  let changed;
  try{changed=await c.env.DB.prepare('DELETE FROM metadata_mapping_profiles WHERE id=? AND revision=? RETURNING id').bind(c.req.param('id'),value.revision).first();}catch(error){if((error as {code?:string}).code==='23503')hold('This mapping is still in use. Reassign it before deleting.');throw error;}
  if(!changed)hold('This mapping changed. Reload before deleting.');return c.json({ok:true});
});
