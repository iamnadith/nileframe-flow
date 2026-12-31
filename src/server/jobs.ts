import {jobMetadataMapping} from './metadata-job-mapping';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import type { Env, Job } from './types';
import { DashboardAuthorizationError, destination, panelAuthorization, workerPanelEnabled } from './connections';
import { digest, now, random, externalJson } from './security';
import {referenceCode,normalizeReferenceCode} from '../lib/reference-code';
import {queueInitialMetadata} from './metadata-preferences';
import {sourceTransferCompatibleSql} from './source-protocol';
import {sourceQualityInput} from '../lib/source-quality';

const adapterPaths:Record<string,RegExp>={
  'www.porn00.org':/^\/video\/[A-Za-z0-9_\/-]+$/,
  'en8.pornhd8k.me':/^\/movies\/[A-Za-z0-9_.\/-]+$/,
  'fullporner.com':/^\/watch\/[A-Za-z0-9_\/-]+$/,
  'czechvideo.net':/^\/[A-Za-z0-9_\/-]+[.]html$/,
  'jav.guru':/^\/[0-9]+\/[A-Za-z0-9_-]+\/?$/,
};
const hosts=[...Object.keys(adapterPaths),'jable.tv','fs1.app','jablet.com','jablet.tv','supjav.com','missav.ws','missav.ai','missav.live','missav123.com','www.missav.ws','www.missav.ai','www.missav.live','www.missav123.com',
  'josporn.club','www.josporn.club','joysporn.com','www.joysporn.com','rexporn.pro','www.rexporn.pro','fullporn.to','www.fullporn.to','hqporner.com','www.hqporner.com','m.hqporner.com'];
export const qualityInput=sourceQualityInput;
export const jobInput=z.object({sourceUrl:z.string().url().max(2048),panelId:z.string().min(1).max(200),title:z.string().trim().min(1).max(200),
  configurationId:z.uuid().optional(),configurationRevision:z.number().int().positive().optional(),metadataMappingId:z.uuid().optional(),referenceCode:z.string().trim().max(255).default(''),quality:qualityInput.default('highest')});
