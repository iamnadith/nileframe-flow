import {isDeepStrictEqual} from 'node:util';
import {normalizeReferenceCode} from '../lib/reference-code';
import {metadataCandidate,verifiedCandidate} from './metadata-auto-policy';
import {now} from './security';
import type {Env} from './types';

// A settled task's exact approved evidence can correct stale display flags.
// It cannot author a field, reset a lookup budget, or fetch another provider.
export async function recoverMetadataLanguageFlags(env:Env,limit=5){
  if(await env.DB.prepare('SELECT auto_fetch_new FROM metadata_preferences WHERE id=1').first<number>('auto_fetch_new')!==1)return 0;
  const count=Number.isFinite(limit)?Math.max(0,Math.min(50,Math.trunc(limit))):0;
  if(!count)return 0;
  const tasks=(await env.DB.prepare(`SELECT t.id AS task_id,t.status AS task_status,t.created_at AS task_created_at,j.id,j.reference_code,j.metadata,j.metadata_version
    FROM metadata_tasks t JOIN jobs j ON j.id=t.job_id
    WHERE t.status IN ('approved','scoped_approved') AND t.claim_hash IS NULL AND coalesce(t.lease_until,0)=0
      AND j.status='completed' AND j.panel_deleted_at=0 AND j.media_id IS NOT NULL
      AND j.metadata_status IN ('synced','partial') AND j.metadata_version=j.metadata_synced_version
      AND t.language_checked_version IS DISTINCT FROM j.metadata_version
    ORDER BY t.created_at,t.id LIMIT ?`).bind(count).all<{
      task_id:string;task_status:string;task_created_at:number;id:string;reference_code:string;metadata:string;metadata_version:number;
    }>()).results;
  let repaired=0;
  for(const task of tasks){
    let saved;try{saved=JSON.parse(task.metadata);}catch{continue;}
    if(saved?.automatic!==true||!saved.projectData||typeof saved.projectData!=='object'||Array.isArray(saved.projectData)||!saved.patch||!saved.provenance)continue;
    const flags=[saved.projectData.translationPending,saved.projectData.presentation?.untranslatedFields];
    if(!flags.some(list=>Array.isArray(list)&&list.some(field=>['title','semanticDescription','caption'].includes(field))))continue;
    const rows=(await env.DB.prepare(`SELECT id,provider,reference_code,data,provenance,created_at,status FROM metadata_candidates
      WHERE job_id=? AND created_at>=? AND created_at=(SELECT max(created_at) FROM metadata_candidates WHERE job_id=? AND created_at>=?)
      ORDER BY id LIMIT 2`).bind(task.id,task.task_created_at,task.id,task.task_created_at).all<{
        id:string;provider:string;reference_code:string;data:string;provenance:string;created_at:number;status:string;
      }>()).results;
    if(rows.length!==1||rows[0].status!=='approved')continue;
    const row=rows[0];
    let candidate;try{candidate=metadataCandidate.safeParse({...JSON.parse(row.data),provider:row.provider,referenceCode:row.reference_code,provenance:JSON.parse(row.provenance)});}catch{continue;}
    if(!candidate.success||!verifiedCandidate(candidate.data,task.reference_code)||normalizeReferenceCode(row.reference_code)!==normalizeReferenceCode(task.reference_code)||
      normalizeReferenceCode(String(saved.patch.referenceCode??''))!==normalizeReferenceCode(task.reference_code))continue;
    const source=candidate.data,display=source.projectData.presentation as Record<string,unknown>;
    const strings=(value:unknown):string[]=>Array.isArray(value)?value.filter((item):item is string=>typeof item==='string'):[];
    const resolved=new Set(['title','semanticDescription','caption'].filter(field=>{
      const key=field as 'title'|'semanticDescription'|'caption';
      return typeof source.patch[key]==='string'&&!!source.patch[key]?.trim()&&source.patch[key]===saved.patch[key]&&
        isDeepStrictEqual(source.provenance[key],saved.provenance[key])&&!strings(display.untranslatedFields).includes(field)&&!strings(source.projectData.translationPending).includes(field);
    }));
    const project=saved.projectData,oldDisplay=project.presentation??{};
    if(typeof oldDisplay!=='object'||Array.isArray(oldDisplay))continue;
    const pending:unknown[]=Array.isArray(project.translationPending)?project.translationPending:[],untranslated:unknown[]=Array.isArray(oldDisplay.untranslatedFields)?oldDisplay.untranslatedFields:[];
    if(![...pending,...untranslated].some(field=>typeof field==='string'&&resolved.has(field)))continue;
    const next=JSON.stringify({...saved,requestId:crypto.randomUUID(),projectData:{...project,
      ...(Array.isArray(project.translationPending)?{translationPending:pending.filter(field=>typeof field!=='string'||!resolved.has(field))}:{}),
      presentation:{...oldDisplay,...(Array.isArray(oldDisplay.untranslatedFields)?{untranslatedFields:untranslated.filter(field=>typeof field!=='string'||!resolved.has(field))}:{})}}});
    const results=await env.DB.batch([
      env.DB.prepare('SELECT id FROM metadata_tasks WHERE id=? FOR UPDATE').bind(task.task_id),
      env.DB.prepare('SELECT id FROM jobs WHERE id=? FOR UPDATE').bind(task.id),
      env.DB.prepare('SELECT id FROM metadata_candidates WHERE id=? FOR UPDATE').bind(row.id),
      env.DB.prepare(`UPDATE jobs SET metadata=?,metadata_version=metadata_version+1,metadata_status='approved',status='queued',attempts=0,available_at=?,updated_at=?
        WHERE id=? AND metadata=? AND metadata_version=? AND metadata_synced_version=metadata_version
          AND status='completed' AND metadata_status IN ('synced','partial') AND panel_deleted_at=0 AND media_id IS NOT NULL
          AND EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1)
          AND EXISTS(SELECT 1 FROM metadata_tasks t WHERE t.id=? AND t.job_id=jobs.id AND t.status=? AND t.created_at=? AND t.claim_hash IS NULL AND coalesce(t.lease_until,0)=0)
          AND EXISTS(SELECT 1 FROM metadata_candidates c WHERE c.id=? AND c.job_id=jobs.id AND c.status='approved' AND c.reference_code=? AND c.data=? AND c.provenance=? AND c.created_at=?)
          AND (SELECT count(*) FROM metadata_candidates c WHERE c.job_id=jobs.id AND c.created_at=(SELECT max(created_at) FROM metadata_candidates WHERE job_id=jobs.id AND created_at>=?))=1
          AND NOT EXISTS(SELECT 1 FROM metadata_candidates c WHERE c.job_id=jobs.id AND c.created_at>?)`)
        .bind(next,now(),now(),task.id,task.metadata,task.metadata_version,task.task_id,task.task_status,task.task_created_at,row.id,row.reference_code,row.data,row.provenance,row.created_at,task.task_created_at,row.created_at),
      env.DB.prepare(`INSERT INTO events(job_id,kind,data,dedupe,created_at) SELECT id,'metadata_language_flags_recovered',?,?,? FROM jobs WHERE id=? AND metadata=? ON CONFLICT(dedupe) DO NOTHING`)
        .bind(JSON.stringify({candidateId:row.id,fields:[...resolved]}),'metadata-language:'+task.id+':'+task.metadata_version,now(),task.id,next),
    ]);
    repaired+=results[3].meta.changes;
  }
  if(tasks.length)await env.DB.prepare(`UPDATE metadata_tasks t SET language_checked_version=v.version
    FROM jsonb_to_recordset(?::text::jsonb) AS v(id text,status text,created bigint,version bigint)
    WHERE t.id=v.id AND t.status=v.status AND t.created_at=v.created AND t.language_checked_version IS DISTINCT FROM v.version
      AND EXISTS(SELECT 1 FROM jobs j WHERE j.id=t.job_id AND j.metadata_version=v.version AND j.status='completed')`)
    .bind(JSON.stringify(tasks.map(t=>({id:t.task_id,status:t.task_status,created:t.task_created_at,version:t.metadata_version})))).run();
  return repaired;
}
