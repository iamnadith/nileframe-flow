import {metadataTextHints} from './metadata-text-hints';
import {digest,now} from './security';
import type {Env} from './types';

// A source-text digest identifies a finite generation. Polling cannot renew its
// retry budget, and another provider's running/review work is never replaced.
export async function queueSavedTextRecovery(env:Env,limit=5){
  if(await env.DB.prepare('SELECT auto_fetch_new FROM metadata_preferences WHERE id=1').first<number>('auto_fetch_new')!==1)return 0;
  const count=Number.isFinite(limit)?Math.max(0,Math.min(50,Math.trunc(limit))):0;
  if(!count)return 0;
  const rows=(await env.DB.prepare(`SELECT j.id,j.metadata,j.reference_code,j.metadata_version,j.saved_text_lookup_hash FROM jobs j
    WHERE j.panel_deleted_at=0 AND j.media_id IS NOT NULL AND j.metadata_version>0
      AND j.status NOT IN ('cancelled','cancel_requested','paused','pause_requested')
      AND j.metadata_status IN ('approved','synced','partial')
      AND NOT EXISTS(SELECT 1 FROM metadata_tasks t WHERE t.job_id=j.id AND t.status NOT IN ('approved','no_match','lookup_failed','not_requested','scoped_approved','scoped_no_match','scoped_lookup_failed'))
    ORDER BY j.saved_text_checked_at,j.id LIMIT ?`).bind(count).all<{
      id:string;metadata:string;reference_code:string;metadata_version:number;saved_text_lookup_hash:string|null;
    }>()).results;
  let queued=0;
  for(const row of rows){
    await env.DB.prepare('UPDATE jobs SET saved_text_checked_at=? WHERE id=?').bind(now(),row.id).run();
    const hints=metadataTextHints(row.metadata,row.reference_code);
    if(!hints.length)continue;
    const hash=await digest(JSON.stringify([row.reference_code,hints.map(hint=>[hint.field,hint.sourceHash])]));
    if(hash===row.saved_text_lookup_hash)continue;
    const results=await env.DB.batch([
      env.DB.prepare('SELECT id FROM metadata_tasks WHERE job_id=? FOR UPDATE').bind(row.id),
      env.DB.prepare('SELECT id FROM jobs WHERE id=? FOR UPDATE').bind(row.id),
      env.DB.prepare(`WITH marked AS (
        UPDATE jobs SET saved_text_lookup_hash=? WHERE id=? AND metadata=? AND reference_code=? AND metadata_version=?
          AND saved_text_lookup_hash IS DISTINCT FROM ? AND panel_deleted_at=0 AND media_id IS NOT NULL
          AND status NOT IN ('cancelled','cancel_requested','paused','pause_requested') AND metadata_status IN ('approved','synced','partial')
          AND EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1)
          AND NOT EXISTS(SELECT 1 FROM metadata_tasks t WHERE t.job_id=jobs.id AND t.status NOT IN ('approved','no_match','lookup_failed','not_requested','scoped_approved','scoped_no_match','scoped_lookup_failed'))
        RETURNING id)
        INSERT INTO metadata_tasks(id,job_id,status,require_review,attempts,next_retry_at,created_at,provider_scope)
          SELECT ?,id,'scoped_queued',0,0,0,?,'saved-text' FROM marked
        ON CONFLICT(job_id) DO UPDATE SET status='scoped_queued',require_review=0,attempts=0,next_retry_at=0,
          claim_hash=NULL,account_id=NULL,lease_until=NULL,run_id=NULL,error=NULL,created_at=excluded.created_at,provider_scope='saved-text'
          WHERE metadata_tasks.status IN ('approved','no_match','lookup_failed','not_requested','scoped_approved','scoped_no_match','scoped_lookup_failed') RETURNING id`)
        .bind(hash,row.id,row.metadata,row.reference_code,row.metadata_version,hash,crypto.randomUUID(),now()),
    ]);
    queued+=results[2].meta.changes;
  }
  return queued;
}
