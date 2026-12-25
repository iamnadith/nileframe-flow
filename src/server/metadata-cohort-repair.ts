import {z} from 'zod';
import {normalizeReferenceCode} from '../lib/reference-code';
import {metadataContentIdentity,metadataContentIdentityHash} from './metadata-content-identity';
import {editorialPatch,metadataCandidate,metadataProvenance,type MetadataCandidate} from './metadata-auto-policy';
import {digest,now} from './security';
import type {Env} from './types';

export const cohortScope='release-cohort';
export const cohortPolicyVersion=1;
const policy='release-cohort-v1';
const snapshotSchema=z.object({metadataVersion:z.number().int().positive(),metadataHash:z.string().length(64),identityHash:z.string().length(64),
  assetId:z.string(),uploadId:z.string(),mediaId:z.string(),generation:z.number().int().positive()}).strict();
export type CohortJob={id:string;reference_code:string;metadata:string;metadata_version:number;asset_id:string;upload_id:string;media_id:string|null;generation:number;cohort_lookup_hash:string|null};
export function cohortSnapshot(value:string|null){try{return snapshotSchema.parse(JSON.parse(value??''));}catch{return null;}}
export async function currentCohortSnapshot(job:CohortJob,saved:string|null){
  const snapshot=cohortSnapshot(saved),identity=metadataContentIdentity(job.metadata,job.reference_code);
  return !!snapshot&&!!identity&&snapshot.metadataVersion===job.metadata_version&&snapshot.assetId===job.asset_id&&snapshot.uploadId===job.upload_id&&
    snapshot.mediaId===job.media_id&&snapshot.generation===job.generation&&snapshot.metadataHash===await digest(job.metadata)&&
    snapshot.identityHash===job.cohort_lookup_hash&&snapshot.identityHash===await metadataContentIdentityHash(identity,policy);
}
export function cohortIdentityConflict(value:Pick<MetadataCandidate,'projectData'>){return value.projectData.release_identity_conflict===true||(value.projectData.releaseCohort as {status?:unknown}|undefined)?.status==='ambiguous';}
export function verifiedCohortCandidate(value:MetadataCandidate,job:CohortJob,createdAt:number){
  const identity=metadataContentIdentity(job.metadata,job.reference_code);
  const cohort=value.projectData.releaseCohort as {status?:unknown;anchor?:Record<string,unknown>}|undefined,anchor=cohort?.anchor;
  if(!identity||value.provider!=='multi-source'||value.projectData.contentId!==identity.contentId||value.projectData.releaseCohortPolicyVersion!==cohortPolicyVersion||
    cohort?.status!=='verified'||!anchor||anchor.contentId!==identity.contentId||normalizeReferenceCode(String(anchor.referenceCode??''))!==identity.referenceCode)return false;
  const fetched=typeof anchor.fetchedAt==='string'?Date.parse(anchor.fetchedAt):NaN;
  if(!Number.isFinite(fetched)||fetched<Date.now()-86400000||fetched> Date.now()||fetched<createdAt*1000-1000)return false;
  if(anchor.provider==='r18dev'){
    const checked=metadataContentIdentity(JSON.stringify({patch:{referenceCode:job.reference_code},provenance:{referenceCode:anchor}}),job.reference_code);
    return checked?.contentId===identity.contentId;
  }
  if(anchor.provider==='libredmm'){
    try{
      const url=new URL(String(anchor.sourceUrl??''));
      return url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&!url.search&&!url.hash&&['libredmm.com','www.libredmm.com'].includes(url.hostname)&&
        decodeURIComponent(url.pathname)==='/api/v1/movies/'+identity.referenceCode;
    }catch{return false;}
  }
  return false;
}

