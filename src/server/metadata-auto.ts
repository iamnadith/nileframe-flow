import {normalizeReferenceCode} from '../lib/reference-code';
import {metadataContentIdentity,metadataContentIdentityHash} from './metadata-content-identity';
import {indexMetadata} from './metadata-library';
import {metadataCandidate,verifiedCandidate,mergeAutomaticMetadata,englishSupplement} from './metadata-auto-policy';
import {now} from './security';
import type {Env} from './types';

// Reuse a current lookup's saved proof, without dispatching another lookup or
// treating an earlier attempt's candidate as the current task's result.
export async function reconcileAutomaticMetadata(env:Env,limit=5):Promise<{reviewed:number;approved:number}>{
  if(await env.DB.prepare('SELECT auto_fetch_new FROM metadata_preferences WHERE id=1').first<number>('auto_fetch_new')!==1)return {reviewed:0,approved:0};
  const count=Math.max(0,Math.min(50,Math.trunc(limit)));
  if(!count||!Number.isFinite(count))return {reviewed:0,approved:0};
  const tasks=(await env.DB.prepare(`SELECT t.id AS task_id,t.created_at AS task_created_at,t.provider_scope,j.id AS job_id,j.reference_code,j.metadata,j.metadata_version,j.avdanyu_lookup_hash
    FROM metadata_tasks t JOIN jobs j ON j.id=t.job_id WHERE t.status IN ('review','scoped_review') AND j.panel_deleted_at=0
    AND j.status NOT IN ('cancelled','cancel_requested')
    AND (t.provider_scope IS DISTINCT FROM 'avdanyu' OR (t.require_review=0 AND j.status='completed' AND j.metadata_status IN ('synced','partial') AND j.metadata_version=j.metadata_synced_version AND j.media_id IS NOT NULL AND j.stage IN ('registered','processing','completed') AND j.metadata::jsonb->>'automatic'='true' AND EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1)))
    AND EXISTS(SELECT 1 FROM metadata_candidates c WHERE c.job_id=j.id AND c.status='review' AND c.created_at>=t.created_at)
    ORDER BY t.auto_checked_at,t.created_at DESC,t.id LIMIT ?`).bind(count).all<{
      task_id:string;task_created_at:number;provider_scope:string|null;job_id:string;reference_code:string;metadata:string;metadata_version:number;avdanyu_lookup_hash:string|null;
    }>()).results;
  let approved=0;
  for(const task of tasks){
    // Failed verification still advances the bounded scan, so a newer set of
    // ambiguous candidates cannot indefinitely hide older verified records.
    const checked=await env.DB.prepare(`UPDATE metadata_tasks SET auto_checked_at=? WHERE id=? AND status IN ('review','scoped_review') AND created_at=?
      AND EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1)`)
      .bind(now(),task.task_id,task.task_created_at).run();
    if(!checked.meta.changes)continue;
    const contentIdentity=task.provider_scope==='avdanyu'?metadataContentIdentity(task.metadata,task.reference_code):null;
    const settleStale=()=>env.DB.batch([
      env.DB.prepare('SELECT id FROM metadata_tasks WHERE id=? FOR UPDATE').bind(task.task_id),
      env.DB.prepare('SELECT id FROM jobs WHERE id=? FOR UPDATE').bind(task.job_id),
      env.DB.prepare(`UPDATE metadata_tasks SET status='scoped_no_match',next_retry_at=0,claim_hash=NULL,lease_until=NULL
        WHERE id=? AND provider_scope='avdanyu' AND status='scoped_review' AND require_review=0 AND created_at=?
        AND EXISTS(SELECT 1 FROM jobs WHERE id=metadata_tasks.job_id AND metadata=? AND metadata_version=? AND reference_code=? AND avdanyu_lookup_hash IS NOT DISTINCT FROM ?)`)
        .bind(task.task_id,task.task_created_at,task.metadata,task.metadata_version,task.reference_code,task.avdanyu_lookup_hash),
    ]);
    if(task.provider_scope==='avdanyu'&&(!contentIdentity||await metadataContentIdentityHash(contentIdentity)!==task.avdanyu_lookup_hash)){
      await settleStale();continue;
    }
    const candidates=(await env.DB.prepare(`SELECT id,provider,reference_code,data,provenance,created_at FROM metadata_candidates
      WHERE job_id=? AND status='review' AND created_at>=? AND created_at=(SELECT max(created_at) FROM metadata_candidates WHERE job_id=? AND created_at>=?)
      ORDER BY id LIMIT 2`).bind(task.job_id,task.task_created_at,task.job_id,task.task_created_at).all<{
        id:string;provider:string;reference_code:string;data:string;provenance:string;created_at:number;
      }>()).results;
    if(candidates.length!==1)continue;
    const row=candidates[0];
    if(normalizeReferenceCode(row.reference_code)!==normalizeReferenceCode(task.reference_code))continue;
    let value;
    try{value=metadataCandidate.safeParse({...JSON.parse(row.data),provider:row.provider,referenceCode:row.reference_code,provenance:JSON.parse(row.provenance)});}catch{continue;}
    if(task.provider_scope==='avdanyu'&&value.success&&value.data.projectData.contentId!==contentIdentity?.contentId){await settleStale();continue;}
    if(value.success&&task.provider_scope)value={...value,data:englishSupplement(value.data)};
    if(!value.success||task.provider_scope==='avdanyu'&&value.data.provider!=='avdanyu'||!verifiedCandidate(value.data,task.reference_code)||value.data.patch.referenceCode&&normalizeReferenceCode(value.data.patch.referenceCode)!==normalizeReferenceCode(task.reference_code))continue;
    const merged=mergeAutomaticMetadata(value.data,task.metadata,task.reference_code,{supplemental:task.provider_scope==='jav321'||task.provider_scope==='saved-text'||task.provider_scope==='avdanyu'});
    if(!merged)continue;
    const requestId=crypto.randomUUID(),metadata=JSON.stringify({requestId,automatic:true,patch:merged.patch,provenance:merged.provenance,projectData:merged.projectData});
    const [, , ,changed]=await env.DB.batch([
      env.DB.prepare('SELECT id FROM metadata_tasks WHERE id=? FOR UPDATE').bind(task.task_id),
      env.DB.prepare('SELECT id FROM jobs WHERE id=? FOR UPDATE').bind(task.job_id),
      env.DB.prepare('SELECT id FROM metadata_candidates WHERE id=? FOR UPDATE').bind(row.id),
      env.DB.prepare(`UPDATE jobs SET metadata=?,metadata_version=metadata_version+1,metadata_status='approved',
        status=CASE WHEN status='failed' AND error='panel_approval_required' THEN 'blocked' WHEN status IN ('completed','failed') THEN 'queued' ELSE status END,
        attempts=CASE WHEN status IN ('completed','failed') THEN 0 ELSE attempts END,updated_at=?,available_at=?
        WHERE id=? AND metadata_version=? AND metadata=? AND reference_code=? AND panel_deleted_at=0 AND status NOT IN ('cancelled','cancel_requested')
        AND (?<>1 OR avdanyu_lookup_hash IS NOT DISTINCT FROM ?)
        AND (?<>1 OR (status='completed' AND metadata_status IN ('synced','partial') AND metadata_version=metadata_synced_version AND media_id IS NOT NULL AND stage IN ('registered','processing','completed') AND metadata::jsonb->>'automatic'='true' AND EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1)
          AND EXISTS(SELECT 1 FROM metadata_tasks WHERE id=? AND require_review=0)))
        AND EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1)
        AND EXISTS(SELECT 1 FROM metadata_tasks t WHERE t.id=? AND t.job_id=jobs.id AND t.status IN ('review','scoped_review') AND t.created_at=?)
        AND EXISTS(SELECT 1 FROM metadata_candidates c WHERE c.id=? AND c.job_id=jobs.id AND c.status='review' AND c.reference_code=? AND c.data=? AND c.provenance=? AND c.created_at=?)
        AND (SELECT count(*) FROM metadata_candidates c WHERE c.job_id=jobs.id AND c.created_at=(SELECT max(latest.created_at) FROM metadata_candidates latest WHERE latest.job_id=jobs.id AND latest.created_at>=?))=1
        AND NOT EXISTS(SELECT 1 FROM metadata_candidates c WHERE c.job_id=jobs.id AND c.created_at>?)`)
        .bind(metadata,now(),now(),task.job_id,task.metadata_version,task.metadata,task.reference_code,Number(task.provider_scope==='avdanyu'),task.avdanyu_lookup_hash,Number(task.provider_scope==='avdanyu'),task.task_id,task.task_id,task.task_created_at,
          row.id,row.reference_code,row.data,row.provenance,row.created_at,task.task_created_at,row.created_at),
      env.DB.prepare(`UPDATE metadata_candidates SET status='approved' WHERE id=? AND job_id=? AND EXISTS(SELECT 1 FROM jobs WHERE id=? AND metadata=?)`)
        .bind(row.id,task.job_id,task.job_id,metadata),
      env.DB.prepare(`UPDATE metadata_tasks SET status=CASE WHEN provider_scope IS NULL THEN 'approved' ELSE 'scoped_approved' END,require_review=0,claim_hash=NULL,lease_until=NULL,next_retry_at=0
        WHERE id=? AND status IN ('review','scoped_review') AND created_at=? AND EXISTS(SELECT 1 FROM jobs WHERE id=? AND metadata=?)`)
        .bind(task.task_id,task.task_created_at,task.job_id,metadata),
      env.DB.prepare(`INSERT INTO events(job_id,kind,data,dedupe,created_at)
        SELECT id,'metadata_auto_approved',?,?,? FROM jobs WHERE id=? AND metadata=? ON CONFLICT(dedupe) DO NOTHING`)
        .bind(JSON.stringify({candidateId:row.id,provider:merged.provider,referenceCode:task.reference_code,fields:Object.keys(merged.patch),requestId,reconciled:true}),
          'auto-metadata:'+requestId,now(),task.job_id,metadata),
    ]);
    if(changed.meta.changes){approved++;await indexMetadata(env,task.job_id).catch(()=>console.warn('Metadata library indexing deferred'));}
  }
  return {reviewed:tasks.length,approved};
}
