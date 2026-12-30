import {pollRevision} from './polling';
import {sourceCatalog} from '../lib/source-catalog';
import {configurationSourceSite} from '../lib/transfer-configuration';
import {candidateMatchesMapping} from './metadata-job-mapping';
import {metadataMappingSnapshotInput} from './metadata-mappings';
import {metadataContentIdentity,metadataContentIdentityHash} from './metadata-content-identity';
import {currentCohortSnapshot,verifiedCohortCandidate,cohortIdentityConflict,mergeCohortRepair} from './metadata-cohort-repair';
import {metadataScopeHeader,metadataClaimableSql,metadataClaimableTimes,metadataRunningSql,metadataPublicStatusSql} from './metadata-scope';
import {metadataSourceHints,metadataIdentityHints} from './metadata-source-hints';
import {metadataTextHints} from './metadata-text-hints';
import {catalogCode,inferReferenceCode,sourceReferenceCode} from '../lib/reference-code';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { appendEvent, createJob, jobInput, requireClaim,updateReferenceCode } from './jobs';
import {normalizeReferenceCode} from '../lib/reference-code';
import { DashboardAuthorizationError, destination, panelAuthorization, workerPanelEnabled } from './connections';
import { boundedJson, digest, now, random, externalJson } from './security';
import type { ContextEnv, Env } from './types';
import {indexMetadata} from './metadata-library';
import {applyMetadataMapping,assertMetadataMappingSnapshot} from './metadata-mappings';
import {automaticFields,editorialPatch,metadataCandidate as candidate,metadataProvenance as provenance,verifiedCandidate,preserveVerifiedEnglish,mergeAutomaticMetadata,englishSupplement} from './metadata-auto-policy';
export {editorialPatch} from './metadata-auto-policy';
import {metadataRetryAt,metadataRetryLimit} from './metadata-policy';
import {sourceMetadataUrlSql,supportsSourceMetadata} from './metadata-source';
import {sourceProtocolHeader,sourceMetadataCompatibleSql,sourceScanCompatibleSql} from './source-protocol';

