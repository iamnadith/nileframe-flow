const retryableReads=new Set(['/api/auth/status','/api/connections','/api/overview','/api/jobs','/api/watchers','/api/browse/runner','/api/browse/catalog','/api/library/videos','/api/metadata/preferences']);

// Only named local read endpoints may be repeated after a bounded database failure.
// OAuth callbacks, arbitrary SELECT functions, uploads and writes are excluded.
export async function readWithRecovery(request:Request,send:(request:Request)=>Promise<Response>,clock=()=>performance.now()){
  const started=clock(),response=await send(request);
  const path=new URL(request.url).pathname,reason=response.headers.get('X-Flow-Read-Retry');
  const safe=retryableReads.has(path)||/^\/api\/browse\/pages\/[0-9a-f-]{36}$/i.test(path);
  const deadline=10000;
  if(request.method!=='GET'||!safe||request.signal.aborted||
    response.status!==503||!['1','timeout'].includes(reason??'')||clock()-started>=deadline)return response;
  await response.body?.cancel().catch(()=>{});
  return send(request);
}
