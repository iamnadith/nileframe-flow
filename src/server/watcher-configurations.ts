import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import {sourceCatalog} from '../lib/source-catalog';
import {sourceQualityInput} from '../lib/source-quality';
import {mappingCoversSite} from '../lib/metadata-platforms';
import {boundedJson,now} from './security';
import {metadataMappingSnapshot} from './metadata-mappings';
import type {ContextEnv,Env} from './types';
import {panelScope} from './member-routes';

// Keep worker leases and private runner identities out of member responses.
export const memberWatcherFields='id,name,provider,category,panel_id,enabled,baseline,interval_minutes,created_at,last_scan,next_scan,scan_error,metadata_mapping_id,quality';

export const watcherConfigurationInput=z.object({
  name:z.string().trim().min(1).max(100),panelId:z.string().min(1).max(200),
  intervalMinutes:z.number().int().min(15).max(10080),quality:sourceQualityInput.default('highest'),
  undatedArrivals:z.boolean().default(false),
  sites:z.array(z.object({provider:z.string().min(1).max(100),categoryMode:z.enum(['all','selected']),
    categories:z.array(z.string().trim().min(1).max(200)).max(2000),metadataMappingId:z.uuid()}).strict()).min(1).max(40),
}).strict().superRefine((value,ctx)=>{
  if(new Set(value.sites.map(site=>site.provider)).size!==value.sites.length)ctx.addIssue({code:'custom',message:'Select each platform once.',path:['sites']});
  for(const site of value.sites){
    if(site.categoryMode==='selected'&&!site.categories.length)ctx.addIssue({code:'custom',message:'Select at least one category per platform.',path:['sites']});
    if(new Set(site.categories).size!==site.categories.length)ctx.addIssue({code:'custom',message:'Select each category once.',path:['sites']});
  }
});
type Settings=z.infer<typeof watcherConfigurationInput>;
type Target={id:string;provider:string;category:string;metadataMappingId:string};
function conflict(message:string):never{throw new HTTPException(409,{message});}

