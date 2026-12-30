import {pollRevision} from './polling';
import {Hono} from 'hono';
import {z} from 'zod';
import type {ContextEnv} from './types';
import {nonContentTagKeys,tagKey} from '../lib/metadata-tags';
import {panelScope} from './member-routes';

const input=z.object({q:z.string().trim().max(200).default(''),tag:z.string().max(255).default(''),performer:z.string().max(255).default(''),studio:z.string().max(255).default(''),year:z.string().regex(/^(?:\d{4})?$/).default(''),panel:z.string().max(255).default(''),status:z.string().max(80).default(''),sort:z.enum(['updated_desc','title_asc','reference_asc','year_desc']).default('updated_desc'),page:z.coerce.number().int().min(1).max(10000).default(1),limit:z.coerce.number().int().min(1).max(100).default(30)});
export const metadataVideoRoutes=new Hono<ContextEnv>();
metadataVideoRoutes.get('/library/videos',async c=>{
  const scope=panelScope(c,'j.panel_id');
  const filter=input.parse(c.req.query()),values:(string|number)[]=[JSON.stringify(nonContentTagKeys)],where:string[]=[];
  const add=(clause:string,value:string|number)=>{where.push(clause);values.push(value);};
  if(filter.q)add("(title ILIKE ? ESCAPE '!' OR reference_code ILIKE ? ESCAPE '!' OR studio ILIKE ? ESCAPE '!' OR EXISTS(SELECT 1 FROM unnest(performers||tags) value WHERE value ILIKE ? ESCAPE '!'))",'%'+filter.q.replaceAll('!','!!').replaceAll('%','!%').replaceAll('_','!_')+'%');
  if(filter.q){const value=values[1];values.push(value,value,value);}
  if(filter.tag)add('?=ANY(tag_keys)',tagKey(filter.tag));
  if(filter.performer)add('?=ANY(performers)',filter.performer);
  if(filter.studio)add('studio=?',filter.studio);
  if(filter.year)add('release_year=?',Number(filter.year));
  if(filter.panel)add('panel_id=?',filter.panel);
  if(filter.status)add('status=?',filter.status);
  const order={updated_desc:'updated_at DESC,id',title_asc:'lower(title),id',reference_asc:'lower(reference_code),id',year_desc:'release_year DESC NULLS LAST,id'}[filter.sort];
  const sql=`WITH policy AS (SELECT ARRAY(SELECT jsonb_array_elements_text(?::text::jsonb)) excluded),raw_catalog AS MATERIALIZED (
    SELECT j.id,j.asset_id,j.upload_id,j.media_id,j.panel_id,p.name AS panel_name,j.reference_code,
      CASE WHEN jsonb_typeof(m.value#>'{patch,title}')='string' AND length(m.value#>>'{patch,title}') BETWEEN 1 AND 255 THEN m.value#>>'{patch,title}' ELSE j.title END AS title,
      CASE WHEN jsonb_typeof(m.value#>'{patch,studio}')='string' THEN left(m.value#>>'{patch,studio}',255) ELSE '' END AS studio,
      ARRAY(SELECT left(value#>>'{}',80) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(m.value#>'{patch,performers}')='array' THEN m.value#>'{patch,performers}' ELSE '[]'::jsonb END) value WHERE jsonb_typeof(value)='string' LIMIT 128) AS performers,
      ARRAY(SELECT left(value#>>'{}',255) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(m.value#>'{patch,tags}')='array' THEN m.value#>'{patch,tags}' ELSE '[]'::jsonb END) value WHERE jsonb_typeof(value)='string' LIMIT 256) AS raw_tags,
      coalesce(m.value->>'automatic','false')='true' AS automatic,
      CASE WHEN m.value#>>'{projectData,releaseDate}' ~ '^\\d{4}-' THEN left(m.value#>>'{projectData,releaseDate}',4)::integer END AS release_year,
      j.status,j.stage,j.metadata_status,j.updated_at
    FROM jobs j JOIN panels p ON p.id=j.panel_id
    CROSS JOIN LATERAL(SELECT CASE WHEN j.metadata IS JSON OBJECT THEN j.metadata::jsonb ELSE '{}'::jsonb END AS value) m WHERE j.panel_deleted_at=0 ${scope.sql}
  ),tag_values AS MATERIALIZED (
    SELECT r.id,r.automatic,trim(label) label,
      trim(regexp_replace(regexp_replace(regexp_replace(lower(normalize(label,NFKC)),'[\u2010-\u2015\u2212]','-','g'),'[[:space:]]+',' ','g'),'[[:space:]]*-[[:space:]]*','-','g')) tag_key,
      regexp_replace(lower(normalize(label,NFKC)),'[[:space:]_.\u30fb-]+','','g') policy_key
    FROM raw_catalog r CROSS JOIN LATERAL unnest(r.raw_tags) label WHERE trim(label)<>''
  ),clean_tags AS MATERIALIZED (
    SELECT t.* FROM tag_values t CROSS JOIN policy p WHERE NOT t.automatic OR
      (NOT(t.policy_key=ANY(p.excluded)) AND t.policy_key !~ '^(([0-9]{2,4}){0,1}\u5e74\u4ee3|(19|20)[0-9]{2}s)\\((dod|bod)\\)$')
  ),tag_labels AS(SELECT tag_key,min(label COLLATE "C") label FROM clean_tags GROUP BY tag_key),catalog AS MATERIALIZED (
    SELECT r.*,ARRAY(SELECT DISTINCT l.label FROM clean_tags t JOIN tag_labels l USING(tag_key) WHERE t.id=r.id ORDER BY l.label) tags,
      ARRAY(SELECT DISTINCT t.tag_key FROM clean_tags t WHERE t.id=r.id) tag_keys FROM raw_catalog r
  ),filtered AS(SELECT * FROM catalog ${where.length?'WHERE '+where.join(' AND '):''}),page AS(SELECT * FROM filtered ORDER BY ${order} LIMIT ? OFFSET ?)
  SELECT jsonb_build_object('videos',coalesce((SELECT jsonb_agg(jsonb_build_object('jobId',id,'assetId',asset_id,'uploadId',upload_id,'mediaId',media_id,'panelId',panel_id,'panelName',panel_name,'referenceCode',reference_code,'title',title,'performers',performers,'studio',studio,'tags',tags,'releaseYear',release_year,'status',status,'stage',stage,'metadataStatus',metadata_status,'updatedAt',updated_at)) FROM page),'[]'::jsonb),
    'total',(SELECT count(*) FROM filtered),'page',?::integer,'pageSize',?::integer,
    'facets',jsonb_build_object(
      'tags',coalesce((SELECT jsonb_agg(value) FROM(SELECT DISTINCT unnest(tags) AS value FROM catalog ORDER BY value LIMIT 500) f),'[]'::jsonb),
      'performers',coalesce((SELECT jsonb_agg(value) FROM(SELECT DISTINCT unnest(performers) AS value FROM catalog ORDER BY value LIMIT 500) f),'[]'::jsonb),
      'studios',coalesce((SELECT jsonb_agg(studio) FROM(SELECT DISTINCT studio FROM catalog WHERE studio<>'' ORDER BY studio LIMIT 500) f),'[]'::jsonb),
      'years',coalesce((SELECT jsonb_agg(value) FROM(SELECT DISTINCT release_year::text AS value FROM catalog WHERE release_year IS NOT NULL ORDER BY value DESC LIMIT 100) f),'[]'::jsonb),
      'panels',coalesce((SELECT jsonb_agg(jsonb_build_object('id',panel_id,'name',panel_name)) FROM(SELECT DISTINCT panel_id,panel_name FROM catalog ORDER BY panel_name,panel_id LIMIT 500) f),'[]'::jsonb),
      'statuses',coalesce((SELECT jsonb_agg(status) FROM(SELECT DISTINCT status FROM catalog ORDER BY status LIMIT 30) f),'[]'::jsonb))) AS result`;
  const revision=pollRevision(c.req.query('revision'));
  values.splice(1,0,...scope.values);
  const query=c.env.DB.prepare(sql).bind(...values,filter.limit,(filter.page-1)*filter.limit,filter.page,filter.limit);
  if(revision===undefined)return c.json(await query.first('result'));
  const snapshot=await query.poll(revision).first<{revision:string;payload:{result:Record<string,unknown>}[]|null}>();
  return c.json({revision:snapshot!.revision,...(snapshot!.payload?.[0].result??{unchanged:true})});
});
