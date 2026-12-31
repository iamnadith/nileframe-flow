import {now} from './security';
import type {Env} from './types';

// A destination authorization failure is a recoverable follow-up state. Never
// advance media identity, re-upload a file, or take an active worker's claim.
export async function blockUnavailableConnections(env:Env){
  return env.DB.prepare(`UPDATE jobs j SET status='blocked',error='dashboard_authorization_required',updated_at=?
    WHERE (j.status IN ('queued','failed') OR (j.status='running' AND j.lease_until<?))
      AND (j.error IS NULL OR j.error IN ('request_failed','dashboard_authorization_required'))
    AND EXISTS(SELECT 1 FROM panels p JOIN connections c ON c.id=p.connection_id
      WHERE p.id=j.panel_id AND (c.status<>'connected' OR p.enabled=0))`)
    .bind(now(),now()).run();
}

export async function resumeConnectionJobs(env:Env,connectionId:string){
  return env.DB.prepare(`WITH recovered AS (
    UPDATE jobs j SET status='queued',error=NULL,attempts=0,available_at=?,updated_at=?,claim_hash=NULL,lease_until=NULL
    WHERE j.status IN ('blocked','failed') AND j.error='dashboard_authorization_required'
    AND EXISTS(SELECT 1 FROM panels p JOIN connections c ON c.id=p.connection_id
      WHERE p.id=j.panel_id AND p.enabled=1 AND p.connection_id=? AND c.status='connected') RETURNING id,generation)
    INSERT INTO events(job_id,kind,data,dedupe,created_at)
    SELECT id,'dashboard_connection_restored',json_build_object('generation',generation)::text,?||id,? FROM recovered`)
    .bind(now(),now(),connectionId,'dashboard-restored:'+crypto.randomUUID()+':',now()).run();
}

// Manual retry is scoped to one exact destination so a healthy connection can
// release its stuck transfers without changing any other panel's job state.
export async function resumePanelJobs(env:Env,panelId:string){
  const result=await env.DB.prepare(`WITH recovered AS (
    UPDATE jobs j SET status='queued',error=NULL,attempts=0,available_at=?,updated_at=?,claim_hash=NULL,lease_until=NULL,
      worker_id=NULL,account_id=NULL
    WHERE j.status IN ('blocked','failed') AND j.error='dashboard_authorization_required' AND j.panel_id=?
      AND EXISTS(SELECT 1 FROM panels p JOIN connections c ON c.id=p.connection_id
        WHERE p.id=j.panel_id AND p.enabled=1 AND c.status='connected') RETURNING id,generation)
    INSERT INTO events(job_id,kind,data,dedupe,created_at)
    SELECT id,'dashboard_connection_restored',json_build_object('generation',generation,'manual',true)::text,
      ?||id,? FROM recovered RETURNING job_id`)
    .bind(now(),now(),panelId,'dashboard-manual-retry:'+crypto.randomUUID()+':',now()).all<{job_id:string}>();
  return result.results.length;
}
