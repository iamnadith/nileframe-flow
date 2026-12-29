import {nonContentTagReason,tagKey} from '../lib/metadata-tags';
import {metadataCandidate,verifiedCandidate} from './metadata-auto-policy';
import {indexMetadata} from './metadata-library';
import {now} from './security';
import type {Env} from './types';

// Tags alone must have a trustworthy, exact-release source. Approval of other
// fields is not permission to remove an authored/manual taxonomy field.
export function cleanSourceMetadataTags(saved:string,referenceCode:string):Record<string,unknown>|null{
  try{
    const data=JSON.parse(saved),tags=data.patch?.tags,proof=data.provenance?.tags;
    if(!Array.isArray(tags)||!proof||String(proof.provider).trim().toLowerCase()==='manual')return null;
    const candidate=metadataCandidate.safeParse({provider:'multi-source',referenceCode,patch:{tags},provenance:{tags:proof},projectData:data.projectData??{}});
    if(!candidate.success||!verifiedCandidate(candidate.data,referenceCode))return null;
    const removed=tags.filter(tag=>nonContentTagReason(tag));
    if(!removed.length)return null;
    const keys=new Set(removed.map(tagKey)),project={...data.projectData};
    if(Array.isArray(project.entities))project.entities=project.entities.filter((entry:unknown)=>{
      if(!entry||typeof entry!=='object')return true;
      const item=entry as {kind?:string;name?:string};
      return item.kind!=='tag'||typeof item.name!=='string'||!keys.has(tagKey(item.name));
    });
    const excluded=Array.isArray(project.excludedTags)?[...project.excludedTags]:[];
    for(const value of removed){
      if(!excluded.some(entry=>entry&&typeof entry==='object'&&entry.value===value&&entry.reason===nonContentTagReason(value)))
        excluded.push({value,reason:nonContentTagReason(value),provider:proof.provider,sourceUrl:proof.sourceUrl,referenceCode});
    }
    project.excludedTags=excluded;
    return {...data,patch:{...data.patch,tags:tags.filter(tag=>!nonContentTagReason(tag))},projectData:project};
  }catch{return null;}
}

// No lookup task is created/reset, and stage/asset/upload/media/object identity
// stays untouched. The ordinary transfer worker sends this new metadata version.
export async function reconcileTechnicalTags(env:Env,limit=5){
  if(await env.DB.prepare('SELECT auto_fetch_new FROM metadata_preferences WHERE id=1').first<number>('auto_fetch_new')!==1)return {reviewed:0,changed:0};
  const size=Number.isFinite(limit)?Math.max(0,Math.min(50,Math.trunc(limit))):0;
  if(!size)return {reviewed:0,changed:0};
  const rows=(await env.DB.prepare(`SELECT j.id,j.reference_code,j.metadata,j.metadata_version FROM jobs j
    WHERE j.panel_deleted_at=0 AND j.media_id IS NOT NULL AND j.metadata_version>0
      AND j.metadata_status IN ('approved','synced','partial') AND j.status NOT IN ('cancelled','cancel_requested','paused','pause_requested')
      AND NOT EXISTS(SELECT 1 FROM metadata_tasks t WHERE t.job_id=j.id AND t.status IN ('running','queued','scoped_running','scoped_queued','review','scoped_review'))
      AND j.tags_checked_version IS DISTINCT FROM j.metadata_version
    ORDER BY j.metadata_tag_checked_at,j.id LIMIT ?`).bind(size).all<{id:string;reference_code:string;metadata:string;metadata_version:number}>()).results;
  let changed=0;
  for(const row of rows){
    const cleaned=cleanSourceMetadataTags(row.metadata,row.reference_code);
    if(!cleaned)continue;
    const requestId=crypto.randomUUID(),metadata=JSON.stringify({...cleaned,requestId});
    const [,,updated]=await env.DB.batch([
      env.DB.prepare('SELECT id FROM metadata_tasks WHERE job_id=? FOR UPDATE').bind(row.id),
      env.DB.prepare('SELECT id FROM jobs WHERE id=? FOR UPDATE').bind(row.id),
      env.DB.prepare(`UPDATE jobs SET metadata=?,metadata_version=metadata_version+1,metadata_status='approved',updated_at=?,available_at=?,
        status=CASE WHEN status='failed' AND error='panel_approval_required' THEN 'blocked' WHEN status IN ('completed','failed') THEN 'queued' ELSE status END,
        attempts=CASE WHEN status IN ('completed','failed') THEN 0 ELSE attempts END
        WHERE id=? AND metadata=? AND metadata_version=? AND reference_code=? AND panel_deleted_at=0 AND media_id IS NOT NULL
        AND metadata_status IN ('approved','synced','partial') AND status NOT IN ('cancelled','cancel_requested','paused','pause_requested')
        AND EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1)
        AND NOT EXISTS(SELECT 1 FROM metadata_tasks t WHERE t.job_id=jobs.id AND t.status IN ('running','queued','scoped_running','scoped_queued','review','scoped_review'))`)
        .bind(metadata,now(),now(),row.id,row.metadata,row.metadata_version,row.reference_code),
      env.DB.prepare(`UPDATE metadata_tasks SET require_review=0 WHERE job_id=? AND status IN ('approved','scoped_approved')
        AND EXISTS(SELECT 1 FROM jobs WHERE id=? AND metadata=?)`).bind(row.id,row.id,metadata),
      env.DB.prepare(`INSERT INTO events(job_id,kind,data,dedupe,created_at) SELECT id,'metadata_tags_cleaned',?,?,? FROM jobs WHERE id=? AND metadata=? ON CONFLICT(dedupe) DO NOTHING`)
        .bind(JSON.stringify({requestId,referenceCode:row.reference_code}),'tag-cleanup:'+requestId,now(),row.id,metadata),
    ]);
    if(updated.meta.changes){changed++;await indexMetadata(env,row.id).catch(()=>console.warn('Metadata library indexing deferred'));}
  }
  if(rows.length)await env.DB.prepare(`UPDATE jobs j SET metadata_tag_checked_at=?,tags_checked_version=v.version
    FROM jsonb_to_recordset(?::text::jsonb) AS v(id text,version bigint)
    WHERE j.id=v.id AND j.metadata_version=v.version AND j.tags_checked_version IS DISTINCT FROM v.version`)
    .bind(now(),JSON.stringify(rows.map(row=>({id:row.id,version:row.metadata_version})))).run();
  return {reviewed:rows.length,changed};
}
