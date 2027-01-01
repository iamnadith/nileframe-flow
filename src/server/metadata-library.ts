import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import {normalizeReferenceCode} from '../lib/reference-code';
import {boundedJson,digest,now} from './security';
import {tagKey,nonContentTagReason} from '../lib/metadata-tags';
import {applyManualPerformerName} from './metadata-performer-name';
import {appendEvent} from './jobs';
import type {ContextEnv,Env} from './types';
import {metadataVideoRoutes} from './metadata-videos';

const kinds=['performer','studio','series','tag','director','label'] as const;
const providers=['fc2','10musume','pacopacomama','avdanyu','jav321','wikidata','avchecker','releaseindex','javdatabase','javmost','javguru','javbus','javdb','javlibrary','libredmm','javtrailers','dmm','r18','r18dev','manual'] as const;
const sourceHosts:Record<string,string[]>={fc2:['adult.contents.fc2.com'],'10musume':['10musume.com'],pacopacomama:['pacopacomama.com'],avdanyu:['avdanyuwiki.com'],jav321:['jav321.com','jp.jav321.com'],wikidata:['wikidata.org'],avchecker:['av-checker.com'],releaseindex:['releaseindex.app'],javdatabase:['javdatabase.com'],javmost:['javmost.ws','javmost.com'],javguru:['jav.guru'],javbus:['javbus.com'],javdb:['javdb.com'],javlibrary:['javlibrary.com'],libredmm:['libredmm.com'],javtrailers:['javtrailers.com'],dmm:['dmm.co.jp','dmm.com'],r18:['r18.com'],r18dev:['r18.dev'],manual:[]};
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
  return sourceHosts[provider]?.includes(host)?safe:null;
}

