import {pool} from './github-pool';
import {maintain} from './maintenance';
import {now} from './security';
import type {Env} from './types';

// Deployments/migrations and completed consent can leave due work without a
// running probe. Workspace polling wakes demand-based dispatch after response.
export async function wakeWorkerPool(env:Env){
  const checked=await env.DB.prepare('UPDATE pool_lock SET auto_checked_at=? WHERE id=1 AND auto_checked_at<=? RETURNING id').bind(now(),now()-30).first();
  if(!checked)return;
  await maintain(env);await pool(env,'auto');
}