const normalized=normalizeReferenceCode;
export const metadataRoutes=new Hono<ContextEnv>();
metadataRoutes.post('/jobs/:id/reference-code',async c=>{
  const input=z.object({referenceCode:z.string().trim().min(1).max(255),expectedVersion:z.number().int().nonnegative()}).strict().parse(await boundedJson(c.req.raw));
  const job=await c.env.DB.prepare('SELECT id,reference_code,metadata_version FROM jobs WHERE id=?').bind(c.req.param('id')).first<{id:string;reference_code:string;metadata_version:number}>();
  if(!job)throw new HTTPException(404,{message:'Job not found.'});
  if(input.expectedVersion!==job.metadata_version)throw new HTTPException(409,{message:'This asset changed. Reopen its metadata before updating the code.'});
  if(normalized(input.referenceCode)===normalized(job.reference_code))return c.json({ok:true,referenceCode:job.reference_code});
  const changed=await updateReferenceCode(c.env,job.id,input.referenceCode,input.expectedVersion,job.reference_code);
  return c.json({ok:true,referenceCode:changed.reference_code,metadataVersion:changed.metadata_version});
});
metadataRoutes.post('/jobs/:id/metadata/enrich',async c=>{
  const job=await c.env.DB.prepare('SELECT id,reference_code FROM jobs WHERE id=? AND panel_deleted_at=0').bind(c.req.param('id')).first<{id:string;reference_code:string}>();
  if(!job)throw new HTTPException(404,{message:'Media not found.'});
  const queued=await c.env.DB.batch([
    c.env.DB.prepare(`INSERT INTO metadata_tasks(id,job_id,created_at,require_review) VALUES(?,?,?,1) ON CONFLICT(job_id) DO UPDATE SET require_review=1,status='queued',provider_scope=NULL,error=NULL,claim_hash=NULL,account_id=NULL,lease_until=NULL,attempts=0,next_retry_at=0,created_at=excluded.created_at
      WHERE (metadata_tasks.status<>'queued' OR metadata_tasks.provider_scope IS NOT NULL) AND (metadata_tasks.status NOT IN ('running','scoped_running') OR coalesce(metadata_tasks.lease_until,0)<?)`).bind(crypto.randomUUID(),job.id,now(),now()),
    c.env.DB.prepare("UPDATE jobs SET metadata_status=CASE WHEN metadata_status IN ('approved','synced','conflict','partial') THEN metadata_status ELSE 'pending' END WHERE id=? AND reference_code=?").bind(job.id,job.reference_code),
  ]);
  if(!queued[0].meta.changes)return c.json({queued:true,alreadyQueued:true});
  await appendEvent(c.env,job.id,'metadata_lookup_requested',{referenceCode:job.reference_code},crypto.randomUUID());return c.json({queued:true});
});
metadataRoutes.get('/jobs/:id/metadata',async c=>{
  const id=c.req.param('id'),revision=pollRevision(c.req.query('revision'));
  const rows=await c.env.DB.prepare(`SELECT
    (SELECT coalesce(json_agg(candidate),'[]'::json) FROM
      (SELECT * FROM metadata_candidates WHERE job_id=? ORDER BY created_at DESC,id LIMIT 20) candidate) AS candidates,
    (SELECT row_to_json(job) FROM
      (SELECT reference_code,metadata,metadata_status,metadata_receipt,metadata_version,metadata_synced_version FROM jobs WHERE id=?) job) AS job,
    (SELECT row_to_json(task) FROM
      (SELECT ${metadataPublicStatusSql('status')} AS status,error,require_review FROM metadata_tasks WHERE job_id=?) task) AS task`)
    .bind(id,id,id).poll(revision).first<{revision:string;payload:Record<string,unknown>[]|null}>();
  if(revision===undefined)return c.json(rows);
  return c.json({revision:rows!.revision,...(rows!.payload?.[0]??{unchanged:true})});
});
metadataRoutes.post('/jobs/:id/metadata/approve',async c=>{
  const input=z.object({candidateId:z.uuid().optional(),expectedVersion:z.number().int().nonnegative().optional(),patch:editorialPatch,provenance:provenance.default({}),projectData:z.record(z.string(),z.unknown()).default({})}).parse(await boundedJson(c.req.raw,1_000_000));
  const job=await c.env.DB.prepare('SELECT id,reference_code,metadata_version FROM jobs WHERE id=?').bind(c.req.param('id')).first<{id:string;reference_code:string;metadata_version:number}>();
  if(!job)throw new HTTPException(404,{message:'Job not found.'});
  if(cohortIdentityConflict(input))throw new HTTPException(409,{message:'Resolve the conflicting release identities before applying this metadata.'});
  if(input.patch.referenceCode&&normalized(input.patch.referenceCode)!==normalized(job.reference_code))throw new HTTPException(409,{message:'The metadata Release does not match this asset.'});
  if(input.candidateId){
    const selected=await c.env.DB.prepare('SELECT reference_code,status,data FROM metadata_candidates WHERE id=? AND job_id=?')
      .bind(input.candidateId,job.id).first<{reference_code:string;status:string;data:string}>();
    if(!selected)throw new HTTPException(404,{message:'This candidate belongs to another asset.'});
    if(selected.status==='rejected'||normalized(selected.reference_code)!==normalized(job.reference_code))throw new HTTPException(409,{message:'This metadata candidate is no longer valid for this asset and Release.'});
    try{if(cohortIdentityConflict(JSON.parse(selected.data)))throw new HTTPException(409,{message:'Resolve the conflicting release identities before applying this candidate.'});}
    catch(error){if(error instanceof HTTPException)throw error;throw new HTTPException(409,{message:'This candidate no longer contains usable metadata.'});}
  }
  const appliedMetadata=JSON.stringify({requestId:crypto.randomUUID(),patch:input.patch,provenance:input.provenance,projectData:input.projectData});
  const applied=await c.env.DB.batch([
    c.env.DB.prepare('SELECT id FROM metadata_tasks WHERE job_id=? FOR UPDATE').bind(job.id),
    c.env.DB.prepare("UPDATE jobs SET metadata=?,metadata_version=metadata_version+1,metadata_status='approved',status=CASE WHEN status='failed' AND error='panel_approval_required' THEN 'blocked' WHEN status IN ('completed','failed') AND media_id IS NOT NULL THEN 'queued' ELSE status END,attempts=CASE WHEN status IN ('completed','failed') AND media_id IS NOT NULL THEN 0 ELSE attempts END,updated_at=?,available_at=? WHERE id=? AND metadata_version=? AND reference_code=?")
    .bind(appliedMetadata,now(),now(),job.id,input.expectedVersion??job.metadata_version,job.reference_code),
    c.env.DB.prepare("UPDATE metadata_tasks SET require_review=0,status=CASE WHEN provider_scope IS NULL THEN 'approved' ELSE 'scoped_approved' END,claim_hash=NULL,lease_until=NULL WHERE job_id=? AND (require_review=1 OR status IN ('review','scoped_review')) AND EXISTS(SELECT 1 FROM jobs WHERE id=? AND metadata=?)").bind(job.id,job.id,appliedMetadata)]);
  const changed=applied[1];
  if(!changed.meta.changes) throw new HTTPException(409,{message:'Another edit was approved. Reopen the review before saving.'});
  if(input.candidateId)await c.env.DB.prepare("UPDATE metadata_candidates SET status='approved' WHERE id=?").bind(input.candidateId).run();
  await appendEvent(c.env,job.id,'metadata_approved',{fields:Object.keys(input.patch),candidateId:input.candidateId},crypto.randomUUID());
  await indexMetadata(c.env,job.id).catch(()=>console.warn('Metadata library indexing deferred'));return c.json({ok:true});
});
// A scheduled lookup can outlive its user's browser session. Check the current
// grant before handing data to a worker and again before applying its result.
// Release only the exact lease we checked. A temporary outage must not consume
// a retry, change a watcher's baseline or overwrite a newer worker's claim.
async function auxiliaryAccess(env:Env,kind:'metadata'|'scan',panelId:string,id:string,hash:string){
  try{
    await panelAuthorization(env,panelId,kind==='metadata'?'lookup':'scan');
    return true;
  }catch(error){
    if(!(error instanceof DashboardAuthorizationError))console.warn('Background work deferred while checking Dashboard access.');
    if(kind==='metadata'){
      await env.DB.prepare(`UPDATE metadata_tasks SET status=CASE WHEN provider_scope IS NULL THEN 'queued' ELSE 'scoped_queued' END,
        attempts=greatest(0,attempts-1),next_retry_at=?,claim_hash=NULL,account_id=NULL,lease_until=NULL,run_id=NULL
        WHERE id=? AND claim_hash=? AND status IN ('running','scoped_running')`).bind(now()+30,id,hash).run();
    }else{
      await env.DB.prepare(`UPDATE watchers SET scan_token=NULL,scan_account=NULL,scan_until=NULL,scan_run_id=NULL,next_scan=?
        WHERE id=? AND scan_token=? AND enabled=1`).bind(now()+30,id,hash).run();
    }
    return false;
  }
}
export const workerTasks=new Hono<ContextEnv>();
workerTasks.post('/metadata/claim',async c=>{
  if(c.req.raw.body)await boundedJson(c.req.raw);
  const token=random();
  const task=await c.env.DB.prepare(`UPDATE metadata_tasks SET status=CASE WHEN provider_scope IS NULL THEN 'running' ELSE 'scoped_running' END,claim_hash=?,account_id=?,lease_until=?,attempts=attempts+1,run_id=?
    WHERE id=(SELECT t.id FROM metadata_tasks t JOIN jobs j ON j.id=t.job_id WHERE j.panel_deleted_at=0 AND ${workerPanelEnabled('lookup')} AND t.attempts<${metadataRetryLimit} AND t.next_retry_at<=? AND j.status NOT IN ('cancelled','cancel_requested') AND (t.require_review=1 OR j.status NOT IN ('paused','pause_requested'))
      AND ((t.provider_scope IS DISTINCT FROM 'avdanyu' AND t.provider_scope IS DISTINCT FROM 'release-cohort') OR (t.require_review=0 AND j.status='completed' AND j.metadata_status IN ('synced','partial') AND j.metadata_version=j.metadata_synced_version AND j.media_id IS NOT NULL AND j.stage IN ('registered','processing','completed') AND j.metadata::jsonb->>'automatic'='true' AND EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1)))
      AND ${supportsSourceMetadata(c.req.header(metadataScopeHeader))?'true':`NOT (${sourceMetadataUrlSql})`}
      AND ${sourceMetadataCompatibleSql(c.req.header(sourceProtocolHeader))}
      AND ${metadataClaimableSql(c.req.header(metadataScopeHeader))} ORDER BY t.created_at LIMIT 1 FOR UPDATE OF t SKIP LOCKED) RETURNING *`)
    .bind(await digest(token),c.get('account'),now()+240,c.get('workerRun'),now(),...metadataClaimableTimes(c.req.header(metadataScopeHeader),now())).first<{id:string;job_id:string;provider_scope:string|null;cohort_snapshot:string|null}>();
  if(!task)return c.json({task:null});
  const job=await c.env.DB.prepare('SELECT id,panel_id,metadata_mapping_snapshot,reference_code,title,source_url,metadata_version,metadata,avdanyu_lookup_hash,cohort_lookup_hash,asset_id,upload_id,media_id,generation FROM jobs WHERE id=?').bind(task.job_id).first<{id:string;panel_id:string;metadata_mapping_snapshot:unknown;reference_code:string;title:string;source_url:string;metadata_version:number;metadata:string;avdanyu_lookup_hash:string|null;cohort_lookup_hash:string|null;asset_id:string;upload_id:string;media_id:string|null;generation:number}>();
  if(!job||!await auxiliaryAccess(c.env,'metadata',job.panel_id,task.id,await digest(token)))return c.json({task:null});
  const selectedMapping=job.metadata_mapping_snapshot?metadataMappingSnapshotInput.parse(job.metadata_mapping_snapshot):null;
  const contentIdentity=metadataContentIdentity(job!.metadata,job!.reference_code);
  if(task.provider_scope==='avdanyu'&&(!contentIdentity||await metadataContentIdentityHash(contentIdentity)!==job!.avdanyu_lookup_hash)||task.provider_scope==='release-cohort'&&!await currentCohortSnapshot(job!,task.cohort_snapshot)){
    await c.env.DB.batch([
      c.env.DB.prepare('SELECT id FROM metadata_tasks WHERE id=? FOR UPDATE').bind(task.id),
      c.env.DB.prepare('SELECT id FROM jobs WHERE id=? FOR UPDATE').bind(task.job_id),
      c.env.DB.prepare(`UPDATE metadata_tasks SET status='scoped_no_match',next_retry_at=0,claim_hash=NULL,lease_until=NULL
        WHERE id=? AND provider_scope=? AND status='scoped_running' AND claim_hash=?
        AND EXISTS(SELECT 1 FROM jobs WHERE id=metadata_tasks.job_id AND metadata=? AND metadata_version=? AND reference_code=? AND avdanyu_lookup_hash IS NOT DISTINCT FROM ?
          AND (?<>1 OR (cohort_lookup_hash IS NOT DISTINCT FROM ? AND asset_id=? AND upload_id=? AND media_id IS NOT DISTINCT FROM ? AND generation=? AND metadata_tasks.cohort_snapshot=?)))`)
        .bind(task.id,task.provider_scope,await digest(token),job!.metadata,job!.metadata_version,job!.reference_code,job!.avdanyu_lookup_hash,
          Number(task.provider_scope==='release-cohort'),job!.cohort_lookup_hash,job!.asset_id,job!.upload_id,job!.media_id,job!.generation,task.cohort_snapshot),
    ]);
    return c.json({task:null});
  }
  const repair=task.provider_scope==='release-cohort';
  return c.json({task:{id:task.id,jobId:task.job_id,referenceCode:job!.reference_code,...(!repair?{sourceTitle:job!.title,sourceUrl:/^https?:\/\//.test(job!.source_url)?job!.source_url:undefined}:{}),metadataVersion:job!.metadata_version,...(selectedMapping?{metadataSystem:selectedMapping.system,selectedProviders:selectedMapping.providers}:{}),...(task.provider_scope?{lookupProviders:[task.provider_scope]}:{}),contentIdentity,
    ...(!repair?{textHints:metadataTextHints(job!.metadata,job!.reference_code),providerHints:metadataSourceHints(job!.metadata,job!.reference_code),identityHints:metadataIdentityHints(job!.metadata,job!.reference_code)}:{}),claimToken:token}});
});
workerTasks.post('/metadata/:id/reference',async c=>{
  const input=z.object({claimToken:z.string().length(43),sourceUrl:z.string().url().max(2048),referenceCode:z.string().regex(catalogCode),expectedReferenceCode:z.string().max(255),expectedVersion:z.number().int().nonnegative(),evidence:z.array(z.string().min(1).max(120)).min(1).max(20)}).strict().parse(await boundedJson(c.req.raw));
  const route=sourceReferenceCode(input.sourceUrl);
  if((route||input.evidence.includes('source-route.missav'))&&route!==input.referenceCode)throw new HTTPException(409,{message:'Release conflicts with the source address.'});
  const task=await c.env.DB.prepare("SELECT j.id,j.panel_id,j.reference_code,j.metadata_version,j.source_url FROM metadata_tasks t JOIN jobs j ON j.id=t.job_id WHERE t.id=? AND t.provider_scope IS NULL AND t.status='running' AND t.account_id=? AND t.claim_hash=? AND t.lease_until>?").bind(c.req.param('id'),c.get('account'),await digest(input.claimToken),now()).first<{id:string;panel_id:string;reference_code:string;metadata_version:number;source_url:string}>();
  if(!task||task.source_url!==input.sourceUrl||task.reference_code!==input.expectedReferenceCode||task.metadata_version!==input.expectedVersion)throw new HTTPException(409,{message:'The source identifier claim changed.'});
  if(!await auxiliaryAccess(c.env,'metadata',task.panel_id,c.req.param('id'),await digest(input.claimToken)))
    throw new HTTPException(409,{message:'The metadata destination is unavailable.'});
  if(normalized(task.reference_code)===input.referenceCode)return c.json({referenceCode:task.reference_code,changed:false});
  if(task.metadata_version!==0)throw new HTTPException(409,{message:'The source identifier differs from reviewed metadata. Review the code before applying.'});
  const metadata=JSON.stringify({requestId:crypto.randomUUID(),referenceOnly:true,projectData:{sourceReference:{referenceCode:input.referenceCode,sourceUrl:input.sourceUrl,evidence:input.evidence}}});
  const changed=await c.env.DB.prepare(`UPDATE jobs SET reference_code=?,metadata=?,metadata_version=metadata_version+1,metadata_status='pending',metadata_receipt=NULL,updated_at=?
    WHERE id=? AND metadata_version=0 AND reference_code=? AND source_url=? AND coalesce(metadata::jsonb->'patch','{}'::jsonb)='{}'::jsonb
    AND EXISTS(SELECT 1 FROM metadata_tasks WHERE id=? AND job_id=jobs.id AND provider_scope IS NULL AND status='running' AND account_id=? AND claim_hash=? AND lease_until>?) RETURNING metadata_version`)
    .bind(input.referenceCode,metadata,now(),task.id,input.expectedReferenceCode,input.sourceUrl,c.req.param('id'),c.get('account'),await digest(input.claimToken),now()).first();
  if(!changed)throw new HTTPException(409,{message:'This media changed. Resolve its identifier again.'});
  return c.json({referenceCode:input.referenceCode,changed:true});
});
workerTasks.post('/metadata/:id/result',async c=>{
  const input=z.object({claimToken:z.string().length(43),candidates:z.array(candidate).max(10),errors:z.array(z.object({provider:z.string().max(100),error:z.string().max(200)})).max(16).default([])}).parse(await boundedJson(c.req.raw,1_000_000));
  const task=await c.env.DB.prepare(`SELECT t.job_id,j.panel_id,t.attempts,t.require_review,t.provider_scope,t.cohort_snapshot,t.created_at,j.metadata_mapping_snapshot,j.source_url,j.reference_code,j.metadata,j.metadata_version,j.avdanyu_lookup_hash,j.cohort_lookup_hash,j.asset_id,j.upload_id,j.media_id,j.generation FROM metadata_tasks t JOIN jobs j ON j.id=t.job_id WHERE t.id=? AND ${metadataRunningSql(c.req.header(metadataScopeHeader))} AND t.account_id=? AND t.claim_hash=? AND t.lease_until>?`)
    .bind(c.req.param('id'),c.get('account'),await digest(input.claimToken),now()).first<{job_id:string;panel_id:string;metadata_mapping_snapshot:unknown;reference_code:string;attempts:number;source_url:string;metadata:string;metadata_version:number;require_review:number;provider_scope:string|null;avdanyu_lookup_hash:string|null;cohort_lookup_hash:string|null;cohort_snapshot:string|null;created_at:number;asset_id:string;upload_id:string;media_id:string|null;generation:number}>();
  if(!task)throw new HTTPException(409,{message:'The metadata claim expired.'});
  if(!await auxiliaryAccess(c.env,'metadata',task.panel_id,c.req.param('id'),await digest(input.claimToken)))
    throw new HTTPException(409,{message:'The metadata destination is unavailable.'});
  // The preference controls initiating lookups. A requested full lookup always
  // merges verified fields, even if automatic first fetch is disabled.
  const explicitFetch=task.provider_scope===null&&task.require_review===1;
  const automatic=explicitFetch||await c.env.DB.prepare('SELECT auto_fetch_new FROM metadata_preferences WHERE id=1').first<number>('auto_fetch_new')===1;
  const contentIdentity=task.provider_scope==='avdanyu'?metadataContentIdentity(task.metadata,task.reference_code):null;
  const currentIdentity=!!contentIdentity&&await metadataContentIdentityHash(contentIdentity)===task.avdanyu_lookup_hash;
  const cohortJob={...task,id:task.job_id},repair=task.provider_scope==='release-cohort';
  const currentRepair=repair&&await currentCohortSnapshot(cohortJob,task.cohort_snapshot);
  const admissibleRepair=(value:z.infer<typeof candidate>)=>currentRepair&&(cohortIdentityConflict(value)||verifiedCohortCandidate(value,cohortJob,task.created_at));
  const staleContent=task.provider_scope==='avdanyu'&&(!currentIdentity||input.candidates.some(value=>value.provider==='avdanyu'&&value.projectData.contentId!==contentIdentity?.contentId))||repair&&(!currentRepair||input.candidates.some(value=>!admissibleRepair(value)));
  const accepted=input.candidates.filter(value=>candidateMatchesMapping(task.metadata_mapping_snapshot,value,task.source_url)&&(!repair||admissibleRepair(value))&&(task.provider_scope!=='avdanyu'||value.provider==='avdanyu'&&currentIdentity&&value.projectData.contentId===contentIdentity?.contentId)&&normalized(value.referenceCode)===normalized(task.reference_code)&&(!value.patch.referenceCode||normalized(value.patch.referenceCode)===normalized(task.reference_code))).map(value=>{
    if(value.patch.title&&normalized(value.patch.title)===normalized(task.reference_code)){
      const patch={...value.patch},proof={...value.provenance};delete patch.title;delete proof.title;
      return {...value,patch,provenance:proof};
    }
    return value;
  });
  if(!automatic&&accepted.length===1&&verifiedCandidate(accepted[0],task.reference_code,task.source_url))accepted[0]=preserveVerifiedEnglish(accepted[0],task.metadata,task.reference_code);
  const fence="id=? AND claim_hash=? AND status='"+(task.provider_scope?"scoped_running":"running")+"' AND lease_until>?";
  const args=[c.req.param('id'),await digest(input.claimToken),now()] as const;
  const candidates=accepted.map(value=>({value,id:crypto.randomUUID()}));
  const statements=[c.env.DB.prepare('SELECT id FROM metadata_tasks WHERE '+fence+' FOR UPDATE').bind(...args),
    c.env.DB.prepare(`SELECT id FROM jobs WHERE id=(SELECT job_id FROM metadata_tasks WHERE ${fence}) FOR UPDATE`).bind(...args),
    ...candidates.map(({value,id})=>c.env.DB.prepare('INSERT INTO metadata_candidates(id,job_id,provider,reference_code,data,provenance,created_at) SELECT ?,job_id,?,?,?,?,? FROM metadata_tasks WHERE '+fence)
    .bind(id,value.provider,task.reference_code,JSON.stringify({patch:value.patch,projectData:value.projectData}),JSON.stringify(value.provenance),now(),...args))];
  const status=accepted.length?'review':!staleContent&&input.errors.length?'lookup_failed':'no_match';
  const editable="(metadata::jsonb->>'automatic'='true' OR ((metadata_version=0 OR metadata::jsonb->>'referenceOnly'='true') AND (metadata::jsonb->'patch' IS NULL OR metadata::jsonb->'patch'='{}'::jsonb)))";
  statements.push(c.env.DB.prepare(`UPDATE jobs SET metadata_status=? WHERE id=(SELECT job_id FROM metadata_tasks WHERE ${fence}) AND metadata_status NOT IN ('approved','synced','conflict','partial') AND ${editable}`).bind(status,...args));
  const usable=candidates.length===1?{...candidates[0],value:automaticFields(task.provider_scope?englishSupplement(candidates[0].value):candidates[0].value)}:null;
  const route=sourceReferenceCode(task.source_url);
  const identityConflict=accepted.some(cohortIdentityConflict)||!!route&&route!==normalized(task.reference_code);
  let reviewRequired=identityConflict;
  let exact=!identityConflict&&(automatic||task.require_review===0)&&usable&&verifiedCandidate(usable.value,task.reference_code,task.source_url)?usable:null;
  if(exact&&automatic){
    const merged=repair?mergeCohortRepair(exact.value,task.metadata):mergeAutomaticMetadata(exact.value,task.metadata,task.reference_code,{supplemental:task.provider_scope==='jav321'||task.provider_scope==='saved-text'||task.provider_scope==='avdanyu'});
    if(repair&&!merged)reviewRequired=true;
    exact=merged?{...exact,value:merged}:null;
  }
  const requestId=crypto.randomUUID();
  const approved=exact?JSON.stringify({requestId,patch:exact.value.patch,provenance:exact.value.provenance,projectData:exact.value.projectData,automatic:true}):'';
  let approvalIndex=-1;
  if(exact){
    approvalIndex=statements.length;
    statements.push(c.env.DB.prepare(`UPDATE jobs SET metadata=?,metadata_version=metadata_version+1,metadata_status='approved',cohort_repair_audit=CASE WHEN ?=1 THEN coalesce(cohort_repair_audit,?) ELSE cohort_repair_audit END,
      status=CASE WHEN status='failed' AND error='panel_approval_required' THEN 'blocked' WHEN status IN ('completed','failed') AND media_id IS NOT NULL THEN 'queued' ELSE status END,
      attempts=CASE WHEN status IN ('completed','failed') AND media_id IS NOT NULL THEN 0 ELSE attempts END,updated_at=?,available_at=?
      WHERE id=(SELECT job_id FROM metadata_tasks WHERE ${fence}) AND reference_code=? AND metadata_version=? AND metadata=?
      AND panel_deleted_at=0 AND status NOT IN ('cancelled','cancel_requested')
      AND (?<>1 OR avdanyu_lookup_hash IS NOT DISTINCT FROM ?)
      AND (?<>1 OR (cohort_lookup_hash IS NOT DISTINCT FROM ? AND asset_id=? AND upload_id=? AND media_id IS NOT DISTINCT FROM ? AND generation=? AND EXISTS(SELECT 1 FROM metadata_tasks WHERE ${fence} AND cohort_snapshot=? AND require_review=0)))
      AND (?<>1 OR (status='completed' AND metadata_status IN ('synced','partial') AND metadata_version=metadata_synced_version AND media_id IS NOT NULL AND stage IN ('registered','processing','completed') AND metadata::jsonb->>'automatic'='true' AND EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1)
        AND EXISTS(SELECT 1 FROM metadata_tasks WHERE ${fence} AND require_review=0)))
      AND ((?=1 AND (EXISTS(SELECT 1 FROM metadata_tasks WHERE ${fence} AND provider_scope IS NULL AND require_review=1) OR EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1))) OR
        (EXISTS(SELECT 1 FROM metadata_tasks WHERE ${fence} AND require_review=0) AND ${editable}))`)
      .bind(approved,Number(repair),JSON.stringify({metadata:task.metadata,metadataVersion:task.metadata_version,identityHash:task.cohort_lookup_hash,createdAt:now()}),now(),now(),...args,task.reference_code,task.metadata_version,task.metadata,Number(task.provider_scope==='avdanyu'),task.avdanyu_lookup_hash,
        Number(repair),task.cohort_lookup_hash,task.asset_id,task.upload_id,task.media_id,task.generation,...args,task.cohort_snapshot,Number(task.provider_scope==='avdanyu'||repair),...args,Number(automatic),...args,...args));
    statements.push(c.env.DB.prepare("UPDATE metadata_candidates SET status='approved' WHERE id=? AND job_id=? AND EXISTS(SELECT 1 FROM jobs WHERE id=? AND metadata=?)")
      .bind(exact.id,task.job_id,task.job_id,approved));
    statements.push(c.env.DB.prepare(`INSERT INTO events(job_id,kind,data,dedupe,created_at)
      SELECT id,'metadata_auto_approved',?,?,? FROM jobs WHERE id=? AND metadata=? ON CONFLICT(dedupe) DO NOTHING`)
      .bind(JSON.stringify({candidateId:exact.id,provider:exact.value.provider,referenceCode:task.reference_code,fields:Object.keys(exact.value.patch),requestId}),'auto-metadata:'+requestId,now(),task.job_id,approved));
  }
  statements.push(c.env.DB.prepare(`UPDATE metadata_tasks SET status=CASE WHEN EXISTS(SELECT 1 FROM jobs WHERE id=metadata_tasks.job_id AND metadata=? AND metadata_status='approved') THEN CASE WHEN provider_scope IS NULL THEN 'approved' ELSE 'scoped_approved' END ELSE ? END,
    require_review=CASE WHEN EXISTS(SELECT 1 FROM jobs WHERE id=metadata_tasks.job_id AND metadata=? AND metadata_status='approved') THEN 0 WHEN ?=1 THEN 1 ELSE require_review END,
    error=?,next_retry_at=?,lease_until=NULL,claim_hash=NULL WHERE ${fence}
    AND (?<>1 OR EXISTS(SELECT 1 FROM jobs WHERE id=metadata_tasks.job_id AND reference_code=? AND avdanyu_lookup_hash IS NOT DISTINCT FROM ? AND ((metadata_version=? AND metadata=?) OR (metadata_version=? AND metadata=?))))
    AND (?<>1 OR (cohort_snapshot=? AND EXISTS(SELECT 1 FROM jobs WHERE id=metadata_tasks.job_id AND cohort_lookup_hash IS NOT DISTINCT FROM ? AND asset_id=? AND upload_id=? AND media_id IS NOT DISTINCT FROM ? AND generation=? AND ((metadata_version=? AND metadata=?) OR (metadata_version=? AND metadata=?)))))`)
    .bind(approved,task.provider_scope?'scoped_'+status:status,approved,Number(reviewRequired),JSON.stringify(input.errors),staleContent?0:metadataRetryAt(task.attempts,!!exact,status==='review',input.errors,now(),{savedText:task.provider_scope==='saved-text'}),...args,
      Number(task.provider_scope==='avdanyu'),task.reference_code,task.avdanyu_lookup_hash,task.metadata_version,task.metadata,task.metadata_version+1,approved,
      Number(repair),task.cohort_snapshot,task.cohort_lookup_hash,task.asset_id,task.upload_id,task.media_id,task.generation,task.metadata_version,task.metadata,task.metadata_version+1,approved));
  const result=await c.env.DB.batch(statements);
  if(!result.at(-1)?.meta.changes)throw new HTTPException(409,{message:'The metadata claim expired.'});
  await appendEvent(c.env,task.job_id,'metadata_candidates',{accepted:accepted.length,rejected:input.candidates.length-accepted.length,errors:input.errors},crypto.randomUUID());
  const autoApproved=approvalIndex>=0&&result[approvalIndex].meta.changes>0;
  if(autoApproved)await indexMetadata(c.env,task.job_id).catch(()=>console.warn('Metadata library indexing deferred'));
  return c.json({accepted:accepted.length,rejected:input.candidates.length-accepted.length,...(autoApproved?{autoApproved:true}:{})});
});
// A runner may wake synchronization, but cannot supply editorial fields or
// certify an acknowledgement. Both come from Flow and Media Panel directly.
function canonicalMetadata(value:unknown):string{
  if(Array.isArray(value))return '['+value.map(canonicalMetadata).join(',')+']';
  if(value&&typeof value==='object')return '{'+Object.entries(value).filter(([,item])=>item!==undefined).sort(([a],[b])=>a<b?-1:a>b?1:0)
    .map(([key,item])=>JSON.stringify(key)+':'+canonicalMetadata(item)).join(',')+'}';
  return JSON.stringify(value)??'null';
}
workerTasks.post('/jobs/:id/sync-metadata',async c=>{
  const input=z.object({claimToken:z.string().length(43),generation:z.number().int().positive()}).strict().parse(await boundedJson(c.req.raw));
  const job=await requireClaim(c.env,c.req.param('id'),c.get('account'),input.claimToken,input.generation,true);
  if(!job.media_id||job.status!=='running'||job.metadata_revision===null)throw new HTTPException(409,{message:'Registration must be confirmed first.'});
  if(await c.env.DB.prepare('SELECT id FROM metadata_tasks WHERE job_id=? AND require_review=1').bind(job.id).first())return c.json({synced:false,reviewRequired:true});
  if(job.metadata_synced_version===job.metadata_version)return c.json({synced:true});
  const metadata=JSON.parse(job.metadata);
  if(metadata.automatic===true&&Number(metadata.projectData?.presentation?.formatVersion??0)<7&&
    await c.env.DB.prepare("SELECT id FROM metadata_tasks WHERE job_id=? AND status IN ('queued','running','scoped_queued','scoped_running')").bind(job.id).first())
    throw new HTTPException(503,{message:'Updated source metadata is being fetched. Retry synchronization shortly.'});
  let groups:Awaited<ReturnType<typeof applyMetadataMapping>>;
  try{groups=await applyMetadataMapping(c.env,job,metadata);}catch(error){
    if(error instanceof HTTPException&&error.message.startsWith('mapping_required:'))return c.json({synced:false,mappingRequired:true});
    throw error;
  }
  const patch=groups.patch,outboundProvenance=groups.provenance;
  if(!Object.keys(patch).length&&!job.metadata_version)return c.json({synced:false});
  const panel=await destination(c.env,job.panel_id);
  const warnings=groups.warnings??[];
  const projectData:Record<string,unknown>={...metadata.projectData,flowMapping:{id:groups.snapshot.id,revision:groups.snapshot.revision,system:groups.snapshot.system}};
  if(warnings.length)projectData.groupMappingWarnings=warnings;else delete projectData.groupMappingWarnings;
  const authored={patch,provenance:outboundProvenance,projectData,...(groups.groupCatalogRevision!==undefined?{groupCatalogRevision:groups.groupCatalogRevision}:{})};
  async function currentMetadata(){
    const current=await requireClaim(c.env,job.id,c.get('account'),input.claimToken,input.generation,true);
    if(current.status!=='running')throw new HTTPException(409,{message:'This job has a stop request.'});
    if(current.metadata_version!==job.metadata_version||current.reference_code!==job.reference_code)
      throw new HTTPException(503,{message:'Newer metadata is available. Retry this asset with its current approved version.'});
    await assertMetadataMappingSnapshot(c.env,job.id,groups.snapshot);
    return current;
  }
  let requestId=metadata.requestId??job.asset_id,baseRevision=job.metadata_revision;
  if(Object.hasOwn(metadata.patch??{},'categories')||Object.hasOwn(metadata.provenance??{},'categories')||Object.hasOwn(metadata.patch??{},'customGroups')||groups.mappingVersion!==undefined){
    // The panel may already have applied the old category-bearing payload and
    // lost its response. A changed payload needs its own stable idempotency ID.
    const hash=await digest(canonicalMetadata({assetId:job.asset_id,savedRequestId:requestId,policy:'tags-only-v1',authored,mappingVersion:groups.mappingVersion}));
    requestId=hash.slice(0,8)+'-'+hash.slice(8,12)+'-8'+hash.slice(13,16)+'-'+((parseInt(hash[16],16)&3)|8).toString(16)+hash.slice(17,20)+'-'+hash.slice(20,32);
    const current=await externalJson(panel.url+'/api/v1/integrations/uploads/'+job.upload_id,{headers:{
      authorization:'Bearer '+panel.token,'X-Nileframe-Installation':panel.installationId,'X-Nileframe-Generation':String(job.generation)}});
    if(current.status!=='registered'||current.assetId!==job.asset_id||current.uploadId!==job.upload_id||current.workId!==job.id||
       current.mediaId!==job.media_id||current.generation!==job.generation||current.installationId!==panel.installationId||
       current.declaredSha256!==job.sha256||current.objectKey!==job.object_key||!Number.isSafeInteger(current.metadataRevision)||current.metadataRevision<job.metadata_revision)
      throw new HTTPException(409,{message:'The current metadata revision does not match this exact registered asset.'});
    baseRevision=current.metadataRevision;
  }
  await currentMetadata();
  const response=await externalJson(panel.url+'/api/v1/integrations/uploads/'+job.upload_id+'/metadata',{
    method:'PATCH',headers:{authorization:'Bearer '+panel.token,'X-Nileframe-Installation':panel.installationId,
      'X-Nileframe-Generation':String(job.generation),'Content-Type':'application/json'},
    body:JSON.stringify({requestId,revision:baseRevision,...authored})
  });
  const acknowledgement=z.object({assetId:z.uuid(),uploadId:z.uuid(),mediaId:z.string(),revision:z.number().int().positive(),
    applied:z.array(z.string()),ignored:z.array(z.string()),conflicts:z.record(z.string(),z.unknown())}).passthrough().parse(response);
  if(job.asset_id!==acknowledgement.assetId||job.upload_id!==acknowledgement.uploadId||job.media_id!==acknowledgement.mediaId||
    acknowledgement.revision<baseRevision||acknowledgement.revision>baseRevision+1)
    throw new HTTPException(409,{message:'The metadata acknowledgement does not match this registration.'});
  const receipt=warnings.length?{...acknowledgement,ignored:[...new Set([...acknowledgement.ignored,...warnings.map(warning=>warning.field)])],
    warnings:[...(Array.isArray(acknowledgement.warnings)?acknowledgement.warnings:[]),...warnings]}:acknowledgement;
  const coverage=metadata.projectData as {completeness?:{missingFields?:unknown[]};translationPending?:unknown[];unsyncedTags?:unknown[];castSummary?:{needsIdentityReview?:boolean};presentation?:{formatVersion?:number;untranslatedFields?:unknown[]}}|undefined;
  const pendingTranslation=Array.isArray(coverage?.translationPending)&&coverage.translationPending.some(field=>typeof field==='string'&&!Object.hasOwn(metadata.patch??{},field));
  const pendingEnglish=metadata.automatic&&Number(coverage?.presentation?.formatVersion)>=6&&Boolean(pendingTranslation||coverage?.unsyncedTags?.length||coverage?.presentation?.untranslatedFields?.length||coverage?.castSummary?.needsIdentityReview);
  const incomplete=metadata.automatic===true&&Array.isArray(coverage?.completeness?.missingFields)&&coverage.completeness.missingFields.length>0;
  const status=Object.keys(receipt.conflicts).length?'conflict':receipt.ignored.length||pendingEnglish||incomplete?'partial':'synced';
  const referenceOnly=job.metadata_version===0||metadata.referenceOnly===true;
  await currentMetadata();
  const changed=await c.env.DB.prepare("UPDATE jobs SET metadata_receipt=?,metadata_revision=?,metadata_synced_version=?,metadata_status=CASE WHEN ?=1 AND ?='synced' THEN metadata_status ELSE ? END WHERE id=? AND generation=? AND claim_hash=? AND lease_until>? AND metadata_synced_version<? AND metadata_revision<=? AND metadata_version=? AND reference_code=? AND metadata_mapping_snapshot=?::jsonb")
    .bind(JSON.stringify(receipt),receipt.revision,job.metadata_version,Number(referenceOnly),status,status,job.id,job.generation,job.claim_hash,now(),job.metadata_version,receipt.revision,job.metadata_version,job.reference_code,JSON.stringify(groups.snapshot)).run();
  if(!changed.meta.changes){
    const current=await currentMetadata();
    if(current.metadata_synced_version===job.metadata_version)return c.json({synced:true});
    throw new HTTPException(409,{message:'Stale metadata receipt.'});
  }
  await appendEvent(c.env,job.id,'metadata_synced',{requestId,version:job.metadata_version,...receipt},'sync:'+job.id+':'+job.metadata_version);
  return c.json({status,revision:receipt.revision});
});
workerTasks.post('/scans/claim',async c=>{
  if(c.req.raw.body)await boundedJson(c.req.raw);
  const token=random();
  const watcher=await c.env.DB.prepare(`WITH claimed AS (UPDATE watchers SET scan_token=?,scan_account=?,scan_until=?,scan_run_id=? WHERE id=(SELECT id FROM watchers
    WHERE enabled=1 AND ${workerPanelEnabled('scan')} AND ${sourceScanCompatibleSql(c.req.header(sourceProtocolHeader))} AND coalesce(next_scan,0)<=? AND (scan_until IS NULL OR scan_until<?) ORDER BY next_scan LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING id,panel_id,provider,category,baseline)
    SELECT claimed.*,ARRAY(SELECT source_url FROM discoveries WHERE watcher_id=claimed.id ORDER BY first_seen DESC,source_url LIMIT 200) AS "knownUrls" FROM claimed`)
    .bind(await digest(token),c.get('account'),now()+120,c.get('workerRun'),now(),now())
    .first<{id:string;panel_id:string;provider:string;category:string;baseline:number;knownUrls:string[]}>();
  if(!watcher)return c.json({scan:null});
  const {panel_id,...scan}=watcher;
  if(!await auxiliaryAccess(c.env,'scan',panel_id,scan.id,await digest(token)))return c.json({scan:null});
  return c.json({scan:{...scan,claimToken:token}});
});
const scanItem=z.object({url:z.string().url().max(2048),title:z.string().min(1).max(200),referenceCode:z.string().max(255).default(''),publishedAt:z.number().int().nonnegative().nullable()});
workerTasks.post('/scans/:id/result',async c=>{
  const input=z.object({claimToken:z.string().length(43),complete:z.boolean().default(true),error:z.string().min(1).max(300).optional(),
    firstPageUrls:z.array(scanItem.shape.url).max(200).optional(),items:z.array(scanItem).max(100)}).parse(await boundedJson(c.req.raw,512000));
  const scanHash=await digest(input.claimToken);
  const watcher=await c.env.DB.prepare(`SELECT w.*,t.first_page_urls,c.settings->'undatedArrivals' AS arrivals FROM watchers w
    LEFT JOIN watcher_configuration_targets t ON t.watcher_id=w.id AND t.active=1
    LEFT JOIN watcher_configurations c ON c.id=t.configuration_id AND c.enabled=1
    WHERE w.id=? AND w.enabled=1 AND w.scan_account=? AND w.scan_token=? AND w.scan_until>?`)
    .bind(c.req.param('id'),c.get('account'),scanHash,now()).first<{id:string;panel_id:string;baseline:number;interval_minutes:number;quality:string;provider:string;category:string;arrivals:boolean|null;first_page_urls:string[]|null}>();
  if(!watcher)throw new HTTPException(409,{message:'The watcher stopped or its scan claim expired.'});
  if(!await auxiliaryAccess(c.env,'scan',watcher.panel_id,watcher.id,scanHash))
    throw new HTTPException(409,{message:'The watcher destination is unavailable.'});
  const custom=sourceCatalog.find(site=>site.id===watcher.provider)?.type==='other';
  const arrivals=watcher.arrivals===true&&custom&&['HQPorner','JOSPorn','JoysPorn','RexPorn','FullPorn'].includes(watcher.provider)&&
    (watcher.category==='feed:latest'||watcher.category.startsWith('category:'));
  const page=arrivals&&input.complete&&!input.error&&input.firstPageUrls?.length?input.firstPageUrls:null;
  if(page&&(new Set(page).size!==page.length||page.some(url=>configurationSourceSite(url)!==watcher.provider||new URL(url).hash)))
    throw new HTTPException(400,{message:'The watcher first page contains duplicate or unrelated source URLs.'});
  let queued=0,review=0;
  type Item=z.infer<typeof scanItem>;
  const enqueue=async(item:Item)=>{
    await createJob(c.env,jobInput.parse({sourceUrl:item.url,title:item.title,panelId:watcher.panel_id,quality:watcher.quality,referenceCode:custom?'':item.referenceCode||inferReferenceCode(item.title,item.url)}),watcher.id,scanHash);
    queued++;
  };
  // Save a whole page in one round trip. The source may repeat an item in
  // multiple sections. A missing date cannot replace stronger evidence.
  const unique=new Map<string,Item>();
  for(const item of input.items)if(!unique.has(item.url)||item.publishedAt!==null)unique.set(item.url,item);
  const discoveries=[];
  for(const item of unique.values()){
    const state=item.publishedAt===null?'date_review':item.publishedAt<watcher.baseline?'history':item.publishedAt>now()+86400?'date_review':'queued';
    if(state==='queued')await enqueue(item);
    discoveries.push({item,state});
  }
  const reviewed=new Set<string>();
  if(discoveries.length){
    const saved=await c.env.DB.prepare(`WITH claimed AS (SELECT id FROM watchers WHERE id=? AND enabled=1 AND scan_token=? AND scan_until>? FOR SHARE)
      INSERT INTO discoveries(watcher_id,source_url,data,state,first_seen,undated_scan)
      SELECT claimed.id,v->'item'->>'url',(v->'item')::text,v->>'state',?,
        CASE WHEN v->'item'->>'publishedAt' IS NULL THEN ?::text END
      FROM claimed CROSS JOIN jsonb_array_elements(?::jsonb) v
      ON CONFLICT(watcher_id,source_url) DO UPDATE SET data=excluded.data,state=excluded.state,undated_scan=NULL
      WHERE excluded.data::jsonb->>'publishedAt' IS NOT NULL RETURNING source_url,state`)
      .bind(watcher.id,scanHash,now(),now(),arrivals?scanHash:null,JSON.stringify(discoveries)).all<{source_url:string;state:string}>();
    for(const row of saved.results)if(row.state==='date_review')reviewed.add(row.source_url);
    review=reviewed.size;
  }
  if(page){
    const previous=new Set(watcher.first_page_urls??[]),anchor=page.findIndex(url=>previous.has(url));
    // Require exact discovery evidence, even for URLs omitted from the worker's
    // current batch because they were already known. Never infer a date.
    const rows=await c.env.DB.prepare(`SELECT source_url,data,state,undated_scan FROM discoveries WHERE watcher_id=?
      AND source_url IN (SELECT jsonb_array_elements_text(?::jsonb))`).bind(watcher.id,JSON.stringify(page))
      .all<{source_url:string;data:string;state:string;undated_scan:string|null}>();
    const byUrl=new Map(rows.results.map(row=>[row.source_url,row]));
    if(byUrl.size!==page.length)throw new HTTPException(400,{message:'The watcher first page includes unknown items.'});
    for(const url of page.slice(0,Math.max(0,anchor))){
      const row=byUrl.get(url)!;
      if(row.state!=='date_review'||row.undated_scan!==scanHash)continue;
      const item=scanItem.parse(JSON.parse(row.data));
      if(item.url!==url||item.publishedAt!==null)continue;
      await enqueue(item);
      await c.env.DB.prepare("UPDATE discoveries SET state='queued',undated_scan=NULL WHERE watcher_id=? AND source_url=? AND undated_scan=?")
        .bind(watcher.id,url,scanHash).run();
      if(reviewed.has(url))review--;
    }
  }
  const saved=await c.env.DB.prepare(`WITH finished AS (UPDATE watchers SET last_scan=CASE WHEN ?=1 AND ?::text IS NULL THEN ? ELSE last_scan END,next_scan=CASE WHEN ?=1 THEN ? ELSE next_scan END,
    scan_error=?,scan_until=CASE WHEN ?=1 THEN NULL ELSE ?::bigint END,scan_token=CASE WHEN ?=1 THEN NULL ELSE scan_token END WHERE id=? AND scan_token=? AND enabled=1 AND scan_until>? RETURNING id),
    baseline AS (UPDATE watcher_configuration_targets t SET first_page_urls=?::jsonb FROM finished WHERE t.watcher_id=finished.id AND t.active=1 AND ?)
    SELECT id FROM finished`)
    .bind(input.complete?1:0,input.error??null,now(),input.complete?1:0,now()+(input.error?900:watcher.interval_minutes*60),input.error??null,input.complete?1:0,now()+120,input.complete?1:0,watcher.id,scanHash,now(),page?JSON.stringify(page):null,!!page).first();
  if(!saved)throw new HTTPException(409,{message:'The watcher stopped or its scan claim expired.'});
  return c.json({queued,review});
});
