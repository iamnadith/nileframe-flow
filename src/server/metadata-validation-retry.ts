import {metadataRetryAt,metadataRetryLimit} from './metadata-policy';
import {metadataTextHints} from './metadata-text-hints';
import {now} from './security';
import type {Env} from './types';

// Recover the old coarse rejection's absent timer, without resetting attempts
// or accepting rejected output. The subsequent attempt remains translation-only.
export async function recoverSavedTextValidationRetries(env:Env){
  if(await env.DB.prepare('SELECT auto_fetch_new FROM metadata_preferences WHERE id=1').first<number>('auto_fetch_new')!==1)return 0;
  const rows=(await env.DB.prepare(`SELECT t.id,t.job_id,t.status,t.attempts,t.created_at,t.error,j.metadata,j.metadata_version,j.reference_code,
      coalesce((SELECT max(e.created_at) FROM events e WHERE e.job_id=j.id AND e.kind='metadata_candidates' AND e.created_at>=t.created_at),t.created_at) AS failed_at
    FROM metadata_tasks t JOIN jobs j ON j.id=t.job_id
    WHERE t.provider_scope='saved-text' AND t.status IN ('lookup_failed','scoped_lookup_failed') AND t.attempts>0 AND t.attempts<? AND t.next_retry_at=0
      AND t.error LIKE '%TranslationValidationFailed%' AND j.panel_deleted_at=0
      AND j.status NOT IN ('cancelled','cancel_requested','paused','pause_requested')
    ORDER BY t.auto_checked_at,t.created_at,t.id LIMIT 50`).bind(metadataRetryLimit).all<{
      id:string;job_id:string;status:string;attempts:number;created_at:number;error:string;metadata:string;metadata_version:number;reference_code:string;failed_at:number;
    }>()).results;
  let scheduled=0;
  for(const row of rows){
    await env.DB.prepare("UPDATE metadata_tasks SET auto_checked_at=? WHERE id=? AND status=? AND attempts=? AND next_retry_at=0").bind(now(),row.id,row.status,row.attempts).run();
    let errors:{error?:string}[];
    try{const parsed=JSON.parse(row.error);if(!Array.isArray(parsed))continue;errors=parsed.filter(value=>value&&typeof value==='object'&&typeof value.error==='string').map(value=>({error:value.error}));}catch{continue;}
    if(!metadataTextHints(row.metadata,row.reference_code).length)continue;
    const deadline=metadataRetryAt(Number(row.attempts),false,false,errors,Number(row.failed_at),{savedText:true});
    if(!deadline)continue;
    const updated=await env.DB.batch([
      env.DB.prepare('SELECT id FROM metadata_tasks WHERE id=? FOR UPDATE').bind(row.id),
      env.DB.prepare('SELECT id FROM jobs WHERE id=? FOR UPDATE').bind(row.job_id),
      env.DB.prepare(`UPDATE metadata_tasks SET next_retry_at=? WHERE id=? AND job_id=? AND provider_scope='saved-text'
        AND status=? AND attempts=? AND created_at=? AND error=? AND next_retry_at=0
        AND EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1)
        AND EXISTS(SELECT 1 FROM jobs j WHERE j.id=metadata_tasks.job_id AND j.metadata=? AND j.metadata_version=? AND j.reference_code=?
          AND j.panel_deleted_at=0 AND j.status NOT IN ('cancelled','cancel_requested','paused','pause_requested'))`)
        .bind(Math.max(now(),deadline),row.id,row.job_id,row.status,row.attempts,row.created_at,row.error,row.metadata,row.metadata_version,row.reference_code),
    ]);
    scheduled+=updated[2].meta.changes;
  }
  return scheduled;
}
