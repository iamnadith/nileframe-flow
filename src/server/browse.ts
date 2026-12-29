import {jobMetadataMapping,assertMappingSource} from './metadata-job-mapping';
import {requireTransferConfiguration} from './transfer-configurations';
import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import {sourceCatalog} from '../lib/source-catalog';
import {boundedJson,digest,now,random} from './security';
import {inferReferenceCode} from '../lib/reference-code';
import {jobInput,publicJob,qualityInput,sourceUrl} from './jobs';
import type {ContextEnv,Env,Job} from './types';
import {browseActivity} from './browse-runtime';
import {isHosted,admittedBrowseRunSql,admittedServerBrowseSql} from './browse-admission';
import {desiredWorkerVersion} from './github-provisioning';
import {metadataCandidate,metadataProvenance,verifiedCandidate,type MetadataCandidate} from './metadata-auto-policy';
import {sourcePerformerSlug} from '../lib/source-performer';
import {currentSourceWorker,sourceProtocolHeader} from './source-protocol';
import {configurationSourceSite} from '../lib/transfer-configuration';
import type {MetadataMappingSnapshot} from './metadata-mappings';

export type BrowseVideo={id:string;url:string;title:string;thumbnail:string;duration:string;referenceCode:string;
  publishedAt?:number|null;metadata?:MetadataCandidate;quality?:{status:'not_checked'|'available'|'unavailable';options:string[]}};
type BrowseCategory={id:string;name:string;url:string};
type Page={id:string;provider:string;category:string;search_query:string;page_number:number;page_offset:number;
  status:string;items:string;has_next:boolean;next_offset:number|null;error:string|null;updated_at:number;fetched_at:number|null};
