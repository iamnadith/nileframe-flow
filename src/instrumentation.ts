export async function register(){
  if(process.env.NEXT_RUNTIME==='nodejs'&&process.env.NEXT_PHASE!=='phase-production-build'&&!process.env.VERCEL){
    const [{startWorkerScheduler},{getRuntimeEnv}]=await Promise.all([
      import('./server/worker-scheduler'),import('./server/runtime-env'),
    ]);
    startWorkerScheduler(getRuntimeEnv);
  }
}
