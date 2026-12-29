import type {Env,Job} from './types';
import {destination} from './connections';
import {externalJson,now} from './security';

// Reserve a small batch atomically across hosts. Never take an active worker's
// lease, advance its generation, or register/upload media from this observer.
export async function reconcileProcessing(env:Env){
  const jobs=(await env.DB.prepare(`UPDATE jobs SET processing_checked_at=? WHERE id IN (
    SELECT id FROM jobs WHERE panel_deleted_at=0 AND (status IN ('queued','completed','paused') OR status='failed' AND error IN ('request_failed','metadata_sync_pending','The retry limit was reached.','The worker lease expired.'))
    AND stage IN ('registered','processing','completed')
    AND media_id IS NOT NULL AND processing_checked_at<=?
    AND (status<>'completed' OR stage<>'completed' OR processing_checked_at<=?)
    ORDER BY (status='completed' AND stage='completed'),processing_checked_at,id
    LIMIT 8 FOR UPDATE SKIP LOCKED) RETURNING id,asset_id,upload_id,media_id,panel_id,object_key,sha256,status,stage,error,
    generation,metadata_version,metadata_synced_version,processing_checked_at,reference_code`).bind(now(),now()-30,now()-3600).all<Job&{processing_checked_at:number;error:string|null}>()).results;
  await Promise.all(jobs.map(async job=>{
    try{
      const panel=await destination(env,job.panel_id);
      const receipt=await externalJson(panel.url+'/api/v1/integrations/uploads/'+job.upload_id,{headers:{
        authorization:'Bearer '+panel.token,'X-Nileframe-Installation':panel.installationId,
        'X-Nileframe-Generation':String(job.generation)}});
      if(receipt.status!=='registered'||receipt.assetId!==job.asset_id||receipt.workId!==job.id||
        receipt.uploadId!==job.upload_id||receipt.installationId!==panel.installationId||receipt.generation!==job.generation||
        !job.sha256||receipt.declaredSha256!==job.sha256||!job.object_key||receipt.objectKey!==job.object_key||receipt.mediaId!==job.media_id)return;
      if(receipt.mediaState==='deleted'){
        const entities=(await env.DB.prepare('SELECT l.entity_id FROM library_asset_entities l JOIN library_assets a ON a.asset_id=l.asset_id WHERE a.job_id=?').bind(job.id).all<{entity_id:string}>()).results.map(row=>row.entity_id);
        const marked='EXISTS(SELECT 1 FROM jobs WHERE id=? AND panel_deleted_at>0)';
        await env.DB.batch([
          env.DB.prepare(`UPDATE jobs SET panel_deleted_at=? WHERE id=? AND panel_deleted_at=0 AND status=? AND generation=? AND asset_id=? AND media_id=? AND upload_id=? AND sha256=? AND object_key=? AND processing_checked_at=?`)
            .bind(now(),job.id,job.status,job.generation,job.asset_id,job.media_id,job.upload_id,job.sha256,job.object_key,job.processing_checked_at),
          env.DB.prepare(`INSERT INTO retired_media_audits(job_id,asset_id,panel_id,media_id,retired_at,audit)
            SELECT j.id,j.asset_id,j.panel_id,j.media_id,?,jsonb_build_object(
              'reason','panel_media_deleted','job',to_jsonb(j)-'claim_hash'-'panel_deleted_at',
              'events',coalesce((SELECT jsonb_agg(to_jsonb(e)-'job_id' ORDER BY e.id) FROM events e WHERE e.job_id=j.id),'[]'::jsonb),
              'candidates',coalesce((SELECT jsonb_agg(to_jsonb(c)-'job_id') FROM metadata_candidates c WHERE c.job_id=j.id),'[]'::jsonb))
            FROM jobs j WHERE j.id=? AND j.panel_deleted_at>0 ON CONFLICT(job_id) DO NOTHING`).bind(now(),job.id),
          env.DB.prepare('DELETE FROM events WHERE job_id=? AND '+marked).bind(job.id,job.id),
          env.DB.prepare('DELETE FROM metadata_candidates WHERE job_id=? AND '+marked).bind(job.id,job.id),
          env.DB.prepare('DELETE FROM metadata_tasks WHERE job_id=? AND '+marked).bind(job.id,job.id),
          env.DB.prepare('DELETE FROM jobs WHERE id=? AND panel_deleted_at>0').bind(job.id),
          env.DB.prepare('DELETE FROM library_movies WHERE reference_code=? AND NOT EXISTS(SELECT 1 FROM library_assets WHERE reference_code=library_movies.reference_code) AND NOT EXISTS(SELECT 1 FROM jobs WHERE id=?)').bind(job.reference_code,job.id),
          env.DB.prepare('DELETE FROM library_entities WHERE id IN (SELECT jsonb_array_elements_text(?::text::jsonb)) AND NOT EXISTS(SELECT 1 FROM library_asset_entities WHERE entity_id=library_entities.id) AND NOT EXISTS(SELECT 1 FROM jobs WHERE id=?)').bind(JSON.stringify(entities),job.id),
        ]);
        return;
      }
      if(!['ready','failed'].includes(receipt.processorStatus)||job.status==='paused')return;
      const ready=receipt.processorStatus==='ready';
      const synced=job.metadata_version===job.metadata_synced_version||job.metadata_version===0&&!job.reference_code;
      const status=ready?(synced?'completed':job.status):'failed',stage=ready?'completed':job.stage;
      const error=ready?status==='completed'||job.status==='queued'?null:'metadata_sync_pending':'processing_failed';
      if(stage===job.stage&&status===job.status&&error===job.error)return;
      // The response may race a claim, metadata edit, pause, reset or retry.
      // Only apply it to the precise unclaimed snapshot we checked.
      await env.DB.prepare(`WITH changed AS (UPDATE jobs SET stage=?,status=?,error=?,updated_at=?
        WHERE id=? AND status=? AND stage=? AND generation=? AND metadata_version=?
        AND metadata_synced_version=? AND media_id=? AND upload_id=? AND sha256=? AND object_key=?
        AND processing_checked_at=? RETURNING id)
        INSERT INTO events(job_id,kind,data,dedupe,created_at)
        SELECT id,'processing_reconciled',?,?,? FROM changed ON CONFLICT(dedupe) DO NOTHING`)
        .bind(stage,status,error,now(),job.id,job.status,job.stage,job.generation,job.metadata_version,
          job.metadata_synced_version,job.media_id,job.upload_id,job.sha256,job.object_key,job.processing_checked_at,
          JSON.stringify({mediaId:job.media_id,processorStatus:receipt.processorStatus,status}),
          `processing:${job.id}:${job.generation}:${job.processing_checked_at}`,now()).run();
    }catch{
      // A remote outage/revoked grant must not hide the workspace or assert
      // completion. Leave the durable state intact and retry after the throttle.
    }
  }));
}
