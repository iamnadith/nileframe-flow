import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import {destination} from './connections';
import {boundedJson,externalJson,now} from './security';
import type {ContextEnv,Env,Job} from './types';

const command=z.object({requestId:z.uuid(),mode:z.enum(['recordsOnly','panelAndRecords'])}).strict();
type Binding={assetId:string;workId:string;uploadId:string;mediaId:string|null;generation:number;declaredSha256:string|null;objectKey:string|null;panelId:string};
type Remote={installationId:string;storage:string;url:string};
type Deletion={request_id:string;job_id:string;mode:'recordsOnly'|'panelAndRecords';state:string;binding:Binding;remote_binding:Remote|null;receipt:unknown;error:string|null};
export function transferDeletionBinding(job:Job):Binding{return {assetId:job.asset_id,workId:job.id,uploadId:job.upload_id,mediaId:job.media_id,generation:job.generation,declaredSha256:job.sha256,objectKey:job.object_key,panelId:job.panel_id};}
export function exactDeletionReceipt(receipt:Record<string,unknown>,d:Deletion){
  const b=d.binding,r=d.remote_binding;
  return !!r&&receipt.requestId===d.request_id&&receipt.uploadId===b.uploadId&&receipt.assetId===b.assetId&&receipt.workId===b.workId&&receipt.mediaId===b.mediaId&&receipt.declaredSha256===b.declaredSha256&&receipt.objectKey===b.objectKey&&receipt.storage===r.storage&&receipt.installationId===r.installationId&&receipt.generation===b.generation&&['pending','completed','failed'].includes(String(receipt.state))&&(receipt.errorCode===null||typeof receipt.errorCode==='string');
}
function headers(panel:{token:string;installationId:string},generation:number){return {authorization:'Bearer '+panel.token,'X-Nileframe-Installation':panel.installationId,'X-Nileframe-Generation':String(generation)};}
async function registeredBinding(env:Env,job:Job){
  const panel=await destination(env,job.panel_id),receipt=await externalJson(panel.url+'/api/v1/integrations/uploads/'+encodeURIComponent(job.upload_id),{headers:headers(panel,job.generation),cache:'no-store'});
  if(receipt.status!=='registered'||receipt.mediaState!=='present'||receipt.assetId!==job.asset_id||receipt.workId!==job.id||receipt.uploadId!==job.upload_id||receipt.mediaId!==job.media_id||receipt.declaredSha256!==job.sha256||receipt.objectKey!==job.object_key||receipt.generation!==job.generation||receipt.installationId!==panel.installationId||typeof receipt.storage!=='string'||!receipt.storage)throw new HTTPException(409,{message:'The Panel did not confirm this exact registered file. No deletion was sent.'});
  return {installationId:panel.installationId,storage:receipt.storage as string,url:panel.url};
}
async function remotePermission(env:Env,job:Job){
  const panel=await destination(env,job.panel_id),caps=await externalJson(panel.url+'/api/v1/integrations/capabilities',{cache:'no-store'});
  if(caps.boundMediaDeletion?.version!==1||caps.boundMediaDeletion?.scope!=='media:delete'||caps.boundMediaDeletion?.completion!=='verified-storage-and-media-cleanup')throw new HTTPException(409,{message:'This Panel does not advertise exact media deletion.'});
  // This read-only authorization endpoint is deliberately separate from the
  // public feature descriptor. A grant must be confirmed before offering delete.
  const grant=await externalJson(panel.url+'/api/v1/integrations/uploads/'+encodeURIComponent(job.upload_id)+'/deletion',{headers:headers(panel,job.generation),cache:'no-store'});
  if(grant.authorized!==true||grant.scope!=='media:delete'||grant.uploadId!==job.upload_id||grant.installationId!==panel.installationId||grant.generation!==job.generation)throw new HTTPException(409,{message:'Authorize media deletion for this Panel as a superadmin first.'});
}
async function resume(env:Env,d:Deletion){
  if(d.mode!=='panelAndRecords'||d.state==='completed')return;
  try{
    const b=d.binding,panel=await destination(env,b.panelId),r=d.remote_binding;
    if(!r||panel.installationId!==r.installationId||panel.url!==r.url)throw new Error('The bound Panel connection changed. Deletion remains unresolved.');
    const response=await fetch(r.url+'/api/v1/integrations/uploads/'+encodeURIComponent(b.uploadId)+'/deletion',{
      method:'POST',redirect:'manual',signal:AbortSignal.timeout(12000),headers:{...headers(panel,b.generation),'Content-Type':'application/json'},body:JSON.stringify({requestId:d.request_id,expected:{assetId:b.assetId,workId:b.workId,mediaId:b.mediaId,declaredSha256:b.declaredSha256,storage:r.storage,objectKey:b.objectKey}})});
    if(!response.ok)throw new Error(response.status===401||response.status===403?'Panel deletion authorization is required.':'Panel deletion could not be confirmed.');
    const text=await response.text();if(text.length>32000)throw new Error('Invalid Panel deletion receipt.');
    const receipt=JSON.parse(text);
    if(!exactDeletionReceipt(receipt,d))throw new Error('The Panel deletion receipt does not match this exact file.');
    if(receipt.state==='completed'&&(response.status!==200||receipt.errorCode!==null))throw new Error('The Panel has not returned a successful terminal deletion receipt.');
    if(receipt.state==='completed'&&receipt.errorCode===null&&response.status===200){
      await env.DB.prepare('SELECT flow_finish_transfer_deletion(?,?::jsonb,?)').bind(d.request_id,JSON.stringify(receipt),now()).run();
    }else await env.DB.prepare('UPDATE transfer_deletion_requests SET state=?,receipt=?::jsonb,error=?,updated_at=? WHERE request_id=? AND state<>\'completed\'')
      .bind(receipt.state,JSON.stringify(receipt),receipt.state==='failed'?String(receipt.errorCode||'Panel deletion failed'):null,now(),d.request_id).run();
  }catch(error){
    await env.DB.prepare("UPDATE transfer_deletion_requests SET error=?,updated_at=? WHERE request_id=? AND state<>'completed'").bind(error instanceof Error?error.message.slice(0,300):'Deletion is unresolved.',now(),d.request_id).run();
  }
}
export async function reconcileTransferDeletions(env:Env){
  const rows=(await env.DB.prepare("UPDATE transfer_deletion_requests SET updated_at=? WHERE request_id IN (SELECT request_id FROM transfer_deletion_requests WHERE mode='panelAndRecords' AND state='pending' AND remote_binding IS NOT NULL AND updated_at<? ORDER BY updated_at LIMIT 4 FOR UPDATE SKIP LOCKED) RETURNING *").bind(now(),now()-30).all<Deletion>()).results;
  for(const row of rows)await resume(env,row);
}
export const transferDeletionRoutes=new Hono<ContextEnv>();
transferDeletionRoutes.get('/jobs/:id/deletion-plan',async c=>{
  const job=await c.env.DB.prepare('SELECT * FROM jobs WHERE id=?').bind(c.req.param('id')).first<Job>();
  if(!job)throw new HTTPException(404,{message:'File not found.'});
  const memberships=(await c.env.DB.prepare('SELECT c.id,c.name FROM transfer_configurations c JOIN transfer_configuration_jobs m ON m.configuration_id=c.id WHERE m.job_id=? ORDER BY c.id').bind(job.id).all()).results;
  const existing=await c.env.DB.prepare('SELECT request_id,state,error,mode FROM transfer_deletion_requests WHERE job_id=?').bind(job.id).first();
  let remoteAllowed=false,remoteReason='';
  try{if(!job.media_id)throw new Error('This file is not registered in Panel.');await remotePermission(c.env,job);await registeredBinding(c.env,job);remoteAllowed=true;}catch(error){remoteReason=error instanceof Error?error.message:'Panel deletion permission is unavailable.';}
  return c.json({jobId:job.id,title:job.title,panelId:job.panel_id,mediaId:job.media_id,count:1,memberships,remoteAllowed,remoteReason,existing});
});
transferDeletionRoutes.post('/jobs/:id/deletion',async c=>{
  const value=command.parse(await boundedJson(c.req.raw));
  let d=await c.env.DB.prepare('SELECT * FROM transfer_deletion_requests WHERE request_id=?').bind(value.requestId).first<Deletion>();
  if(d&&(d.job_id!==c.req.param('id')||d.mode!==value.mode))throw new HTTPException(409,{message:'This deletion request belongs to another file or action.'});
  if(!d){
    const job=await c.env.DB.prepare('SELECT * FROM jobs WHERE id=?').bind(c.req.param('id')).first<Job>();
    if(!job)throw new HTTPException(404,{message:'File not found.'});
    let remote:Remote|null=null;
    if(value.mode==='panelAndRecords'){await remotePermission(c.env,job);remote=await registeredBinding(c.env,job);}
    try{
      // The journal commits before any remote mutation; retries reuse this UUID.
      await c.env.DB.batch([
        c.env.DB.prepare('SELECT flow_begin_transfer_deletion(?,?,?,?::jsonb,?)').bind(job.id,value.requestId,value.mode,JSON.stringify(transferDeletionBinding(job)),now()),
        c.env.DB.prepare('UPDATE transfer_deletion_requests SET remote_binding=?::jsonb WHERE request_id=? AND remote_binding IS NULL').bind(JSON.stringify(remote),value.requestId),
      ]);
    }catch(error){if((error as {code?:string}).code==='P0001')throw new HTTPException(409,{message:(error as Error).message});throw error;}
    d=(await c.env.DB.prepare('SELECT * FROM transfer_deletion_requests WHERE request_id=?').bind(value.requestId).first<Deletion>())!;
  }
  await resume(c.env,d);
  const result=await c.env.DB.prepare('SELECT request_id,state,error,mode FROM transfer_deletion_requests WHERE request_id=?').bind(d.request_id).first<{state:string}>();
  return c.json(result,result?.state==='completed'?200:202);
});
transferDeletionRoutes.get('/jobs/:id/deletion/:requestId',async c=>{
  const d=await c.env.DB.prepare('SELECT * FROM transfer_deletion_requests WHERE request_id=? AND job_id=?').bind(c.req.param('requestId'),c.req.param('id')).first<Deletion>();
  if(!d)throw new HTTPException(404,{message:'Deletion request not found.'});
  if(d.state==='pending')await resume(c.env,d);
  return c.json(await c.env.DB.prepare('SELECT request_id,state,error,mode FROM transfer_deletion_requests WHERE request_id=?').bind(d.request_id).first());
});
transferDeletionRoutes.delete('/transfer-configurations/:id',async c=>{
  const {revision}=z.object({revision:z.number().int().positive()}).strict().parse(await boundedJson(c.req.raw));
  const removed=await c.env.DB.prepare('DELETE FROM transfer_configurations WHERE id=? AND revision=? RETURNING id').bind(c.req.param('id'),revision).first();
  if(!removed)throw new HTTPException(409,{message:'This configuration changed. Refresh before deleting.'});
  return c.json({ok:true,filesPreserved:true});
});
