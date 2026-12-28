import {mappingCoversSite} from '../lib/metadata-platforms';
import {configurationPresetId,type TransferConfigurationSettings} from '../lib/transfer-configuration';
import {Hono} from 'hono';
import {z} from 'zod';
import {sourceQualityInput} from '../lib/source-quality';
import {HTTPException} from 'hono/http-exception';
import {boundedJson,now} from './security';
import {metadataMappingSnapshot,type MetadataMappingSnapshot} from './metadata-mappings';
import {sourceCatalog} from '../lib/source-catalog';
import type {ContextEnv,Env} from './types';
const presetMap=z.record(z.string().min(1).max(200),z.uuid());
export const transferConfigurationInput=z.object({name:z.string().trim().min(1).max(120),settings:z.object({
  siteMode:z.enum(['selected','ask']),sites:z.array(z.string()).max(20),
  quality:z.union([z.literal('ask'),sourceQualityInput]),
  panelIds:z.array(z.string().min(1).max(200)).min(1).max(50),metadataMappingIds:presetMap.optional(),
  metadataMappingIdsBySite:z.record(z.string().min(1).max(100),presetMap).optional(),
  sourceTargets:z.record(z.string().min(1).max(100),z.object({categoryMode:z.enum(['all','selected']),categories:z.array(z.string().min(1).max(200)).max(2000)}).strict()).optional(),
}).superRefine((value,ctx)=>{
  if(new Set(value.sites).size!==value.sites.length||new Set(value.panelIds).size!==value.panelIds.length)ctx.addIssue({code:'custom',message:'Select each source and destination once.'});
  if(value.siteMode==='selected'&&!value.sites.length)ctx.addIssue({code:'custom',message:'Select at least one site.',path:['sites']});
  const known=(id:string)=>sourceCatalog.some(site=>site.id===id&&site.available);
  if(value.sites.some(id=>!known(id)))ctx.addIssue({code:'custom',message:'Choose an enabled site.',path:['sites']});
  if(Object.keys(value.metadataMappingIds??{}).some(id=>!value.panelIds.includes(id)))ctx.addIssue({code:'custom',message:'A preset destination is not selected.',path:['metadataMappingIds']});
  const matrix=value.metadataMappingIdsBySite??{},targets=value.sourceTargets??{};
  if(Object.keys(matrix).length>20||Object.keys(targets).length>20)ctx.addIssue({code:'custom',message:'Choose at most20 source platforms.'});
  for(const [site,panels] of Object.entries(matrix)){
    if(!known(site)||value.sites.length&&!value.sites.includes(site))ctx.addIssue({code:'custom',message:'A preset source is not selected.',path:['metadataMappingIdsBySite',site]});
    if(Object.keys(panels).some(panel=>!value.panelIds.includes(panel)))ctx.addIssue({code:'custom',message:'A preset destination is not selected.',path:['metadataMappingIdsBySite',site]});
  }
  for(const [site,target] of Object.entries(targets)){
    if(!known(site)||value.sites.length&&!value.sites.includes(site))ctx.addIssue({code:'custom',message:'A category source is not selected.',path:['sourceTargets',site]});
    if(target.categoryMode==='selected'&&!target.categories.length)ctx.addIssue({code:'custom',message:'Select a category or choose All categories.',path:['sourceTargets',site]});
    if(new Set(target.categories).size!==target.categories.length)ctx.addIssue({code:'custom',message:'Select each category once.',path:['sourceTargets',site]});
  }
})});
export async function requireTransferConfiguration(env:Env,id?:string){
  if(id&&!await env.DB.prepare('SELECT id FROM transfer_configurations WHERE id=?').bind(id).first())throw new HTTPException(409,{message:'This transfer configuration no longer exists. Refresh Transfers.'});
}
export async function linkConfigurationJob(env:Env,id:string|undefined,jobId:string){
  if(id)await env.DB.prepare('INSERT INTO transfer_configuration_jobs(configuration_id,job_id) VALUES(?,?) ON CONFLICT DO NOTHING').bind(id,jobId).run();
}
type PresetLink={panel_id:string;profile_id:string};
async function checkSettings(env:Env,settings:TransferConfigurationSettings):Promise<PresetLink[]>{
  const panels=(await env.DB.prepare('SELECT id FROM panels WHERE enabled=1').all<{id:string}>()).results;
  if(settings.panelIds.some(id=>!panels.some(panel=>panel.id===id)))throw new HTTPException(409,{message:'Choose connected destination panels.'});
  const profiles=new Map<string,MetadataMappingSnapshot>(),links=new Map<string,PresetLink>();
  async function snapshot(panelId:string,id:string){
    const key=panelId+':'+id;
    if(!profiles.has(key))profiles.set(key,await metadataMappingSnapshot(env,panelId,id));
    links.set(key,{panel_id:panelId,profile_id:id});return profiles.get(key)!;
  }
  const selected=new Map<string,[string,string]>();
  for(const [panelId,id] of Object.entries(settings.metadataMappingIds??{}))selected.set(panelId+':'+id,[panelId,id]);
  for(const presets of Object.values(settings.metadataMappingIdsBySite??{}))for(const [panelId,id] of Object.entries(presets))selected.set(panelId+':'+id,[panelId,id]);
  const entries=[...selected.values()];
  // Deduplicate reused presets and bound discovery to four in-flight reads.
  // A large configuration must not produce a burst against connected Panels.
  for(let index=0;index<entries.length;index+=4)await Promise.all(entries.slice(index,index+4).map(([panel,id])=>snapshot(panel,id)));
  const candidates=settings.sites.length?settings.sites:sourceCatalog.filter(site=>site.available).map(site=>site.id);
  const covered:string[]=[];
  for(const site of candidates){
    let valid=true;
    for(const panelId of settings.panelIds){
      const id=configurationPresetId(settings,panelId,site),profile=id?profiles.get(panelId+':'+id):undefined;
      if(!profile||!mappingCoversSite(profile,site)){valid=false;break;}
    }
    if(valid)covered.push(site);
    else if(settings.sites.length)throw new HTTPException(409,{message:'Choose a covering metadata preset for '+site+' at every destination.'});
  }
  if(!covered.length)throw new HTTPException(409,{message:'Choose presets that cover a configured source for every destination.'});
  for(const [provider,target] of Object.entries(settings.sourceTargets??{})){
    if(!covered.includes(provider))throw new HTTPException(409,{message:'Choose a covering preset before configuring source categories.'});
    if(target.categoryMode==='all')continue;
    const site=sourceCatalog.find(site=>site.id===provider)!;
    const valid=new Set(site.groups.flatMap(group=>group.targets.map(target=>target.id)).filter(id=>id!=='feed:performer'));
    if(site.dynamicCategories){
      const cached=await env.DB.prepare("SELECT items FROM source_pages WHERE provider=? AND category='__categories__' AND status='ready' AND fetched_at>? ORDER BY fetched_at DESC LIMIT 1")
        .bind(provider,now()-86400).first<{items:string}>();
      if(cached){try{const rows=z.array(z.object({id:z.string()})).parse(JSON.parse(cached.items));for(const row of rows)valid.add(row.id);}catch{/* Invalid cache is not evidence of a category. */}}
    }
    if(target.categories.some(category=>!valid.has(category)))throw new HTTPException(409,{message:'Refresh '+site.name+' categories and select available entries.'});
  }
  return [...links.values()];
}
export const transferConfigurationRoutes=new Hono<ContextEnv>();
transferConfigurationRoutes.get('/transfer-configurations',async c=>c.json({configurations:(await c.env.DB.prepare(`SELECT c.*,coalesce((SELECT jsonb_agg(j.job_id ORDER BY j.job_id) FROM transfer_configuration_jobs j WHERE j.configuration_id=c.id),'[]'::jsonb) AS "jobIds" FROM transfer_configurations c ORDER BY c.updated_at DESC,c.id`).all()).results}));
transferConfigurationRoutes.post('/transfer-configurations',async c=>{
  const value=transferConfigurationInput.parse(await boundedJson(c.req.raw,128000)),links=await checkSettings(c.env,value.settings),id=crypto.randomUUID();
  try{await c.env.DB.batch([
    c.env.DB.prepare('INSERT INTO transfer_configurations(id,name,settings,created_at,updated_at) VALUES(?,?,?::jsonb,?,?)').bind(id,value.name,JSON.stringify(value.settings),now(),now()),
    c.env.DB.prepare('INSERT INTO transfer_configuration_metadata_mappings(configuration_id,panel_id,profile_id) SELECT ?,panel_id,profile_id FROM jsonb_to_recordset(?::jsonb) AS links(panel_id text,profile_id text)').bind(id,JSON.stringify(links)),
  ]);}catch(error){if((error as {code?:string}).code==='23503')throw new HTTPException(409,{message:'A selected metadata mapping changed. Refresh this configuration.'});throw error;}
  return c.json({id},201);
});
transferConfigurationRoutes.put('/transfer-configurations/:id',async c=>{
  const value=transferConfigurationInput.extend({revision:z.number().int().positive()}).parse(await boundedJson(c.req.raw,128000)),links=await checkSettings(c.env,value.settings);
  let row;
  try{row=await c.env.DB.prepare(`WITH updated AS (
    UPDATE transfer_configurations SET name=?,settings=?::jsonb,revision=revision+1,updated_at=? WHERE id=? AND revision=? RETURNING id
  ), removed AS (
    DELETE FROM transfer_configuration_metadata_mappings links USING updated WHERE links.configuration_id=updated.id RETURNING links.configuration_id
  ), inserted AS (
    INSERT INTO transfer_configuration_metadata_mappings(configuration_id,panel_id,profile_id)
    SELECT updated.id,entries.panel_id,entries.profile_id FROM updated CROSS JOIN jsonb_to_recordset(?::jsonb) AS entries(panel_id text,profile_id text)
      CROSS JOIN (SELECT count(*) FROM removed) cleared RETURNING configuration_id
  ) SELECT id FROM updated`).bind(value.name,JSON.stringify(value.settings),now(),c.req.param('id'),value.revision,JSON.stringify(links)).first();
  }catch(error){if((error as {code?:string}).code==='23503')throw new HTTPException(409,{message:'A selected metadata mapping changed. Refresh this configuration.'});throw error;}
  if(!row)throw new HTTPException(409,{message:'This configuration changed. Reload it before saving.'});
  return c.json({ok:true});
});
