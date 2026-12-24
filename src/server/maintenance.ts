import {now} from './security';
import type {Env} from './types';
import {blockUnavailableConnections} from './connection-recovery';

export async function maintain(env: Env) {
  const scheduled=await env.DB.prepare('UPDATE pool_lock SET maintained_at=? WHERE id=1 AND maintained_at<=? RETURNING id').bind(now(),now()-30).first();
  if(!scheduled)return;
  await blockUnavailableConnections(env);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM flow_operations WHERE expires_at<?').bind(now()),
    env.DB.prepare("UPDATE jobs SET status='blocked' WHERE status='failed' AND error='panel_approval_required'"),
    env.DB.prepare(`UPDATE metadata_tasks SET status='lookup_failed',claim_hash=NULL,account_id=NULL,lease_until=NULL,next_retry_at=0,
      error='[{"provider":"flow","error":"The metadata worker stopped repeatedly. Request a fresh lookup."}]'
      WHERE status='running' AND lease_until<? AND attempts>=5`).bind(now()),
    env.DB.prepare(`UPDATE metadata_tasks t SET status='queued',claim_hash=NULL,account_id=NULL,lease_until=NULL
      FROM jobs j WHERE j.id=t.job_id AND j.status<>'cancelled' AND t.attempts<5
      AND ((t.next_retry_at>0 AND t.next_retry_at<=?) OR (t.next_retry_at=0 AND t.status='review'))
      AND (t.status IN ('lookup_failed','no_match') OR (t.status='review'
        AND (j.metadata_version=0 OR j.metadata::jsonb->>'referenceOnly'='true' OR j.metadata::jsonb->>'automatic'='true')
        AND coalesce(j.metadata::jsonb#>>'{projectData,presentation,formatVersion}','') NOT IN ('7'))
      OR (t.status='approved' AND j.metadata::jsonb->>'automatic'='true'
        AND (coalesce(j.metadata::jsonb#>>'{projectData,presentation,formatVersion}','')<>'7'
          OR j.metadata::jsonb#>>'{projectData,castSummary,needsIdentityReview}'='true'
          OR CASE WHEN jsonb_typeof(j.metadata::jsonb#>'{projectData,presentation,untranslatedFields}')='array'
          THEN jsonb_array_length(j.metadata::jsonb#>'{projectData,presentation,untranslatedFields}') ELSE 0 END>0)))`).bind(now()),
    env.DB.prepare("UPDATE source_pages SET status='failed',error='The listing worker stopped. Reload this page to retry.',claim_hash=NULL WHERE status='running' AND lease_until<? AND attempts>=3").bind(now()),
    env.DB.prepare("UPDATE jobs SET status='failed',error='The retry limit was reached.' WHERE status='queued' AND attempts>=max_attempts"),
    env.DB.prepare("UPDATE jobs SET status=CASE status WHEN 'cancel_requested' THEN 'cancelled' WHEN 'pause_requested' THEN 'paused' ELSE 'failed' END,error='The worker lease expired.',claim_hash=NULL WHERE lease_until<? AND (status IN ('cancel_requested','pause_requested') OR (status='running' AND attempts>=max_attempts))").bind(now()),
    env.DB.prepare('DELETE FROM sessions WHERE expires_at<?').bind(now()),env.DB.prepare('DELETE FROM oauth_states WHERE expires_at<?').bind(now()),
    env.DB.prepare('DELETE FROM github_states WHERE expires_at<?').bind(now()),
    env.DB.prepare('DELETE FROM worker_credentials WHERE expires_at<?').bind(now()),
  ]);
}