export async function watcherConfigurationTargets(env:Env,settings:Settings):Promise<Target[]>{
  if(!await env.DB.prepare('SELECT id FROM panels WHERE id=? AND enabled=1').bind(settings.panelId).first())conflict('Choose an accessible destination panel.');
  const targets:Target[]=[];
  for(const selection of settings.sites){
    const site=sourceCatalog.find(site=>site.id===selection.provider);
    if(!site?.available||!site.watchable)throw new HTTPException(400,{message:site?.availabilityReason??'Choose a supported watcher platform.'});
    const mapping=await metadataMappingSnapshot(env,settings.panelId,selection.metadataMappingId);
    if(!mappingCoversSite(mapping,site.id))conflict('Choose a metadata preset that covers '+site.name+'.');
    const staticTargets=site.groups.flatMap(group=>group.targets).filter(target=>target.id!=='feed:performer');
    let dynamic:{id:string}[]=[];
    if(site.dynamicCategories){
      const cached=await env.DB.prepare("SELECT items FROM source_pages WHERE provider=? AND category='__categories__' AND status='ready' AND fetched_at>? ORDER BY fetched_at DESC LIMIT 1")
        .bind(site.id,now()-86400).first<{items:string}>();
      if(cached){const parsed=z.array(z.object({id:z.string().min(1).max(200)})).safeParse(JSON.parse(cached.items));if(parsed.success)dynamic=parsed.data;}
    }
    const categories=selection.categoryMode==='all'
      ?site.dynamicCategories?dynamic.map(row=>row.id):(()=>{const rows=site.groups.filter(group=>/categor/i.test(group.id)).flatMap(group=>group.targets);return(rows.length?rows:staticTargets).map(row=>row.id);})()
      :selection.categories;
    if(!categories.length)conflict('Load the current '+site.name+' categories before saving All categories.');
    const verified=new Set([...staticTargets,...dynamic].map(row=>row.id));
    if(categories.some(id=>!verified.has(id)))throw new HTTPException(400,{message:'Refresh '+site.name+' categories and select available entries.'});
    for(const category of new Set(categories))targets.push({id:crypto.randomUUID(),provider:site.id,category,metadataMappingId:selection.metadataMappingId});
  }
  if(targets.length>4000)throw new HTTPException(400,{message:'Choose at most 4000 category targets per configuration.'});
  return targets;
}
export async function watcherMutation<T>(work:()=>Promise<T>):Promise<T>{
  try{return await work();}catch(error){
    const code=(error as {code?:string}).code,message=(error as Error).message;
    if(code==='P0001'&&/^watcher_(?:not_found|configuration_owned|mapping_required|stopped|scan_active|target_owned|configuration_changed|adoption_changed|control_invalid|mapping_unavailable|panel_unavailable)$/.test(message)){
      if(message==='watcher_not_found')throw new HTTPException(404,{message:'Watcher not found.'});
      if(message==='watcher_configuration_owned')conflict('Edit or control the parent watcher configuration. Individual targets cannot be changed separately.');
      if(message==='watcher_mapping_required')conflict('Choose a metadata preset before starting this watcher.');
      if(message==='watcher_stopped')conflict('Start this watcher configuration before scanning.');
      if(message==='watcher_scan_active')conflict('A watcher scan is active. Stop this configuration before editing or starting another scan.');
      if(message==='watcher_target_owned')conflict('A selected target already belongs to another watcher. Edit or adopt that existing watcher.');
      conflict('This watcher configuration, destination or preset changed. Reload before saving.');
    }
    if(code==='23505'||code==='23503')conflict('A selected target or preset changed or already belongs to another watcher. Refresh the list.');
    throw error;
  }
}
export const watcherConfigurationRoutes=new Hono<ContextEnv>();
watcherConfigurationRoutes.get('/watcher-configurations',async c=>{
  const configScope=panelScope(c,"c.settings->>'panelId'"),watcherScope=panelScope(c,'w.panel_id');
  // A configuration can retain inactive targets from a previous destination.
  // Filter those independently from the currently selected panel.
  const [configurations,legacy]=await c.env.DB.batch([
    c.env.DB.prepare(`SELECT c.*,coalesce((SELECT jsonb_agg(jsonb_build_object('watcherId',w.id,'provider',w.provider,'category',w.category,
      'active',t.active,'baseline',w.baseline,'arrivalBaseline',t.first_page_urls IS NOT NULL,'enabled',w.enabled,'lastScan',w.last_scan,'nextScan',w.next_scan,'scanError',w.scan_error)
      ORDER BY w.provider,w.category) FROM watcher_configuration_targets t JOIN watchers w ON w.id=t.watcher_id
      WHERE t.configuration_id=c.id ${watcherScope.sql}),'[]'::jsonb) AS targets FROM watcher_configurations c WHERE true ${configScope.sql} ORDER BY c.updated_at DESC,c.id`).bind(...watcherScope.values,...configScope.values),
    c.env.DB.prepare(`SELECT ${c.get('member')?memberWatcherFields:'w.*'} FROM watchers w
      WHERE NOT EXISTS(SELECT 1 FROM watcher_configuration_targets t WHERE t.watcher_id=w.id)${watcherScope.sql}
      ORDER BY w.created_at DESC,w.id`).bind(...watcherScope.values),
  ]);
  return c.json({configurations:configurations.results,legacy:legacy.results});
});
watcherConfigurationRoutes.post('/watcher-configurations',async c=>{
  const {adoptWatcherId,...settings}=watcherConfigurationInput.safeExtend({adoptWatcherId:z.string().min(1).max(200).optional()}).parse(await boundedJson(c.req.raw));
  const targets=await watcherConfigurationTargets(c.env,settings),id=crypto.randomUUID();
  const saved=await watcherMutation(()=>c.env.DB.prepare('SELECT flow_save_watcher_configuration(?,NULL,?::jsonb,?::jsonb,?,?) AS revision')
    .bind(id,JSON.stringify(settings),JSON.stringify(targets),adoptWatcherId??null,now()).first<{revision:number}>());
  return c.json({id,revision:saved!.revision},201);
});
watcherConfigurationRoutes.put('/watcher-configurations/:id',async c=>{
  const {revision,...settings}=watcherConfigurationInput.safeExtend({revision:z.number().int().positive()}).parse(await boundedJson(c.req.raw));
  const targets=await watcherConfigurationTargets(c.env,settings);
  const saved=await watcherMutation(()=>c.env.DB.prepare('SELECT flow_save_watcher_configuration(?,?,?::jsonb,?::jsonb,NULL,?) AS revision')
    .bind(c.req.param('id'),revision,JSON.stringify(settings),JSON.stringify(targets),now()).first<{revision:number}>());
  return c.json({id:c.req.param('id'),revision:saved!.revision});
});
watcherConfigurationRoutes.post('/watcher-configurations/:id/control',async c=>{
  const {revision,operation}=z.object({revision:z.number().int().positive(),operation:z.enum(['start','stop','scan'])}).strict().parse(await boundedJson(c.req.raw));
  if(operation!=='stop'){
    const config=await c.env.DB.prepare('SELECT settings FROM watcher_configurations WHERE id=? AND revision=?').bind(c.req.param('id'),revision).first<{settings:Settings}>();
    if(!config)conflict('This watcher configuration changed. Refresh it.');
    // Check destination/preset availability without re-expanding saved All
    // targets. Refreshing category membership is an explicit configuration edit.
    for(const site of config.settings.sites){
      const mapping=await metadataMappingSnapshot(c.env,config.settings.panelId,site.metadataMappingId);
      if(!mappingCoversSite(mapping,site.provider))conflict('A metadata preset no longer covers a selected platform. Edit this configuration.');
    }
    if(!await c.env.DB.prepare('SELECT id FROM panels WHERE id=? AND enabled=1').bind(config.settings.panelId).first())conflict('Choose an accessible destination panel.');
  }
  const saved=await watcherMutation(()=>c.env.DB.prepare('SELECT flow_control_watcher_configuration(?,?,?,?) AS revision')
    .bind(c.req.param('id'),revision,operation,now()).first<{revision:number}>());
  return c.json({ok:true,revision:saved!.revision});
});
