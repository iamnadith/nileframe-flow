import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import {normalizeReferenceCode} from '../lib/reference-code';
import {digest,now} from './security';
import type {ContextEnv,Env} from './types';

const kinds=['performer','studio','series','tag','director','label'] as const;
const providers=['javbus','javdb','javlibrary','dmm','r18','r18dev','manual'] as const;
const sourceHosts:Record<string,string[]>={javbus:['javbus.com'],javdb:['javdb.com'],javlibrary:['javlibrary.com'],dmm:['dmm.co.jp','dmm.com'],r18:['r18.com'],r18dev:['r18.dev'],manual:[]};
const entityInput=z.object({kind:z.enum(kinds),provider:z.enum(providers),sourceId:z.string().trim().min(1).max(255),
  name:z.string().trim().min(1).max(255),originalName:z.string().trim().max(255).optional(),aliases:z.array(z.string().trim().min(1).max(255)).max(30).default([]),
  sourceUrl:z.string().max(2048).optional(),imageUrl:z.string().max(2048).optional()});
type Metadata={patch?:Record<string,unknown>;provenance?:Record<string,unknown>;projectData?:Record<string,unknown>;presentation?:Record<string,unknown>;[key:string]:unknown};
type Snapshot={id:string;asset_id:string;upload_id:string;panel_id:string;media_id:string|null;reference_code:string;title:string;
  metadata_version:number;metadata:string;metadata_status:string;created_at:number};
function parse<T>(value:string,fallback:T):T{try{return JSON.parse(value);}catch{return fallback;}}
function stable(value:unknown):string{
  if(Array.isArray(value))return '['+value.map(stable).join(',')+']';
  if(value&&typeof value==='object')return '{'+Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>JSON.stringify(k)+':'+stable(v)).join(',')+'}';
  return JSON.stringify(value)??'null';
}
function publicURL(value:string|undefined){
  if(!value)return null;
  try{const u=new URL(value);if(u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&/^[a-z0-9.-]+$/i.test(u.hostname)&&u.hostname.includes('.')&&!/^[\d.]+$/.test(u.hostname)&&!/\.(?:local|localhost|internal)$/i.test(u.hostname))return u.href;}catch{}
  return null;
}
function sourceURL(provider:string,value:string|undefined){
  const safe=publicURL(value);
  if(!safe)return null;
  const host=new URL(safe).hostname.replace(/^www\./,'');
  return sourceHosts[provider].includes(host)?safe:null;
}
function text(value:unknown,max=255){return typeof value==='string'?value.trim().slice(0,max):'';}
function nonLatin(value:string){return [...value].some(character=>/\p{Letter}/u.test(character)&&!/\p{Script=Latin}/u.test(character));}
function approvedEntity(entity:z.infer<typeof entityInput>,metadata:Metadata){
  const patch=metadata.patch??{},project=metadata.projectData??{};
  const values=entity.kind==='performer'?patch.performers:entity.kind==='studio'?patch.studio:
    entity.kind==='tag'?[...(Array.isArray(patch.tags)?patch.tags:[]),...(Array.isArray(patch.categories)?patch.categories:[])]:project[entity.kind];
  if(values===undefined&&!['performer','studio','tag'].includes(entity.kind))return true;
  const approved=Array.isArray(values)?[...values]:[values];
  if(metadata.automatic===true){
    const presentation=(metadata.presentation??project.presentation??{}) as Record<string,unknown>;
    const originals=project.originals as Record<string,unknown>|undefined;
    for(const original of [project.original,presentation.original,originals?.[entity.provider]]){
      if(!original||typeof original!=='object'||Array.isArray(original))continue;
      const fields=original as Record<string,unknown>;
      const value=entity.kind==='performer'?fields.performers:entity.kind==='tag'?[...(Array.isArray(fields.tags)?fields.tags:[]),...(Array.isArray(fields.categories)?fields.categories:[])]:fields[entity.kind];
      approved.push(...(Array.isArray(value)?value:[value]));
    }
  }
  const allowed=approved.filter((value):value is string=>typeof value==='string').map(value=>value.trim().normalize('NFKC').toLowerCase());
  return [entity.name,entity.originalName,...entity.aliases].some(value=>value&&allowed.includes(value.trim().normalize('NFKC').toLowerCase()));
}
const valid="j.metadata_version=a.indexed_version";
const approved="j.metadata_version>0 AND j.metadata_status IN ('approved','synced','partial','conflict')";

