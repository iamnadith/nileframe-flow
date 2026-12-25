import {queueAvdanyuMetadata} from './metadata-avdanyu';
import {queueCohortRepair} from './metadata-cohort-repair';
import {recoverMetadataCastCredits} from './metadata-cast-recovery';
import {recoverMetadataLanguageFlags} from './metadata-language-recovery';
import {recoverSavedTextValidationRetries} from './metadata-validation-retry';
import {queueMissingInitialMetadata} from './metadata-preferences';
import {reconcileAutomaticMetadata} from './metadata-auto';
import {scheduleDeferredMetadata} from './metadata-retry';
import {reconcileTechnicalTags} from './metadata-tag-cleanup';
import {queueSavedTextRecovery} from './metadata-text-recovery';
import {now} from './security';
import type {Env} from './types';
import {blockUnavailableConnections} from './connection-recovery';
import {metadataRetryLimit} from './metadata-policy';

export async function maintain(env: Env) {
  const scheduled=await env.DB.prepare('UPDATE pool_lock SET maintained_at=? WHERE id=1 AND maintained_at<=? RETURNING id').bind(now(),now()-30).first();
  if(!scheduled)return;
  await blockUnavailableConnections(env);
  await queueMissingInitialMetadata(env);
  await reconcileAutomaticMetadata(env,5);
  await recoverMetadataLanguageFlags(env,5);
  await recoverMetadataCastCredits(env,5);
  await reconcileTechnicalTags(env,5);
  await queueSavedTextRecovery(env,5);
  await queueCohortRepair(env,25);
  await queueAvdanyuMetadata(env,25);
  await scheduleDeferredMetadata(env);
  await recoverSavedTextValidationRetries(env);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM flow_operations WHERE expires_at<?').bind(now()),
    env.DB.prepare("UPDATE jobs SET status='blocked' WHERE status='failed' AND error='panel_approval_required'"),
    env.DB.prepare(`UPDATE metadata_tasks SET status=CASE WHEN provider_scope IS NULL THEN 'lookup_failed' ELSE 'scoped_lookup_failed' END,claim_hash=NULL,account_id=NULL,lease_until=NULL,next_retry_at=0,
      error='[{"provider":"flow","error":"The metadata worker stopped repeatedly. Request a fresh lookup."}]'
      WHERE status IN ('running','queued','scoped_running','scoped_queued') AND attempts>=${metadataRetryLimit} AND (status IN ('queued','scoped_queued') OR lease_until<?)`).bind(now()),
    env.DB.prepare("UPDATE metadata_tasks SET next_retry_at=0 WHERE next_retry_at<>0 AND (status IN ('review','scoped_review') OR (status IN ('approved','scoped_approved') AND NOT EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1)))"),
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
  ]);
}