// Rebuild source projections from the admitted cohort. Authored fields survive;
// the previous automatic graph is kept separately on the job as an audit.
export function mergeCohortRepair(incoming:MetadataCandidate,saved:string):MetadataCandidate|null{
  let previous:Record<string,unknown>;try{previous=JSON.parse(saved);}catch{return null;}
  const parsed=editorialPatch.safeParse(previous.patch??{}),proof=metadataProvenance.safeParse(previous.provenance??{});
  if(!parsed.success)return null;
  const priorProof=proof.success?proof.data:{},patch={...incoming.patch},provenance={...incoming.provenance};
  const old=previous.projectData&&typeof previous.projectData==='object'&&!Array.isArray(previous.projectData)?previous.projectData as Record<string,unknown>:{};
  const records=(value:unknown):Record<string,unknown>[]=>Array.isArray(value)?value.filter((entry):entry is Record<string,unknown>=>!!entry&&typeof entry==='object'&&!Array.isArray(entry)):[];
  const proofKey=(source:{provider?:unknown;sourceUrl?:unknown})=>{
    try{return JSON.stringify([String(source.provider).toLowerCase(),new URL(String(source.sourceUrl)).href]);}catch{return '';}
  };
  const quarantined=new Set<string>();
  for(const conflict of records((incoming.projectData.releaseCohort as {conflicts?:unknown}|undefined)?.conflicts)){
    const candidate=conflict.candidate as {provenance?:Record<string,{provider?:unknown;sourceUrl?:unknown;referenceCode?:unknown}>}|undefined;
    for(const source of Object.values(candidate?.provenance??{})){
      if(source.provider===conflict.provider&&normalizeReferenceCode(String(source.referenceCode??''))===normalizeReferenceCode(incoming.referenceCode)){
        const key=proofKey(source);if(key)quarantined.add(key);
      }
    }
  }
  const excluded=(source:{provider?:unknown;sourceUrl?:unknown})=>quarantined.has(proofKey(source));
  const retained:string[]=[];
  const oldCast=records(old.cast),newCast=records(incoming.projectData.cast);
  const sourceIds=(person:Record<string,unknown>)=>records(person.sources).filter(source=>typeof source.provider==='string'&&typeof source.sourceId==='string').map(source=>JSON.stringify([source.provider,source.sourceId]));
  const profileKey=(person:Record<string,unknown>)=>{
    const proof=person.nameProvenance as {provider?:string;sourceId?:string;sourceUrl?:string;fetchedAt?:string}|undefined;
    const hosts:Record<string,string>={releaseindex:'releaseindex.app',wikidata:'wikidata.org',javdatabase:'javdatabase.com',javtrailers:'javtrailers.com',javguru:'jav.guru'};
    if(!proof?.provider||!hosts[proof.provider]||!proof.sourceId||!proof.sourceUrl||!proof.fetchedAt)return null;
    try{
      const url=new URL(proof.sourceUrl),time=Date.parse(proof.fetchedAt),id=proof.sourceId;
      if(url.protocol!=='https:'||url.username||url.password||url.port||url.search||url.hash||!['www.'+hosts[proof.provider],hosts[proof.provider]].includes(url.hostname)||!Number.isFinite(time)||time>Date.now())return null;
      const valid=proof.provider==='releaseindex'?id===url.pathname&&/^\/performer\/[a-z0-9-]+$/.test(id):
        proof.provider==='javdatabase'?id===url.pathname&&/^\/idols\/[a-z0-9-]+\/$/.test(id):
        proof.provider==='javguru'?id===url.pathname&&/^\/actress\/[a-z0-9-]+\/$/.test(id):
        proof.provider==='wikidata'?/^Q[1-9][0-9]*$/.test(id)&&url.pathname==='/wiki/'+id:
        /^[a-f0-9]{24}$/.test(id)&&/^\/casts\/[a-z0-9-]+$/.test(url.pathname);
      return valid?JSON.stringify([proof.provider,id,url.href]):null;
    }catch{return null;}
  };
  const castManual=Object.hasOwn(parsed.data,'performers')&&(!priorProof.performers||priorProof.performers.provider.toLowerCase()==='manual');
  if(!castManual&&!excluded(priorProof.performers??{})){
    for(const name of parsed.data.performers??[]){
      const person=oldCast.find(person=>person.name===name),sources=person?records(person.sources):[];
      if(sources.length&&sources.every(excluded))continue;
      const ids=person?sourceIds(person):[];
      if(ids.length){
        const profile=person?profileKey(person):null;
        const matched=newCast.filter(person=>sourceIds(person).some(id=>ids.includes(id))||profile!==null&&profileKey(person)===profile);
        if(!matched.some(person=>typeof person.name==='string'&&incoming.patch.performers?.includes(person.name)))return null;
      }else if(!incoming.patch.performers?.includes(name))return null;
    }
  }
  for(const [name,value] of Object.entries(parsed.data)){
    const field=name as keyof typeof patch,source=priorProof[field];
    if(!source||source.provider.trim().toLowerCase()==='manual'){
      Object.assign(patch,{[field]:value});if(source)provenance[field]=source;else delete provenance[field];
    }else if(patch[field]===undefined){
      if(!excluded(source)){
        Object.assign(patch,{[field]:value});provenance[field]=source;retained.push(field);
      }else{
        if(['performers','tags','categories','contentType'].includes(field))Object.assign(patch,{[field]:[]});
        else if(['studio','caption','semanticDescription'].includes(field))Object.assign(patch,{[field]:''});
        else return null;
        provenance[field]=incoming.provenance.referenceCode??source;
      }
    }
  }
  const sourceKeys=new Set(['contentId','referenceCode','cast','entities','original','originals','textSources','textAvailability','providerData','performerLookups','castSummary','completeness','fieldProvenance','presentation','translationPending','sourceTitle','sourceReference','unresolvedCastCredits','unidentifiedCastCredits','unsyncedTags','titleDisplay','titleCleanup','repairedFields','tagPolicyVersion','releaseCohort','releaseCohortPolicyVersion','release_identity_conflict','releaseCohortRepair','director','series','label','releaseDate','durationMinutes','genres','tagSources','excludedTags','englishTitleSource','titleTranslationStatus','identityProof']);
  for(const field of ['translations','duration','translationErrors'])sourceKeys.add(field);
  const local=Object.fromEntries(Object.entries(old).filter(([key])=>!sourceKeys.has(key)));
  const projectData={...local,...incoming.projectData},oldProof=(old.fieldProvenance??{}) as Record<string,{provider?:string}>;
  const fieldProof={...((incoming.projectData.fieldProvenance??{}) as Record<string,unknown>)};
  for(const field of ['director','series','label','releaseDate','durationMinutes']){
    if(Object.hasOwn(old,field)&&(!oldProof[field]||oldProof[field].provider==='manual')){
      projectData[field]=old[field];if(oldProof[field])fieldProof[field]=oldProof[field];else delete fieldProof[field];
    }else if(Object.hasOwn(old,field)&&projectData[field]===undefined&&!excluded(oldProof[field])){
      projectData[field]=old[field];fieldProof[field]=oldProof[field];retained.push(field);
    }
  }
  projectData.fieldProvenance=fieldProof;
  if(retained.length)projectData.releaseCohortRepair={retainedFields:retained,notes:['stale-source-retained: previously verified fields remain because their optional source was unavailable and was not quarantined.']};
  return metadataCandidate.parse({...incoming,patch,provenance,projectData});
}