export async function indexMetadata(env:Env,jobId:string,metadata?:Metadata,expectedVersion?:number){
  const job=await env.DB.prepare('SELECT id,asset_id,upload_id,panel_id,media_id,reference_code,title,metadata_version,metadata,metadata_status,created_at FROM jobs WHERE id=?')
    .bind(jobId).first<Snapshot>();
  if(!job||job.metadata_version<1||!['approved','synced','partial','conflict'].includes(job.metadata_status))return {indexed:false};
  if(expectedVersion!==undefined&&expectedVersion!==job.metadata_version)return {indexed:false};
  const canonical=parse<Metadata>(job.metadata,{});
  if(canonical.patch?.referenceCode&&normalizeReferenceCode(String(canonical.patch.referenceCode))!==normalizeReferenceCode(job.reference_code))return {indexed:false};
  if(metadata&&['patch','provenance','projectData'].some(key=>metadata[key]!==undefined&&stable(metadata[key])!==stable(canonical[key])))return {indexed:false};
  const code=normalizeReferenceCode(job.reference_code);
  const reference=/^[A-Z0-9][A-Z0-9-]{1,254}$/.test(code)?code:null;
  const project=canonical.projectData??{},presentation=(canonical.presentation??project.presentation??{}) as Record<string,unknown>;
  const declaredPriority=presentation.language==='en'&&Number(presentation.formatVersion)>=2?2:0;
  const proposedTitle=text(presentation.title??project.englishTitle??project.titleEnglish??canonical.patch?.title)||job.title;
  const title=nonLatin(proposedTitle)?reference??'Untitled media':proposedTitle;
  const priority=nonLatin(proposedTitle)?0:declaredPriority;
  const projectData:Record<string,unknown>={};
  for(const key of ['releaseDate','runtime','duration','durationMinutes','language','originalTitle','englishTitle','original','presentation'])if(project[key]!==undefined)projectData[key]=project[key];
  if(projectData.duration===undefined&&typeof project.durationMinutes==='number')projectData.duration=project.durationMinutes;
  if(title!==proposedTitle&&!projectData.originalTitle)projectData.originalTitle=proposedTitle;
  const entities=new Map<string,z.infer<typeof entityInput>&{id:string;source_url:string|null;image_url:string|null;display_priority:number}>();
  const incoming=Array.isArray(project.entities)?project.entities.slice(0,200):[];
  for(const raw of incoming){
    const parsed=entityInput.safeParse(raw);
    if(!parsed.success)continue;
    const entity=parsed.data;
    if(!approvedEntity(entity,canonical))continue;
    const source_url=sourceURL(entity.provider,entity.sourceUrl);
    if(entity.sourceUrl&&!source_url)continue;
    const id=await digest(JSON.stringify([entity.kind,entity.provider,entity.sourceId]));
    const displayName=nonLatin(entity.name)?entity.kind[0].toUpperCase()+entity.kind.slice(1)+' '+(/^[a-z0-9_.-]{1,60}$/i.test(entity.sourceId)?entity.sourceId:id.slice(0,8)):entity.name;
    entities.set(id,{...entity,id,name:displayName,originalName:entity.originalName||(displayName!==entity.name?entity.name:undefined),source_url,image_url:publicURL(entity.imageUrl),display_priority:nonLatin(entity.name)?0:declaredPriority,aliases:[...new Set([...entity.aliases,entity.name,...(entity.originalName?[entity.originalName]:[])])]});
  }
  const rows=JSON.stringify([...entities.values()].sort((a,b)=>a.id.localeCompare(b.id))
    .map(entity=>({...entity,aliases:[...entity.aliases].sort()})));
  const fence='EXISTS(SELECT 1 FROM jobs WHERE id=? AND metadata_version=? AND metadata=?)';
  const args=[job.id,job.metadata_version,job.metadata] as const;
  const signature=await digest(stable([job.metadata,job.reference_code,job.media_id]));
  const statements=[env.DB.prepare('SELECT id FROM jobs WHERE id=? AND metadata_version=? AND metadata=? FOR UPDATE').bind(...args)];
  if(entities.size)statements.push(env.DB.prepare(`SELECT pg_advisory_xact_lock(hashtextextended('nileframe-library-entity:'||ordered.id,217500354))
    FROM (SELECT id FROM jsonb_to_recordset(CAST(? AS text)::jsonb) AS input(id text) WHERE ${fence} ORDER BY id) ordered`)
    .bind(rows,...args));
  if(reference)statements.push(env.DB.prepare(`INSERT INTO library_movies(reference_code,title,patch,project_data,provenance,display_priority,updated_at)
    SELECT ?,?,CAST(? AS text)::jsonb,CAST(? AS text)::jsonb,CAST(? AS text)::jsonb,?,? WHERE ${fence} ON CONFLICT(reference_code) DO UPDATE SET
    title=excluded.title,patch=excluded.patch,project_data=excluded.project_data,provenance=excluded.provenance,display_priority=excluded.display_priority,updated_at=excluded.updated_at
    WHERE excluded.display_priority>=library_movies.display_priority`)
    .bind(reference,title,JSON.stringify(canonical.patch??{}),JSON.stringify(projectData),JSON.stringify(canonical.provenance??{}),priority,now(),...args));
  statements.push(env.DB.prepare(`INSERT INTO library_assets(asset_id,job_id,upload_id,panel_id,media_id,reference_code,indexed_version,signature,created_at,updated_at)
    SELECT ?,?,?,?,?,?,?,?,?,? WHERE ${fence} ON CONFLICT(asset_id) DO UPDATE SET
    media_id=excluded.media_id,reference_code=excluded.reference_code,indexed_version=excluded.indexed_version,signature=excluded.signature,updated_at=excluded.updated_at
    WHERE library_assets.job_id=excluded.job_id AND library_assets.upload_id=excluded.upload_id AND library_assets.panel_id=excluded.panel_id`)
    .bind(job.asset_id,job.id,job.upload_id,job.panel_id,job.media_id,reference,job.metadata_version,signature,job.created_at,now(),...args));
  statements.push(env.DB.prepare(`INSERT INTO library_entities(id,kind,provider,source_id,name,original_name,source_url,image_url,display_priority,updated_at)
    SELECT v.id,v.kind,v.provider,v."sourceId",v.name,v."originalName",v.source_url,v.image_url,v.display_priority,?
    FROM jsonb_to_recordset(CAST(? AS text)::jsonb) AS v(id text,kind text,provider text,"sourceId" text,name text,"originalName" text,source_url text,image_url text,display_priority integer)
    WHERE ${fence} ORDER BY v.id ON CONFLICT(id) DO UPDATE SET name=excluded.name,original_name=coalesce(excluded.original_name,library_entities.original_name),
    source_url=coalesce(excluded.source_url,library_entities.source_url),image_url=coalesce(excluded.image_url,library_entities.image_url),display_priority=excluded.display_priority,updated_at=excluded.updated_at
    WHERE excluded.display_priority>=library_entities.display_priority`).bind(now(),rows,...args));
  statements.push(env.DB.prepare(`INSERT INTO library_entity_aliases(entity_id,alias)
    SELECT v.id,a.value FROM jsonb_array_elements(CAST(? AS text)::jsonb) value
    CROSS JOIN LATERAL jsonb_to_record(value) AS v(id text,aliases jsonb)
    CROSS JOIN LATERAL jsonb_array_elements_text(v.aliases) a(value)
    WHERE ${fence} ORDER BY v.id,a.value ON CONFLICT(entity_id,alias) DO NOTHING`).bind(rows,...args));
  statements.push(env.DB.prepare(`DELETE FROM library_asset_entities WHERE asset_id=? AND ${fence}`).bind(job.asset_id,...args));
  statements.push(env.DB.prepare(`INSERT INTO library_asset_entities(asset_id,entity_id)
    SELECT ?,v.id FROM jsonb_to_recordset(CAST(? AS text)::jsonb) v(id text) WHERE ${fence} ON CONFLICT DO NOTHING`).bind(job.asset_id,rows,...args));
  const result=await env.DB.batch(statements);
  return {indexed:result[0].results.length>0};
}

