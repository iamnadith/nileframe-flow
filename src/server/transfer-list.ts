import {pollRevision,pollRows} from './polling';
import type {Context} from 'hono';
import {z} from 'zod';
import type {ContextEnv} from './types';
import {metadataPublicStatusSql} from './metadata-scope';
import {panelScope} from './member-routes';

// Keep the queue's grouping identical to lib/transfer-state: registration ends
// the transfer even when processing or metadata work continues in Media Panel.
const complete="((j.media_id IS NOT NULL AND j.stage IN ('registered','processing','completed')) OR j.status='completed')";
const attention="(j.status<>'cancelled' AND (nullif(j.error,'') IS NOT NULL OR j.status IN ('failed','blocked')))";
const group=`CASE WHEN j.status='cancelled' THEN 'cancelled' WHEN ${complete} THEN 'completed' WHEN ${attention} THEN 'attention' WHEN j.status IN ('paused','pause_requested') THEN 'paused' WHEN j.status='running' OR j.stage<>'queued' THEN 'active' ELSE 'queued' END`;
const pending=`(j.status<>'cancelled' AND NOT ${complete})`;
const parameters=z.object({configurationId:z.uuid().optional(),page:z.coerce.number().int().min(1).max(100000).default(1),
  pageSize:z.coerce.number().pipe(z.union([z.literal(25),z.literal(50),z.literal(100)])).default(25),
  status:z.enum(['all','pending','active','queued','attention','paused','completed','cancelled']).default('all'),
  search:z.string().trim().max(200).default('')});
export async function transferList(c:Context<ContextEnv>){
  const input=parameters.parse(c.req.query());
  const allowed=panelScope(c,'j.panel_id');
  const scope='j.panel_deleted_at=0'+allowed.sql+(input.configurationId?' AND EXISTS(SELECT 1 FROM transfer_configuration_jobs membership WHERE membership.job_id=j.id AND membership.configuration_id=?)':'');
  const scopeValues=[...allowed.values,...(input.configurationId?[input.configurationId]:[])];
  const filters=[scope],values=[...scopeValues];
  if(input.status!=='all')filters.push(input.status==='pending'?pending:input.status==='attention'?attention:`(${group})='${input.status}'`);
  if(input.search){filters.push("strpos(lower(concat_ws(' ',j.title,j.reference_code,j.media_id,j.id,j.asset_id,j.upload_id,j.metadata::jsonb #>> '{patch,title}')),lower(?))>0");values.push(input.search);}
  const where=filters.join(' AND ');
  const revision=pollRevision(c.req.query('revision'));
  const [counts,total,files]=await c.env.DB.batch([
    c.env.DB.prepare(`SELECT count(*)::int AS total,count(*) FILTER(WHERE ${pending})::int AS pending,count(*) FILTER(WHERE ${attention})::int AS attention,count(*) FILTER(WHERE (${group})='active')::int AS active,count(*) FILTER(WHERE (${group})='queued')::int AS queued,count(*) FILTER(WHERE (${group})='paused')::int AS paused,count(*) FILTER(WHERE (${group})='completed')::int AS completed,count(*) FILTER(WHERE (${group})='cancelled')::int AS cancelled FROM jobs j WHERE ${scope}`).bind(...scopeValues),
    c.env.DB.prepare(`SELECT count(*)::int AS total FROM jobs j WHERE ${where}`).bind(...values),
    c.env.DB.prepare(`SELECT j.id,j.asset_id,j.upload_id,j.title,CASE WHEN j.metadata_status IN ('approved','synced','partial','conflict') THEN nullif(j.metadata::jsonb #>> '{patch,title}','') ELSE NULL END AS metadata_title,j.source_url,j.quality,j.reference_code,j.panel_id,j.status,j.stage,j.bytes,j.uploaded_bytes,j.total_bytes,j.segments_done,j.segments_total,j.media_id,j.metadata_status,j.error,j.updated_at,j.created_at,${metadataPublicStatusSql('t.status')} AS lookup_status FROM jobs j LEFT JOIN metadata_tasks t ON t.job_id=j.id WHERE ${where} ORDER BY j.created_at DESC,j.id LIMIT ? OFFSET ?`).bind(...values,input.pageSize,(input.page-1)*input.pageSize).poll(revision),
  ]);
  return c.json({...pollRows(files.results,revision),total:total.results[0]?.total??0,counts:counts.results[0],page:input.page,pageSize:input.pageSize});
}
