type State={status:string;stage:string;media_id:string|null;error?:string|null};
export function transferGroup(job:State){
  if(job.status==='cancelled')return 'cancelled';
  if(job.error||['failed','blocked'].includes(job.status))return 'attention';
  if(job.media_id&&['registered','processing','completed'].includes(job.stage)||job.status==='completed')return 'completed';
  if(['paused','pause_requested'].includes(job.status))return 'paused';
  return job.status==='running'||job.stage!=='queued'?'active':'queued';
}
export const isTransferPending=(job:State)=>!['completed','cancelled'].includes(transferGroup(job));