export async function indexPendingMetadata(env:Env,limit=25){
  let rows:{id:string}[];
  try{rows=(await env.DB.prepare(`SELECT j.id FROM jobs j LEFT JOIN library_assets a ON a.job_id=j.id
    WHERE ${approved} AND (a.job_id IS NULL OR a.indexed_version<>j.metadata_version OR a.media_id IS DISTINCT FROM j.media_id)
    ORDER BY j.updated_at,j.id LIMIT ?`).bind(Math.min(100,Math.max(1,Math.floor(limit)))).all<{id:string}>()).results;}
  catch{console.warn('Library maintenance could not read pending records.');return {indexed:0,failed:1};}
  let indexed=0,failed=0;
  for(const row of rows){try{if((await indexMetadata(env,row.id)).indexed)indexed++;}catch{failed++;}}
  if(failed)console.warn('Library maintenance deferred '+failed+' record(s).');
  return {indexed,failed};
}

const assetsSQL=`SELECT j.id AS "jobId",a.asset_id AS "assetId",a.upload_id AS "uploadId",j.media_id AS "mediaId",a.panel_id AS "panelId",j.status,
  j.metadata_status AS "metadataStatus",j.title,j.created_at AS "createdAt",j.metadata_version AS "metadataVersion",a.indexed_version AS "indexedVersion"
  FROM library_assets a JOIN jobs j ON j.id=a.job_id AND ${valid}`;
