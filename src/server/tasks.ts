import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { appendEvent, createJob, jobInput, requireClaim } from './jobs';
import { destination } from './connections';
import { boundedJson, digest, now, random, externalJson } from './security';
import type { ContextEnv } from './types';

const list=z.array(z.string().trim().min(1).max(80)).max(24);
export const editorialPatch=z.object({title:z.string().trim().min(1).max(255).optional(),referenceCode:z.string().trim().max(255).optional(),caption:z.string().max(1000).optional(),semanticDescription:z.string().max(1000).optional(),tags:list.optional(),categories:list.optional(),studio:z.string().max(255).optional(),performers:list.optional(),contentType:list.optional(),hidden:z.boolean().optional(),excludeFromFeeds:z.boolean().optional()}).strict();
const provenance=z.record(z.string().max(100),z.object({provider:z.string().max(100),referenceCode:z.string().max(255),sourceUrl:z.string().url().max(2048).optional(),fetchedAt:z.string().datetime()}));
const candidate=z.object({provider:z.string().min(1).max(100),referenceCode:z.string().min(1).max(255),patch:editorialPatch,provenance,projectData:z.record(z.string().max(100),z.unknown()).default({})});
const normalized=(code:string)=>code.trim().toUpperCase().replace(/[‐‑–—]/g,'-');
export const metadataRoutes=new Hono<ContextEnv>();
metadataRoutes.post('/jobs/:id/metadata/enrich',async c=>{
  const job=await c.env.DB.prepare('SELECT id,reference_code FROM jobs WHERE id=?').bind(c.req.param('id')).first<{id:string;reference_code:string}>();
  if(!job?.reference_code)throw new HTTPException(409,{message:'Add a reference code before requesting metadata.'});
  await c.env.DB.prepare(`INSERT INTO metadata_tasks(id,job_id,created_at) VALUES(?,?,?) ON CONFLICT(job_id) DO UPDATE SET status='queued',error=NULL,claim_hash=NULL,lease_until=NULL`)
    .bind(crypto.randomUUID(),job.id,now()).run();
  await appendEvent(c.env,job.id,'metadata_lookup_requested',{referenceCode:job.reference_code},crypto.randomUUID());return c.json({queued:true});
});
metadataRoutes.get('/jobs/:id/metadata',async c=>c.json({candidates:(await c.env.DB.prepare('SELECT * FROM metadata_candidates WHERE job_id=? ORDER BY created_at DESC LIMIT 20').bind(c.req.param('id')).all()).results,
  job:await c.env.DB.prepare('SELECT reference_code,metadata,metadata_status,metadata_receipt,metadata_version,metadata_synced_version FROM jobs WHERE id=?').bind(c.req.param('id')).first(),
  task:await c.env.DB.prepare('SELECT status,error FROM metadata_tasks WHERE job_id=?').bind(c.req.param('id')).first()}));
