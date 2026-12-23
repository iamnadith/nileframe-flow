import {authorizePanel} from './uploads';
import {now} from './security';
import type {Env} from './types';

// Only the panel's live authenticated session can resume approval-blocked jobs.
// The reservation prevents parallel tabs/hosts from repeating the same check.
export async function reconcilePanelAccess(env:Env){
  const started=now(),lease=crypto.randomUUID();
  const panels=(await env.DB.prepare(`UPDATE panels SET access_checked_at=?,access_lease_id=?,access_lease_until=?
    WHERE id IN (SELECT p.id FROM panels p
      WHERE p.access_checked_at<=? AND p.access_lease_until<=? AND p.enabled=1 AND EXISTS(
        SELECT 1 FROM jobs j WHERE j.panel_id=p.id AND j.status IN ('blocked','failed') AND j.error='panel_approval_required')
      ORDER BY p.access_checked_at,p.id LIMIT 4 FOR UPDATE OF p SKIP LOCKED)
    RETURNING id AS panel_id`).bind(started,lease,started+60,started-30,started).all<{panel_id:string}>()).results;
  const recovered=await Promise.all(panels.map(async panel=>{
    try{const result=await authorizePanel(env,panel.panel_id);return result.authorized?result.recoveredJobs:0;}
    catch{return 0;}
    finally{await env.DB.prepare('UPDATE panels SET access_lease_id=NULL,access_lease_until=0 WHERE id=? AND access_lease_id=?').bind(panel.panel_id,lease).run();}
  }));
  return recovered.reduce((sum,count)=>sum+count,0);
}
