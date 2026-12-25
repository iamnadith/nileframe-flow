import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import {sourceCatalog} from '../lib/source-catalog';
import {boundedJson,digest,now,random} from './security';
import {inferReferenceCode} from '../lib/reference-code';
import {jobInput,publicJob,sourceUrl} from './jobs';
import type {ContextEnv,Env,Job} from './types';
import {browseActivity} from './browse-runtime';

export type BrowseVideo={id:string;url:string;title:string;thumbnail:string;duration:string;referenceCode:string};
type Page={id:string;provider:string;category:string;search_query:string;page_number:number;page_offset:number;
  status:string;items:string;has_next:boolean;next_offset:number|null;error:string|null;updated_at:number;fetched_at:number|null};
const providers=z.enum(['JableTV','MissAV','SupJav','Hanime1','Huangguo']);
const input=z.object({provider:providers,category:z.string().min(1).max(200),query:z.string().trim().max(120).default(''),
  page:z.number().int().min(1).max(10000).default(1),offset:z.number().int().min(0).max(100000).default(0),refresh:z.boolean().default(false)});
const video=z.object({url:z.string().url().max(2048),title:z.string().trim().min(1).max(200),
  thumbnail:z.string().max(2048).default(''),duration:z.string().max(64).default(''),referenceCode:z.string().max(255).default('')});
