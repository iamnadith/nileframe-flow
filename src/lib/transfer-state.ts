type State={status:string;stage:string;media_id:string|null;error?:string|null};
export const isTransferComplete=(job:State)=>!!job.media_id&&['registered','processing','completed'].includes(job.stage)||job.status==='completed';
export const hasTransferAttention=(job:State)=>job.status!=='cancelled'&&!!(job.error||['failed','blocked'].includes(job.status));
export function transferGroup(job:State){
  if(job.status==='cancelled')return 'cancelled';
  if(isTransferComplete(job))return 'completed';
  if(hasTransferAttention(job))return 'attention';
  if(['paused','pause_requested'].includes(job.status))return 'paused';
  return job.status==='running'||job.stage!=='queued'?'active':'queued';
}
export const isTransferPending=(job:State)=>job.status!=='cancelled'&&!isTransferComplete(job);