export async function queueCohortRepair(env:Env,limit=25){
  if(await env.DB.prepare('SELECT auto_fetch_new FROM metadata_preferences WHERE id=1').first<number>('auto_fetch_new')!==1)return 0;
  const count=Number.isFinite(limit)?Math.max(0,Math.min(50,Math.trunc(limit))):0;if(!count)return 0;
  const rows=(await env.DB.prepare(`SELECT j.id,j.reference_code,j.metadata,j.metadata_version,j.asset_id,j.upload_id,j.media_id,j.generation,j.cohort_lookup_hash FROM jobs j
    WHERE j.panel_deleted_at=0 AND j.media_id IS NOT NULL AND j.generation>0 AND j.metadata_version>0 AND j.status='completed' AND j.stage IN ('registered','processing','completed')
      AND j.metadata_version=j.metadata_synced_version AND j.metadata_status IN ('synced','partial')
      AND NOT EXISTS(SELECT 1 FROM metadata_tasks t WHERE t.job_id=j.id AND (t.require_review=1 OR t.status NOT IN ('approved','no_match','lookup_failed','not_requested','scoped_approved','scoped_no_match','scoped_lookup_failed')))
    ORDER BY j.cohort_checked_at,j.id LIMIT ?`).bind(count).all<CohortJob>()).results;
  let queued=0;
  for(const job of rows){
    await env.DB.prepare('UPDATE jobs SET cohort_checked_at=? WHERE id=?').bind(now(),job.id).run();
    let data;try{data=JSON.parse(job.metadata);}catch{continue;}
    if(data?.automatic!==true||Number(data.projectData?.releaseCohortPolicyVersion??0)>=cohortPolicyVersion)continue;
    const identity=metadataContentIdentity(job.metadata,job.reference_code);if(!identity)continue;
    const hash=(await metadataContentIdentityHash(identity,policy))!;if(hash===job.cohort_lookup_hash)continue;
    const snapshot=JSON.stringify({metadataVersion:job.metadata_version,metadataHash:await digest(job.metadata),identityHash:hash,
      assetId:job.asset_id,uploadId:job.upload_id,mediaId:job.media_id,generation:job.generation});
    const result=await env.DB.batch([
      env.DB.prepare('SELECT id FROM metadata_tasks WHERE job_id=? FOR UPDATE').bind(job.id),
      env.DB.prepare('SELECT id FROM jobs WHERE id=? FOR UPDATE').bind(job.id),
      env.DB.prepare(`WITH marked AS (UPDATE jobs SET cohort_lookup_hash=? WHERE id=? AND metadata=? AND metadata_version=? AND reference_code=?
        AND asset_id=? AND upload_id=? AND media_id=? AND generation=? AND cohort_lookup_hash IS DISTINCT FROM ?
        AND panel_deleted_at=0 AND status='completed' AND stage IN ('registered','processing','completed') AND metadata_status IN ('synced','partial') AND metadata_version=metadata_synced_version
        AND EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1)
        AND NOT EXISTS(SELECT 1 FROM metadata_tasks t WHERE t.job_id=jobs.id AND (t.require_review=1 OR t.status NOT IN ('approved','no_match','lookup_failed','not_requested','scoped_approved','scoped_no_match','scoped_lookup_failed')))
        RETURNING id)
        INSERT INTO metadata_tasks(id,job_id,status,require_review,attempts,next_retry_at,created_at,provider_scope,cohort_snapshot)
        SELECT ?,id,'scoped_queued',0,0,0,?,'release-cohort',? FROM marked
        ON CONFLICT(job_id) DO UPDATE SET status='scoped_queued',require_review=0,attempts=0,next_retry_at=0,claim_hash=NULL,account_id=NULL,lease_until=NULL,run_id=NULL,error=NULL,
          created_at=excluded.created_at,provider_scope='release-cohort',cohort_snapshot=excluded.cohort_snapshot
        WHERE metadata_tasks.require_review=0 AND metadata_tasks.status IN ('approved','no_match','lookup_failed','not_requested','scoped_approved','scoped_no_match','scoped_lookup_failed') RETURNING id`)
        .bind(hash,job.id,job.metadata,job.metadata_version,job.reference_code,job.asset_id,job.upload_id,job.media_id,job.generation,hash,crypto.randomUUID(),now(),snapshot),
    ]);
    queued+=result[2].meta.changes;
  }
  return queued;
}
