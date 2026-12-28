import {reconcileTransferDeletions} from './transfer-deletions';
import {recoverMetadataCastCredits} from './metadata-cast-recovery';
import {recoverMetadataLanguageFlags} from './metadata-language-recovery';
import {queueMissingInitialMetadata} from './metadata-preferences';
import {reconcileAutomaticMetadata} from './metadata-auto';
import {reconcileTechnicalTags} from './metadata-tag-cleanup';
import {now} from './security';
import type {Env} from './types';
import {blockUnavailableConnections} from './connection-recovery';
import {metadataRetryLimit} from './metadata-policy';
import {resumeInitialSourceMetadata} from './metadata-source-recovery';

export async function maintain(env: Env) {
  const scheduled=await env.DB.prepare('UPDATE pool_lock SET maintained_at=? WHERE id=1 AND maintained_at<=? RETURNING id').bind(now(),now()-30).first();
  if(!scheduled)return;
  try{await reconcileTransferDeletions(env);}catch{console.warn('Exact transfer deletion reconciliation deferred.');}
  await blockUnavailableConnections(env);
  // Only seed first lookups. Saved evidence can still be reconciled locally.
  await queueMissingInitialMetadata(env);
  await resumeInitialSourceMetadata(env);
  await reconcileAutomaticMetadata(env,5);
  await recoverMetadataLanguageFlags(env,5);
  await recoverMetadataCastCredits(env,5);
  await reconcileTechnicalTags(env,5);
  await env.DB.batch([
    env.DB.prepare("UPDATE browser_verifications SET state='expired',frame=NULL WHERE state='waiting' AND (expires_at<=? OR updated_at<?)").bind(now(),now()-45),
    env.DB.prepare('DELETE FROM browser_verifications WHERE expires_at<?').bind(now()-86400),
    env.DB.prepare('DELETE FROM flow_operations WHERE expires_at<?').bind(now()),
    env.DB.prepare("UPDATE jobs SET status='blocked' WHERE status='failed' AND error='panel_approval_required'"),
    env.DB.prepare(`UPDATE metadata_tasks SET status=CASE WHEN provider_scope IS NULL THEN 'lookup_failed' ELSE 'scoped_lookup_failed' END,claim_hash=NULL,account_id=NULL,lease_until=NULL,next_retry_at=0,
      error='[{"provider":"flow","error":"The metadata worker stopped repeatedly. Request a fresh lookup."}]'
      WHERE status IN ('running','queued','scoped_running','scoped_queued') AND attempts>=${metadataRetryLimit} AND (status IN ('queued','scoped_queued') OR lease_until<?)`).bind(now()),
    env.DB.prepare("UPDATE metadata_tasks SET next_retry_at=0 WHERE next_retry_at<>0 AND status IN ('review','scoped_review','approved','scoped_approved')"),
    env.DB.prepare(`UPDATE metadata_tasks t SET status=CASE WHEN t.provider_scope IS NULL THEN 'queued' ELSE 'scoped_queued' END,claim_hash=NULL,account_id=NULL,lease_until=NULL
      FROM jobs j WHERE j.id=t.job_id AND j.status NOT IN ('paused','pause_requested','cancelled','cancel_requested')
      AND t.attempts<${metadataRetryLimit} AND t.next_retry_at>0 AND t.next_retry_at<=?
      AND t.status IN ('lookup_failed','no_match','scoped_lookup_failed','scoped_no_match')`).bind(now()),
    env.DB.prepare("UPDATE source_pages SET status='failed',error='The listing worker stopped. Reload this page to retry.',claim_hash=NULL WHERE status='running' AND lease_until<? AND attempts>=3").bind(now()),
    env.DB.prepare("UPDATE jobs SET status='failed',error='The retry limit was reached.' WHERE status='queued' AND attempts>=max_attempts"),
    env.DB.prepare("UPDATE jobs SET status=CASE status WHEN 'cancel_requested' THEN 'cancelled' WHEN 'pause_requested' THEN 'paused' ELSE 'failed' END,error='The worker lease expired.',claim_hash=NULL WHERE lease_until<? AND (status IN ('cancel_requested','pause_requested') OR (status='running' AND attempts>=max_attempts))").bind(now()),
    env.DB.prepare('DELETE FROM sessions WHERE expires_at<?').bind(now()),env.DB.prepare('DELETE FROM oauth_states WHERE expires_at<?').bind(now()),
    env.DB.prepare('DELETE FROM github_states WHERE expires_at<?').bind(now()),
    env.DB.prepare('DELETE FROM worker_credentials WHERE expires_at<?').bind(now()),
    env.DB.prepare("UPDATE accounts SET enabled=0,token='',state='offline' WHERE id LIKE 'local:%' AND enabled=1 AND (checked_at<=? OR sync_until<=?)").bind(now()-90,now()),
    env.DB.prepare("DELETE FROM accounts WHERE id LIKE 'local:%' AND enabled=0 AND state='pairing' AND sync_until<?").bind(now()),
  ]);
}
