import type {Env,Job} from './types';
import {destination} from './connections';
import {externalJson,now} from './security';

// Reserve a small batch atomically across hosts. Never take an active worker's
// lease, advance its generation, or register/upload media from this observer.
export async function reconcileProcessing(env:Env){
  const jobs=(await env.DB.prepare(`UPDATE jobs SET processing_checked_at=? WHERE id IN (
    SELECT id FROM jobs WHERE (status='queued' OR status='failed' AND error IN ('request_failed','The retry limit was reached.','The worker lease expired.'))
    AND stage IN ('registered','processing','completed')
    AND media_id IS NOT NULL AND processing_checked_at<=? ORDER BY processing_checked_at,id
    LIMIT 8 FOR UPDATE SKIP LOCKED) RETURNING *`).bind(now(),now()-30).all<Job&{processing_checked_at:number}>()).results;
  await Promise.all(jobs.map(async job=>{
    try{
      const panel=await destination(env,job.panel_id);
      const receipt=await externalJson(panel.url+'/api/v1/integrations/uploads/'+job.upload_id,{headers:{
        authorization:'Bearer '+panel.token,'X-Nileframe-Installation':panel.installationId,
        'X-Nileframe-Generation':String(job.generation)}});
      if(receipt.status!=='registered'||receipt.assetId!==job.asset_id||receipt.workId!==job.id||
        receipt.uploadId!==job.upload_id||receipt.installationId!==panel.installationId||receipt.generation!==job.generation||
        !job.sha256||receipt.declaredSha256!==job.sha256||!job.object_key||receipt.objectKey!==job.object_key||receipt.mediaId!==job.media_id)return;
      if(!['ready','failed'].includes(receipt.processorStatus))return;
      const ready=receipt.processorStatus==='ready';
      const synced=job.metadata_version===job.metadata_synced_version||job.metadata_version===0&&!job.reference_code;
      const status=ready?(synced?'completed':job.status):'failed',stage=ready?'completed':job.stage;
      // The response may race a claim, metadata edit, pause, reset or retry.
      // Only apply it to the precise unclaimed snapshot we checked.
      await env.DB.prepare(`WITH changed AS (UPDATE jobs SET stage=?,status=?,error=?,updated_at=?
        WHERE id=? AND status=? AND stage=? AND generation=? AND metadata_version=?
        AND metadata_synced_version=? AND media_id=? AND upload_id=? AND sha256=? AND object_key=?
        AND processing_checked_at=? RETURNING id)
        INSERT INTO events(job_id,kind,data,dedupe,created_at)
        SELECT id,'processing_reconciled',?,?,? FROM changed ON CONFLICT(dedupe) DO NOTHING`)
        .bind(stage,status,ready?status==='completed'||job.status==='queued'?null:'metadata_sync_pending':'processing_failed',now(),job.id,job.status,job.stage,job.generation,job.metadata_version,
          job.metadata_synced_version,job.media_id,job.upload_id,job.sha256,job.object_key,job.processing_checked_at,
          JSON.stringify({mediaId:job.media_id,processorStatus:receipt.processorStatus,status}),
          `processing:${job.id}:${job.generation}:${job.processing_checked_at}`,now()).run();
    }catch{
      // A remote outage/revoked grant must not hide the workspace or assert
      // completion. Leave the durable state intact and retry after the throttle.
    }
  }));
}