metadataRoutes.post('/jobs/:id/metadata/approve',async c=>{
  const input=z.object({candidateId:z.uuid().optional(),expectedVersion:z.number().int().nonnegative().optional(),patch:editorialPatch,provenance:provenance.default({}),projectData:z.record(z.string(),z.unknown()).default({})}).parse(await boundedJson(c.req.raw));
  const job=await c.env.DB.prepare('SELECT id,reference_code FROM jobs WHERE id=?').bind(c.req.param('id')).first<{id:string;reference_code:string}>();
  if(!job)throw new HTTPException(404,{message:'Job not found.'});
  if(input.patch.referenceCode&&normalized(input.patch.referenceCode)!==normalized(job.reference_code))throw new HTTPException(409,{message:'The metadata reference code does not match this asset.'});
  if(input.candidateId&&!await c.env.DB.prepare('SELECT id FROM metadata_candidates WHERE id=? AND job_id=?').bind(input.candidateId,job.id).first())throw new HTTPException(404,{message:'This candidate belongs to another asset.'});
  const changed=await c.env.DB.prepare("UPDATE jobs SET metadata=?,metadata_version=metadata_version+1,metadata_status='approved',status=CASE WHEN status IN ('completed','failed') THEN 'queued' ELSE status END,attempts=CASE WHEN status IN ('completed','failed') THEN 0 ELSE attempts END,updated_at=?,available_at=? WHERE id=? AND metadata_version=coalesce(?,metadata_version)")
    .bind(JSON.stringify({requestId:crypto.randomUUID(),patch:input.patch,provenance:input.provenance,projectData:input.projectData}),now(),now(),job.id,input.expectedVersion??null).run();
  if(!changed.meta.changes) throw new HTTPException(409,{message:'Another edit was approved. Reopen the review before saving.'});
  if(input.candidateId)await c.env.DB.prepare("UPDATE metadata_candidates SET status='approved' WHERE id=?").bind(input.candidateId).run();
  await appendEvent(c.env,job.id,'metadata_approved',{fields:Object.keys(input.patch),candidateId:input.candidateId},crypto.randomUUID());return c.json({ok:true});
});
export const workerTasks=new Hono<ContextEnv>();
workerTasks.post('/metadata/claim',async c=>{
  if(c.req.raw.body)await boundedJson(c.req.raw);
  const token=random();
  const task=await c.env.DB.prepare(`UPDATE metadata_tasks SET status='running',claim_hash=?,account_id=?,lease_until=?
    WHERE id=(SELECT id FROM metadata_tasks WHERE status='queued' OR (status='running' AND lease_until<?) ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`)
    .bind(await digest(token),c.get('account'),now()+120,now()).first<{id:string;job_id:string}>();
  if(!task)return c.json({task:null});
  const job=await c.env.DB.prepare('SELECT reference_code FROM jobs WHERE id=?').bind(task.job_id).first<{reference_code:string}>();
  return c.json({task:{id:task.id,jobId:task.job_id,referenceCode:job!.reference_code,claimToken:token}});
});
workerTasks.post('/metadata/:id/result',async c=>{
  const input=z.object({claimToken:z.string().length(43),candidates:z.array(candidate).max(10),errors:z.array(z.object({provider:z.string().max(100),error:z.string().max(200)})).max(10).default([])}).parse(await boundedJson(c.req.raw,128000));
  const task=await c.env.DB.prepare("SELECT t.job_id,j.reference_code FROM metadata_tasks t JOIN jobs j ON j.id=t.job_id WHERE t.id=? AND t.status='running' AND t.account_id=? AND t.claim_hash=? AND t.lease_until>?")
    .bind(c.req.param('id'),c.get('account'),await digest(input.claimToken),now()).first<{job_id:string;reference_code:string}>();
  if(!task)throw new HTTPException(409,{message:'The metadata claim expired.'});
  const accepted=input.candidates.filter(value=>normalized(value.referenceCode)===normalized(task.reference_code)&&(!value.patch.referenceCode||normalized(value.patch.referenceCode)===normalized(task.reference_code)));
  const fence="id=? AND claim_hash=? AND status='running' AND lease_until>?";
  const args=[c.req.param('id'),await digest(input.claimToken),now()] as const;
  const statements=accepted.map(value=>c.env.DB.prepare('INSERT INTO metadata_candidates(id,job_id,provider,reference_code,data,provenance,created_at) SELECT ?,job_id,?,?,?,?,? FROM metadata_tasks WHERE '+fence)
    .bind(crypto.randomUUID(),value.provider,value.referenceCode,JSON.stringify({patch:value.patch,projectData:value.projectData}),JSON.stringify(value.provenance),now(),...args));
  const status=accepted.length?'review':'no_match';
  statements.push(c.env.DB.prepare(`UPDATE jobs SET metadata_status=? WHERE id=(SELECT job_id FROM metadata_tasks WHERE ${fence}) AND metadata_version=0`).bind(status,...args));
  statements.push(c.env.DB.prepare('UPDATE metadata_tasks SET status=?,error=?,lease_until=NULL,claim_hash=NULL WHERE '+fence)
    .bind(status,JSON.stringify(input.errors),...args));
  const result=await c.env.DB.batch(statements);
  if(!result.at(-1)?.meta.changes)throw new HTTPException(409,{message:'The metadata claim expired.'});
  await appendEvent(c.env,task.job_id,'metadata_candidates',{accepted:accepted.length,rejected:input.candidates.length-accepted.length,errors:input.errors},crypto.randomUUID());
  return c.json({accepted:accepted.length,rejected:input.candidates.length-accepted.length});
});
// A runner may wake synchronization, but cannot supply editorial fields or
// certify an acknowledgement. Both come from Flow and Media Panel directly.
workerTasks.post('/jobs/:id/sync-metadata',async c=>{
  const input=z.object({claimToken:z.string().length(43),generation:z.number().int().positive()}).strict().parse(await boundedJson(c.req.raw));
  const job=await requireClaim(c.env,c.req.param('id'),c.get('account'),input.claimToken,input.generation);
  if(!job.media_id||job.status!=='running'||job.metadata_revision===null)throw new HTTPException(409,{message:'Registration must be confirmed first.'});
  if(job.metadata_synced_version===job.metadata_version)return c.json({synced:true});
  const metadata=JSON.parse(job.metadata);
  const patch=editorialPatch.parse({...metadata.patch,...(job.reference_code?{referenceCode:job.reference_code}:{})});
  if(!Object.keys(patch).length&&!job.metadata_version)return c.json({synced:false});
  const panel=await destination(c.env,job.panel_id);
  const requestId=metadata.requestId??job.asset_id;
  const response=await externalJson(panel.url+'/api/v1/integrations/uploads/'+job.upload_id+'/metadata',{
    method:'PATCH',headers:{authorization:'Bearer '+panel.token,'X-Nileframe-Installation':panel.installationId,
      'X-Nileframe-Generation':String(job.generation),'Content-Type':'application/json'},
    body:JSON.stringify({requestId,revision:job.metadata_revision,patch,provenance:metadata.provenance??{},projectData:metadata.projectData??{}})
  });
  const receipt=z.object({assetId:z.uuid(),uploadId:z.uuid(),mediaId:z.string(),revision:z.number().int().positive(),
    applied:z.array(z.string()),ignored:z.array(z.string()),conflicts:z.record(z.string(),z.unknown())}).passthrough().parse(response);
  if(job.asset_id!==receipt.assetId||job.upload_id!==receipt.uploadId||job.media_id!==receipt.mediaId||
    receipt.revision<job.metadata_revision||receipt.revision>job.metadata_revision+1)
    throw new HTTPException(409,{message:'The metadata acknowledgement does not match this registration.'});
  const status=Object.keys(receipt.conflicts).length?'conflict':receipt.ignored.length?'partial':'synced';
  const changed=await c.env.DB.prepare("UPDATE jobs SET metadata_receipt=?,metadata_revision=?,metadata_synced_version=?,metadata_status=CASE WHEN metadata_version=? THEN ? ELSE 'approved' END WHERE id=? AND generation=? AND claim_hash=? AND lease_until>? AND metadata_synced_version<? AND metadata_revision<=?")
    .bind(JSON.stringify(receipt),receipt.revision,job.metadata_version,job.metadata_version,status,job.id,job.generation,job.claim_hash,now(),job.metadata_version,receipt.revision).run();
  if(!changed.meta.changes)throw new HTTPException(409,{message:'Stale metadata receipt.'});
  await appendEvent(c.env,job.id,'metadata_synced',{requestId,version:job.metadata_version,...receipt},'sync:'+job.id+':'+job.metadata_version);
  return c.json({status,revision:receipt.revision});
});
workerTasks.post('/scans/claim',async c=>{
  if(c.req.raw.body)await boundedJson(c.req.raw);
  const token=random();
  const watcher=await c.env.DB.prepare(`UPDATE watchers SET scan_token=?,scan_account=?,scan_until=? WHERE id=(SELECT id FROM watchers
    WHERE enabled=1 AND coalesce(next_scan,0)<=? AND (scan_until IS NULL OR scan_until<?) ORDER BY next_scan LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING id,provider,category,baseline`)
    .bind(await digest(token),c.get('account'),now()+120,now(),now()).first();
  return c.json({scan:watcher?{...watcher,claimToken:token}:null});
});
workerTasks.post('/scans/:id/result',async c=>{
  const input=z.object({claimToken:z.string().length(43),complete:z.boolean().default(true),error:z.string().max(300).optional(),items:z.array(z.object({url:z.string().url().max(2048),title:z.string().min(1).max(200),referenceCode:z.string().max(255).default(''),publishedAt:z.number().int().nonnegative().nullable()})).max(100)}).parse(await boundedJson(c.req.raw,128000));
  const watcher=await c.env.DB.prepare('SELECT * FROM watchers WHERE id=? AND enabled=1 AND scan_account=? AND scan_token=? AND scan_until>?')
    .bind(c.req.param('id'),c.get('account'),await digest(input.claimToken),now()).first<{id:string;panel_id:string;baseline:number;interval_minutes:number}>();
  if(!watcher)throw new HTTPException(409,{message:'The watcher stopped or its scan claim expired.'});
  let queued=0,review=0;
  for(const item of input.items){
    const state=item.publishedAt===null?'date_review':item.publishedAt<watcher.baseline?'history':item.publishedAt>now()+86400?'date_review':'queued';
    await c.env.DB.prepare('INSERT INTO discoveries(watcher_id,source_url,data,state,first_seen) VALUES(?,?,?,?,?) ON CONFLICT(watcher_id,source_url) DO UPDATE SET data=excluded.data,state=excluded.state')
      .bind(watcher.id,item.url,JSON.stringify(item),state,now()).run();
    if(state==='queued'){await createJob(c.env,jobInput.parse({sourceUrl:item.url,title:item.title,panelId:watcher.panel_id,referenceCode:item.referenceCode}),watcher.id,await digest(input.claimToken));queued++;}
    if(state==='date_review')review++;
  }
  await c.env.DB.prepare(`UPDATE watchers SET last_scan=CASE WHEN ?=1 AND ?::text IS NULL THEN ? ELSE last_scan END,next_scan=CASE WHEN ?=1 THEN ? ELSE next_scan END,
    scan_error=?,scan_until=CASE WHEN ?=1 THEN NULL ELSE ?::bigint END,scan_token=CASE WHEN ?=1 THEN NULL ELSE scan_token END WHERE id=? AND scan_token=?`)
    .bind(input.complete?1:0,input.error??null,now(),input.complete?1:0,now()+(input.error?900:watcher.interval_minutes*60),input.error??null,input.complete?1:0,now()+120,input.complete?1:0,watcher.id,await digest(input.claimToken)).run();
  return c.json({queued,review});
});