function text(value:unknown,max=255){return typeof value==='string'?value.trim().slice(0,max):'';}
function nonLatin(value:string){return [...value].some(character=>/\p{Letter}/u.test(character)&&!/\p{Script=Latin}/u.test(character));}
function factualTitle(value:unknown,referenceCode:string,project:Record<string,unknown>,sourceTitle?:unknown){
  const title=text(value),code=normalizeReferenceCode(referenceCode);
  if(title&&normalizeReferenceCode(title)!==code)return title;
  const presentation=project.presentation as {original?:{title?:unknown};notes?:unknown[]}|undefined;
  const original=text(project.originalTitle??presentation?.original?.title??(project.original as {title?:unknown}|undefined)?.title);
  const edition=Array.isArray(presentation?.notes)&&presentation.notes.some(note=>typeof note==='string'&&/physical edition|edition_specific_title/i.test(note));
  for(const candidate of [edition?'':original,text(sourceTitle)])
    if(candidate&&normalizeReferenceCode(candidate)!==code&&!/limited edition|photo set|生写真|アクリル|パンティセット/i.test(candidate))return candidate;
  return '';
}
const projectFields=['referenceCode','contentId','releaseDate','runtime','duration','durationMinutes','language','originalTitle','sourceTitle','englishTitle','englishTitleSource','titleTranslationStatus','studio','director','directors','series','label','publisher','performers','categories','tags','genres','releaseYear','englishTitleVerified','locale'] as const;
const imageFields=['posterUrl','coverUrl','thumbnailUrl','fanartUrl','bannerUrl'] as const;
function boundedValue(value:unknown,depth=0):unknown{
  if(depth>4)return undefined;
  if(typeof value==='string')return value.slice(0,2048);
  if(typeof value==='number')return Number.isFinite(value)?value:undefined;
  if(typeof value==='boolean'||value===null)return value;
  if(Array.isArray(value))return value.slice(0,1024).map(item=>boundedValue(item,depth+1)).filter(item=>item!==undefined);
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).slice(0,50).filter(([key])=>!['__proto__','constructor','prototype'].includes(key)).map(([key,item])=>[key.slice(0,100),boundedValue(item,depth+1)]).filter(([,item])=>item!==undefined));
}
function projectRecord(project:Record<string,unknown>){
  const output:Record<string,unknown>={};
  if(Array.isArray(project.textSources))output.textSources=project.textSources.slice(0,60).flatMap(value=>{
    if(!value||typeof value!=='object'||Array.isArray(value))return [];
    const row=value as Record<string,unknown>,provider=text(row.provider,100),field=text(row.field,40),language=text(row.language,20);
    if(!['title','semanticDescription','caption'].includes(field)||!['en','ja','original'].includes(language)||!sourceURL(provider,text(row.sourceUrl,2048)))return [];
    return [{field,language,provider,value:text(row.value,1000),sourceField:text(row.sourceField,100),translationStatus:text(row.translationStatus,50),sourceUrl:sourceURL(provider,text(row.sourceUrl,2048)),referenceCode:text(row.referenceCode),fetchedAt:text(row.fetchedAt,64)}];
  });
  for(const key of projectFields)if(project[key]!==undefined)output[key]=boundedValue(project[key]);
  for(const key of imageFields){const url=publicURL(text(project[key],2048));if(url)output[key]=url;}
  if(project.artwork&&typeof project.artwork==='object'&&!Array.isArray(project.artwork)){
    const artwork=Object.fromEntries(Object.entries(project.artwork).slice(0,20).flatMap(([key,value])=>{
      const url=publicURL(text(value,2048));return url?[[key.slice(0,100),url]]:[];
    }));
    if(Object.keys(artwork).length)output.artwork=artwork;
  }
  for(const key of ['original','originals','presentation'])if(project[key]!==undefined)output[key]=boundedValue(project[key]);
  if(project.completeness&&typeof project.completeness==='object'&&!Array.isArray(project.completeness)){
    output.completeness=Object.fromEntries(['availableFields','missingFields','englishFields','partialEnglishFields'].map(key=>{
      const value=(project.completeness as Record<string,unknown>)[key];
      return [key,Array.isArray(value)?value.filter(item=>typeof item==='string').slice(0,40).map(item=>item.slice(0,80)):[]];
    }));
  }
  if(project.fieldProvenance&&typeof project.fieldProvenance==='object'&&!Array.isArray(project.fieldProvenance)){
    const allowed=new Set<string>([...projectFields,'title','performers','categories','tags']);
    output.fieldProvenance=Object.fromEntries(Object.entries(project.fieldProvenance).filter(([field])=>allowed.has(field)).flatMap(([field,value])=>{
      if(!value||typeof value!=='object'||Array.isArray(value))return [];
      const source=value as Record<string,unknown>,provider=text(source.provider,100);
      if(!providers.includes(provider as typeof providers[number]))return [];
      const url=sourceURL(provider,text(source.sourceUrl,2048));
      return [[field,{provider,referenceCode:text(source.referenceCode),fetchedAt:text(source.fetchedAt,64),...(url?{sourceUrl:url}:{})}]];
    }));
  }
  if(Array.isArray(project.performerLookups)){
    output.performerLookups=project.performerLookups.slice(0,4096).flatMap(value=>{
      if(!value||typeof value!=='object'||Array.isArray(value))return [];
      const record=value as Record<string,unknown>,provider=text(record.provider,100);
      if(!['javtrailers','javdatabase','releaseindex','wikidata','javguru'].includes(provider))return [];
      const url=sourceURL(provider,text(record.sourceUrl,2048));
      return [{provider,sourceId:text(record.sourceId),status:record.status==='verified'&&url?'verified':record.status==='deferred'?'deferred':'unavailable',originalName:text(record.originalName),reason:text(record.reason,100),
        ...(url?{name:text(record.name),originalName:text(record.originalName),sourceUrl:url,fetchedAt:text(record.fetchedAt,64)}:{})}];
    });
  }
  if(Array.isArray(project.entities)){
    output.tagSources=project.entities.slice(0,1024).flatMap(value=>{
      const parsed=entityInput.safeParse(value);
      if(!parsed.success||parsed.data.kind!=='tag')return [];
      const entity=parsed.data,url=sourceURL(entity.provider,entity.sourceUrl);
      if(entity.sourceUrl&&!url)return [];
      return [{provider:entity.provider,sourceId:entity.sourceId,name:entity.name,aliases:entity.aliases,...(url?{sourceUrl:url}:{})}];
    });
    output.entityNameProvenance=project.entities.slice(0,1024).flatMap(value=>{
      const parsed=entityInput.safeParse(value);
      if(!parsed.success||!value||typeof value!=='object')return [];
      const proof=(value as Record<string,unknown>).nameProvenance;
      if(!proof||typeof proof!=='object'||Array.isArray(proof))return [];
      const record=proof as Record<string,unknown>;
        if(!['javtrailers','javdatabase','releaseindex','wikidata','javguru'].includes(String(record.provider)))return [];
      const url=sourceURL(String(record.provider),text(record.sourceUrl,2048));
      if(!url)return [];
      return [{kind:parsed.data.kind,provider:parsed.data.provider,sourceId:parsed.data.sourceId,name:parsed.data.name,
        nameProvenance:{provider:String(record.provider),sourceId:text(record.sourceId),sourceUrl:url,fetchedAt:text(record.fetchedAt,64)}}];
    });
  }
  if(Array.isArray(project.cast)){
    const castSource=(value:unknown)=>{
      if(!value||typeof value!=='object'||Array.isArray(value))return null;
      const input=value as Record<string,unknown>,provider=text(input.provider,100);
      if(!providers.includes(provider as typeof providers[number]))return null;
      const url=sourceURL(provider,text(input.sourceUrl,2048));
      return {provider,...(text(input.sourceId)?{sourceId:text(input.sourceId)}:{}),...(url?{sourceUrl:url}:{}),referenceCode:text(input.referenceCode),fetchedAt:text(input.fetchedAt,64)};
    };
    output.cast=project.cast.slice(0,1024).flatMap(value=>{
      if(!value||typeof value!=='object'||Array.isArray(value))return [];
      const row=value as Record<string,unknown>,name=text(row.name,80);
      if(!name)return [];
      const list=(value:unknown)=>Array.isArray(value)?value.filter((item):item is string=>typeof item==='string').slice(0,128).map(item=>text(item,255)):[];
      const sources=Array.isArray(row.sources)?row.sources.slice(0,16).map(castSource).filter(value=>value!==null):[];
      const proof=castSource(row.nameProvenance);
      const nameVariants=Array.isArray(row.nameVariants)?row.nameVariants.slice(0,128).flatMap(value=>{
        if(!value||typeof value!=='object'||Array.isArray(value))return [];
        const variant=value as Record<string,unknown>,variantName=text(variant.value,80);
        if(!variantName)return [];
        const variantSource=castSource(variant.source);
        return [{value:variantName,...(text(variant.language,35)?{language:text(variant.language,35)}:{}),...(text(variant.script,16)?{script:text(variant.script,16)}:{}),
          ...(typeof variant.preferred==='boolean'?{preferred:variant.preferred}:{}),...(variantSource?{source:variantSource}:{})}];
      }):[];
      const review=row.manualNameReview&&typeof row.manualNameReview==='object'&&!Array.isArray(row.manualNameReview)?row.manualNameReview as Record<string,unknown>:null;
      const identity=review?.identity&&typeof review.identity==='object'&&!Array.isArray(review.identity)?review.identity as Record<string,unknown>:null;
      const manualNameReview=review&&identity&&text(review.value,80)&&text(identity.provider,100)&&text(identity.sourceId,255)&&sources.some(source=>source.provider===identity.provider&&source.sourceId===identity.sourceId)?
        {value:text(review.value,80),identity:{provider:text(identity.provider,100),sourceId:text(identity.sourceId,255)},updatedAt:text(review.updatedAt,64)}:undefined;
      return [{name,originalNames:list(row.originalNames),aliases:list(row.aliases),nameVariants,englishAvailable:/\p{Script=Latin}/u.test(name)&&!nonLatin(name),sources,...(proof?{nameProvenance:proof}:{}),...(manualNameReview?{manualNameReview}:{})}];
    });
    const summary=project.castSummary&&typeof project.castSummary==='object'?project.castSummary as Record<string,unknown>:{};
    output.castSummary={count:(output.cast as unknown[]).length,needsIdentityReview:summary.needsIdentityReview===true||project.cast.length>1024,englishNames:(output.cast as {englishAvailable:boolean}[]).filter(person=>person.englishAvailable).length};
  }
  if(project.titleCleanup&&typeof project.titleCleanup==='object'&&!Array.isArray(project.titleCleanup)){
    const cleanup=project.titleCleanup as Record<string,unknown>;
    output.titleCleanup={originalTitle:text(cleanup.originalTitle),method:text(cleanup.method,100),removedNames:Array.isArray(cleanup.removedNames)?cleanup.removedNames.filter((value):value is string=>typeof value==='string').slice(0,128).map(value=>text(value,80)):[]};
  }
  if(project.titleDisplay&&typeof project.titleDisplay==='object'&&!Array.isArray(project.titleDisplay)){
    const display=project.titleDisplay as Record<string,unknown>;
    if(display.method==='source-excerpt')output.titleDisplay={method:'source-excerpt',fullTitle:text(display.fullTitle,1000),maxLength:120};
    if(display.method==='panel-preview')output.titleDisplay={method:'panel-preview',fullTitle:text(display.fullTitle,4096),maxLength:255};
  }
  for(const field of ['unresolvedCastCredits','unidentifiedCastCredits','tagSources','unsyncedTags','textAvailability','translations','translationPending'])if(project[field]!==undefined)output[field]=boundedValue(project[field]);
  if(project.providerData&&typeof project.providerData==='object'&&!Array.isArray(project.providerData)){
    output.providerData=Object.fromEntries(Object.entries(project.providerData).filter(([provider])=>providers.includes(provider as typeof providers[number])).slice(0,8)
      .map(([provider,value])=>[provider,value&&typeof value==='object'&&!Array.isArray(value)?Object.fromEntries(projectFields.filter(key=>key in value).map(key=>[key,boundedValue((value as Record<string,unknown>)[key])])):{}]));
  }
  return output;
}
function entityResponse(entity:Record<string,unknown>):Record<string,unknown>&{name:string;englishAvailable:boolean;displayLanguage:string}{
  const {_displayPriority:priority,...value}=entity;
  const name=text(value.name),original=text(value.originalName),kind=text(value.kind),sourceId=text(value.sourceId),id=text(value.id);
  const prefix=kind[0]?.toUpperCase()+kind.slice(1)+' ';
  const legacyPlaceholder=Number(priority)===0&&original&&[prefix+sourceId,prefix+id.slice(0,8)].includes(name);
  const displayName=legacyPlaceholder?original:name;
  return {...value,name:displayName,englishAvailable:!nonLatin(displayName),displayLanguage:nonLatin(displayName)?'original':'en'};
}
function movieResponse(movie:Record<string,unknown>){
  const {_sourceTitle,...value}=movie;
  const project=movie.projectData&&typeof movie.projectData==='object'?movie.projectData as Record<string,unknown>:{};
  const title=factualTitle(movie.title,text(movie.referenceCode),project,_sourceTitle);
  const presentation=project.presentation as {untranslatedFields?:unknown[]}|undefined;
  const englishTitleAvailable=!!title&&!nonLatin(title)&&!presentation?.untranslatedFields?.includes('title');
  const performers=Array.isArray(movie.performers)?movie.performers.map(entity=>entityResponse(entity)):[];
  // Provider rows remain independently addressable. Only a verified full-cast
  // source mapping can combine them into a single displayed movie credit.
  const used=new Set<string>(),credits:Record<string,unknown>[]=[];
  const sourceIndex=new Map(performers.map(entity=>[JSON.stringify([entity.provider,entity.sourceId]),entity]));
  if(Array.isArray(project.cast))for(const person of project.cast){
    if(!person||typeof person!=='object'||!Array.isArray(person.sources)||!text(person.name))continue;
    const matched=new Set<string>();
    const matches:Record<string,unknown>[]=person.sources.flatMap((source:Record<string,unknown>)=>{
      const entity=sourceIndex.get(JSON.stringify([source?.provider,source?.sourceId]));
      if(!entity||matched.has(String(entity.id)))return [];
      matched.add(String(entity.id));return [entity];
    });
    if(!matches.length||matches.some(entity=>used.has(String(entity.id))))continue;
    for(const entity of matches)used.add(String(entity.id));
    credits.push({...matches[0],name:text(person.name),identities:matches});
  }
  credits.push(...performers.filter(entity=>!used.has(String(entity.id))));
  return {...value,title,titleAvailable:!!title,englishTitleAvailable,titleLanguage:!title?null:nonLatin(title)?'original':'en',performers:credits,
    ...(movie.studio&&typeof movie.studio==='object'?{studio:entityResponse(movie.studio as Record<string,unknown>)}:{})};
}
function entityWithNameSource(entity:Record<string,unknown>,projects:unknown[]){
  for(const project of projects){
    if(!project||typeof project!=='object'||Array.isArray(project))continue;
    const records=(project as Record<string,unknown>).entityNameProvenance;
    if(!Array.isArray(records))continue;
    for(const value of records){
      if(!value||typeof value!=='object'||value.kind!==entity.kind||value.provider!==entity.provider||value.sourceId!==entity.sourceId||value.name!==entity.name)continue;
      const proof=value.nameProvenance;
        if(!proof||typeof proof!=='object'||!['javtrailers','javdatabase','releaseindex','wikidata','javguru'].includes(String(proof.provider)))continue;
      const url=sourceURL(String(proof.provider),text(proof.sourceUrl,2048));
      if(url)return entityResponse({...entity,nameProvenance:{provider:String(proof.provider),sourceId:text(proof.sourceId),sourceUrl:url,fetchedAt:text(proof.fetchedAt,64)}});
    }
  }
  return entityResponse(entity);
}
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
const valid="j.panel_deleted_at=0 AND j.metadata_version=a.indexed_version";
const approved="j.metadata_version>0 AND j.metadata_status IN ('approved','synced','partial','conflict')";