const entityBrief=`jsonb_build_object('id',e.id,'kind',e.kind,'provider',e.provider,'sourceId',e.source_id,'name',e.name,'originalName',e.original_name)`;
const moviesSQL=`SELECT m.reference_code AS "referenceCode",m.title,m.patch,m.project_data AS "projectData",
  coalesce((SELECT jsonb_agg(${entityBrief} ORDER BY e.name,e.id) FROM library_movie_entities l JOIN library_entities e ON e.id=l.entity_id WHERE l.reference_code=m.reference_code AND e.kind='performer'),'[]') AS performers,
  (SELECT ${entityBrief} FROM library_movie_entities l JOIN library_entities e ON e.id=l.entity_id WHERE l.reference_code=m.reference_code AND e.kind='studio' ORDER BY e.display_priority DESC,e.name,e.id LIMIT 1) AS studio,
  (SELECT count(*) FROM library_assets a JOIN jobs j ON j.id=a.job_id AND ${valid} WHERE a.reference_code=m.reference_code) AS "assetCount"
  FROM library_movies m`;
const entitiesSQL=`SELECT e.id,e.kind,e.provider,e.source_id AS "sourceId",e.name,e.original_name AS "originalName",e.source_url AS "sourceUrl",e.image_url AS "imageUrl",
  coalesce((SELECT jsonb_agg(alias ORDER BY alias) FROM library_entity_aliases WHERE entity_id=e.id),'[]') AS aliases,
  (SELECT count(DISTINCT reference_code) FROM library_movie_entities WHERE entity_id=e.id) AS "movieCount" FROM library_entities e`;
