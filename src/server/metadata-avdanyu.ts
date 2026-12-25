import {metadataContentIdentity,metadataContentIdentityHash} from './metadata-content-identity';
import {now} from './security';
import type {Env} from './types';

// One finite supplemental provider generation per exact source-backed content
// identity and policy revision. Polling never replenishes its attempt budget.
export async function queueAvdanyuMetadata(env:Env,limit=5){
  if(await env.DB.prepare('SELECT auto_fetch_new FROM metadata_preferences WHERE id=1').first<number>('auto_fetch_new')!==1)return 0;
  const count=Number.isFinite(limit)?Math.max(0,Math.min(50,Math.trunc(limit))):0;
  if(!count)return 0;
  const rows=(await env.DB.prepare(`SELECT j.id,j.metadata,j.reference_code,j.metadata_version,j.avdanyu_lookup_hash FROM jobs j
    WHERE j.panel_deleted_at=0 AND j.media_id IS NOT NULL AND j.metadata_version>0
      AND j.status='completed' AND j.stage IN ('registered','processing','completed') AND j.metadata_version=j.metadata_synced_version
      AND j.metadata_status IN ('synced','partial')
      AND NOT EXISTS(SELECT 1 FROM metadata_tasks t WHERE t.job_id=j.id AND (t.require_review=1 OR t.status NOT IN ('approved','no_match','lookup_failed','not_requested','scoped_approved','scoped_no_match','scoped_lookup_failed')))
    ORDER BY j.avdanyu_checked_at,j.id LIMIT ?`).bind(count).all<{
      id:string;metadata:string;reference_code:string;metadata_version:number;avdanyu_lookup_hash:string|null;
    }>()).results;
  let queued=0;
  for(const row of rows){
    await env.DB.prepare('UPDATE jobs SET avdanyu_checked_at=? WHERE id=?').bind(now(),row.id).run();
    let saved;try{saved=JSON.parse(row.metadata);}catch{continue;}
    if(saved?.automatic!==true)continue;
    const identity=metadataContentIdentity(row.metadata,row.reference_code);
    // Existing avdanyu-only runners advertised their scope before LibreDMM
    // targets existed. The new repair scope handles those targets safely.
    if(!identity||identity.provider!=='r18dev')continue;
    const hash=(await metadataContentIdentityHash(identity))!;
    if(hash===row.avdanyu_lookup_hash)continue;
    const results=await env.DB.batch([
      env.DB.prepare('SELECT id FROM metadata_tasks WHERE job_id=? FOR UPDATE').bind(row.id),
      env.DB.prepare('SELECT id FROM jobs WHERE id=? FOR UPDATE').bind(row.id),
      env.DB.prepare(`WITH marked AS (
        UPDATE jobs SET avdanyu_lookup_hash=? WHERE id=? AND metadata=? AND reference_code=? AND metadata_version=?
          AND avdanyu_lookup_hash IS DISTINCT FROM ? AND panel_deleted_at=0 AND media_id IS NOT NULL
          AND status='completed' AND stage IN ('registered','processing','completed') AND metadata_version=metadata_synced_version AND metadata_status IN ('synced','partial')
          AND EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1)
          AND NOT EXISTS(SELECT 1 FROM metadata_tasks t WHERE t.job_id=jobs.id AND (t.require_review=1 OR t.status NOT IN ('approved','no_match','lookup_failed','not_requested','scoped_approved','scoped_no_match','scoped_lookup_failed')))
        RETURNING id)
        INSERT INTO metadata_tasks(id,job_id,status,require_review,attempts,next_retry_at,created_at,provider_scope)
          SELECT ?,id,'scoped_queued',0,0,0,?,'avdanyu' FROM marked
        ON CONFLICT(job_id) DO UPDATE SET status='scoped_queued',require_review=0,attempts=0,next_retry_at=0,
          claim_hash=NULL,account_id=NULL,lease_until=NULL,run_id=NULL,error=NULL,created_at=excluded.created_at,provider_scope='avdanyu'
          WHERE metadata_tasks.require_review=0 AND metadata_tasks.status IN ('approved','no_match','lookup_failed','not_requested','scoped_approved','scoped_no_match','scoped_lookup_failed') RETURNING id`)
        .bind(hash,row.id,row.metadata,row.reference_code,row.metadata_version,hash,crypto.randomUUID(),now()),
    ]);
    queued+=results[2].meta.changes;
  }
  return queued;
}
