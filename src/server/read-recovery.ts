const retryableReads=new Set(['/api/auth/status','/api/connections','/api/overview','/api/jobs','/api/watchers']);

// Only named local read endpoints may be repeated after a fast socket failure.
// OAuth callbacks, arbitrary SELECT functions, uploads and writes are excluded.
export async function readWithRecovery(request:Request,send:(request:Request)=>Promise<Response>,clock=()=>performance.now()){
  const started=clock(),response=await send(request);
  if(request.method!=='GET'||!retryableReads.has(new URL(request.url).pathname)||request.signal.aborted||
    response.status!==503||response.headers.get('X-Flow-Read-Retry')!=='1'||clock()-started>=4000)return response;
  await response.body?.cancel().catch(()=>{});
  return send(request);
}