const entitySearch="(?='' OR strpos(lower(e.name),lower(?))>0 OR strpos(lower(coalesce(e.original_name,'')),lower(?))>0 OR EXISTS(SELECT 1 FROM library_entity_aliases x WHERE x.entity_id=e.id AND strpos(lower(x.alias),lower(?))>0))";
const movieSearch="(?='' OR strpos(lower(m.reference_code||' '||m.title),lower(?))>0 OR EXISTS(SELECT 1 FROM library_movie_entities l JOIN library_entities e ON e.id=l.entity_id WHERE l.reference_code=m.reference_code AND "+entitySearch+'))';
export const metadataLibraryRoutes=new Hono<ContextEnv>();
metadataLibraryRoutes.get('/library',async c=>{
  const q=z.string().trim().max(120).parse(c.req.query('q')??'');
  const kind=z.enum(kinds).optional().parse(c.req.query('kind')||undefined);
  const page=z.coerce.number().int().min(0).max(10000).parse(c.req.query('page')??0);
  const [counts,movies,entities]=await c.env.DB.batch([
    c.env.DB.prepare(`SELECT (SELECT count(DISTINCT a.reference_code) FROM library_assets a JOIN jobs j ON j.id=a.job_id AND ${valid}) AS movies,
      (SELECT count(*) FROM library_assets a JOIN jobs j ON j.id=a.job_id AND ${valid}) AS assets,
      (SELECT count(DISTINCT l.entity_id) FROM library_asset_entities l JOIN library_assets a ON a.asset_id=l.asset_id JOIN jobs j ON j.id=a.job_id AND ${valid}) AS entities,
      (SELECT count(DISTINCT l.entity_id) FROM library_asset_entities l JOIN library_entities e ON e.id=l.entity_id JOIN library_assets a ON a.asset_id=l.asset_id JOIN jobs j ON j.id=a.job_id AND ${valid} WHERE e.kind='performer') AS performers`),
    c.env.DB.prepare(moviesSQL+` WHERE EXISTS(SELECT 1 FROM library_assets a JOIN jobs j ON j.id=a.job_id AND ${valid} WHERE a.reference_code=m.reference_code)
      AND ${movieSearch} AND (?::text IS NULL OR EXISTS(SELECT 1 FROM library_movie_entities l JOIN library_entities e ON e.id=l.entity_id WHERE l.reference_code=m.reference_code AND e.kind=?)) ORDER BY m.title,m.reference_code LIMIT 25 OFFSET ?`)
      .bind(q,q,q,q,q,q,kind??null,kind??null,page*24),
    c.env.DB.prepare(entitiesSQL+` WHERE ${entitySearch} AND (?::text IS NULL OR e.kind=?) AND EXISTS(SELECT 1 FROM library_asset_entities l JOIN library_assets a ON a.asset_id=l.asset_id JOIN jobs j ON j.id=a.job_id AND ${valid} WHERE l.entity_id=e.id)
      ORDER BY e.name,e.id LIMIT 25 OFFSET ?`).bind(q,q,q,q,kind??null,kind??null,page*24),
  ]);
  return c.json({counts:counts.results[0],movies:movies.results.slice(0,24),entities:entities.results.slice(0,24),hasMore:movies.results.length>24||entities.results.length>24});
});
metadataLibraryRoutes.get('/library/entities/:id',async c=>{
  const entity=await c.env.DB.prepare(entitiesSQL+' WHERE e.id=?').bind(c.req.param('id')).first();
  if(!entity)throw new HTTPException(404,{message:'Library entity not found.'});
  const [movies,assets]=await c.env.DB.batch([
    c.env.DB.prepare(moviesSQL+' WHERE m.reference_code IN(SELECT reference_code FROM library_movie_entities WHERE entity_id=?) ORDER BY m.reference_code LIMIT 200').bind(c.req.param('id')),
    c.env.DB.prepare(assetsSQL+' WHERE a.asset_id IN(SELECT asset_id FROM library_asset_entities WHERE entity_id=?) ORDER BY j.created_at DESC LIMIT 200').bind(c.req.param('id')),
  ]);
  return c.json({entity,movies:movies.results,assets:assets.results});
});
metadataLibraryRoutes.get('/library/movies/:code',async c=>{
  const code=normalizeReferenceCode(c.req.param('code'));
  const movie=await c.env.DB.prepare(moviesSQL+' WHERE m.reference_code=?').bind(code).first();
  if(!movie||!Number(movie.assetCount))throw new HTTPException(404,{message:'Library movie not found.'});
  const [entities,assets]=await c.env.DB.batch([
    c.env.DB.prepare(entitiesSQL+' WHERE e.id IN(SELECT entity_id FROM library_movie_entities WHERE reference_code=?) ORDER BY e.kind,e.name,e.id').bind(code),
    c.env.DB.prepare(assetsSQL+' WHERE a.reference_code=? ORDER BY j.created_at DESC LIMIT 200').bind(code),
  ]);
  return c.json({movie,entities:entities.results,assets:assets.results});
});
