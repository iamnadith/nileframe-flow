import {Hono} from 'hono';
import {z} from 'zod';
import {boundedJson,now} from './security';
import type {ContextEnv,Env} from './types';

export const metadataPreferenceRoutes=new Hono<ContextEnv>();
metadataPreferenceRoutes.get('/metadata/preferences',async c=>{
  const enabled=await c.env.DB.prepare('SELECT auto_fetch_new FROM metadata_preferences WHERE id=1').first<number>('auto_fetch_new');
  return c.json({autoFetchNew:enabled!==0});
});
metadataPreferenceRoutes.put('/metadata/preferences',async c=>{
  const input=z.object({autoFetchNew:z.boolean()}).strict().parse(await boundedJson(c.req.raw));
  await c.env.DB.prepare('INSERT INTO metadata_preferences(id,auto_fetch_new) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET auto_fetch_new=excluded.auto_fetch_new').bind(Number(input.autoFetchNew)).run();
  if(input.autoFetchNew)await queueMissingInitialMetadata(c.env);
  return c.json(input);
});

// Automatic collection is enabled by default and honors a later opt-out.
// Existing fetched tasks stay settled; only never-requested work can be queued.
export async function queueInitialMetadata(env:Env,jobId:string){
  return env.DB.prepare(`INSERT INTO metadata_tasks(id,job_id,created_at)
    SELECT ?,j.id,? FROM jobs j WHERE j.id=? AND (j.reference_code<>'' OR j.kind='download') AND j.panel_deleted_at=0 AND j.metadata_version=0 AND NOT EXISTS(SELECT 1 FROM metadata_candidates c WHERE c.job_id=j.id) AND j.status NOT IN ('cancelled','cancel_requested')
    AND EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1)
    ON CONFLICT(job_id) DO UPDATE SET status='queued',require_review=0,provider_scope=NULL,error=NULL,next_retry_at=0,created_at=excluded.created_at
    WHERE metadata_tasks.status='not_requested' AND metadata_tasks.claim_hash IS NULL`).bind(crypto.randomUUID(),now(),jobId).run();
}

// Enabling automation also catches genuinely missing work without refetching
// an existing candidate or reviving a settled task. Never-requested work can start.
export async function queueMissingInitialMetadata(env:Env,limit=50){
  const size=Number.isFinite(limit)?Math.max(1,Math.min(1000,Math.trunc(limit))):50;
  return env.DB.prepare(`INSERT INTO metadata_tasks(id,job_id,created_at,require_review)
    SELECT gen_random_uuid()::text,j.id,?,0 FROM jobs j LEFT JOIN metadata_tasks t ON t.job_id=j.id
    WHERE j.panel_deleted_at=0 AND j.metadata_version=0 AND NOT EXISTS(SELECT 1 FROM metadata_candidates c WHERE c.job_id=j.id) AND j.status NOT IN ('cancelled','cancel_requested')
    AND (j.reference_code<>'' OR j.kind='download')
    AND EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1)
    AND (t.job_id IS NULL OR t.status='not_requested' AND t.claim_hash IS NULL)
    ORDER BY j.created_at,j.id LIMIT ?
    ON CONFLICT(job_id) DO UPDATE SET status='queued',require_review=0,provider_scope=NULL,error=NULL,next_retry_at=0,created_at=excluded.created_at
    WHERE metadata_tasks.status='not_requested' AND metadata_tasks.claim_hash IS NULL`).bind(now(),size).run();
}