const providerHosts:Record<string,string[]>={
  JableTV:['jable.tv','fs1.app','jablet.com','jablet.tv'],MissAV:['missav.ws','missav.ai','missav.live','missav123.com'],
  SupJav:['supjav.com'],Hanime1:['hanime1.me'],Huangguo:['huangguoai.com'],
};
function pageResponse(row:Page){
  return {id:row.id,provider:row.provider,category:row.category,query:row.search_query,page:row.page_number,offset:row.page_offset,
    status:row.status,items:(JSON.parse(row.items) as BrowseVideo[]).map(item=>({...item,referenceCode:inferReferenceCode(item.title,item.url)})),hasNext:row.has_next,nextOffset:row.next_offset,
    error:row.error,updatedAt:row.updated_at};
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
  return !!await env.DB.prepare("SELECT id FROM accounts WHERE enabled=1 AND state='ready' AND repository_id IS NOT NULL LIMIT 1").first();
}
export const browseRoutes=new Hono<ContextEnv>();
browseRoutes.get('/browse/catalog',async c=>c.json({sites:sourceCatalog,workerReady:await workerReady(c.env)}));
browseRoutes.post('/browse/pages',async c=>{
  const value=input.parse(await boundedJson(c.req.raw));
  const site=sourceCatalog.find(site=>site.id===value.provider);
  if(!site?.groups.some(group=>group.targets.some(target=>target.id===value.category)))
    throw new HTTPException(400,{message:'Choose a category from this site.'});
  await browseActivity(c.env);
  const cacheKey=await digest(JSON.stringify([value.provider,value.category,value.query,value.page,value.offset]));
  const existing=await c.env.DB.prepare('SELECT * FROM source_pages WHERE cache_key=?').bind(cacheKey).first<Page>();
  if(existing&&!value.refresh&&existing.status==='ready'&&existing.fetched_at!>now()-600)return c.json({page:pageResponse(existing)});
  if(!await workerReady(c.env))throw new HTTPException(409,{message:'Connect and sync a GitHub worker in Workers to load site videos.'});
  await c.env.DB.prepare(`INSERT INTO source_pages(id,cache_key,provider,category,search_query,page_number,page_offset,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(cache_key) DO UPDATE SET status='queued',claim_hash=NULL,account_id=NULL,
    lease_until=NULL,attempts=0,error=NULL,updated_at=excluded.updated_at
    WHERE source_pages.status<>'queued' AND (source_pages.status<>'running' OR coalesce(source_pages.lease_until,0)<=?)
    AND (?=1 OR source_pages.status<>'ready' OR coalesce(source_pages.fetched_at,0)<=?)`)
    .bind(crypto.randomUUID(),cacheKey,value.provider,value.category,value.query,value.page,value.offset,now(),now(),now(),Number(value.refresh),now()-600).run();
  const row=await c.env.DB.prepare('SELECT * FROM source_pages WHERE cache_key=?').bind(cacheKey).first<Page>();
  return c.json({page:pageResponse(row!)});
});
browseRoutes.get('/browse/pages/:id',async c=>{
  const row=await c.env.DB.prepare('SELECT * FROM source_pages WHERE id=?').bind(c.req.param('id')).first<Page>();
  if(!row)throw new HTTPException(404,{message:'Source page not found.'});
  return c.json({page:pageResponse(row)});
});
browseRoutes.post('/browse/transfers',async c=>{
  const selection=z.object({panelId:jobInput.shape.panelId,quality:jobInput.shape.quality,
    items:z.array(z.object({pageId:z.uuid(),videoId:z.string().regex(/^[a-f0-9]{64}$/)})).min(1).max(50)}).parse(await boundedJson(c.req.raw));
  const pages=(await c.env.DB.prepare('SELECT * FROM source_pages WHERE id=ANY(string_to_array(?,\',\')) AND fetched_at IS NOT NULL')
    .bind([...new Set(selection.items.map(item=>item.pageId))].join(',')).all<Page>()).results;
  const videos=new Map<string,BrowseVideo>();
  for(const item of selection.items){
    const page=pages.find(page=>page.id===item.pageId);
    const found=page&&(JSON.parse(page.items) as BrowseVideo[]).find(video=>video.id===item.videoId);
    if(!found)throw new HTTPException(409,{message:'A selected video changed or is unavailable. Reload its source page and select it again.'});
    videos.set(found.id,found);
  }
  const rows=await Promise.all([...videos.values()].map(async value=>({
    id:crypto.randomUUID(),asset_id:crypto.randomUUID(),upload_id:crypto.randomUUID(),metadata_id:crypto.randomUUID(),
    source_key:await digest(sourceUrl(value.url,c.env)),source_url:value.url,title:value.title,reference_code:inferReferenceCode(value.title,value.url),
  })));
  const payload=JSON.stringify(rows);
  const [panel,,,,jobs]=await c.env.DB.batch([
    c.env.DB.prepare('SELECT id FROM panels WHERE id=? AND enabled=1 FOR SHARE').bind(selection.panelId),
    c.env.DB.prepare(`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,reference_code,panel_id,available_at,created_at,updated_at)
      SELECT v.id,v.asset_id,v.upload_id,v.source_key,v.source_url,?,v.title,v.reference_code,?,?,?,?
      FROM jsonb_to_recordset(?::text::jsonb) AS v(id text,asset_id text,upload_id text,source_key text,source_url text,title text,reference_code text)
      WHERE EXISTS(SELECT 1 FROM panels WHERE id=? AND enabled=1) ON CONFLICT(source_key,quality,panel_id) DO NOTHING`)
      .bind(selection.quality,selection.panelId,now(),now(),now(),payload,selection.panelId),
    c.env.DB.prepare(`INSERT INTO events(job_id,kind,data,dedupe,created_at)
      SELECT j.id,'queued',jsonb_build_object('assetId',j.asset_id,'uploadId',j.upload_id)::text,'created:'||j.id,?
      FROM jobs j JOIN jsonb_to_recordset(?::text::jsonb) AS v(id text) ON j.id=v.id ON CONFLICT(dedupe) DO NOTHING`).bind(now(),payload),
    c.env.DB.prepare(`INSERT INTO metadata_tasks(id,job_id,created_at)
      SELECT v.metadata_id,j.id,? FROM jobs j JOIN jsonb_to_recordset(?::text::jsonb) AS v(id text,metadata_id text) ON j.id=v.id
      WHERE (j.reference_code<>'' OR j.kind='download') AND EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1) ON CONFLICT(job_id) DO NOTHING`).bind(now(),payload),
    c.env.DB.prepare('SELECT * FROM jobs WHERE panel_id=? AND quality=? AND source_key=ANY(string_to_array(?,\',\'))')
      .bind(selection.panelId,selection.quality,rows.map(row=>row.source_key).join(',')),
  ]);
  if(!panel.results.length)throw new HTTPException(409,{message:'Choose a connected, accessible panel.'});
  return c.json({jobs:(jobs.results as unknown as Job[]).map(publicJob)},201);
});