export function sourceUrl(value: string, env: Env) {
  const url=new URL(value);
  if(adapterPaths[url.hostname]&&(url.search||!adapterPaths[url.hostname].test(url.pathname)))throw new HTTPException(400,{message:'Choose a provider video detail page.'});
  if(url.username || url.password || url.hash || url.port || url.protocol!=='https:' || !hosts.includes(url.hostname)) {
    if(!(env.ALLOW_LOOPBACK==='true' && url.protocol==='http:' && ['127.0.0.1','localhost'].includes(url.hostname) && !url.username && !url.password && !url.hash))
      throw new HTTPException(400,{message:'Choose a supported HTTPS video URL.'});
  }
  return url.href;
}
export async function pinJobConfiguration(env:Env,input:{configurationId?:string;configurationRevision?:number}){
  if(!input.configurationId)return undefined;
  const row=await env.DB.prepare('SELECT revision FROM transfer_configurations WHERE id=?').bind(input.configurationId).first<{revision:number}>();
  if(!row||input.configurationRevision!==undefined&&input.configurationRevision!==row.revision)throw new HTTPException(409,{message:'This transfer configuration changed. Reload before adding files.'});
  return row.revision;
}
export async function createJob(env: Env, input: z.infer<typeof jobInput>, watcherId: string|null=null,scanHash:string|null=null) {
  input={...input,configurationRevision:await pinJobConfiguration(env,input)};
  const source=new URL(input.sourceUrl),providerHost=source.hostname.replace(/^www[.]/,'');
  if(['en8.pornhd8k.me','czechvideo.net','jav.guru'].includes(providerHost))throw new HTTPException(409,{message:'External playback only.'});
  const customSource=['porn00.org','fullporner.com','josporn.club','joysporn.com','rexporn.pro','fullporn.to','hqporner.com','m.hqporner.com'].includes(providerHost);
  input={...input,referenceCode:customSource?input.referenceCode.trim():referenceCode(input.referenceCode,input.sourceUrl,input.title)};
  if(['hqporner.com','m.hqporner.com'].includes(providerHost)&&
    (!/^\/hdporn\/[0-9]+-[a-zA-Z0-9_-]+[.]html$/.test(source.pathname)||source.search))
    throw new HTTPException(400,{message:'Choose an HQPorner video detail URL.'});
  const panel=await env.DB.prepare('SELECT id FROM panels WHERE id=? AND enabled=1').bind(input.panelId).first();
  if(!panel) throw new HTTPException(409,{message:'Choose a connected, accessible panel.'});
  const url=sourceUrl(input.sourceUrl,env), sourceKey=await digest(url), id=crypto.randomUUID();
  const mapping=await jobMetadataMapping(env,input,watcherId);
  const [configGuard,watcherGuard,,selected]=await env.DB.batch([
    env.DB.prepare('SELECT id FROM transfer_configurations WHERE id=? AND revision=? FOR SHARE').bind(input.configurationId??null,input.configurationRevision??null),
    env.DB.prepare('SELECT id FROM watchers WHERE id=? AND enabled=1 AND scan_token=? AND scan_until>? FOR SHARE').bind(watcherId,scanHash,now()),
    env.DB.prepare(`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,reference_code,panel_id,watcher_id,metadata_mapping_snapshot,available_at,created_at,updated_at)
    SELECT ?,?,?,?,?,?,?,?,?,?,?::jsonb,?,?,? WHERE (?::text IS NULL OR EXISTS(
      SELECT 1 FROM watchers WHERE id=? AND enabled=1 AND scan_token=? AND scan_until>?))
      AND (?::text IS NULL OR EXISTS(SELECT 1 FROM transfer_configurations WHERE id=? AND revision=?))
    ON CONFLICT(source_key,quality,panel_id) DO NOTHING`)
    .bind(id,crypto.randomUUID(),crypto.randomUUID(),sourceKey,url,input.quality,input.title,input.referenceCode,input.panelId,watcherId,JSON.stringify(mapping),now(),now(),now(),watcherId,watcherId,scanHash,now(),input.configurationId??null,input.configurationId??null,input.configurationRevision??null),
    env.DB.prepare('SELECT * FROM jobs WHERE source_key=? AND quality=? AND panel_id=?').bind(sourceKey,input.quality,input.panelId),
    env.DB.prepare(`INSERT INTO transfer_configuration_jobs(configuration_id,job_id)
      SELECT c.id,j.id FROM transfer_configurations c CROSS JOIN jobs j WHERE c.id=? AND c.revision=?
      AND j.source_key=? AND j.quality=? AND j.panel_id=? ON CONFLICT DO NOTHING`)
      .bind(input.configurationId??null,input.configurationRevision??null,sourceKey,input.quality,input.panelId),
  ]);
  if(input.configurationId&&!configGuard.results.length||watcherId&&!watcherGuard.results.length)throw new HTTPException(409,{message:'This configuration or watcher changed before the file was queued. Reload and retry.'});
  let job=selected.results[0] as unknown as Job;
  if(!job) throw new HTTPException(409,{message:'This watcher stopped or the scan expired.'});
  if(job.id===id) await appendEvent(env,id,'queued',{assetId:job.asset_id,uploadId:job.upload_id},'created:'+id);
  if(job.id===id)await queueInitialMetadata(env,id);
  if(job.id!==id&&!job.reference_code&&input.referenceCode){
    try{job=await updateReferenceCode(env,job.id,input.referenceCode,job.metadata_version,'');}
    catch(error){
      const current=await env.DB.prepare('SELECT * FROM jobs WHERE id=?').bind(job.id).first<Job>();
      if(!(error instanceof HTTPException)||error.status!==409||!current||normalizeReferenceCode(current.reference_code)!==normalizeReferenceCode(input.referenceCode))throw error;
      job=current;
    }
  }
  return publicJob(job);
}
export async function updateReferenceCode(env:Env,id:string,code:string,version:number,previousCode?:string){
  const metadata=JSON.stringify({requestId:crypto.randomUUID(),referenceOnly:true});
  const [,changed]=await env.DB.batch([
    env.DB.prepare('SELECT id FROM metadata_tasks WHERE job_id=? FOR UPDATE').bind(id),
    env.DB.prepare(`UPDATE jobs SET reference_code=?,metadata=?,metadata_receipt=NULL,metadata_version=metadata_version+1,metadata_status='pending',
      status=CASE WHEN status='failed' AND error='panel_approval_required' THEN 'blocked' WHEN status IN ('completed','failed') THEN 'queued' ELSE status END,
      attempts=CASE WHEN status IN ('completed','failed') THEN 0 ELSE attempts END,available_at=?,updated_at=?
      WHERE id=? AND metadata_version=? AND (?::text IS NULL OR reference_code=?) RETURNING *`)
      .bind(code,metadata,now(),now(),id,version,previousCode??null,previousCode??null),
    env.DB.prepare(`INSERT INTO metadata_tasks(id,job_id,created_at,status) SELECT ?,id,?,'not_requested' FROM jobs WHERE id=? AND metadata=?
      ON CONFLICT(job_id) DO UPDATE SET status='not_requested',provider_scope=NULL,error=NULL,claim_hash=NULL,account_id=NULL,lease_until=NULL,attempts=0,next_retry_at=0,created_at=excluded.created_at`)
      .bind(crypto.randomUUID(),now(),id,metadata),
    env.DB.prepare("UPDATE metadata_candidates SET status='rejected' WHERE job_id=? AND EXISTS(SELECT 1 FROM jobs WHERE id=? AND metadata=?)")
      .bind(id,id,metadata),
  ]);
  if(!changed.meta.changes)throw new HTTPException(409,{message:'This asset changed. Refresh its metadata and retry.'});
  await appendEvent(env,id,'reference_code_updated',{referenceCode:code},crypto.randomUUID());
  return changed.results[0] as unknown as Job;
}
const internalJobFields=['claim_hash','cohort_repair_audit','cohort_lookup_hash','cohort_checked_at'] as const;
export function publicJob<T extends object>(job:T):Omit<T,typeof internalJobFields[number]> {
  const safe={...job};
  for(const key of internalJobFields)Reflect.deleteProperty(safe,key);
  return safe;
}
export async function appendEvent(env: Env, jobId: string, kind: string, data: unknown, dedupe: string) {
  await env.DB.prepare('INSERT INTO events(job_id,kind,data,dedupe,created_at) VALUES(?,?,?,?,?) ON CONFLICT(dedupe) DO NOTHING')
    .bind(jobId,kind,JSON.stringify(data),dedupe,now()).run();
}
// Registered media processing is observed by Flow, not by idle Actions runs.
export const workerTransferDue=`panel_deleted_at=0 AND ${workerPanelEnabled('transfer')} AND (media_id IS NULL OR stage NOT IN ('registered','processing','completed') OR (metadata_mapping_snapshot IS NOT NULL AND metadata_status<>'mapping_required' AND metadata_version>0 AND metadata_version<>metadata_synced_version AND NOT EXISTS(SELECT 1 FROM metadata_tasks review WHERE review.job_id=jobs.id AND review.require_review=1)))`;
export async function claimJob(env: Env, account: string, worker: string,sourceProtocol?:string) {
  // Let a healthy destination proceed when the first grant is no longer valid.
  const result=await reserveJob(env,account,worker,sourceProtocol);
  if(result!==undefined)return result;
  return await reserveJob(env,account,worker,sourceProtocol)??null;
}
async function reserveJob(env: Env,account:string,worker:string,sourceProtocol?:string){
  const claim=random(), hash=await digest(claim);
  // Serialize claim admission across worker hosts. Registered follow-up jobs
  // do not occupy a transfer slot; the limit follows currently leased transfer
  // credentials, including shared browse/transfer runners.
  const [,claimed]=await env.DB.batch([
    env.DB.prepare('SELECT pg_advisory_xact_lock(72814931)'),
    env.DB.prepare(`UPDATE jobs SET status='running',error=NULL,generation=generation+1,uploaded_bytes=CASE WHEN stage='uploading' THEN 0 ELSE uploaded_bytes END,claim_hash=?,worker_id=?,account_id=?,
    bytes=CASE WHEN stage IN ('queued','downloading') AND sha256 IS NULL THEN 0 ELSE bytes END,
    total_bytes=CASE WHEN stage IN ('queued','downloading') AND sha256 IS NULL THEN NULL ELSE total_bytes END,
    segments_done=NULL,segments_total=NULL,lease_until=?,attempts=attempts+1,updated_at=? WHERE id=(SELECT id FROM jobs
    WHERE ((status='queued' AND available_at<=?) OR (status='running' AND lease_until<?)) AND attempts<max_attempts AND ${workerTransferDue}
    AND (media_id IS NOT NULL OR (SELECT count(*) FROM jobs active WHERE active.media_id IS NULL
      AND active.status IN ('running','pause_requested','cancel_requested') AND active.lease_until>=?) < greatest(1,(
        SELECT count(*) FROM worker_credentials capacity
        JOIN accounts capacity_account ON capacity_account.id=capacity.account_id
        WHERE capacity.expires_at>? AND capacity_account.enabled=1
          AND (capacity.purpose='transfer' OR capacity.shared_worker=1))) )
    AND ${sourceTransferCompatibleSql(sourceProtocol)}
    ORDER BY priority DESC,created_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`).bind(hash,worker,account,now()+90,now(),now(),now(),now(),now())]);
  const job=claimed.results[0] as unknown as Job|undefined;
  if(!job) return null;
  // Validate outside the admission lock and before handing out source details.
  // A transient outage should neither exhaust retries nor disconnect an account.
  try{
    await panelAuthorization(env,job.panel_id);
  }catch(error){
    const denied=error instanceof DashboardAuthorizationError;
    await env.DB.prepare(`UPDATE jobs SET status=?,error=?,available_at=?,updated_at=?,
      attempts=greatest(0,attempts-1),claim_hash=NULL,lease_until=NULL,worker_id=NULL,account_id=NULL
      WHERE id=? AND generation=? AND claim_hash=? AND status='running'`)
      .bind(denied?'blocked':'queued',denied?'dashboard_authorization_required':null,
        now()+(denied?0:30),now(),job.id,job.generation,hash).run();
    if(!denied)console.warn('Transfer deferred while checking Dashboard access.');
    return undefined;
  }
  await appendEvent(env,job.id,'claimed',{generation:job.generation,worker},`claim:${job.id}:${job.generation}`);
  return {...publicJob(job),claimToken:claim};
}
const claimFields='id,asset_id,upload_id,panel_id,status,stage,generation,claim_hash,media_id,object_key,sha256,bytes,uploaded_bytes,total_bytes,attempts,max_attempts,metadata_version';
export async function requireClaim(env: Env,id: string,account: string,claim: string,generation: number,full=false) {
  const job=await env.DB.prepare(`SELECT ${full?'*':claimFields} FROM jobs WHERE id=? AND account_id=? AND claim_hash=? AND generation=? AND lease_until>?
    AND status IN ('running','cancel_requested','pause_requested')`).bind(id,account,await digest(claim),generation,now()).first<Job>();
  if(!job) throw new HTTPException(409,{message:'The worker claim expired or was replaced. Stop this operation.'});
  return job;
}
export const checkpointInput=z.object({claimToken:z.string().length(43),generation:z.number().int().positive(),eventId:z.uuid(),
  segmentsDone:z.number().int().nonnegative().max(2147483647).optional(),segmentsTotal:z.number().int().positive().max(2147483647).optional(),
  stage:z.enum(['downloading','downloaded','uploading','uploaded','registering','registered','processing','completed']),
  bytes:z.number().int().nonnegative().optional(),uploadedBytes:z.number().int().nonnegative().max(8*1024**3).optional(),totalBytes:z.number().int().positive().max(8*1024**3).optional(),
  sha256:z.string().regex(/^[a-f0-9]{64}$/).optional(),mediaId:z.string().min(1).max(100).optional(),objectKey:z.string().max(1024).optional(),metadataRevision:z.number().int().nonnegative().optional(),
  uploadInput:z.object({id:z.uuid(),title:z.string().min(1).max(200),originalName:z.string().min(1).max(255).regex(/^[^/\\\x00-\x1f]+$/),type:z.literal('video'),hidden:z.boolean(),tags:z.array(z.string().max(80)).max(24),albums:z.array(z.string().regex(/^[\w-]{1,100}$/)).max(24),source:z.object({mime:z.enum(['video/mp4','video/quicktime','video/x-matroska','video/x-msvideo','video/webm','video/x-m4v']),size:z.number().int().positive().max(8*1024**3)})}).optional()});