const providers=z.enum(['JableTV','MissAV','SupJav','JOSPorn','JoysPorn','RexPorn','Porn00','PornHD8K','FullPorner','CzechVideo','JAVGuru','FullPorn','HQPorner']);
const input=z.object({provider:providers,category:z.string().min(1).max(200),query:z.string().trim().max(2048).default(''),
  page:z.number().int().min(1).max(10000).default(1),offset:z.number().int().min(0).max(100000).default(0),refresh:z.boolean().default(false)})
  .superRefine((value,context)=>{
    const performer=value.provider==='HQPorner'&&value.category==='feed:performer';
    if(performer&&!sourcePerformerSlug(value.query))context.addIssue({code:'custom',path:['query'],message:'Enter a performer name or an HQPorner performer profile URL.'});
    if(value.query.length>120&&(!performer||!/^https:\/\//i.test(value.query)))context.addIssue({code:'custom',path:['query'],message:'Use a search or performer name of 120 characters or fewer.'});
  });
const video=z.object({streams:z.array(z.string().max(80)).max(32).optional(),url:z.string().url().max(2048),title:z.string().trim().min(1).max(200),
  thumbnail:z.string().max(2048).default(''),duration:z.string().max(64).default(''),referenceCode:z.string().max(255).default(''),
  publishedAt:z.number().int().nonnegative().max(253402300799).nullable().optional(),metadata:metadataCandidate.optional(),javMetadata:metadataCandidate.optional(),
  quality:z.object({status:z.enum(['not_checked','available','unavailable']),options:z.array(z.union([z.string().regex(/^[1-9][0-9]{2,3}$/),z.literal('provider-default')])).max(16)}).optional()
    .superRefine((value,ctx)=>{if(value?.status==='available'&&!value.options.length)ctx.addIssue({code:'custom',message:'Available quality requires an option.'});
      if(value&&value.status!=='available'&&value.options.length)ctx.addIssue({code:'custom',message:'Unavailable quality cannot include options.'});})});
const providerHosts:Record<string,string[]>={
  JableTV:['jable.tv','fs1.app','jablet.com','jablet.tv'],MissAV:['missav.ws','missav.ai','missav.live','missav123.com'],
  SupJav:['supjav.com'],
Porn00:['www.porn00.org'],PornHD8K:['en8.pornhd8k.me'],FullPorner:['fullporner.com'],CzechVideo:['czechvideo.net'],JAVGuru:['jav.guru'],
  JOSPorn:['josporn.club'],JoysPorn:['joysporn.com'],RexPorn:['rexporn.pro'],FullPorn:['www.fullporn.to','fullporn.to'],HQPorner:['hqporner.com','www.hqporner.com','m.hqporner.com'],
};
const nonJavVideoPaths:Record<string,string[]>={
Porn00:['/'],PornHD8K:['/'],FullPorner:['/'],CzechVideo:['/'],JAVGuru:['/'],
  JOSPorn:['/videos/'],JoysPorn:['/view/','/apapu/','/viewsing/'],RexPorn:['/watch/'],FullPorn:['/videos/'],HQPorner:['/hdporn/'],
};
const providerDefaultQuality=new Set(['JoysPorn','RexPorn']);
function checkedVideoPage(provider:string,value:string){
  const canonical=checkedSiteUrl(provider,value),url=new URL(canonical);
  if(provider==='HQPorner'&&(!/^\/hdporn\/[0-9]+-[a-zA-Z0-9_-]+[.]html$/.test(url.pathname)||url.search))
    throw new HTTPException(400,{message:'Choose an HQPorner video detail URL.'});
  if(!nonJavVideoPaths[provider]?.some(prefix=>url.pathname.startsWith(prefix)))
    throw new HTTPException(400,{message:'Choose a video page from the selected site.'});
  return canonical;
}
function checkedSiteUrl(provider:string,value:string){
  let url:URL;
  try{url=new URL(value);}catch{throw new HTTPException(400,{message:'Choose a page from the selected site.'});}
  const host=url.hostname.toLowerCase().replace(/^www\./,''),allowed=(providerHosts[provider]??[]).map(item=>item.replace(/^www\./,''));
  if(url.protocol!=='https:'||url.username||url.password||url.port||url.hash||!allowed.includes(host))
    throw new HTTPException(400,{message:'Choose a page from the selected site.'});
  return url.href;
}
function pageResponse(row:Page){
  const special=row.category==='__categories__'||row.category==='__quality__'||row.category==='__details__';
  const items=special?[]:(JSON.parse(row.items) as BrowseVideo[]).map(item=>({...item,referenceCode:nonJavVideoPaths[row.provider]?item.referenceCode:inferReferenceCode(item.title,item.url)}));
  return {id:row.id,provider:row.provider,category:row.category,query:special||row.category.startsWith('category:')?'':row.search_query,page:row.page_number,offset:row.page_offset,
    status:row.status,items, ...(row.category==='__categories__'?{categories:JSON.parse(row.items) as BrowseCategory[]}:{}),
    ...(['__quality__','__details__'].includes(row.category)?{items:JSON.parse(row.items) as BrowseVideo[]}:{}),hasNext:row.has_next,nextOffset:row.next_offset,
    error:row.error,updatedAt:row.updated_at};
}
const detailProject=z.object({
  director:z.string().max(255).optional(),series:z.string().max(255).optional(),releaseDate:z.string().max(255).optional(),originalTitle:z.string().max(4096).optional(),
  sourceIdentity:z.object({provider:z.string().max(100),sourceUrl:z.string().url().max(2048)}),
  duration:z.string().max(64).optional(),durationMinutes:z.number().finite().nonnegative().max(10000000).optional(),
  publishedAt:z.number().int().nonnegative().max(253402300799).optional(),sourcePublicationLabel:z.string().max(160).optional(),
  publicationDatePrecision:z.enum(['day','instant','second','source']).optional(),fieldProvenance:metadataProvenance.optional(),
  missingFields:z.array(z.string().max(80)).max(32).optional(),
});
function previewMetadata(value:MetadataCandidate,address:string){
  const project=detailProject.parse(value.projectData),provenance=Object.fromEntries(Object.entries(value.provenance).filter(([key])=>Object.hasOwn(value.patch,key)));
  const proof=Object.fromEntries(Object.entries(project.fieldProvenance??{}).filter(([key])=>Object.hasOwn(project,key)&&key!=='sourceIdentity'&&key!=='fieldProvenance'));
  for(const entry of Object.values(proof)){
    if(entry.provider!==value.provider||entry.sourceUrl!==address||entry.referenceCode!==value.referenceCode||Date.parse(entry.fetchedAt)>Date.now())
      throw new HTTPException(400,{message:'Source detail provenance did not match this video.'});
  }
  const candidate={...value,provenance,projectData:{...project,...(project.fieldProvenance?{fieldProvenance:proof}:{})}};
  if(!verifiedCandidate(candidate,'',address))throw new HTTPException(400,{message:'Source detail metadata did not match this exact video.'});
  return candidate;
}
function thumbnail(value:string){
  try{
    const url=new URL(value);
    if(url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&
      /^[a-z0-9.-]+$/i.test(url.hostname)&&url.hostname.includes('.')&&!/^[\d.]+$/.test(url.hostname)&&
      !/\.(?:localhost|local|internal)$/i.test(url.hostname))return url.href;
  }catch{}
  return '';
}
async function workerReady(env:Env){
  return !!await env.DB.prepare("SELECT id FROM accounts WHERE enabled=1 AND state='ready' AND (id='flow:server' OR (id LIKE 'local:%' AND checked_at>?) OR (repository_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM accounts WHERE id='flow:server' AND state IN ('paused','local-only')))) LIMIT 1").bind(now()-90).first();
}
export const browseRoutes=new Hono<ContextEnv>();
browseRoutes.get('/browse/catalog',async c=>c.json({sites:sourceCatalog,workerReady:await workerReady(c.env)}));
browseRoutes.post('/browse/pages',async c=>{
  const value=input.parse(await boundedJson(c.req.raw));
  const site=sourceCatalog.find(site=>site.id===value.provider);
  if(site&&!site.available)throw new HTTPException(503,{message:site.availabilityReason??'This source is unavailable.'});
  if(value.query.trim()&&value.category.startsWith('category:'))value.category=site?.groups.flatMap(group=>group.targets).find(target=>target.id==='feed:latest'||target.id==='latest')?.id??'latest';
  const dynamicCategory=nonJavVideoPaths[value.provider]&&value.category.startsWith('category:');
  let categoryUrl='';
  if(dynamicCategory){
    const categories=await c.env.DB.prepare("SELECT items FROM source_pages WHERE provider=? AND category='__categories__' AND status='ready' AND fetched_at>?")
      .bind(value.provider,now()-86400).first<{items:string}>();
    const target=categories&&(JSON.parse(categories.items) as BrowseCategory[]).find(item=>item.id===value.category);
    if(!target)throw new HTTPException(400,{message:'Refresh this siteÃ¢â‚¬â„¢s categories and choose an available category.'});
    categoryUrl=checkedSiteUrl(value.provider,target.url);
  }
  if(!site?.groups.some(group=>group.targets.some(target=>target.id===value.category))&&!dynamicCategory)
    throw new HTTPException(400,{message:'Choose a category from this site.'});
  await browseActivity(c.env);
  const storedQuery=dynamicCategory&&!value.query?categoryUrl:value.query;
  const cacheKey=await digest(JSON.stringify([value.provider,value.category,storedQuery,value.page,value.offset]));
  const existing=await c.env.DB.prepare('SELECT * FROM source_pages WHERE cache_key=?').bind(cacheKey).first<Page>();
  if(existing&&!value.refresh&&existing.status==='ready'&&existing.fetched_at!>now()-600)return c.json({page:pageResponse(existing)});
  if(!await workerReady(c.env))throw new HTTPException(409,{message:'Enable a worker in Workers to load site videos.'});
  await c.env.DB.prepare(`INSERT INTO source_pages(id,cache_key,provider,category,search_query,page_number,page_offset,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(cache_key) DO UPDATE SET status='queued',claim_hash=NULL,account_id=NULL,
    lease_until=NULL,attempts=0,error=NULL,updated_at=excluded.updated_at
    WHERE source_pages.status<>'queued' AND (source_pages.status<>'running' OR coalesce(source_pages.lease_until,0)<=?)
    AND (?=1 OR source_pages.status<>'ready' OR coalesce(source_pages.fetched_at,0)<=?)`)
    .bind(crypto.randomUUID(),cacheKey,value.provider,value.category,storedQuery,value.page,value.offset,now(),now(),now(),Number(value.refresh),now()-600).run();
  const row=await c.env.DB.prepare('SELECT * FROM source_pages WHERE cache_key=?').bind(cacheKey).first<Page>();
  return c.json({page:pageResponse(row!)});
});
browseRoutes.post('/browse/categories',async c=>{
  const value=z.object({provider:providers,refresh:z.boolean().default(false)}).parse(await boundedJson(c.req.raw));
  const site=sourceCatalog.find(site=>site.id===value.provider);
  if(site&&!site.available)throw new HTTPException(503,{message:site.availabilityReason??'This source is unavailable.'});
  if(!site?.dynamicCategories)throw new HTTPException(400,{message:'This site uses the maintained source category catalog.'});
  await browseActivity(c.env);
  const cacheKey=await digest(JSON.stringify([value.provider,'__categories__']));
  const existing=await c.env.DB.prepare('SELECT * FROM source_pages WHERE cache_key=?').bind(cacheKey).first<Page>();
  if(existing&&!value.refresh&&existing.status==='ready'&&existing.fetched_at!>now()-86400)return c.json({page:pageResponse(existing)});
  if(!await workerReady(c.env))throw new HTTPException(409,{message:'Enable a worker in Workers to load site categories.'});
  await c.env.DB.prepare(`INSERT INTO source_pages(id,cache_key,provider,category,search_query,page_number,page_offset,created_at,updated_at)
    VALUES(?,?,?,'__categories__','',1,0,?,?) ON CONFLICT(cache_key) DO UPDATE SET status='queued',claim_hash=NULL,account_id=NULL,
    lease_until=NULL,attempts=0,error=NULL,updated_at=excluded.updated_at
    WHERE source_pages.status<>'queued' AND (source_pages.status<>'running' OR coalesce(source_pages.lease_until,0)<=?)
    AND (?=1 OR source_pages.status<>'ready' OR coalesce(source_pages.fetched_at,0)<=?)`)
    .bind(crypto.randomUUID(),cacheKey,value.provider,now(),now(),now(),Number(value.refresh),now()-86400).run();
  const row=await c.env.DB.prepare('SELECT * FROM source_pages WHERE cache_key=?').bind(cacheKey).first<Page>();
  return c.json({page:pageResponse(row!)});
});
browseRoutes.post('/browse/quality',async c=>{
  const value=z.object({pageId:z.uuid(),videoId:z.string().regex(/^[a-f0-9]{64}$/)}).parse(await boundedJson(c.req.raw));
  const page=await c.env.DB.prepare("SELECT * FROM source_pages WHERE id=? AND status='ready' AND fetched_at IS NOT NULL")
    .bind(value.pageId).first<Page>();
  const item=page&&(JSON.parse(page.items) as BrowseVideo[]).find(video=>video.id===value.videoId);
  if(!page||!item||!nonJavVideoPaths[page.provider])throw new HTTPException(409,{message:'This video is no longer available in the selected source page.'});
  const site=sourceCatalog.find(site=>site.id===page.provider);
  if(!site?.available)throw new HTTPException(503,{message:site?.availabilityReason??'This source is unavailable.'});
  const videoUrl=checkedVideoPage(page.provider,item.url);
  await browseActivity(c.env);
  const cacheKey=await digest(JSON.stringify([page.provider,'__quality__',videoUrl]));
  const existing=await c.env.DB.prepare('SELECT * FROM source_pages WHERE cache_key=?').bind(cacheKey).first<Page>();
  if(existing&&existing.status==='ready'&&existing.fetched_at!>now()-600)return c.json({page:pageResponse(existing)});
  if(!await workerReady(c.env))throw new HTTPException(409,{message:'Enable a worker in Workers to inspect video quality.'});
  await c.env.DB.prepare(`INSERT INTO source_pages(id,cache_key,provider,category,search_query,items,page_number,page_offset,created_at,updated_at)
    VALUES(?,?,?,'__quality__',?,?,1,0,?,?) ON CONFLICT(cache_key) DO UPDATE SET status='queued',items=excluded.items,
    has_next=false,next_offset=NULL,fetched_at=NULL,claim_hash=NULL,account_id=NULL,lease_until=NULL,attempts=0,error=NULL,updated_at=excluded.updated_at
    WHERE source_pages.status<>'queued' AND (source_pages.status<>'running' OR coalesce(source_pages.lease_until,0)<=?)
    AND (source_pages.status<>'ready' OR coalesce(source_pages.fetched_at,0)<=?)`)
    .bind(crypto.randomUUID(),cacheKey,page.provider,videoUrl,JSON.stringify([item]),now(),now(),now(),now()-600).run();
  const row=await c.env.DB.prepare('SELECT * FROM source_pages WHERE cache_key=?').bind(cacheKey).first<Page>();
  return c.json({page:pageResponse(row!)});
});
browseRoutes.post('/browse/details',async c=>{
  const value=z.object({pageId:z.uuid(),videoId:z.string().regex(/^[a-f0-9]{64}$/),refresh:z.boolean().default(false)}).parse(await boundedJson(c.req.raw));
  const page=await c.env.DB.prepare("SELECT * FROM source_pages WHERE id=? AND status='ready' AND fetched_at IS NOT NULL")
    .bind(value.pageId).first<Page>();
  const item=page&&(JSON.parse(page.items) as BrowseVideo[]).find(video=>video.id===value.videoId);
  if(!page||!item||!nonJavVideoPaths[page.provider])throw new HTTPException(409,{message:'This video is no longer available in the selected source page.'});
  const site=sourceCatalog.find(site=>site.id===page.provider);
  if(!site?.available)throw new HTTPException(503,{message:site?.availabilityReason??'This source is unavailable.'});
  const videoUrl=checkedVideoPage(page.provider,item.url);
  await browseActivity(c.env);
  const cacheKey=await digest(JSON.stringify([page.provider,'__details__',videoUrl]));
  const existing=await c.env.DB.prepare('SELECT * FROM source_pages WHERE cache_key=?').bind(cacheKey).first<Page>();
  if(existing&&!value.refresh&&existing.status==='ready'&&existing.fetched_at!>now()-600)return c.json({page:pageResponse(existing)});
  if(!await workerReady(c.env))throw new HTTPException(409,{message:'Enable a worker in Workers to load source details.'});
  await c.env.DB.prepare(`INSERT INTO source_pages(id,cache_key,provider,category,search_query,items,page_number,page_offset,created_at,updated_at)
    VALUES(?,?,?,'__details__',?,?,1,0,?,?) ON CONFLICT(cache_key) DO UPDATE SET status='queued',items=excluded.items,
    has_next=false,next_offset=NULL,fetched_at=NULL,claim_hash=NULL,account_id=NULL,lease_until=NULL,attempts=0,error=NULL,updated_at=excluded.updated_at
    WHERE source_pages.status<>'queued' AND (source_pages.status<>'running' OR coalesce(source_pages.lease_until,0)<=?)
    AND (?=1 OR source_pages.status<>'ready' OR coalesce(source_pages.fetched_at,0)<=?)`)
    .bind(crypto.randomUUID(),cacheKey,page.provider,videoUrl,JSON.stringify([item]),now(),now(),now(),Number(value.refresh),now()-600).run();
  const row=await c.env.DB.prepare('SELECT * FROM source_pages WHERE cache_key=?').bind(cacheKey).first<Page>();
  return c.json({page:pageResponse(row!)});
});
browseRoutes.get('/browse/pages/:id',async c=>{
  const row=await c.env.DB.prepare("SELECT id,provider,category,search_query,page_number,page_offset,status,CASE WHEN status IN ('queued','running') THEN '[]' ELSE items END AS items,has_next,next_offset,error,updated_at FROM source_pages WHERE id=?").bind(c.req.param('id')).first<Page>();
  if(!row)throw new HTTPException(404,{message:'Source page not found.'});
  return c.json({page:pageResponse(row)});
});
browseRoutes.post('/browse/transfers',async c=>{
  const selection=z.object({siteMappings:z.record(z.string(),z.uuid()).optional(),configurationId:z.uuid().optional(),configurationRevision:z.number().int().positive().optional(),metadataMappingId:z.uuid().optional(),panelId:jobInput.shape.panelId,quality:jobInput.shape.quality,
    items:z.array(z.object({pageId:z.uuid(),videoId:z.string().regex(/^[a-f0-9]{64}$/),quality:qualityInput.optional()})).min(1).max(50)}).parse(await boundedJson(c.req.raw));
  await requireTransferConfiguration(c.env,selection.configurationId);
  const configuration=selection.configurationId?await c.env.DB.prepare('SELECT revision FROM transfer_configurations WHERE id=?').bind(selection.configurationId).first<{revision:number}>():null;
  const configurationRevision=selection.configurationRevision??configuration?.revision;
  if(selection.configurationId&&(!configuration||configuration.revision!==configurationRevision))throw new HTTPException(409,{message:'This transfer configuration changed. Reload it before queuing.'});
  if(selection.siteMappings&&(selection.configurationId||selection.metadataMappingId))throw new HTTPException(400,{message:'Choose one mapping mode.'});
  const mapping=selection.configurationId||selection.siteMappings?null:await jobMetadataMapping(c.env,selection);
  const mappings=new Map<string,MetadataMappingSnapshot>();
  const pages=(await c.env.DB.prepare('SELECT * FROM source_pages WHERE id=ANY(string_to_array(?,\',\')) AND fetched_at IS NOT NULL')
    .bind([...new Set(selection.items.map(item=>item.pageId))].join(',')).all<Page>()).results;
  const videos=new Map<string,{video:BrowseVideo;quality:z.infer<typeof jobInput.shape.quality>;provider:string;mapping:MetadataMappingSnapshot}>();
  for(const item of selection.items){
    const page=pages.find(page=>page.id===item.pageId);
    const found=page&&(JSON.parse(page.items) as BrowseVideo[]).find(video=>video.id===item.videoId);
    if(!found)throw new HTTPException(409,{message:'A selected video changed or is unavailable. Reload its source page and select it again.'});
    if(sourceCatalog.find(site=>site.id===page.provider)?.qualityMode==='none')throw new HTTPException(409,{message:'This provider offers external playback only.'});
    const quality=item.quality??selection.quality;
    if(nonJavVideoPaths[page.provider]&&quality==='provider-default'&&!providerDefaultQuality.has(page.provider))
      throw new HTTPException(409,{message:'This site does not expose a provider-default quality option.'});
    if(nonJavVideoPaths[page.provider]&&/^[1-9][0-9]{2,3}$/.test(quality)){
      const confirmed=await c.env.DB.prepare(`SELECT EXISTS(SELECT 1 FROM source_pages p
        CROSS JOIN LATERAL jsonb_array_elements(p.items::jsonb) item
        WHERE p.provider=? AND p.category IN ('__quality__','__details__') AND p.search_query=? AND p.status='ready' AND p.fetched_at>?
        AND item->>'url'=? AND item->'quality'->>'status'='available' AND jsonb_exists(item->'quality'->'options',?::text)) AS confirmed`)
        .bind(page.provider,found.url,now()-600,found.url,quality).first<boolean>('confirmed');
      if(!confirmed)throw new HTTPException(409,{message:'Check this video\u2019s available qualities before requesting a specific resolution.'});
    }
    const key=configurationSourceSite(found.url)??found.url;
    if(!mapping&&!mappings.has(key))mappings.set(key,await jobMetadataMapping(c.env,{...selection,metadataMappingId:selection.siteMappings?.[page.provider]??selection.metadataMappingId,configurationRevision,sourceUrl:found.url}));
    const selectedMapping=mapping??mappings.get(key)!;
    assertMappingSource(selectedMapping,found.url);
    videos.set(found.id,{video:found,quality,provider:page.provider,mapping:selectedMapping});
  }
  const rows=await Promise.all([...videos.values()].map(async ({video:value,quality,provider,mapping})=>({
    id:crypto.randomUUID(),asset_id:crypto.randomUUID(),upload_id:crypto.randomUUID(),metadata_id:crypto.randomUUID(),
    source_key:await digest(sourceUrl(value.url,c.env)),source_url:value.url,title:value.title,reference_code:nonJavVideoPaths[provider]?value.referenceCode.trim():inferReferenceCode(value.title,value.url),quality,mapping,
  })));
  const payload=JSON.stringify(rows);
  const [configured,panel,,,,jobs]=await c.env.DB.batch([
    c.env.DB.prepare('SELECT id FROM transfer_configurations WHERE id=? AND revision=? FOR SHARE').bind(selection.configurationId??null,configurationRevision??null),
    c.env.DB.prepare('SELECT id FROM panels WHERE id=? AND enabled=1 FOR SHARE').bind(selection.panelId),
    c.env.DB.prepare(`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,reference_code,panel_id,metadata_mapping_snapshot,available_at,created_at,updated_at)
      SELECT v.id,v.asset_id,v.upload_id,v.source_key,v.source_url,v.quality,v.title,v.reference_code,?,v.mapping,?,?,?
      FROM jsonb_to_recordset(?::text::jsonb) AS v(id text,asset_id text,upload_id text,source_key text,source_url text,title text,reference_code text,quality text,mapping jsonb)
      WHERE EXISTS(SELECT 1 FROM panels WHERE id=? AND enabled=1)
      AND (?::text IS NULL OR EXISTS(SELECT 1 FROM transfer_configurations WHERE id=? AND revision=?))
      ON CONFLICT(source_key,quality,panel_id) DO NOTHING`)
      .bind(selection.panelId,now(),now(),now(),payload,selection.panelId,selection.configurationId??null,selection.configurationId??null,configurationRevision??null),
    c.env.DB.prepare(`INSERT INTO events(job_id,kind,data,dedupe,created_at)
      SELECT j.id,'queued',jsonb_build_object('assetId',j.asset_id,'uploadId',j.upload_id)::text,'created:'||j.id,?
      FROM jobs j JOIN jsonb_to_recordset(?::text::jsonb) AS v(id text) ON j.id=v.id ON CONFLICT(dedupe) DO NOTHING`).bind(now(),payload),
    c.env.DB.prepare(`INSERT INTO metadata_tasks(id,job_id,created_at)
      SELECT v.metadata_id,j.id,? FROM jobs j JOIN jsonb_to_recordset(?::text::jsonb) AS v(id text,metadata_id text) ON j.id=v.id
      WHERE (j.reference_code<>'' OR j.kind='download') AND EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1) ON CONFLICT(job_id) DO NOTHING`).bind(now(),payload),
    c.env.DB.prepare(`SELECT j.* FROM jobs j JOIN jsonb_to_recordset(?::text::jsonb) AS v(source_key text,quality text)
      ON j.source_key=v.source_key AND j.quality=v.quality WHERE j.panel_id=?`)
      .bind(JSON.stringify(rows),selection.panelId),
    c.env.DB.prepare(`INSERT INTO transfer_configuration_jobs(configuration_id,job_id)
      SELECT c.id,j.id FROM transfer_configurations c CROSS JOIN jobs j
      JOIN jsonb_to_recordset(?::text::jsonb) AS v(source_key text,quality text) ON j.source_key=v.source_key AND j.quality=v.quality
      WHERE c.id=? AND c.revision=? AND j.panel_id=? ON CONFLICT DO NOTHING`).bind(payload,selection.configurationId??null,configurationRevision??null,selection.panelId),
  ]);
  if(!panel.results.length)throw new HTTPException(409,{message:'Choose a connected, accessible panel.'});
  if(selection.configurationId&&!configured.results.length)throw new HTTPException(409,{message:'This transfer configuration changed. Reload it before queuing.'});
  return c.json({jobs:(jobs.results as unknown as Job[]).map(publicJob)},201);
});

export const browseWorkerRoutes=new Hono<ContextEnv>();
browseWorkerRoutes.post('/browse/:id/heartbeat',async c=>{
  const {claimToken}=z.object({claimToken:z.string().regex(/^[A-Za-z0-9_-]{43}$/)}).parse(await boundedJson(c.req.raw));
  const stamp=now();
  const page=await c.env.DB.prepare(`WITH owned AS (UPDATE source_pages SET lease_until=?,updated_at=? WHERE id=? AND status='running'
    AND account_id=? AND run_id IS NOT DISTINCT FROM ? AND claim_hash=? AND lease_until>? RETURNING id),
    presence AS (UPDATE worker_credentials SET last_seen=? WHERE hash=? AND last_seen<? AND EXISTS(SELECT 1 FROM owned))
    SELECT id FROM owned`)
    .bind(stamp+180,stamp,c.req.param('id'),c.get('account'),c.get('workerRun'),await digest(claimToken),stamp,
      stamp,c.get('credential'),stamp-10).first();
  if(!page)throw new HTTPException(409,{message:'This source request is no longer owned by this worker.'});
  return c.json({ok:true});
});
browseWorkerRoutes.post('/browse/claim',async c=>{
  if(c.req.raw.body)await boundedJson(c.req.raw);
  const token=random();
  const currentSource=currentSourceWorker(c.req.header(sourceProtocolHeader));
  const incompatible="(s.provider='HQPorner' OR s.category='__details__' OR s.provider IN ('JoysPorn','RexPorn') AND s.category='__quality__')";
  const result=await c.env.DB.prepare(`WITH admission AS (SELECT ${isHosted(c.get('account'))?admittedServerBrowseSql:admittedBrowseRunSql} AS current_run), priority AS (SELECT
      ${isHosted(c.get('account'))||c.get('workerShared')?'false':'true'} AND (SELECT coalesce(sum(max_workers),0) FROM accounts WHERE enabled=1 AND state='ready'
        AND repository_id IS NOT NULL AND github_id IS NOT NULL)=1
      AND EXISTS(SELECT 1 FROM jobs WHERE
        (status='queued' AND (available_at<=? OR stage='processing' AND available_at<=?) AND attempts<max_attempts) OR
        (status='running' AND (lease_until>=? OR attempts<max_attempts))) AS files),
    compatibility AS (SELECT ${currentSource?'false':'true'} AND EXISTS(SELECT 1 FROM source_pages s WHERE attempts<3
      AND (status='queued' OR status='running' AND lease_until<?) AND ${incompatible})
      AND NOT EXISTS(SELECT 1 FROM source_pages WHERE status='running' AND account_id=? AND run_id IS NOT DISTINCT FROM ? AND lease_until>?) AS retire),
    claimed AS (UPDATE source_pages SET status='running',claim_hash=?,account_id=?,lease_until=?,attempts=attempts+1,updated_at=?,run_id=?
    WHERE (SELECT current_run FROM admission) AND NOT (SELECT files FROM priority) AND NOT (SELECT retire FROM compatibility)
    AND id=(SELECT s.id FROM source_pages s WHERE attempts<3 AND (status='queued' OR (status='running' AND lease_until<?)) AND ${currentSource?'true':`NOT ${incompatible}`}
    ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING id,provider,category,search_query,page_number,page_offset),
    started AS (UPDATE browse_runtime SET manual_start_pending=0 WHERE id=1 AND manual_start_pending=1 AND (SELECT current_run FROM admission)),
    presence AS (UPDATE worker_credentials SET last_seen=?,last_activity=CASE WHEN EXISTS(SELECT 1 FROM claimed) THEN ? ELSE last_activity END
      WHERE hash=? AND (last_seen<? OR EXISTS(SELECT 1 FROM claimed)) RETURNING hash)
    SELECT (SELECT console_until FROM browse_runtime WHERE id=1) AS console_until,(SELECT jsonb_build_object('id',id,'provider',provider,'category',category,'query',search_query,'page',page_number,'offset',page_offset,'claimToken',?::text) FROM claimed) AS task,
      CASE WHEN (SELECT retire FROM compatibility) THEN ? WHEN (NOT (SELECT current_run FROM admission) OR (SELECT files FROM priority)) AND NOT EXISTS(SELECT 1 FROM source_pages
        WHERE status='running' AND account_id=? AND run_id IS NOT DISTINCT FROM ? AND lease_until>?)
        THEN ? ELSE (SELECT active_until FROM browse_runtime WHERE id=1) END AS "idleUntil"`)
    .bind(c.get('account'),c.get('workerRun'),isHosted(c.get('account'))?c.get('credential'):desiredWorkerVersion(c.env),now(),now()+90,now(),now(),c.get('account'),c.get('workerRun'),now(),
      await digest(token),c.get('account'),now()+180,now(),c.get('workerRun'),now(),now(),now(),c.get('credential'),now()-10,token,now(),
      c.get('account'),c.get('workerRun'),now(),now()).first<{task:unknown;idleUntil:number;console_until?:number}>();
  const requested=(result?.console_until??0)>now();
  if(result)delete result.console_until;
  if(requested&&result&&!result.task&&result.idleUntil>now()&&c.req.header('X-Flow-Console')==='1'){
    const desktop=await c.env.DB.prepare("UPDATE browse_runtime SET console_until=0 WHERE id=1 AND console_until>? RETURNING id").bind(now()).first();
    if(desktop)return c.json({...result,desktop:true});
  }
  // Shared runners may claim pages, but only one stays idle for the next page.
  if(c.get('workerShared')&&result&&!result.task&&result.idleUntil>now()){
    const at=now(),hash=c.get('credential');
    const held=await c.env.DB.prepare(`WITH renewed AS (
      UPDATE browse_runtime SET browser_hash=?,browser_account=?,browser_run=?,browser_until=?
      WHERE id=1 AND (browser_until<=? OR browser_hash=? AND browser_until<=?) RETURNING id)
      SELECT id FROM renewed UNION ALL SELECT id FROM browse_runtime WHERE id=1 AND browser_hash=? AND browser_until>?`)
      .bind(hash,c.get('account'),c.get('workerRun'),at+45,at,hash,at+20,hash,at).first();
    if(!held)result.idleUntil=at;
  }
  // A restart can drop the last /retire POST. Watch the exact GitHub run
  // when instructing it to exit, without freeing capacity early.
  const run=c.get('workerRun');
  if(run&&!c.get('workerShared')&&result&&!result.task&&result.idleUntil<=now()){
    c.header('X-Flow-Retired-Account',c.get('account'));
    c.header('X-Flow-Retired-Run',run);
  }
  return c.json(result);
});
browseWorkerRoutes.post('/browse/:id/result',async c=>{
  const result=z.object({claimToken:z.string().length(43),items:z.array(video).max(100),categories:z.array(z.object({id:z.string().trim().min(1).max(200),
    name:z.string().trim().min(1).max(120),url:z.string().url().max(2048)})).max(500).optional(),hasNext:z.boolean(),
    nextOffset:z.number().int().min(1).max(100000).nullable().default(null),error:z.string().max(200).optional()}).parse(await boundedJson(c.req.raw,256000));
  const hash=await digest(result.claimToken);
  const page=await c.env.DB.prepare("SELECT id,provider,category,search_query,page_offset,page_number FROM source_pages WHERE id=? AND status='running' AND account_id=? AND claim_hash=? AND lease_until>?")
    .bind(c.req.param('id'),c.get('account'),hash,now()).first<Page>();
  if(!page)throw new HTTPException(409,{message:'This source-page claim expired.'});
  if(result.nextOffset!==null&&result.nextOffset<=page.page_offset)throw new HTTPException(400,{message:'Invalid source page continuation.'});
  const found=new Map<string,BrowseVideo>();
  const foundCategories=new Map<string,BrowseCategory>();
  if(page.category==='__categories__'){
    if(result.items.length||result.hasNext||result.nextOffset!==null||!result.error&&!result.categories)
      throw new HTTPException(400,{message:'The site category response was invalid.'});
    for(const item of result.categories??[]){
      const url=checkedSiteUrl(page.provider,item.url);
      if(!/^category:[a-z0-9][a-z0-9:_-]{0,180}$/i.test(item.id))throw new HTTPException(400,{message:'A category identifier was invalid.'});
      const previous=foundCategories.get(item.id);
      if(previous&&(previous.url!==url||previous.name!==item.name))throw new HTTPException(400,{message:'A category identifier was duplicated with different details.'});
      foundCategories.set(item.id,{...item,url});
    }
    if(!result.error&&!foundCategories.size)throw new HTTPException(400,{message:'The site returned no usable categories.'});
  }else if(page.category==='__quality__'||page.category==='__details__'){
    if(result.categories?.length||!result.error&&(result.items.length!==1||result.items[0].url!==page.search_query||!result.items[0].quality||result.items[0].quality.status==='not_checked')||result.error&&result.items.length)
      throw new HTTPException(400,{message:'The site quality response did not match the selected video.'});
  }else if(result.categories?.length){
    throw new HTTPException(400,{message:'Unexpected site categories were returned with a video listing.'});
  }
  for(const item of result.items){
    const url=sourceUrl(item.url,c.env),host=new URL(url).hostname.replace(/^www\./,'');
    if(!providerHosts[page.provider].some(value=>value.replace(/^www\./,'')===host))throw new HTTPException(400,{message:'A listed video belongs to a different site.'});
    if(nonJavVideoPaths[page.provider])checkedVideoPage(page.provider,url);
    if(item.metadata&&page.category!=='__details__')throw new HTTPException(400,{message:'Metadata previews belong to source detail requests.'});
    if(item.javMetadata){
      const extra=item.javMetadata,proof=extra.provenance.referenceCode;
      if(page.provider!=='JAVGuru'||page.category!=='__details__'||!item.metadata||!item.referenceCode||
        proof?.provider!=='javguru'||proof.sourceUrl!==url||!verifiedCandidate(extra,item.referenceCode)){
        delete item.javMetadata;
      }else{
        extra.projectData=z.object({releaseDate:z.string().max(255).optional(),director:z.string().max(255).optional(),series:z.string().max(255).optional(),duration:z.string().max(64).optional()}).catch({}).parse(extra.projectData);
      }
    }
    const metadata=item.metadata?previewMetadata(item.metadata,url):undefined;
    const id=await digest(url);
    found.set(id,{...item,...(metadata?{metadata}:{}),id,url,thumbnail:thumbnail(item.thumbnail)});
  }
  const serialized=page.category==='__categories__'?JSON.stringify([...foundCategories.values()]):JSON.stringify([...found.values()]);
  const changed=await c.env.DB.prepare(`UPDATE source_pages SET status=?,items=CASE WHEN ?=1 THEN items ELSE ? END,
    fetched_at=CASE WHEN ?=1 THEN fetched_at ELSE ? END,has_next=CASE WHEN ?=1 THEN has_next ELSE ? END,
    next_offset=CASE WHEN ?=1 THEN next_offset ELSE ?::integer END,error=?,claim_hash=NULL,lease_until=NULL,updated_at=?
    WHERE id=? AND status='running' AND account_id=? AND claim_hash=? AND lease_until>?`)
    .bind(result.error?'failed':'ready',Number(!!result.error),serialized,Number(!!result.error),now(),
      Number(!!result.error),result.hasNext||result.nextOffset!==null,Number(!!result.error),result.nextOffset,result.error??null,now(),page.id,c.get('account'),hash,now()).run();
  if(!changed.meta.changes)throw new HTTPException(409,{message:'This source-page claim expired.'});
  return c.json({ok:true});
});