export const browseWorkerRoutes=new Hono<ContextEnv>();
browseWorkerRoutes.post('/browse/claim',async c=>{
  if(c.req.raw.body)await boundedJson(c.req.raw);
  const token=random();
  const result=await c.env.DB.prepare(`WITH priority AS (SELECT
      (SELECT coalesce(sum(max_workers),0) FROM accounts WHERE enabled=1 AND state='ready'
        AND repository_id IS NOT NULL AND github_id IS NOT NULL)=1
      AND EXISTS(SELECT 1 FROM jobs WHERE
        (status='queued' AND (available_at<=? OR stage='processing' AND available_at<=?) AND attempts<max_attempts) OR
        (status='running' AND (lease_until>=? OR attempts<max_attempts))) AS files),
    claimed AS (UPDATE source_pages SET status='running',claim_hash=?,account_id=?,lease_until=?,attempts=attempts+1,updated_at=?,run_id=?
    WHERE NOT (SELECT files FROM priority) AND id=(SELECT id FROM source_pages WHERE attempts<3 AND (status='queued' OR (status='running' AND lease_until<?))
    ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING id,provider,category,search_query,page_number,page_offset),
    presence AS (UPDATE worker_credentials SET last_seen=?,last_activity=CASE WHEN EXISTS(SELECT 1 FROM claimed) THEN ? ELSE last_activity END
      WHERE hash=? AND (last_seen<? OR EXISTS(SELECT 1 FROM claimed)) RETURNING hash)
    SELECT (SELECT jsonb_build_object('id',id,'provider',provider,'category',category,'query',search_query,'page',page_number,'offset',page_offset,'claimToken',?::text) FROM claimed) AS task,
      CASE WHEN (SELECT files FROM priority) AND NOT EXISTS(SELECT 1 FROM source_pages
        WHERE status='running' AND account_id=? AND run_id IS NOT DISTINCT FROM ? AND lease_until>?)
        THEN ? ELSE (SELECT active_until FROM browse_runtime WHERE id=1) END AS "idleUntil"`)
    .bind(now(),now()+90,now(),await digest(token),c.get('account'),now()+180,now(),c.get('workerRun'),now(),now(),now(),c.get('credential'),now()-10,token,
      c.get('account'),c.get('workerRun'),now(),now()).first<{task:unknown;idleUntil:number}>();
  return c.json(result);
});
browseWorkerRoutes.post('/browse/:id/result',async c=>{
  const result=z.object({claimToken:z.string().length(43),items:z.array(video).max(100),hasNext:z.boolean(),
    nextOffset:z.number().int().min(1).max(100000).nullable().default(null),error:z.string().max(200).optional()}).parse(await boundedJson(c.req.raw,256000));
  const hash=await digest(result.claimToken);
  const page=await c.env.DB.prepare("SELECT * FROM source_pages WHERE id=? AND status='running' AND account_id=? AND claim_hash=? AND lease_until>?")
    .bind(c.req.param('id'),c.get('account'),hash,now()).first<Page>();
  if(!page)throw new HTTPException(409,{message:'This source-page claim expired.'});
  if(result.nextOffset!==null&&result.nextOffset<=page.page_offset)throw new HTTPException(400,{message:'Invalid source page continuation.'});
  const found=new Map<string,BrowseVideo>();
  for(const item of result.items){
    const url=sourceUrl(item.url,c.env),host=new URL(url).hostname.replace(/^www\./,'');
    if(!providerHosts[page.provider].includes(host))throw new HTTPException(400,{message:'A listed video belongs to a different site.'});
    const id=await digest(url);
    found.set(id,{...item,id,url,thumbnail:thumbnail(item.thumbnail)});
  }
  const changed=await c.env.DB.prepare(`UPDATE source_pages SET status=?,items=CASE WHEN ?=1 THEN items ELSE ? END,
    fetched_at=CASE WHEN ?=1 THEN fetched_at ELSE ? END,has_next=CASE WHEN ?=1 THEN has_next ELSE ? END,
    next_offset=CASE WHEN ?=1 THEN next_offset ELSE ?::integer END,error=?,claim_hash=NULL,lease_until=NULL,updated_at=?
    WHERE id=? AND status='running' AND account_id=? AND claim_hash=? AND lease_until>?`)
    .bind(result.error?'failed':'ready',Number(!!result.error),JSON.stringify([...found.values()]),Number(!!result.error),now(),
      Number(!!result.error),result.hasNext||result.nextOffset!==null,Number(!!result.error),result.nextOffset,result.error??null,now(),page.id,c.get('account'),hash,now()).run();
  if(!changed.meta.changes)throw new HTTPException(409,{message:'This source-page claim expired.'});
  return c.json({ok:true});
});
