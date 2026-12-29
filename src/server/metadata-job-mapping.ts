import {HTTPException} from 'hono/http-exception';
import {Hono} from 'hono';
import {z} from 'zod';
import {metadataMappingSnapshot,metadataMappingSnapshotInput} from './metadata-mappings';
import {nativeJavSource,sourceMetadataProvider,sourceMetadataForUrl} from './metadata-source';
import {boundedJson,now} from './security';
import {queueInitialMetadata} from './metadata-preferences';
import type {Env,ContextEnv} from './types';
import {metadataPlatformForUrl} from '../lib/metadata-platforms';
import type {MetadataMappingSnapshot} from './metadata-mappings';
import {configurationPresetId,configurationSourceSite,type TransferConfigurationSettings} from '../lib/transfer-configuration';

export function assertMappingSource(snapshot:MetadataMappingSnapshot,sourceUrl:string){
  if(snapshot.platforms&&(/^https:\/\/(?:www[.])?(?:hanime1[.]me|huangguoai[.]com)\//.test(sourceUrl)||!snapshot.platforms.includes(metadataPlatformForUrl(sourceUrl))))throw new HTTPException(409,{message:'Choose a metadata preset that covers this source website.'});
}

/** Result-side enforcement accompanies worker negotiation; it is not trust in a header. */
export function candidateMatchesMapping(snapshot:unknown,value:{provider:string;patch:Record<string,unknown>;provenance:Record<string,{provider:string;sourceUrl?:string}>},sourceUrl:string){
  if(snapshot===null||snapshot===undefined)return true; // Existing legacy work has no authored provider restriction.
  const parsed=metadataMappingSnapshotInput.safeParse(snapshot);if(!parsed.success)return false;
  const selected=parsed.data;
  const ownSource=sourceMetadataForUrl(sourceUrl);
  if(selected.system==='source'||selected.system==='by-source'&&ownSource)return sourceMetadataProvider(value.provider);
  if(sourceMetadataProvider(value.provider))return false;
  if(value.provider!=='multi-source'&&!selected.providers.includes(value.provider as typeof selected.providers[number]))return false;
  return Object.keys(value.patch).every(field=>!value.provenance[field]||nativeJavSource(sourceUrl,value.provenance[field].provider,value.provenance[field].sourceUrl)||selected.providers.includes(value.provenance[field].provider as typeof selected.providers[number]));
}

/** Resolve operator intent once and persist the full authored definition. */
export async function jobMetadataMapping(env:Env,input:{panelId:string;configurationId?:string;configurationRevision?:number;metadataMappingId?:string;sourceUrl?:string},watcherId:string|null=null){
  let selected=input.metadataMappingId;
  if(input.configurationId){
    const configuration=await env.DB.prepare('SELECT settings,revision FROM transfer_configurations WHERE id=?').bind(input.configurationId).first<{settings:TransferConfigurationSettings;revision:number}>();
    if(!configuration||!configuration.settings.panelIds.includes(input.panelId))throw new HTTPException(409,{message:'Choose a destination saved in this transfer configuration.'});
    if(input.configurationRevision!==undefined&&configuration.revision!==input.configurationRevision)throw new HTTPException(409,{message:'This transfer configuration changed. Reload it before queuing.'});
    const site=input.sourceUrl?configurationSourceSite(input.sourceUrl):undefined;
    if(input.sourceUrl&&(!site||configuration.settings.sites.length&&!configuration.settings.sites.includes(site)))throw new HTTPException(409,{message:'Choose a source saved in this transfer configuration.'});
    const saved=configurationPresetId(configuration.settings,input.panelId,site);
    if(selected&&saved!==selected)throw new HTTPException(409,{message:'The selected metadata mapping differs from this configuration. Reload it before queuing.'});
    selected=saved;
  }
  if(watcherId){
    const watcher=await env.DB.prepare('SELECT metadata_mapping_id,panel_id FROM watchers WHERE id=?').bind(watcherId).first<{metadata_mapping_id:string|null;panel_id:string}>();
    if(!watcher||watcher.panel_id!==input.panelId)throw new HTTPException(409,{message:'The watcher destination changed.'});
    if(selected&&selected!==watcher.metadata_mapping_id)throw new HTTPException(409,{message:'The watcher metadata mapping changed.'});
    selected=watcher.metadata_mapping_id??undefined;
  }
  const site=input.sourceUrl===''?'local':input.sourceUrl?configurationSourceSite(input.sourceUrl):undefined;
  if(site&&!input.configurationId&&(!selected||watcherId)){
    const assigned=await env.DB.prepare('SELECT profile_id FROM metadata_site_defaults WHERE panel_id=? AND site=?').bind(input.panelId,site).first<{profile_id:string}>();
    if(assigned)selected=assigned.profile_id;
  }
  if(!selected)throw new HTTPException(409,{message:'mapping_required: Choose a metadata mapping preset for this destination.'});
  const snapshot=await metadataMappingSnapshot(env,input.panelId,selected);
  if(input.sourceUrl!==undefined)assertMappingSource(snapshot,input.sourceUrl);
  return snapshot;
}

export const metadataJobMappingRoutes=new Hono<ContextEnv>();
metadataJobMappingRoutes.get('/jobs/:id/metadata-mapping',async c=>{
  const job=await c.env.DB.prepare('SELECT panel_id,source_url,metadata_version,metadata_mapping_revision,metadata_mapping_snapshot AS snapshot FROM jobs WHERE id=? AND panel_deleted_at=0').bind(c.req.param('id')).first<{source_url:string;panel_id:string;metadata_version:number;metadata_mapping_revision:number;snapshot:unknown}>();
  if(!job)throw new HTTPException(404,{message:'Media not found.'});
  const {source_url,...details}=job;
  return c.json({...details,site:configurationSourceSite(source_url)??'local'});
});
metadataJobMappingRoutes.put('/jobs/:id/metadata-mapping',async c=>{
  const input=z.object({metadataMappingId:z.uuid(),expectedVersion:z.number().int().nonnegative(),expectedMappingRevision:z.number().int().nonnegative()}).strict().parse(await boundedJson(c.req.raw));
  const job=await c.env.DB.prepare('SELECT panel_id,source_url FROM jobs WHERE id=? AND panel_deleted_at=0').bind(c.req.param('id')).first<{panel_id:string;source_url:string}>();
  if(!job)throw new HTTPException(404,{message:'Media not found.'});
  const snapshot=await metadataMappingSnapshot(c.env,job.panel_id,input.metadataMappingId);
  assertMappingSource(snapshot,job.source_url);
  // A snapshot change is explicit editorial intent. Running claims may finish
  // only against their original version; no file identity or progress changes.
  const result=await c.env.DB.batch([
    c.env.DB.prepare('SELECT id FROM metadata_tasks WHERE job_id=? FOR UPDATE').bind(c.req.param('id')),
    c.env.DB.prepare(`UPDATE jobs SET metadata_mapping_snapshot=?::jsonb,metadata_mapping_revision=metadata_mapping_revision+1,
      metadata_version=CASE WHEN metadata_version>0 THEN metadata_version+1 ELSE 0 END,
      metadata_status=CASE WHEN metadata_version>0 THEN 'approved' ELSE 'pending' END,
      status=CASE WHEN media_id IS NOT NULL AND status IN ('completed','failed','blocked') THEN 'queued' ELSE status END,
      attempts=CASE WHEN media_id IS NOT NULL AND status IN ('completed','failed','blocked') THEN 0 ELSE attempts END,available_at=?,
      updated_at=? WHERE id=? AND panel_deleted_at=0 AND metadata_version=? AND metadata_mapping_revision=?
      AND NOT EXISTS(SELECT 1 FROM metadata_tasks WHERE job_id=jobs.id AND status IN ('running','scoped_running') AND lease_until>?)
      RETURNING metadata_version`).bind(JSON.stringify(snapshot),now(),now(),c.req.param('id'),input.expectedVersion,input.expectedMappingRevision,now()),
  ]);
  if(!result[1].meta.changes)throw new HTTPException(409,{message:'This media changed or a lookup is active. Refresh it before changing the mapping.'});
  await queueInitialMetadata(c.env,c.req.param('id'));
  return c.json({ok:true,snapshot});
});
