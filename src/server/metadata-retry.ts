import type {Env} from './types';
import {now} from './security';
import {metadataRetryLimit} from './metadata-policy';

export function hasDeferredMetadata(saved:string){
  try{
    const data=JSON.parse(saved),project=data.projectData??{};
    const manual=(field:string)=>Object.hasOwn(data.patch??{},field)&&(!data.provenance?.[field]||String(data.provenance[field].provider).trim().toLowerCase()==='manual');
    if(typeof data.patch?.title==='string'&&!manual('title')&&/(?:\*{2,}|●{2,}|■{2,}|\[(?:censored|redacted)\])/i.test(data.patch.title))return true;
    if(Array.isArray(project.translationPending)&&project.translationPending.some((field:unknown)=>typeof field==='string'&&['title','semanticDescription','caption'].includes(field)&&!manual(field)&&!data.patch?.[field]&&typeof project.original?.[field]==='string'&&project.original[field].trim()))return true;
    return !manual('performers')&&Array.isArray(project.cast)&&project.cast.some((person:{englishAvailable?:boolean})=>person?.englishAvailable===false)&&Array.isArray(project.performerLookups)&&project.performerLookups.some((lookup:{status?:string})=>['deferred','unavailable'].includes(lookup?.status??''));
  }catch{return false;}
}

// Retry actual source-backed language gaps, not missing optional catalog fields.
// Existing attempts are retained. Three attempts and hourly spacing bound work.
export async function scheduleDeferredMetadata(env:Env){
  if(await env.DB.prepare('SELECT auto_fetch_new FROM metadata_preferences WHERE id=1').first<number>('auto_fetch_new')!==1)return;
  const rows=await env.DB.prepare(`SELECT t.id,t.job_id,t.attempts,t.created_at,t.next_retry_at,t.provider_scope,j.metadata,j.metadata_version,j.reference_code FROM metadata_tasks t JOIN jobs j ON j.id=t.job_id
    WHERE t.status IN ('approved','scoped_approved') AND t.provider_scope IS DISTINCT FROM 'avdanyu' AND t.provider_scope IS DISTINCT FROM 'release-cohort' AND (t.next_retry_at>0 OR t.attempts<?) AND j.metadata_status IN ('partial','synced','approved') AND j.panel_deleted_at=0
      AND j.status NOT IN ('cancelled','cancel_requested','paused','pause_requested')
      AND (t.next_retry_at>0 OR j.metadata LIKE '%"translationPending"%' OR j.metadata LIKE '%"englishAvailable"%'
        OR j.metadata LIKE '%**%' OR j.metadata LIKE '%●●%' OR j.metadata LIKE '%■■%'
        OR lower(j.metadata) LIKE '%[censored]%' OR lower(j.metadata) LIKE '%[redacted]%')
    ORDER BY CASE WHEN t.next_retry_at>0 AND t.next_retry_at<=? THEN 0 ELSE 1 END,t.auto_checked_at,t.created_at,t.id LIMIT 50`).bind(metadataRetryLimit,now()).all<{
      id:string;job_id:string;provider_scope:string|null;attempts:number;created_at:number;next_retry_at:number;metadata:string;metadata_version:number;reference_code:string;
    }>();
  for(const row of rows.results){
    const checked=await env.DB.prepare(`UPDATE metadata_tasks SET auto_checked_at=? WHERE id=? AND status IN ('approved','scoped_approved') AND created_at=? AND attempts=? AND next_retry_at=?
      AND EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1)`)
      .bind(now(),row.id,row.created_at,row.attempts,row.next_retry_at).run();
    if(!checked.meta.changes)continue;
    const deferred=hasDeferredMetadata(row.metadata)&&row.attempts<metadataRetryLimit,time=now();
    if(!deferred&&row.next_retry_at===0||deferred&&row.next_retry_at>time)continue;
    const due=deferred&&row.next_retry_at>0&&row.next_retry_at<=time;
    const retryAt=!deferred||due?0:time+3600*Math.max(1,Number(row.attempts));
    await env.DB.batch([
      env.DB.prepare('SELECT id FROM metadata_tasks WHERE id=? FOR UPDATE').bind(row.id),
      env.DB.prepare('SELECT id FROM jobs WHERE id=? FOR UPDATE').bind(row.job_id),
      env.DB.prepare(`UPDATE metadata_tasks SET next_retry_at=?,status=?,require_review=CASE WHEN ?=1 THEN 0 ELSE require_review END,
        claim_hash=CASE WHEN ?=1 THEN NULL ELSE claim_hash END,account_id=CASE WHEN ?=1 THEN NULL ELSE account_id END,
        lease_until=CASE WHEN ?=1 THEN NULL ELSE lease_until END
        WHERE id=? AND job_id=? AND status IN ('approved','scoped_approved') AND attempts=? AND created_at=? AND next_retry_at=?
        AND EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1)
        AND EXISTS(SELECT 1 FROM jobs j WHERE j.id=metadata_tasks.job_id AND j.metadata=? AND j.metadata_version=? AND j.reference_code=?
          AND j.metadata_status IN ('partial','synced','approved') AND j.panel_deleted_at=0 AND j.status NOT IN ('cancelled','cancel_requested','paused','pause_requested'))`)
        .bind(retryAt,due?(row.provider_scope?'scoped_queued':'queued'):(row.provider_scope?'scoped_approved':'approved'),Number(due),Number(due),Number(due),Number(due),row.id,row.job_id,row.attempts,row.created_at,row.next_retry_at,
          row.metadata,row.metadata_version,row.reference_code),
    ]);
  }
}
