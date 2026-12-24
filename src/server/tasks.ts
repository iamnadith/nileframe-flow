import {metadataSourceHints,metadataIdentityHints} from './metadata-source-hints';
import {inferReferenceCode} from '../lib/reference-code';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { appendEvent, createJob, jobInput, requireClaim,updateReferenceCode } from './jobs';
import {normalizeReferenceCode} from '../lib/reference-code';
import { destination } from './connections';
import { boundedJson, digest, now, random, externalJson } from './security';
import type { ContextEnv } from './types';
import {indexMetadata} from './metadata-library';
import {mappedGroups,assertGroupMapping,customGroupAssignmentsInput} from './panel-groups';
import {metadataRetryAt,metadataRetryLimit} from './metadata-policy';

const list=z.array(z.string().trim().min(1).max(80)).max(24);
const performers=z.array(z.string().trim().min(1).max(80)).max(128);
export const editorialPatch=z.object({title:z.string().trim().min(1).max(255).optional(),referenceCode:z.string().trim().max(255).optional(),caption:z.string().max(1000).optional(),semanticDescription:z.string().max(1000).optional(),tags:list.optional(),categories:list.optional(),studio:z.string().max(255).optional(),performers:performers.optional(),contentType:list.optional(),hidden:z.boolean().optional(),excludeFromFeeds:z.boolean().optional(),customGroups:customGroupAssignmentsInput.optional()}).strict();
const provenance=z.record(z.string().max(100),z.object({provider:z.string().max(100),referenceCode:z.string().max(255),sourceUrl:z.string().url().max(2048).optional(),fetchedAt:z.string().datetime()}));
const candidate=z.object({provider:z.string().min(1).max(100),referenceCode:z.string().min(1).max(255),patch:editorialPatch,provenance,projectData:z.record(z.string().max(100),z.unknown()).default({})});
const normalized=normalizeReferenceCode;
function verifiedCandidate(value:z.infer<typeof candidate>,referenceCode:string){
  const provider=value.provider.trim().toLowerCase();
  const providers:Record<string,string[]>={avchecker:['av-checker.com','www.av-checker.com'],javdatabase:['javdatabase.com','www.javdatabase.com'],javmost:['javmost.ws','www.javmost.ws','javmost.com','www.javmost.com'],javguru:['jav.guru','www.jav.guru'],javbus:['javbus.com','www.javbus.com'],javdb:['javdb.com','www.javdb.com'],r18dev:['r18.dev','www.r18.dev'],javlibrary:['javlibrary.com','www.javlibrary.com'],libredmm:['libredmm.com','www.libredmm.com'],javtrailers:['javtrailers.com','www.javtrailers.com']};
  const presentation=value.projectData.presentation as {language?:string;formatVersion?:number;untranslatedFields?:unknown}|undefined;
  if(presentation?.language!=='en'||![2,3,4,5,6,7].includes(presentation.formatVersion??0))return false;
  if(Number(presentation.formatVersion)>=6&&[...JSON.stringify(value.patch)].some(character=>/\p{Letter}/u.test(character)&&!/\p{Script=Latin}/u.test(character)))return false;
  // Proper names retain their verified native spelling when no authoritative
  // Romanized alias exists. Narrative and taxonomy fields still use English.
  const english={...value.patch};delete english.performers;delete english.studio;
  if(Array.isArray(presentation.untranslatedFields)&&presentation.untranslatedFields.includes('title'))delete english.title;
  if(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u.test(JSON.stringify(english)))return false;
  const fields=Object.keys(value.patch);
  if((!providers[provider]&&provider!=='multi-source')||!fields.some(field=>field!=='referenceCode')||normalized(value.referenceCode)!==normalized(referenceCode))return false;
  return fields.every(field=>{
    const source=value.provenance[field];
    if(!source||normalized(source.referenceCode)!==normalized(referenceCode)||!source.sourceUrl)return false;
    const sourceProvider=source.provider.trim().toLowerCase(),hosts=providers[sourceProvider];
    if(!hosts||(provider!=='multi-source'&&sourceProvider!==provider))return false;
    const time=Date.parse(source.fetchedAt);
    if(!Number.isFinite(time)||time>Date.now())return false;
    try{
      const url=new URL(source.sourceUrl);
      return url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&hosts.includes(url.hostname);
    }catch{return false;}
  });
}
function preserveVerifiedEnglish(incoming:z.infer<typeof candidate>,saved:string,referenceCode:string){
  let previous:Record<string,unknown>;
  try{previous=JSON.parse(saved);}catch{return incoming;}
  if(!previous||typeof previous!=='object'||previous.automatic!==true)return incoming;
  const parsed=candidate.safeParse({...previous,provider:'multi-source',referenceCode});
  if(!parsed.success||!verifiedCandidate(parsed.data,referenceCode))return incoming;
  const prior=parsed.data,display=prior.projectData.presentation as Record<string,unknown>;
  const nextDisplay=incoming.projectData.presentation as Record<string,unknown>;
  if(Number(prior.projectData.tagPolicyVersion??0)>Number(incoming.projectData.tagPolicyVersion??0))return prior;
  // Old finite runners can finish after an installation upgrade. Their legacy
  // record must not replace a verified full-cast record from the newer pipeline.
  if(Number(display.formatVersion)>=4&&Number(nextDisplay.formatVersion)<Math.min(7,Number(display.formatVersion)))return prior;
  const creditKeys=(person:unknown)=>{
    if(!person||typeof person!=='object'||!('sources' in person)||!Array.isArray(person.sources))return [];
    return person.sources.flatMap(source=>source&&typeof source==='object'&&typeof source.provider==='string'&&typeof source.sourceId==='string'?[JSON.stringify([source.provider,source.sourceId])]:[]);
  };
  const priorCast=Array.isArray(prior.projectData.cast)?prior.projectData.cast:[];
  const nextCast=Array.isArray(incoming.projectData.cast)?incoming.projectData.cast:[];
  const nextCredits=new Set(nextCast.flatMap(creditKeys));
  if(Number(display.formatVersion)>=7&&(priorCast.some(person=>{const keys=creditKeys(person);return keys.length>0&&!keys.some(key=>nextCredits.has(key));})||
    (prior.patch.performers?.length??0)>(incoming.patch.performers?.length??0))){
    const summary=prior.projectData.castSummary&&typeof prior.projectData.castSummary==='object'?prior.projectData.castSummary:{};
    return {...prior,projectData:{...prior.projectData,castSummary:{...summary,needsIdentityReview:true},presentation:{...display,
      notes:[...(Array.isArray(display.notes)?display.notes:[]).filter(note=>note!=='Previous verified cast retained because this lookup omitted existing credits.'),'Previous verified cast retained because this lookup omitted existing credits.'].slice(-50)}}};
  }
  const currentFullCast=Number(nextDisplay.formatVersion)>=4&&Array.isArray(incoming.projectData.cast)&&incoming.projectData.cast.length>0;
  const missing=new Set(Array.isArray(nextDisplay.untranslatedFields)?nextDisplay.untranslatedFields:[]);
  const priorMissing=new Set(Array.isArray(display.untranslatedFields)?display.untranslatedFields:[]);
  const patch:Record<string,unknown>={...incoming.patch},proof={...incoming.provenance},kept=new Set<string>();
  const oldDisplay=prior.projectData.titleDisplay as {method?:string;fullTitle?:string}|undefined;
  const oldCleanup=prior.projectData.titleCleanup as {originalTitle?:string}|undefined;
  const repairingExcerpt=Number(nextDisplay.formatVersion)>=6&&oldDisplay?.method==='source-excerpt';
  const derivedDescription=repairingExcerpt&&typeof prior.patch.semanticDescription==='string'&&
    [oldDisplay?.fullTitle,oldCleanup?.originalTitle].includes(prior.patch.semanticDescription);
  if(derivedDescription&&patch.semanticDescription===undefined){
    patch.semanticDescription='';proof.semanticDescription=prior.provenance.semanticDescription;
    incoming={...incoming,projectData:{...incoming.projectData,repairedFields:['semanticDescription']}};
  }
  for(const [field,value] of Object.entries(prior.patch)){
    if(Number(nextDisplay.formatVersion)>=6&&[...JSON.stringify(value)].some(character=>/\p{Letter}/u.test(character)&&!/\p{Script=Latin}/u.test(character)))continue;
    if(field==='referenceCode'||field==='title'&&typeof value==='string'&&normalized(value)===normalized(referenceCode))continue;
    if(repairingExcerpt&&field==='title'||derivedDescription&&field==='semanticDescription')continue;
    // A complete cast can contain names whose English spelling is unavailable.
    // An older English subset must not replace those additional verified actors.
    if(field==='performers'&&(currentFullCast||Array.isArray(value)&&Array.isArray(patch[field])&&patch[field].length>value.length))continue;
    if(patch[field]===undefined||missing.has(field)&&!priorMissing.has(field)){
      patch[field]=value;proof[field]=prior.provenance[field];
      if(priorMissing.has(field))missing.add(field);else missing.delete(field);
      kept.add(field);
    }
  }
  if(!kept.size)return candidate.parse({...incoming,patch,provenance:proof});
  const kinds:Record<string,string>={performer:'performers',studio:'studio',tag:'tags',series:'series',director:'director',label:'label'};
  const entities=new Map<string,unknown>();
  for(const [records,old] of [[incoming.projectData.entities,false],[prior.projectData.entities,true]] as const){
    for(const entry of Array.isArray(records)?records:[]){
      if(!entry||typeof entry!=='object'||old&&!kept.has(kinds[entry.kind]))continue;
      const key=JSON.stringify([entry.kind,entry.provider,entry.sourceId]);
      if(old||!entities.has(key))entities.set(key,entry);
    }
  }
  const completeness=incoming.projectData.completeness;
  const summary=completeness&&typeof completeness==='object'&&!Array.isArray(completeness)?{...completeness as Record<string,unknown>}:null;
  if(summary){
    for(const [name,include] of [['availableFields',true],['missingFields',false],['englishFields',null],['partialEnglishFields',null]] as const){
      const fields=new Set(Array.isArray(summary[name])?summary[name].filter((value):value is string=>typeof value==='string'):[]);
      for(const field of kept){
        const contains=include??(name==='englishFields'?!missing.has(field):missing.has(field));
        if(contains)fields.add(field);else fields.delete(field);
      }
      summary[name]=[...fields];
    }
  }
  const mergedProject={...prior.projectData,...incoming.projectData};
  mergedProject.translationPending=(Array.isArray(incoming.projectData.translationPending)?incoming.projectData.translationPending:[])
    .filter(field=>typeof field==='string'&&(!kept.has(field)||missing.has(field)));
  if(repairingExcerpt)delete mergedProject.titleDisplay;
  return candidate.parse({...incoming,provider:'multi-source',patch,provenance:proof,projectData:{...mergedProject,
    ...(summary?{completeness:summary}:{}),entities:[...entities.values()].slice(0,1024),presentation:{...nextDisplay,untranslatedFields:[...missing],
      notes:(Array.isArray(nextDisplay.notes)?nextDisplay.notes:[]).filter(note=>typeof note==='string'&&(!kept.has('title')||!/(?:English.*title.*unavailable|retains the original source video title)/i.test(note))&&(!kept.has('semanticDescription')||!/^English semanticDescription is pending/i.test(note)))}}});
}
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
    c.env.DB.prepare(`INSERT INTO metadata_tasks(id,job_id,created_at,require_review) VALUES(?,?,?,1) ON CONFLICT(job_id) DO UPDATE SET require_review=1,status='queued',error=NULL,claim_hash=NULL,account_id=NULL,lease_until=NULL,attempts=0,next_retry_at=0,created_at=excluded.created_at
      WHERE metadata_tasks.status<>'queued' AND (metadata_tasks.status<>'running' OR coalesce(metadata_tasks.lease_until,0)<?)`).bind(crypto.randomUUID(),job.id,now(),now()),
    c.env.DB.prepare("UPDATE jobs SET metadata_status=CASE WHEN metadata_status IN ('approved','synced','conflict','partial') THEN metadata_status ELSE 'pending' END WHERE id=? AND reference_code=?").bind(job.id,job.reference_code),
  ]);
  if(!queued[0].meta.changes)return c.json({queued:true,alreadyQueued:true});
  await appendEvent(c.env,job.id,'metadata_lookup_requested',{referenceCode:job.reference_code},crypto.randomUUID());return c.json({queued:true});
});
metadataRoutes.get('/jobs/:id/metadata',async c=>c.json({candidates:(await c.env.DB.prepare('SELECT * FROM metadata_candidates WHERE job_id=? ORDER BY created_at DESC LIMIT 20').bind(c.req.param('id')).all()).results,
  job:await c.env.DB.prepare('SELECT reference_code,metadata,metadata_status,metadata_receipt,metadata_version,metadata_synced_version FROM jobs WHERE id=?').bind(c.req.param('id')).first(),
  task:await c.env.DB.prepare('SELECT status,error,require_review FROM metadata_tasks WHERE job_id=?').bind(c.req.param('id')).first()}));
