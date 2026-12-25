import {metadataContentIdentity} from './metadata-content-identity';
import {now} from './security';
import type {Env} from './types';

// Continue only a recent explicit request interrupted before candidate creation
// on the old runner. Keep the same task, timestamp and spent attempt budget.
export async function resumeInterruptedRefreshes(env:Env,account:string){
  const error=JSON.stringify([{provider:'source-identifier',error:'The source identifier could not be verified. Review its source record before matching metadata.'}]);
  const eligible=`t.job_id=j.id AND t.account_id=? AND t.status='lookup_failed' AND t.attempts=1
    AND t.provider_scope IS NULL AND t.require_review=1 AND t.claim_hash IS NULL AND t.lease_until IS NULL
    AND t.error=? AND t.next_retry_at=0 AND t.created_at>=?
    AND j.panel_deleted_at=0 AND j.status='completed' AND j.media_id IS NOT NULL
    AND j.stage IN ('registered','processing','completed') AND j.metadata_status IN ('synced','partial')
    AND j.metadata_version=j.metadata_synced_version AND j.metadata_version>0 AND j.metadata::jsonb->>'automatic'='true'
    AND EXISTS(SELECT 1 FROM events e WHERE e.job_id=j.id AND e.kind='metadata_lookup_requested'
      AND e.created_at>=t.created_at AND e.data::jsonb->>'referenceCode'=j.reference_code)
    AND NOT EXISTS(SELECT 1 FROM metadata_candidates m WHERE m.job_id=j.id AND m.created_at>=t.created_at)`;
  const args=[account,error,now()-3600] as const;
  const rows=(await env.DB.prepare(`SELECT t.id,t.created_at,j.metadata,j.reference_code,j.metadata_version
    FROM metadata_tasks t,jobs j WHERE ${eligible} ORDER BY t.created_at DESC LIMIT 50`).bind(...args)
    .all<{id:string;created_at:number;metadata:string;reference_code:string;metadata_version:number}>()).results;
  let resumed=0;
  for(const row of rows){
    if(!metadataContentIdentity(row.metadata,row.reference_code))continue;
    const result=await env.DB.prepare(`UPDATE metadata_tasks t SET status='queued',error=NULL,account_id=NULL,run_id=NULL
      FROM jobs j WHERE ${eligible} AND t.id=? AND t.created_at=? AND j.metadata_version=? AND j.metadata=? AND j.reference_code=?`)
      .bind(...args,row.id,row.created_at,row.metadata_version,row.metadata,row.reference_code).run();
    resumed+=result.meta.changes;
  }
  return resumed;
}
