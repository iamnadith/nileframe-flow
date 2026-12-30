import {jobMetadataMapping} from './metadata-job-mapping';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { destination } from './connections';
import {queueInitialMetadata} from './metadata-preferences';
import { appendEvent,checkpointInput,jobInput,updateReferenceCode,pinJobConfiguration } from './jobs';
import {referenceCode} from '../lib/reference-code';
import { boundedJson,externalJson,now } from './security';
import type { ContextEnv,Env,Job } from './types';

export const uploadRoutes=new Hono<ContextEnv>();
export async function authorizePanel(env:Env,id:string){
  const panel=await destination(env,id);
  const response=await fetch(panel.url+'/api/v1/integrations/session',{headers:{authorization:'Bearer '+panel.token,
    'X-Nileframe-Installation':panel.installationId},signal:AbortSignal.timeout(15000),redirect:'manual'}).catch(()=>{
    throw new HTTPException(502,{message:'Media Panel could not be reached. Check its address and try again.'});
  });
  // Only surface known connector errors. Never forward remote HTML, credentials
  // or database errors into the Flow UI.
  const result=await response.json().catch(()=>null) as {
    authorized?:boolean;approvalUrl?:string;installationId?:string;code?:string;
  }|null;
  if(response.ok&&result?.authorized===true&&result.installationId===panel.installationId){
    // Consent belongs to Media Panel. Only its verified session can resume these
    // jobs, keeping their asset, upload, registration and metadata identities.
    const recovered=await env.DB.prepare(`WITH recovered AS (
      UPDATE jobs SET status='queued',error=NULL,attempts=0,available_at=?,updated_at=?,claim_hash=NULL,lease_until=NULL
      WHERE panel_id=? AND status IN ('failed','blocked') AND error='panel_approval_required' AND kind='download'
      RETURNING id,generation)
      INSERT INTO events(job_id,kind,data,dedupe,created_at)
      SELECT id,'panel_access_confirmed',json_build_object('generation',generation)::text,?||id,? FROM recovered RETURNING job_id`)
      .bind(now(),now(),id,'panel-access:'+crypto.randomUUID()+':',now()).all();
    return {authorized:true as const,recoveredJobs:recovered.results.length};
  }
  if(response.status===428&&typeof result?.approvalUrl==='string'&&URL.canParse(result.approvalUrl)){
    const url=new URL(result.approvalUrl);
    if(url.origin===panel.url&&url.pathname==='/integrations/approve'&&!url.username&&!url.password)
      return {authorized:false as const,approvalUrl:url.href};
  }
  if(response.status>=500)throw new HTTPException(502,{message:'Media Panel could not verify access. Try again when the panel and Dashboard are available.'});
  if(result?.code==='integration_unavailable')throw new HTTPException(409,{message:'Media Panel has no active Dashboard connection. Check the panel URL and resume sync in Nileframe Access.'});
  if(result?.code==='storage_unavailable')throw new HTTPException(409,{message:'Media Panel needs an upload storage destination. Check the panel’s storage settings.'});
  if(result?.code==='destination_mismatch'||result?.authorized===true)throw new HTTPException(409,{message:'This address belongs to a different panel installation. Check its Dashboard connection and sync panels.'});
  if(response.status===404)throw new HTTPException(409,{message:'This panel address has no application access endpoint. Check the Media Panel version and URL.'});
  if(response.status===401||response.status===403)throw new HTTPException(409,{message:'Access denied. Check your Dashboard permissions and the application settings in Media Panel.'});
  throw new HTTPException(409,{message:'Media Panel did not return a valid approval. Check the panel URL and sync your connection.'});
}
type FileJob=Job & {upload_input:string};
const fileInput=jobInput.omit({sourceUrl:true,quality:true}).extend({
  sha256:z.string().regex(/^[a-f0-9]{64}$/),size:z.number(),mime:z.string(),name:z.string()
});
async function send(env:Env,job:FileJob,path:string,data:unknown){
  const panel=await destination(env,job.panel_id);
  const result=await externalJson(panel.url+'/api/v1/integrations/uploads'+path,{method:'POST',
    headers:{authorization:'Bearer '+panel.token,'X-Nileframe-Installation':panel.installationId,
      'X-Nileframe-Generation':String(job.generation),'Content-Type':'application/json'},body:JSON.stringify(data)});
  if(path.endsWith('/parts'))return result;
  if(result.assetId!==job.asset_id||result.uploadId!==job.upload_id||result.workId!==job.id||
     result.declaredSha256!==job.sha256||result.installationId!==panel.installationId||result.generation!==job.generation)
    throw new HTTPException(409,{message:'The upload receipt belongs to another asset or upload attempt.'});
  if(['uploaded','registered'].includes(result.status)){
    if(!result.objectKey)throw new HTTPException(409,{message:'Missing object key.'});
    const update=await env.DB.prepare("UPDATE jobs SET stage='uploaded',status='queued',bytes=total_bytes,uploaded_bytes=total_bytes,object_key=?,updated_at=? WHERE id=? AND status='manual_upload' AND generation=?")
      .bind(result.objectKey,now(),job.id,job.generation).run();
    if(!update.meta.changes)throw new HTTPException(409,{message:'Upload attempt superseded.'});
    await appendEvent(env,job.id,'uploaded',{uploadId:job.upload_id,objectKey:result.objectKey},'file:'+job.id);
  }
  return result;
}
uploadRoutes.post('/panels/:id/authorize',async c=>{
  return c.json(await authorizePanel(c.env,c.req.param('id')));
});
uploadRoutes.post('/uploads',async c=>{
  const input=fileInput.parse(await boundedJson(c.req.raw));
  input.configurationRevision=await pinJobConfiguration(c.env,input);
  const mapping=await jobMetadataMapping(c.env,{...input,sourceUrl:''});
  input.referenceCode=referenceCode(input.referenceCode,input.name,input.title);
  const id=crypto.randomUUID(),uploadId=crypto.randomUUID();
  const spec=checkpointInput.shape.uploadInput.unwrap().parse({id:uploadId,title:input.title,originalName:input.name,type:'video',hidden:false,tags:[],albums:[],source:{size:input.size,mime:input.mime}});
  await destination(c.env,input.panelId);
  const previous=await c.env.DB.prepare("SELECT * FROM jobs WHERE source_key=? AND quality='original' AND panel_id=?").bind(input.sha256,input.panelId).first<FileJob>();
  const [configGuard,inserted]=await c.env.DB.batch([
    c.env.DB.prepare('SELECT id FROM transfer_configurations WHERE id=? AND revision=? FOR SHARE').bind(input.configurationId??null,input.configurationRevision??null),
    c.env.DB.prepare(`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,reference_code,panel_id,kind,status,stage,generation,total_bytes,sha256,upload_input,metadata_mapping_snapshot,available_at,created_at,updated_at)
    SELECT ?,?,?,?,'','original',?,?,?,'file','manual_upload','uploading',1,?,?,?,?::jsonb,?,?,?
    WHERE ?::text IS NULL OR EXISTS(SELECT 1 FROM transfer_configurations WHERE id=? AND revision=?)
    ON CONFLICT(source_key,quality,panel_id) DO UPDATE SET generation=jobs.generation+1,uploaded_bytes=0,updated_at=excluded.updated_at
    WHERE jobs.status='manual_upload' AND (jobs.reference_code=excluded.reference_code OR jobs.reference_code='' AND excluded.reference_code<>'') AND jobs.title=excluded.title RETURNING *`)
    .bind(id,crypto.randomUUID(),uploadId,input.sha256,input.title,input.referenceCode,input.panelId,input.size,input.sha256,JSON.stringify(spec),JSON.stringify(mapping),now(),now(),now(),input.configurationId??null,input.configurationId??null,input.configurationRevision??null),
    c.env.DB.prepare(`INSERT INTO transfer_configuration_jobs(configuration_id,job_id)
      SELECT c.id,j.id FROM transfer_configurations c CROSS JOIN jobs j WHERE c.id=? AND c.revision=?
      AND j.source_key=? AND j.quality='original' AND j.panel_id=? ON CONFLICT DO NOTHING`)
      .bind(input.configurationId??null,input.configurationRevision??null,input.sha256,input.panelId),
  ]);
  if(input.configurationId&&!configGuard.results.length)throw new HTTPException(409,{message:'This transfer configuration changed before the upload started. Reload and retry.'});
  let job=inserted.results[0] as unknown as FileJob;
  if(!job)throw new HTTPException(409,{message:'This file already exists on this destination. Check Transfers or resume with the original title and code.'});
  if(previous&&!previous.reference_code&&input.referenceCode&&previous.title===input.title)job={...job,...await updateReferenceCode(c.env,job.id,input.referenceCode,job.metadata_version,'')};
  await appendEvent(c.env,job.id,'uploading',{generation:job.generation,sha256:job.sha256},'file:'+job.id+':'+job.generation);
  if(job.reference_code)await queueInitialMetadata(c.env,job.id);
  const receipt=await send(c.env,job,'',{workId:job.id,assetId:job.asset_id,generation:job.generation,sha256:job.sha256,upload:JSON.parse(job.upload_input)});
  return c.json({id:job.id,generation:job.generation,status:receipt.status,assets:receipt.assets,partChecksum:receipt.partChecksum});
});
uploadRoutes.post('/uploads/:id/progress',async c=>{
  const input=z.object({generation:z.number().int().positive(),uploadedBytes:z.number().int().nonnegative().max(8*1024**3)}).strict().parse(await boundedJson(c.req.raw));
  const job=await c.env.DB.prepare("SELECT total_bytes FROM jobs WHERE id=? AND kind='file' AND status='manual_upload' AND stage='uploading' AND generation=?")
    .bind(c.req.param('id'),input.generation).first<{total_bytes:number|null}>();
  if(!job)throw new HTTPException(409,{message:'This file upload stopped or was replaced.'});
  if(job.total_bytes===null||input.uploadedBytes>job.total_bytes)throw new HTTPException(400,{message:'Upload progress exceeds the known file size.'});
  const changed=await c.env.DB.prepare("UPDATE jobs SET uploaded_bytes=greatest(uploaded_bytes,?),updated_at=? WHERE id=? AND kind='file' AND status='manual_upload' AND stage='uploading' AND generation=? AND total_bytes>=? RETURNING uploaded_bytes")
    .bind(input.uploadedBytes,now(),c.req.param('id'),input.generation,input.uploadedBytes).first<{uploaded_bytes:number}>();
  if(!changed)throw new HTTPException(409,{message:'This file upload stopped or was replaced.'});
  return c.json({uploadedBytes:changed.uploaded_bytes});
});
uploadRoutes.post('/uploads/:id/:operation',async c=>{
  const operation=z.enum(['parts','completion']).parse(c.req.param('operation'));
  const {generation,data}=z.object({generation:z.number().int().positive(),data:z.record(z.string(),z.unknown())}).parse(await boundedJson(c.req.raw,128000));
  const job=await c.env.DB.prepare("SELECT * FROM jobs WHERE id=? AND kind='file' AND status='manual_upload' AND generation=?").bind(c.req.param('id'),generation).first<FileJob>();
  if(!job)throw new HTTPException(409,{message:'This file upload stopped or was replaced.'});
  const result=await send(c.env,job,'/'+job.upload_id+'/'+operation,data);
  return c.json(operation==='parts'?result:{status:result.status});
});