const stages=['queued','downloading','downloaded','uploading','uploaded','registering','registered','processing','completed'];
export async function checkpoint(env: Env,id: string,account: string,input: z.infer<typeof checkpointInput>) {
  const job=await requireClaim(env,id,account,input.claimToken,input.generation);
  if(job.status!=='running') throw new HTTPException(409,{message:'This job has a stop request.'});
  if((job.media_id && input.mediaId && job.media_id!==input.mediaId) || (job.sha256 && input.sha256 && job.sha256!==input.sha256) ||
     (job.object_key && input.objectKey && job.object_key!==input.objectKey)) throw new HTTPException(409,{message:'The immutable asset or media receipt does not match.'});
  if(stages.indexOf(input.stage)<stages.indexOf(job.stage)) throw new HTTPException(409,{message:'A checkpoint cannot move backwards.'});
  if(input.segmentsDone!==undefined||input.segmentsTotal!==undefined){
    if(input.stage!=='downloading'||input.segmentsDone===undefined||input.segmentsTotal===undefined||input.segmentsDone>input.segmentsTotal||
      Object.keys(input).some(key=>!['claimToken','generation','eventId','stage','segmentsDone','segmentsTotal'].includes(key)))
      throw new HTTPException(400,{message:'Invalid download segment counters.'});
    const progress=await env.DB.prepare(`UPDATE jobs SET segments_done=greatest(segments_done,?),segments_total=greatest(segments_total,?),updated_at=?
      WHERE id=? AND generation=? AND claim_hash=? AND lease_until>? AND status='running' AND stage='downloading'`)
      .bind(input.segmentsDone,input.segmentsTotal,now(),id,input.generation,job.claim_hash,now()).run();
    if(!progress.meta.changes)throw new HTTPException(409,{message:'Download claim changed.'});
    return;
  }
  const saved=input.uploadInput?await env.DB.prepare('SELECT upload_input FROM jobs WHERE id=?').bind(id).first<{upload_input:string|null}>():null;
  if(input.uploadInput&&(input.uploadInput.id!==job.upload_id||(saved?.upload_input&&JSON.stringify(JSON.parse(saved.upload_input))!==JSON.stringify(input.uploadInput))))throw new HTTPException(409,{message:'The immutable upload request does not match this asset.'});
  if(stages.indexOf(input.stage)>=stages.indexOf('registered') && !(input.mediaId||job.media_id)) throw new HTTPException(409,{message:'Registration requires an authoritative media receipt.'});
  const registered=stages.indexOf(input.stage)>=stages.indexOf('registered');
  const uploaded=stages.indexOf(input.stage)>=stages.indexOf('uploaded');
  const confirmingUpload=uploaded&&stages.indexOf(job.stage)<stages.indexOf('uploaded');
  const total=input.totalBytes??job.total_bytes;
  if(input.uploadedBytes!==undefined){
    if(stages.indexOf(input.stage)<stages.indexOf('uploading'))throw new HTTPException(400,{message:'Upload progress requires the uploading stage.'});
    if(total===null||input.uploadedBytes>total)throw new HTTPException(400,{message:'Upload progress exceeds the known file size.'});
  }
  if(total!==null&&(job.uploaded_bytes??0)>total)throw new HTTPException(400,{message:'The file size is smaller than already confirmed upload progress.'});
  if(!registered && input.mediaId) throw new HTTPException(409,{message:'A media ID requires registration.'});
  if(registered||confirmingUpload) {
    const objectKey=job.object_key||input.objectKey;
    if(!job.sha256||!objectKey||total===null) throw new HTTPException(409,{message:'Missing upload identity.'});
    const panel=await destination(env,job.panel_id);
    const receipt=await externalJson(panel.url+'/api/v1/integrations/uploads/'+job.upload_id,{headers:{
      authorization:'Bearer '+panel.token,'X-Nileframe-Installation':panel.installationId,'X-Nileframe-Generation':String(job.generation)}});
    if(!(registered?receipt.status==='registered':['uploaded','registered'].includes(receipt.status))||receipt.assetId!==job.asset_id||receipt.workId!==id||receipt.uploadId!==job.upload_id||
       receipt.installationId!==panel.installationId||receipt.generation!==job.generation||receipt.declaredSha256!==job.sha256||
       receipt.objectKey!==objectKey||(registered&&receipt.mediaId!==(job.media_id||input.mediaId))||
       (input.stage==='completed' && receipt.processorStatus!=='ready'))
      throw new HTTPException(409,{message:'Media Panel could not confirm this exact registration or processing state.'});
    if(registered)input.metadataRevision=receipt.metadataRevision;
  }
  if(total!==null && Math.max(input.bytes??0,job.bytes)>total) throw new HTTPException(400,{message:'Progress exceeds the file size.'});
  const statement=env.DB.prepare(`UPDATE jobs SET stage=?,status=?,bytes=greatest(bytes,?),uploaded_bytes=greatest(uploaded_bytes,?),total_bytes=coalesce(?,total_bytes),sha256=coalesce(sha256,?),
    media_id=coalesce(media_id,?),object_key=coalesce(object_key,?),metadata_revision=coalesce(?,metadata_revision),updated_at=?
    ,upload_input=coalesce(upload_input,?)
    WHERE id=? AND generation=? AND claim_hash=? AND lease_until>? AND status='running' AND stage=? AND media_id IS NOT DISTINCT FROM ? AND sha256 IS NOT DISTINCT FROM ? AND object_key IS NOT DISTINCT FROM ? AND (?!='completed' OR metadata_version=?)`)
    .bind(input.stage,input.stage==='completed'?'completed':'running',input.bytes??0,uploaded?(total??0):(input.uploadedBytes??0),input.totalBytes??null,input.sha256??null,input.mediaId??null,input.objectKey??null,
      input.metadataRevision??null,now(),input.uploadInput?JSON.stringify(input.uploadInput):null,id,input.generation,job.claim_hash,now(),job.stage,job.media_id,job.sha256,job.object_key,input.stage,job.metadata_version);
  // Byte telemetry updates the live counter; stage transitions remain the
  // durable journey so long uploads do not create thousands of trace events.
  const [result]=input.stage===job.stage&&input.uploadedBytes!==undefined?[await statement.run()]:await env.DB.batch([statement,env.DB.prepare(`INSERT INTO events(job_id,kind,data,dedupe,created_at)
    SELECT id,?,?,?,? FROM jobs WHERE id=? AND generation=? AND claim_hash=? AND lease_until>? AND stage=?
    ON CONFLICT(dedupe) DO NOTHING`).bind(input.stage,JSON.stringify({generation:input.generation,bytes:input.bytes,uploadedBytes:uploaded?(total??0):input.uploadedBytes,mediaId:input.mediaId}),id+':'+input.generation+':'+input.eventId,now(),id,input.generation,job.claim_hash,now(),input.stage)]);
  if(!result.meta.changes) throw new HTTPException(409,{message:'The worker claim changed.'});
}
export async function controlJob(env: Env,id: string,operation: string) {
  const row=await env.DB.prepare('SELECT * FROM jobs WHERE id=?').bind(id).first<Job>();
  if(!row) throw new HTTPException(404,{message:'Job not found.'});
  if(['completed','cancelled'].includes(row.status)) throw new HTTPException(409,{message:'This job is already finished.'});
  let state: string;
  if(operation==='cancel') state=row.status==='running'?'cancel_requested':'cancelled';
  else if(operation==='pause' && ['running','queued'].includes(row.status)) state=row.status==='running'?'pause_requested':'paused';
  else if(operation==='retry' && ['failed','paused'].includes(row.status)) state='queued';
  else throw new HTTPException(409,{message:'This operation is not available in the current state.'});
  await env.DB.prepare(`UPDATE jobs SET status=?,available_at=?,error=NULL,attempts=CASE WHEN ?='queued' THEN 0 ELSE attempts END,
    updated_at=? WHERE id=? AND status=?`).bind(state,now(),state,now(),id,row.status).run();
  await appendEvent(env,id,operation,{},crypto.randomUUID());
}
