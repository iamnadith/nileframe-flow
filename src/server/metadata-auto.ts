import {normalizeReferenceCode,sourceReferenceCode} from '../lib/reference-code';
import {metadataContentIdentity,metadataContentIdentityHash} from './metadata-content-identity';
import {currentCohortSnapshot,verifiedCohortCandidate,cohortIdentityConflict,mergeCohortRepair} from './metadata-cohort-repair';
import {indexMetadata} from './metadata-library';
import {automaticFields,metadataCandidate,verifiedCandidate,mergeAutomaticMetadata,englishSupplement} from './metadata-auto-policy';
import {now} from './security';
import type {Env} from './types';

// Reuse a current lookup's saved proof, without dispatching another lookup or
// treating an earlier attempt's candidate as the current task's result.
export async function reconcileAutomaticMetadata(env:Env,limit=5):Promise<{reviewed:number;approved:number}>{
  if(await env.DB.prepare('SELECT auto_fetch_new FROM metadata_preferences WHERE id=1').first<number>('auto_fetch_new')!==1)return {reviewed:0,approved:0};
  const count=Math.max(0,Math.min(50,Math.trunc(limit)));
  if(!count||!Number.isFinite(count))return {reviewed:0,approved:0};
  const tasks=(await env.DB.prepare(`SELECT t.id AS task_id,t.created_at AS task_created_at,t.provider_scope,t.cohort_snapshot,j.id AS job_id,j.source_url,j.reference_code,j.metadata,j.metadata_version,j.avdanyu_lookup_hash,j.cohort_lookup_hash,j.asset_id,j.upload_id,j.media_id,j.generation
    FROM metadata_tasks t JOIN jobs j ON j.id=t.job_id WHERE t.status IN ('review','scoped_review') AND j.panel_deleted_at=0
    AND j.status NOT IN ('cancelled','cancel_requested')
    AND ((t.provider_scope IS DISTINCT FROM 'avdanyu' AND t.provider_scope IS DISTINCT FROM 'release-cohort') OR (t.require_review=0 AND j.status='completed' AND j.metadata_status IN ('synced','partial') AND j.metadata_version=j.metadata_synced_version AND j.media_id IS NOT NULL AND j.stage IN ('registered','processing','completed') AND j.metadata::jsonb->>'automatic'='true' AND EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1)))
    AND EXISTS(SELECT 1 FROM metadata_candidates c WHERE c.job_id=j.id AND c.status='review' AND c.created_at>=t.created_at)
    AND (t.review_checked_version IS DISTINCT FROM j.metadata_version OR t.auto_checked_at<=?)
    ORDER BY t.auto_checked_at,t.created_at DESC,t.id LIMIT ?`).bind(now()-86400,count).all<{
      task_id:string;task_created_at:number;provider_scope:string|null;job_id:string;source_url:string;reference_code:string;metadata:string;metadata_version:number;avdanyu_lookup_hash:string|null;cohort_snapshot:string|null;cohort_lookup_hash:string|null;asset_id:string;upload_id:string;media_id:string|null;generation:number;
    }>()).results;
  let approved=0;
  for(const task of tasks){
    // Failed verification still advances the bounded scan, so a newer set of
    // ambiguous candidates cannot indefinitely hide older verified records.
    const checked=await env.DB.prepare(`UPDATE metadata_tasks SET auto_checked_at=? WHERE id=? AND status IN ('review','scoped_review') AND created_at=?
      AND EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1)`)
      .bind(now(),task.task_id,task.task_created_at).run();
    if(!checked.meta.changes)continue;
    const route=sourceReferenceCode(task.source_url);
    if(route&&route!==normalizeReferenceCode(task.reference_code))continue;
    const contentIdentity=task.provider_scope==='avdanyu'?metadataContentIdentity(task.metadata,task.reference_code):null;
    const repair=task.provider_scope==='release-cohort',cohortJob={...task,id:task.job_id};
    const settleStale=(review=false)=>env.DB.batch([
      env.DB.prepare('SELECT id FROM metadata_tasks WHERE id=? FOR UPDATE').bind(task.task_id),
      env.DB.prepare('SELECT id FROM jobs WHERE id=? FOR UPDATE').bind(task.job_id),
      env.DB.prepare(`UPDATE metadata_tasks SET status=?,require_review=CASE WHEN ?=1 THEN 1 ELSE require_review END,next_retry_at=0,claim_hash=NULL,lease_until=NULL
        WHERE id=? AND provider_scope=? AND status='scoped_review' AND require_review=0 AND created_at=?
        AND EXISTS(SELECT 1 FROM jobs WHERE id=metadata_tasks.job_id AND metadata=? AND metadata_version=? AND reference_code=? AND avdanyu_lookup_hash IS NOT DISTINCT FROM ?
          AND (?<>1 OR (cohort_lookup_hash IS NOT DISTINCT FROM ? AND asset_id=? AND upload_id=? AND media_id IS NOT DISTINCT FROM ? AND generation=? AND metadata_tasks.cohort_snapshot=?)))`)
        .bind(review?'scoped_review':'scoped_no_match',Number(review),task.task_id,task.provider_scope,task.task_created_at,task.metadata,task.metadata_version,task.reference_code,task.avdanyu_lookup_hash,
          Number(repair),task.cohort_lookup_hash,task.asset_id,task.upload_id,task.media_id,task.generation,task.cohort_snapshot),
    ]);
    if(task.provider_scope==='avdanyu'&&(!contentIdentity||await metadataContentIdentityHash(contentIdentity)!==task.avdanyu_lookup_hash)){
      await settleStale();continue;
    }
    if(repair&&!await currentCohortSnapshot(cohortJob,task.cohort_snapshot)){await settleStale();continue;}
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
    if(value.success&&cohortIdentityConflict(value.data))continue;
    if(repair&&value.success){
      if(cohortIdentityConflict(value.data))continue;
      if(!verifiedCohortCandidate(value.data,cohortJob,task.task_created_at)){await settleStale();continue;}
    }
    if(task.provider_scope==='avdanyu'&&value.success&&value.data.projectData.contentId!==contentIdentity?.contentId){await settleStale();continue;}
    if(value.success&&task.provider_scope)value={...value,data:englishSupplement(value.data)};
    if(value.success)value={...value,data:automaticFields(value.data)};
    if(!value.success||task.provider_scope==='avdanyu'&&value.data.provider!=='avdanyu'||!verifiedCandidate(value.data,task.reference_code,task.source_url)||value.data.patch.referenceCode&&normalizeReferenceCode(value.data.patch.referenceCode)!==normalizeReferenceCode(task.reference_code))continue;
    const merged=repair?mergeCohortRepair(value.data,task.metadata):mergeAutomaticMetadata(value.data,task.metadata,task.reference_code,{supplemental:task.provider_scope==='jav321'||task.provider_scope==='saved-text'||task.provider_scope==='avdanyu'});
    if(!merged){if(repair)await settleStale(true);continue;}
    const requestId=crypto.randomUUID(),metadata=JSON.stringify({requestId,automatic:true,patch:merged.patch,provenance:merged.provenance,projectData:merged.projectData});
    const [, , ,changed]=await env.DB.batch([
      env.DB.prepare('SELECT id FROM metadata_tasks WHERE id=? FOR UPDATE').bind(task.task_id),
      env.DB.prepare('SELECT id FROM jobs WHERE id=? FOR UPDATE').bind(task.job_id),
      env.DB.prepare('SELECT id FROM metadata_candidates WHERE id=? FOR UPDATE').bind(row.id),
      env.DB.prepare(`UPDATE jobs SET metadata=?,metadata_version=metadata_version+1,metadata_status='approved',cohort_repair_audit=CASE WHEN ?=1 THEN coalesce(cohort_repair_audit,?) ELSE cohort_repair_audit END,
        status=CASE WHEN status='failed' AND error='panel_approval_required' THEN 'blocked' WHEN status IN ('completed','failed') AND media_id IS NOT NULL THEN 'queued' ELSE status END,
        attempts=CASE WHEN status IN ('completed','failed') AND media_id IS NOT NULL THEN 0 ELSE attempts END,updated_at=?,available_at=?
        WHERE id=? AND metadata_version=? AND metadata=? AND reference_code=? AND panel_deleted_at=0 AND status NOT IN ('cancelled','cancel_requested')
        AND (?<>1 OR avdanyu_lookup_hash IS NOT DISTINCT FROM ?)
        AND (?<>1 OR (cohort_lookup_hash IS NOT DISTINCT FROM ? AND asset_id=? AND upload_id=? AND media_id IS NOT DISTINCT FROM ? AND generation=? AND EXISTS(SELECT 1 FROM metadata_tasks WHERE id=? AND cohort_snapshot=? AND require_review=0)))
        AND (?<>1 OR (status='completed' AND metadata_status IN ('synced','partial') AND metadata_version=metadata_synced_version AND media_id IS NOT NULL AND stage IN ('registered','processing','completed') AND metadata::jsonb->>'automatic'='true' AND EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1)
          AND EXISTS(SELECT 1 FROM metadata_tasks WHERE id=? AND require_review=0)))
        AND EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1)
        AND EXISTS(SELECT 1 FROM metadata_tasks t WHERE t.id=? AND t.job_id=jobs.id AND t.status IN ('review','scoped_review') AND t.created_at=?)
        AND EXISTS(SELECT 1 FROM metadata_candidates c WHERE c.id=? AND c.job_id=jobs.id AND c.status='review' AND c.reference_code=? AND c.data=? AND c.provenance=? AND c.created_at=?)
        AND (SELECT count(*) FROM metadata_candidates c WHERE c.job_id=jobs.id AND c.created_at=(SELECT max(latest.created_at) FROM metadata_candidates latest WHERE latest.job_id=jobs.id AND latest.created_at>=?))=1
        AND NOT EXISTS(SELECT 1 FROM metadata_candidates c WHERE c.job_id=jobs.id AND c.created_at>?)`)
        .bind(metadata,Number(repair),JSON.stringify({metadata:task.metadata,metadataVersion:task.metadata_version,identityHash:task.cohort_lookup_hash,createdAt:now()}),now(),now(),task.job_id,task.metadata_version,task.metadata,task.reference_code,Number(task.provider_scope==='avdanyu'),task.avdanyu_lookup_hash,
          Number(repair),task.cohort_lookup_hash,task.asset_id,task.upload_id,task.media_id,task.generation,task.task_id,task.cohort_snapshot,Number(task.provider_scope==='avdanyu'||repair),task.task_id,task.task_id,task.task_created_at,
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
  if(tasks.length)await env.DB.prepare(`UPDATE metadata_tasks t SET review_checked_version=v.version
    FROM jsonb_to_recordset(?::text::jsonb) AS v(id text,created bigint,version bigint)
    WHERE t.id=v.id AND t.status IN ('review','scoped_review') AND t.created_at=v.created
      AND EXISTS(SELECT 1 FROM jobs j WHERE j.id=t.job_id AND j.metadata_version=v.version)`)
    .bind(JSON.stringify(tasks.map(t=>({id:t.task_id,created:t.task_created_at,version:t.metadata_version})))).run();
  return {reviewed:tasks.length,approved};
}