export async function indexMetadata(env:Env,jobId:string,metadata?:Metadata,expectedVersion?:number){
  const job=await env.DB.prepare('SELECT id,asset_id,upload_id,panel_id,media_id,reference_code,title,metadata_version,metadata,metadata_status,created_at FROM jobs WHERE id=?')
    .bind(jobId).first<Snapshot>();
  if(!job||job.metadata_version<1||!['approved','synced','partial','conflict'].includes(job.metadata_status))return {indexed:false};
  if(expectedVersion!==undefined&&expectedVersion!==job.metadata_version)return {indexed:false};
  const canonical=parse<Metadata>(job.metadata,{});
  const release=canonical.patch?.release??canonical.patch?.referenceCode;
  if(release&&normalizeReferenceCode(String(release))!==normalizeReferenceCode(job.reference_code))return {indexed:false};
  if(metadata&&['patch','provenance','projectData'].some(key=>metadata[key]!==undefined&&stable(metadata[key])!==stable(canonical[key])))return {indexed:false};
  const code=normalizeReferenceCode(job.reference_code);
  const reference=/^[A-Z0-9][A-Z0-9-]{1,254}$/.test(code)?code:null;
  const project=canonical.projectData??{},presentation=(canonical.presentation??project.presentation??{}) as Record<string,unknown>;
  const declaredPriority=presentation.language==='en'&&Number(presentation.formatVersion)>=2?2:0;
  const proposedTitle=text(canonical.patch?.title??presentation.title??project.englishTitle??project.titleEnglish)||job.title;
  const title=factualTitle(proposedTitle,job.reference_code,project,job.title);
  const priority=!title?0:nonLatin(title)?1:Math.max(1,declaredPriority);
  const projectData=projectRecord(project);
  const displayPatch={...canonical.patch};
  if(canonical.automatic===true&&Array.isArray(displayPatch.tags))displayPatch.tags=displayPatch.tags.filter(value=>!nonContentTagReason(value));
  if(projectData.duration===undefined&&typeof project.durationMinutes==='number')projectData.duration=project.durationMinutes;
  if(nonLatin(proposedTitle)&&!projectData.originalTitle)projectData.originalTitle=proposedTitle;
  const entities=new Map<string,Omit<z.infer<typeof entityInput>,'provider'>&{provider:string;id:string;source_url:string|null;image_url:string|null;display_priority:number}>();
  const incoming=Array.isArray(project.entities)?project.entities.slice(0,1024):[];
  for(const raw of incoming){
    const parsed=entityInput.safeParse(raw);
    if(!parsed.success)continue;
    const entity=parsed.data;
    if(entity.kind==='tag'||!approvedEntity(entity,canonical))continue;
    const source_url=sourceURL(entity.provider,entity.sourceUrl);
    if(entity.sourceUrl&&!source_url)continue;
    const id=await digest(JSON.stringify([entity.kind,entity.provider,entity.sourceId]));
    entities.set(id,{...entity,id,name:entity.name,originalName:entity.originalName||(nonLatin(entity.name)?entity.name:undefined),source_url,image_url:publicURL(entity.imageUrl),display_priority:nonLatin(entity.name)?0:declaredPriority,aliases:[...new Set([...entity.aliases,entity.name,...(entity.originalName?[entity.originalName]:[])])]});
  }
  // Genre labels are shared taxonomy, unlike provider-scoped people/studios.
  // Approved patch values own the visible taxonomy; source originals are evidence.
  for(const value of Array.isArray(canonical.patch?.tags)?canonical.patch.tags:[]){
    if(typeof value!=='string'||!value.trim()||value.length>255||canonical.automatic===true&&nonContentTagReason(value))continue;
    const name=value.normalize('NFKC').trim().replace(/\s+/g,' '),key=tagKey(name);
    const sourceId=await digest(key),id=await digest(JSON.stringify(['tag','flow',sourceId]));
    entities.set(id,{kind:'tag',provider:'flow',sourceId,name,id,aliases:[name],source_url:null,image_url:null,display_priority:declaredPriority});
  }
  const rows=JSON.stringify([...entities.values()].sort((a,b)=>a.id.localeCompare(b.id))
    .map(entity=>({...entity,aliases:[...entity.aliases].sort()})));
  const fence='EXISTS(SELECT 1 FROM jobs WHERE id=? AND metadata_version=? AND metadata=?)';
  const args=[job.id,job.metadata_version,job.metadata] as const;
  const signature='library-v3:'+await digest(stable([job.metadata,job.reference_code,job.media_id]));
  const statements=[env.DB.prepare('SELECT id FROM jobs WHERE id=? AND metadata_version=? AND metadata=? FOR UPDATE').bind(...args)];
  if(entities.size)statements.push(env.DB.prepare(`SELECT pg_advisory_xact_lock(hashtextextended('nileframe-library-entity:'||ordered.id,217500354))
    FROM (SELECT id FROM jsonb_to_recordset(CAST(? AS text)::jsonb) AS input(id text) WHERE ${fence} ORDER BY id) ordered`)
    .bind(rows,...args));
  if(reference)statements.push(env.DB.prepare(`INSERT INTO library_movies(reference_code,title,patch,project_data,provenance,display_priority,updated_at)
    SELECT ?,?,CAST(? AS text)::jsonb,CAST(? AS text)::jsonb,CAST(? AS text)::jsonb,?,? WHERE ${fence} ON CONFLICT(reference_code) DO UPDATE SET
    title=excluded.title,patch=excluded.patch,project_data=excluded.project_data,provenance=excluded.provenance,display_priority=excluded.display_priority,updated_at=excluded.updated_at
    WHERE excluded.title<>'' AND (excluded.display_priority>=library_movies.display_priority OR library_movies.title=library_movies.reference_code)`)
    .bind(reference,title,JSON.stringify(displayPatch),JSON.stringify(projectData),JSON.stringify(canonical.provenance??{}),priority,now(),...args));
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
    WHERE ${approved} AND (a.job_id IS NULL OR a.indexed_version<>j.metadata_version OR a.media_id IS DISTINCT FROM j.media_id OR a.signature NOT LIKE 'library-v3:%')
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
const entityBrief=`jsonb_build_object('id',e.id,'kind',e.kind,'provider',e.provider,'sourceId',e.source_id,'name',e.name,'originalName',e.original_name,'_displayPriority',e.display_priority)`;
const moviesSQL=`SELECT m.reference_code AS "referenceCode",m.title,m.patch,m.project_data AS "projectData",
  (SELECT j.title FROM library_assets a JOIN jobs j ON j.id=a.job_id AND ${valid} WHERE a.reference_code=m.reference_code ORDER BY j.updated_at DESC,j.id LIMIT 1) AS "_sourceTitle",
  coalesce((SELECT jsonb_agg(${entityBrief} ORDER BY e.name,e.id) FROM library_movie_entities l JOIN library_entities e ON e.id=l.entity_id WHERE l.reference_code=m.reference_code AND e.kind='performer'),'[]') AS performers,
  (SELECT ${entityBrief} FROM library_movie_entities l JOIN library_entities e ON e.id=l.entity_id WHERE l.reference_code=m.reference_code AND e.kind='studio' ORDER BY e.display_priority DESC,e.name,e.id LIMIT 1) AS studio,
  (SELECT count(*) FROM library_assets a JOIN jobs j ON j.id=a.job_id AND ${valid} WHERE a.reference_code=m.reference_code) AS "assetCount"
  FROM library_movies m`;
const entitiesSQL=`SELECT e.id,e.kind,e.provider,e.source_id AS "sourceId",e.name,e.original_name AS "originalName",e.source_url AS "sourceUrl",e.image_url AS "imageUrl",e.display_priority AS "_displayPriority",
  coalesce((SELECT jsonb_agg(alias ORDER BY alias) FROM library_entity_aliases WHERE entity_id=e.id),'[]') AS aliases,
  (SELECT count(DISTINCT reference_code) FROM library_movie_entities WHERE entity_id=e.id) AS "movieCount" FROM (SELECT * FROM library_entities WHERE kind<>'tag' OR provider='flow') e`;
const entitySearch="(e.kind<>'tag' OR e.provider='flow') AND (?='' OR strpos(lower(e.name),lower(?))>0 OR strpos(lower(coalesce(e.original_name,'')),lower(?))>0 OR EXISTS(SELECT 1 FROM library_entity_aliases x WHERE x.entity_id=e.id AND strpos(lower(x.alias),lower(?))>0))";
const movieSearch="(?='' OR strpos(lower(m.reference_code||' '||m.title),lower(?))>0 OR EXISTS(SELECT 1 FROM library_movie_entities l JOIN library_entities e ON e.id=l.entity_id WHERE l.reference_code=m.reference_code AND "+entitySearch+'))';
export const metadataLibraryRoutes=new Hono<ContextEnv>();
metadataLibraryRoutes.route('/',metadataVideoRoutes);
metadataLibraryRoutes.get('/library',async c=>{
  const q=z.string().trim().max(120).parse(c.req.query('q')??'');
  const kind=z.enum(kinds).optional().parse(c.req.query('kind')||undefined);
  const page=z.coerce.number().int().min(0).max(10000).parse(c.req.query('page')??0);
  const [counts,movies,entities]=await c.env.DB.batch([
    c.env.DB.prepare(`SELECT (SELECT count(DISTINCT a.reference_code) FROM library_assets a JOIN jobs j ON j.id=a.job_id AND ${valid}) AS movies,
      (SELECT count(*) FROM library_assets a JOIN jobs j ON j.id=a.job_id AND ${valid}) AS assets,
      (SELECT count(DISTINCT l.entity_id) FROM library_asset_entities l JOIN library_entities e ON e.id=l.entity_id JOIN library_assets a ON a.asset_id=l.asset_id JOIN jobs j ON j.id=a.job_id AND ${valid} WHERE e.kind<>'tag' OR e.provider='flow') AS entities,
      (SELECT count(DISTINCT l.entity_id) FROM library_asset_entities l JOIN library_entities e ON e.id=l.entity_id JOIN library_assets a ON a.asset_id=l.asset_id JOIN jobs j ON j.id=a.job_id AND ${valid} WHERE e.kind='performer') AS performers`),
    c.env.DB.prepare(moviesSQL+` WHERE EXISTS(SELECT 1 FROM library_assets a JOIN jobs j ON j.id=a.job_id AND ${valid} WHERE a.reference_code=m.reference_code)
      AND ${movieSearch} AND (?::text IS NULL OR EXISTS(SELECT 1 FROM library_movie_entities l JOIN library_entities e ON e.id=l.entity_id WHERE l.reference_code=m.reference_code AND e.kind=?)) ORDER BY m.title,m.reference_code LIMIT 25 OFFSET ?`)
      .bind(q,q,q,q,q,q,kind??null,kind??null,page*24),
    c.env.DB.prepare(entitiesSQL+` WHERE ${entitySearch} AND (?::text IS NULL OR e.kind=?) AND EXISTS(SELECT 1 FROM library_asset_entities l JOIN library_assets a ON a.asset_id=l.asset_id JOIN jobs j ON j.id=a.job_id AND ${valid} WHERE l.entity_id=e.id)
      ORDER BY e.name,e.id LIMIT 25 OFFSET ?`).bind(q,q,q,q,kind??null,kind??null,page*24),
  ]);
  return c.json({counts:counts.results[0],movies:movies.results.slice(0,24).map(movieResponse),entities:entities.results.slice(0,24).map(entityResponse),hasMore:movies.results.length>24||entities.results.length>24});
});
metadataLibraryRoutes.get('/library/entities/:id',async c=>{
  const entity=await c.env.DB.prepare(entitiesSQL+' WHERE e.id=?').bind(c.req.param('id')).first();
  if(!entity)throw new HTTPException(404,{message:'Library entity not found.'});
  const [movies,assets]=await c.env.DB.batch([
    c.env.DB.prepare(moviesSQL+' WHERE m.reference_code IN(SELECT reference_code FROM library_movie_entities WHERE entity_id=?) ORDER BY m.reference_code LIMIT 200').bind(c.req.param('id')),
    c.env.DB.prepare(assetsSQL+' WHERE a.asset_id IN(SELECT asset_id FROM library_asset_entities WHERE entity_id=?) ORDER BY j.created_at DESC LIMIT 200').bind(c.req.param('id')),
  ]);
  return c.json({entity:entityWithNameSource(entity,movies.results.map(movie=>movie.projectData)),movies:movies.results.map(movieResponse),assets:assets.results});
});
metadataLibraryRoutes.put('/library/entities/:id/english-name',async c=>{
  const input=z.object({name:z.string().trim().min(1).max(80).refine(value=>/\p{Script=Latin}/u.test(value)&&!/[^\p{Script=Latin}\p{M}\s.'’-]/u.test(value),'Enter an English name using Latin letters.'),expectedName:z.string().trim().min(1).max(255)}).strict().parse(await boundedJson(c.req.raw,16000));
  const id=c.req.param('id'),entity=await c.env.DB.prepare('SELECT id,kind,provider,source_id AS "sourceId",name,original_name AS "originalName" FROM library_entities WHERE id=?').bind(id).first<{id:string;kind:string;provider:string;sourceId:string;name:string;originalName:string|null}>();
  if(!entity)throw new HTTPException(404,{message:'Library performer not found.'});
  if(entity.kind!=='performer'||entity.provider==='flow')throw new HTTPException(400,{message:'English name review is available for source-backed performers.'});
  if(entity.name!==input.expectedName&&entity.name!==input.name)throw new HTTPException(409,{message:'This performer changed in another session. Refresh the record before saving.'});
  const identity={provider:entity.provider,sourceId:entity.sourceId},reviewedAt=new Date().toISOString();
  const rows=(await c.env.DB.prepare(`WITH source_jobs AS(
      SELECT j.id,j.reference_code,j.metadata,j.metadata_version,
        CASE WHEN j.metadata IS JSON OBJECT THEN j.metadata::jsonb ELSE '{}'::jsonb END AS document
      FROM jobs j WHERE j.panel_deleted_at=0 AND j.metadata_version>0 AND j.status NOT IN ('cancelled','cancel_requested'))
    SELECT id,reference_code AS "referenceCode",metadata,metadata_version AS "metadataVersion" FROM source_jobs j
    WHERE EXISTS(SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(j.document#>'{projectData,cast}')='array' THEN j.document#>'{projectData,cast}' ELSE '[]'::jsonb END) AS cast_row(value)
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(cast_row.value->'sources')='array' THEN cast_row.value->'sources' ELSE '[]'::jsonb END) AS source_row(value)
      WHERE source_row.value->>'provider'=? AND source_row.value->>'sourceId'=?)
    ORDER BY id LIMIT 5001`).bind(identity.provider,identity.sourceId).all<{id:string;referenceCode:string;metadata:string;metadataVersion:number}>()).results;
  if(rows.length>5000)throw new HTTPException(409,{message:'This performer is linked to more than 5,000 media records. Review the account scope before applying this name.'});
  const prepared=rows.map(row=>{
    let saved:unknown;try{saved=JSON.parse(row.metadata);}catch{throw new HTTPException(409,{message:'A linked media record has invalid metadata and needs repair before this name can sync.'});}
    const next=applyManualPerformerName(saved,identity,input.name,reviewedAt);
    if(!next)throw new HTTPException(409,{message:'A linked release has conflicting cast data. No records were changed; review that release first.'});
    return {row,next:JSON.stringify(next)};
  });
  let updated=0;
  for(const {row,next} of prepared){
    const result=await c.env.DB.batch([
      c.env.DB.prepare('SELECT id FROM metadata_tasks WHERE job_id=? FOR UPDATE').bind(row.id),
      c.env.DB.prepare('SELECT id FROM jobs WHERE id=? FOR UPDATE').bind(row.id),
      c.env.DB.prepare(`UPDATE jobs SET metadata=?,metadata_version=metadata_version+1,metadata_status='approved',updated_at=?,available_at=?,
        status=CASE WHEN status='failed' AND error='panel_approval_required' THEN 'blocked' WHEN media_id IS NOT NULL AND status IN ('completed','failed') THEN 'queued' ELSE status END,
        attempts=CASE WHEN media_id IS NOT NULL AND status IN ('completed','failed') THEN 0 ELSE attempts END
        WHERE id=? AND metadata=? AND metadata_version=? AND panel_deleted_at=0 RETURNING id,metadata_version`)
        .bind(next,now(),now(),row.id,row.metadata,row.metadataVersion),
      c.env.DB.prepare(`UPDATE metadata_tasks SET require_review=0,status=CASE WHEN provider_scope IS NULL THEN 'approved' ELSE 'scoped_approved' END,
        claim_hash=NULL,lease_until=NULL WHERE job_id=? AND (require_review=1 OR status IN ('review','scoped_review'))
        AND EXISTS(SELECT 1 FROM jobs WHERE id=? AND metadata=? AND metadata_status='approved')`).bind(row.id,row.id,next),
    ]);
    if(!result[2].meta.changes)throw new HTTPException(409,{message:`${updated} release(s) were updated before another edit arrived. Refresh the performer and retry to finish syncing.`});
    updated++;
    await appendEvent(c.env,row.id,'metadata_performer_name_reviewed',{provider:identity.provider,sourceId:identity.sourceId,name:input.name},'performer-name:'+row.id+':'+result[2].results[0].metadata_version+':'+identity.provider+':'+identity.sourceId);
    await indexMetadata(c.env,row.id).catch(()=>console.warn('Metadata library indexing deferred after performer name review'));
  }
  const changed=await c.env.DB.prepare('UPDATE library_entities SET name=?,original_name=coalesce(original_name,?),display_priority=3,updated_at=? WHERE id=? AND kind=\'performer\' AND provider=? AND source_id=?')
    .bind(input.name,entity.name,now(),id,identity.provider,identity.sourceId).run();
  if(!changed.meta.changes)throw new HTTPException(409,{message:'This performer changed before the reviewed name was saved. Refresh and retry.'});
  await c.env.DB.prepare('INSERT INTO library_entity_aliases(entity_id,alias) VALUES(?,?) ON CONFLICT DO NOTHING').bind(id,entity.name).run();
  if(entity.originalName)await c.env.DB.prepare('INSERT INTO library_entity_aliases(entity_id,alias) VALUES(?,?) ON CONFLICT DO NOTHING').bind(id,entity.originalName).run();
  return c.json({saved:true,name:input.name,updatedReleases:updated});
});
metadataLibraryRoutes.get('/library/movies/:code',async c=>{
  const code=normalizeReferenceCode(c.req.param('code'));
  const movie=await c.env.DB.prepare(moviesSQL+' WHERE m.reference_code=?').bind(code).first();
  if(!movie||!Number(movie.assetCount))throw new HTTPException(404,{message:'Library movie not found.'});
  const [entities,assets]=await c.env.DB.batch([
    c.env.DB.prepare(entitiesSQL+' WHERE e.id IN(SELECT entity_id FROM library_movie_entities WHERE reference_code=?) ORDER BY e.kind,e.name,e.id').bind(code),
    c.env.DB.prepare(assetsSQL+' WHERE a.reference_code=? ORDER BY j.created_at DESC LIMIT 200').bind(code),
  ]);
  return c.json({movie:movieResponse(movie),entities:entities.results.map(entity=>entityWithNameSource(entity,[movie.projectData])),assets:assets.results});
});