metadataRoutes.post('/jobs/:id/metadata/approve',async c=>{
  const input=z.object({candidateId:z.uuid().optional(),expectedVersion:z.number().int().nonnegative().optional(),patch:editorialPatch,provenance:provenance.default({}),projectData:z.record(z.string(),z.unknown()).default({})}).parse(await boundedJson(c.req.raw,1_000_000));
  const job=await c.env.DB.prepare('SELECT id,reference_code,metadata_version FROM jobs WHERE id=?').bind(c.req.param('id')).first<{id:string;reference_code:string;metadata_version:number}>();
  if(!job)throw new HTTPException(404,{message:'Job not found.'});
  if(input.patch.referenceCode&&normalized(input.patch.referenceCode)!==normalized(job.reference_code))throw new HTTPException(409,{message:'The metadata reference code does not match this asset.'});
  if(input.candidateId){
    const selected=await c.env.DB.prepare('SELECT reference_code,status FROM metadata_candidates WHERE id=? AND job_id=?')
      .bind(input.candidateId,job.id).first<{reference_code:string;status:string}>();
    if(!selected)throw new HTTPException(404,{message:'This candidate belongs to another asset.'});
    if(selected.status==='rejected'||normalized(selected.reference_code)!==normalized(job.reference_code))throw new HTTPException(409,{message:'This metadata candidate is no longer valid for this asset and reference code.'});
  }
  const appliedMetadata=JSON.stringify({requestId:crypto.randomUUID(),patch:input.patch,provenance:input.provenance,projectData:input.projectData});
  const applied=await c.env.DB.batch([c.env.DB.prepare("UPDATE jobs SET metadata=?,metadata_version=metadata_version+1,metadata_status='approved',status=CASE WHEN status='failed' AND error='panel_approval_required' THEN 'blocked' WHEN status IN ('completed','failed') THEN 'queued' ELSE status END,attempts=CASE WHEN status IN ('completed','failed') THEN 0 ELSE attempts END,updated_at=?,available_at=? WHERE id=? AND metadata_version=? AND reference_code=?")
    .bind(appliedMetadata,now(),now(),job.id,input.expectedVersion??job.metadata_version,job.reference_code),
    c.env.DB.prepare("UPDATE metadata_tasks SET require_review=0,status='approved',claim_hash=NULL,lease_until=NULL WHERE job_id=? AND require_review=1 AND EXISTS(SELECT 1 FROM jobs WHERE id=? AND metadata=?)").bind(job.id,job.id,appliedMetadata)]);
  const changed=applied[0];
  if(!changed.meta.changes) throw new HTTPException(409,{message:'Another edit was approved. Reopen the review before saving.'});
  if(input.candidateId)await c.env.DB.prepare("UPDATE metadata_candidates SET status='approved' WHERE id=?").bind(input.candidateId).run();
  await appendEvent(c.env,job.id,'metadata_approved',{fields:Object.keys(input.patch),candidateId:input.candidateId},crypto.randomUUID());
  await indexMetadata(c.env,job.id).catch(()=>console.warn('Metadata library indexing deferred'));return c.json({ok:true});
});
export const workerTasks=new Hono<ContextEnv>();
workerTasks.post('/metadata/claim',async c=>{
  if(c.req.raw.body)await boundedJson(c.req.raw);
  const token=random();
  const task=await c.env.DB.prepare(`UPDATE metadata_tasks SET status='running',claim_hash=?,account_id=?,lease_until=?,attempts=attempts+1,run_id=?
    WHERE id=(SELECT t.id FROM metadata_tasks t JOIN jobs j ON j.id=t.job_id WHERE j.panel_deleted_at=0 AND t.attempts<${metadataRetryLimit} AND t.next_retry_at<=? AND j.status NOT IN ('cancelled','cancel_requested') AND (t.require_review=1 OR j.status NOT IN ('paused','pause_requested')) AND (t.status='queued' OR (t.status='running' AND t.lease_until<?)) ORDER BY t.created_at LIMIT 1 FOR UPDATE OF t SKIP LOCKED) RETURNING *`)
    .bind(await digest(token),c.get('account'),now()+240,c.get('workerRun'),now(),now()).first<{id:string;job_id:string}>();
  if(!task)return c.json({task:null});
  const job=await c.env.DB.prepare('SELECT reference_code,title,source_url,metadata_version,metadata FROM jobs WHERE id=?').bind(task.job_id).first<{reference_code:string;title:string;source_url:string;metadata_version:number;metadata:string}>();
  return c.json({task:{id:task.id,jobId:task.job_id,referenceCode:job!.reference_code,sourceTitle:job!.title,sourceUrl:/^https?:\/\//.test(job!.source_url)?job!.source_url:undefined,metadataVersion:job!.metadata_version,providerHints:metadataSourceHints(job!.metadata,job!.reference_code),identityHints:metadataIdentityHints(job!.metadata,job!.reference_code),claimToken:token}});
});
workerTasks.post('/metadata/:id/reference',async c=>{
  const input=z.object({claimToken:z.string().length(43),sourceUrl:z.string().url().max(2048),referenceCode:z.string().regex(/^(?:FC2-PPV-\d{5,10}|[A-Z]{2,12}-\d{2,8})$/),expectedReferenceCode:z.string().max(255),expectedVersion:z.number().int().nonnegative(),evidence:z.array(z.string().min(1).max(120)).min(1).max(20)}).strict().parse(await boundedJson(c.req.raw));
  const task=await c.env.DB.prepare("SELECT j.id,j.reference_code,j.metadata_version,j.source_url FROM metadata_tasks t JOIN jobs j ON j.id=t.job_id WHERE t.id=? AND t.status='running' AND t.account_id=? AND t.claim_hash=? AND t.lease_until>?").bind(c.req.param('id'),c.get('account'),await digest(input.claimToken),now()).first<{id:string;reference_code:string;metadata_version:number;source_url:string}>();
  if(!task||task.source_url!==input.sourceUrl||task.reference_code!==input.expectedReferenceCode||task.metadata_version!==input.expectedVersion)throw new HTTPException(409,{message:'The source identifier claim changed.'});
  if(normalized(task.reference_code)===input.referenceCode)return c.json({referenceCode:task.reference_code,changed:false});
  if(task.metadata_version!==0)throw new HTTPException(409,{message:'The source identifier differs from reviewed metadata. Review the code before applying.'});
  const metadata=JSON.stringify({requestId:crypto.randomUUID(),referenceOnly:true,projectData:{sourceReference:{referenceCode:input.referenceCode,sourceUrl:input.sourceUrl,evidence:input.evidence}}});
  const changed=await c.env.DB.prepare(`UPDATE jobs SET reference_code=?,metadata=?,metadata_version=metadata_version+1,metadata_status='pending',metadata_receipt=NULL,updated_at=?
    WHERE id=? AND metadata_version=0 AND reference_code=? AND source_url=? AND coalesce(metadata::jsonb->'patch','{}'::jsonb)='{}'::jsonb
    AND EXISTS(SELECT 1 FROM metadata_tasks WHERE id=? AND job_id=jobs.id AND status='running' AND account_id=? AND claim_hash=? AND lease_until>?) RETURNING metadata_version`)
    .bind(input.referenceCode,metadata,now(),task.id,input.expectedReferenceCode,input.sourceUrl,c.req.param('id'),c.get('account'),await digest(input.claimToken),now()).first();
  if(!changed)throw new HTTPException(409,{message:'This media changed. Resolve its identifier again.'});
  return c.json({referenceCode:input.referenceCode,changed:true});
});
workerTasks.post('/metadata/:id/result',async c=>{
  const input=z.object({claimToken:z.string().length(43),candidates:z.array(candidate).max(10),errors:z.array(z.object({provider:z.string().max(100),error:z.string().max(200)})).max(10).default([])}).parse(await boundedJson(c.req.raw,1_000_000));
  const task=await c.env.DB.prepare("SELECT t.job_id,t.attempts,t.require_review,j.reference_code,j.metadata FROM metadata_tasks t JOIN jobs j ON j.id=t.job_id WHERE t.id=? AND t.status='running' AND t.account_id=? AND t.claim_hash=? AND t.lease_until>?")
    .bind(c.req.param('id'),c.get('account'),await digest(input.claimToken),now()).first<{job_id:string;reference_code:string;attempts:number;metadata:string;require_review:number}>();
  if(!task)throw new HTTPException(409,{message:'The metadata claim expired.'});
  const accepted=input.candidates.filter(value=>normalized(value.referenceCode)===normalized(task.reference_code)&&(!value.patch.referenceCode||normalized(value.patch.referenceCode)===normalized(task.reference_code))).map(value=>{
    if(value.patch.title&&normalized(value.patch.title)===normalized(task.reference_code)){
      const patch={...value.patch},proof={...value.provenance};delete patch.title;delete proof.title;
      return {...value,patch,provenance:proof};
    }
    return value;
  });
  if(accepted.length===1&&verifiedCandidate(accepted[0],task.reference_code))accepted[0]=preserveVerifiedEnglish(accepted[0],task.metadata,task.reference_code);
  const fence="id=? AND claim_hash=? AND status='running' AND lease_until>?";
  const args=[c.req.param('id'),await digest(input.claimToken),now()] as const;
  const candidates=accepted.map(value=>({value,id:crypto.randomUUID()}));
  const statements=[c.env.DB.prepare('SELECT id FROM metadata_tasks WHERE '+fence+' FOR UPDATE').bind(...args),...candidates.map(({value,id})=>c.env.DB.prepare('INSERT INTO metadata_candidates(id,job_id,provider,reference_code,data,provenance,created_at) SELECT ?,job_id,?,?,?,?,? FROM metadata_tasks WHERE '+fence)
    .bind(id,value.provider,task.reference_code,JSON.stringify({patch:value.patch,projectData:value.projectData}),JSON.stringify(value.provenance),now(),...args))];
  const status=accepted.length?'review':input.errors.length?'lookup_failed':'no_match';
  const editable="(metadata::jsonb->>'automatic'='true' OR ((metadata_version=0 OR metadata::jsonb->>'referenceOnly'='true') AND (metadata::jsonb->'patch' IS NULL OR metadata::jsonb->'patch'='{}'::jsonb)))";
  statements.push(c.env.DB.prepare(`UPDATE jobs SET metadata_status=? WHERE id=(SELECT job_id FROM metadata_tasks WHERE ${fence}) AND metadata_status NOT IN ('approved','synced','conflict','partial') AND ${editable}`).bind(status,...args));
  const exact=task.require_review===0&&candidates.length===1&&verifiedCandidate(candidates[0].value,task.reference_code)?candidates[0]:null;
  const requestId=crypto.randomUUID();
  const approved=exact?JSON.stringify({requestId,patch:exact.value.patch,provenance:exact.value.provenance,projectData:exact.value.projectData,automatic:true}):'';
  let approvalIndex=-1;
  if(exact){
    approvalIndex=statements.length;
    statements.push(c.env.DB.prepare(`UPDATE jobs SET metadata=?,metadata_version=metadata_version+1,metadata_status='approved',
      status=CASE WHEN status='failed' AND error='panel_approval_required' THEN 'blocked' WHEN status IN ('completed','failed') THEN 'queued' ELSE status END,
      attempts=CASE WHEN status IN ('completed','failed') THEN 0 ELSE attempts END,updated_at=?,available_at=?
      WHERE id=(SELECT job_id FROM metadata_tasks WHERE ${fence}) AND reference_code=? AND ${editable}`)
      .bind(approved,now(),now(),...args,task.reference_code));
    statements.push(c.env.DB.prepare("UPDATE metadata_candidates SET status='approved' WHERE id=? AND job_id=? AND EXISTS(SELECT 1 FROM jobs WHERE id=? AND metadata=?)")
      .bind(exact.id,task.job_id,task.job_id,approved));
    statements.push(c.env.DB.prepare(`INSERT INTO events(job_id,kind,data,dedupe,created_at)
      SELECT id,'metadata_auto_approved',?,?,? FROM jobs WHERE id=? AND metadata=? ON CONFLICT(dedupe) DO NOTHING`)
      .bind(JSON.stringify({candidateId:exact.id,provider:exact.value.provider,referenceCode:task.reference_code,fields:Object.keys(exact.value.patch),requestId}),'auto-metadata:'+requestId,now(),task.job_id,approved));
  }
  statements.push(c.env.DB.prepare(`UPDATE metadata_tasks SET status=CASE WHEN EXISTS(SELECT 1 FROM jobs WHERE id=metadata_tasks.job_id AND metadata=? AND metadata_status='approved') THEN 'approved' ELSE ? END,error=?,next_retry_at=?,lease_until=NULL,claim_hash=NULL WHERE ${fence}`)
    .bind(approved,status,JSON.stringify(input.errors),metadataRetryAt(task.attempts,!!exact,status==='review',input.errors,now()),...args));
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
  const job=await requireClaim(c.env,c.req.param('id'),c.get('account'),input.claimToken,input.generation);
  if(!job.media_id||job.status!=='running'||job.metadata_revision===null)throw new HTTPException(409,{message:'Registration must be confirmed first.'});
  if(await c.env.DB.prepare('SELECT id FROM metadata_tasks WHERE job_id=? AND require_review=1').bind(job.id).first())return c.json({synced:false,reviewRequired:true});
  if(job.metadata_synced_version===job.metadata_version)return c.json({synced:true});
  const metadata=JSON.parse(job.metadata);
  if(metadata.automatic===true&&Number(metadata.projectData?.presentation?.formatVersion??0)<7&&
    await c.env.DB.prepare("SELECT id FROM metadata_tasks WHERE job_id=? AND status IN ('queued','running')").bind(job.id).first())
    throw new HTTPException(503,{message:'Updated source metadata is being fetched. Retry synchronization shortly.'});
  // Flow synchronizes source genres as tags. Keep category evidence in the
  // stored/project metadata, but never author Media Panel categories, including
  // when replaying an approval saved before this policy existed.
  const outboundPatch={...metadata.patch},outboundProvenance={...metadata.provenance};
  delete outboundPatch.categories;delete outboundProvenance.categories;delete outboundPatch.customGroups;
  const groups=await mappedGroups(c.env,job,metadata);
  const patch=editorialPatch.parse({...outboundPatch,...(job.reference_code?{referenceCode:job.reference_code}:{}),...(groups.customGroups?{customGroups:groups.customGroups}:{})});
  if(!Object.keys(patch).length&&!job.metadata_version)return c.json({synced:false});
  const panel=await destination(c.env,job.panel_id);
  const warnings=groups.warnings??[];
  const projectData:Record<string,unknown>={...metadata.projectData};
  if(warnings.length)projectData.groupMappingWarnings=warnings;else delete projectData.groupMappingWarnings;
  const authored={patch,provenance:outboundProvenance,projectData,...(groups.groupCatalogRevision!==undefined?{groupCatalogRevision:groups.groupCatalogRevision}:{})};
  async function currentMetadata(){
    const current=await requireClaim(c.env,job.id,c.get('account'),input.claimToken,input.generation);
    if(current.status!=='running')throw new HTTPException(409,{message:'This job has a stop request.'});
    if(current.metadata_version!==job.metadata_version||current.reference_code!==job.reference_code)
      throw new HTTPException(503,{message:'Newer metadata is available. Retry this asset with its current approved version.'});
    if(groups.mappingVersion!==undefined){
      try{await assertGroupMapping(c.env,job.panel_id,groups.mappingVersion);}
      catch(error){
        if(error instanceof HTTPException&&error.status===409)
          throw new HTTPException(503,{message:'Metadata group mappings changed. Retry this asset with the current configuration.'});
        throw error;
      }
    }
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
  const coverage=metadata.projectData as {translationPending?:unknown[];unsyncedTags?:unknown[];castSummary?:{needsIdentityReview?:boolean};presentation?:{formatVersion?:number;untranslatedFields?:unknown[]}}|undefined;
  const pendingEnglish=metadata.automatic&&Number(coverage?.presentation?.formatVersion)>=6&&Boolean(coverage?.translationPending?.length||coverage?.unsyncedTags?.length||coverage?.presentation?.untranslatedFields?.length||coverage?.castSummary?.needsIdentityReview);
  const status=Object.keys(receipt.conflicts).length?'conflict':receipt.ignored.length||pendingEnglish?'partial':'synced';
  const referenceOnly=job.metadata_version===0||metadata.referenceOnly===true;
  await currentMetadata();
  const changed=await c.env.DB.prepare("UPDATE jobs SET metadata_receipt=?,metadata_revision=?,metadata_synced_version=?,metadata_status=CASE WHEN ?=1 AND ?='synced' THEN metadata_status ELSE ? END WHERE id=? AND generation=? AND claim_hash=? AND lease_until>? AND metadata_synced_version<? AND metadata_revision<=? AND metadata_version=? AND reference_code=? AND (?::bigint IS NULL OR coalesce((SELECT version FROM panel_group_mappings WHERE panel_id=jobs.panel_id),0)=?)")
    .bind(JSON.stringify(receipt),receipt.revision,job.metadata_version,Number(referenceOnly),status,status,job.id,job.generation,job.claim_hash,now(),job.metadata_version,receipt.revision,job.metadata_version,job.reference_code,groups.mappingVersion??null,groups.mappingVersion??null).run();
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
  const watcher=await c.env.DB.prepare(`UPDATE watchers SET scan_token=?,scan_account=?,scan_until=?,scan_run_id=? WHERE id=(SELECT id FROM watchers
    WHERE enabled=1 AND coalesce(next_scan,0)<=? AND (scan_until IS NULL OR scan_until<?) ORDER BY next_scan LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING id,provider,category,baseline`)
    .bind(await digest(token),c.get('account'),now()+120,c.get('workerRun'),now(),now()).first();
  return c.json({scan:watcher?{...watcher,claimToken:token}:null});
});
workerTasks.post('/scans/:id/result',async c=>{
  const input=z.object({claimToken:z.string().length(43),complete:z.boolean().default(true),error:z.string().max(300).optional(),items:z.array(z.object({url:z.string().url().max(2048),title:z.string().min(1).max(200),referenceCode:z.string().max(255).default(''),publishedAt:z.number().int().nonnegative().nullable()})).max(100)}).parse(await boundedJson(c.req.raw,128000));
  const watcher=await c.env.DB.prepare('SELECT * FROM watchers WHERE id=? AND enabled=1 AND scan_account=? AND scan_token=? AND scan_until>?')
    .bind(c.req.param('id'),c.get('account'),await digest(input.claimToken),now()).first<{id:string;panel_id:string;baseline:number;interval_minutes:number}>();
  if(!watcher)throw new HTTPException(409,{message:'The watcher stopped or its scan claim expired.'});
  let queued=0,review=0;
  for(const item of input.items){
    const state=item.publishedAt===null?'date_review':item.publishedAt<watcher.baseline?'history':item.publishedAt>now()+86400?'date_review':'queued';
    await c.env.DB.prepare('INSERT INTO discoveries(watcher_id,source_url,data,state,first_seen) VALUES(?,?,?,?,?) ON CONFLICT(watcher_id,source_url) DO UPDATE SET data=excluded.data,state=excluded.state')
      .bind(watcher.id,item.url,JSON.stringify(item),state,now()).run();
    if(state==='queued'){await createJob(c.env,jobInput.parse({sourceUrl:item.url,title:item.title,panelId:watcher.panel_id,referenceCode:inferReferenceCode(item.title,item.url)}),watcher.id,await digest(input.claimToken));queued++;}
    if(state==='date_review')review++;
  }
  await c.env.DB.prepare(`UPDATE watchers SET last_scan=CASE WHEN ?=1 AND ?::text IS NULL THEN ? ELSE last_scan END,next_scan=CASE WHEN ?=1 THEN ? ELSE next_scan END,
    scan_error=?,scan_until=CASE WHEN ?=1 THEN NULL ELSE ?::bigint END,scan_token=CASE WHEN ?=1 THEN NULL ELSE scan_token END WHERE id=? AND scan_token=?`)
    .bind(input.complete?1:0,input.error??null,now(),input.complete?1:0,now()+(input.error?900:watcher.interval_minutes*60),input.error??null,input.complete?1:0,now()+120,input.complete?1:0,watcher.id,await digest(input.claimToken)).run();
  return c.json({queued,review});
});
