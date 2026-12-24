import {Hono} from 'hono';
import {z} from 'zod';
import {boundedJson,now} from './security';
import type {ContextEnv,Env} from './types';

export const metadataPreferenceRoutes=new Hono<ContextEnv>();
metadataPreferenceRoutes.get('/metadata/preferences',async c=>{
  const enabled=await c.env.DB.prepare('SELECT auto_fetch_new FROM metadata_preferences WHERE id=1').first<number>('auto_fetch_new');
  return c.json({autoFetchNew:enabled===1});
});
metadataPreferenceRoutes.put('/metadata/preferences',async c=>{
  const input=z.object({autoFetchNew:z.boolean()}).strict().parse(await boundedJson(c.req.raw));
  await c.env.DB.prepare('UPDATE metadata_preferences SET auto_fetch_new=? WHERE id=1').bind(Number(input.autoFetchNew)).run();
  return c.json(input);
});

// A code identifies media, but is not itself consent to dispatch a lookup.
// Only explicit opt-in schedules initial lookups; this never resets an existing task.
export async function queueInitialMetadata(env:Env,jobId:string){
  return env.DB.prepare(`INSERT INTO metadata_tasks(id,job_id,created_at)
    SELECT ?,j.id,? FROM jobs j WHERE j.id=? AND (j.reference_code<>'' OR j.kind='download') AND j.panel_deleted_at=0
    AND EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1)
    ON CONFLICT(job_id) DO NOTHING`).bind(crypto.randomUUID(),now(),jobId).run();
}
