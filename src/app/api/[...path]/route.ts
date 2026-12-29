import { after } from 'next/server';
import { app,maintain } from '@/server/index';
import {getRuntimeEnv} from '@/server/runtime-env';
import { pool } from '@/server/github-pool';
import {indexMetadata,indexPendingMetadata} from '@/server/metadata-library';
import {replaceRetiredRunner} from '@/server/runner-retirement';
import {backgroundChecks} from '@/server/background-checks';
import {wakeWorkerPool} from '@/server/worker-wakeup';
import {readWithRecovery} from '@/server/read-recovery';

export const runtime='nodejs';
export const maxDuration=120;

async function handle(request:Request) {
  const env=getRuntimeEnv();
  if(!env)
    return Response.json({error:'Missing Flow server configuration.'},{status:503});
  const response=await readWithRecovery(request,async input=>app.fetch(input,env));
  const path=new URL(request.url).pathname;
  if(response.ok&&path==='/api/browse/runner'&&response.headers.get('X-Flow-Browse-Pending')==='1')after(async()=>{
    try{await wakeWorkerPool(env);}catch{console.warn('Pending browser reconciliation deferred.');}
  });
  if(response.status===302&&['/api/github/callback','/api/connect/callback'].includes(path)){
    const target=response.headers.get('location');
    const result=target?new URL(target,request.url).searchParams:null;
    if(path==='/api/github/callback'?result?.get('github')==='connected':result?.get('connected')==='1')after(async()=>{
      try{await maintain(env);await pool(env,'auto');}catch{console.warn('Worker dispatch after connection deferred.');}
    });
  }
  if(response.ok&&request.method==='GET'&&['/api/jobs','/api/overview','/api/library','/api/library/videos','/api/worker/work-state'].includes(path))after(async()=>{
    try{await backgroundChecks.access(env);}catch{console.warn('Panel access refresh deferred.');}
    try{await backgroundChecks.processing(env);}catch{console.warn('Processing status refresh deferred.');}
    try{await backgroundChecks.wake(env);}catch{console.warn('Worker dispatch refresh deferred.');}
  });
  const workChanged=request.method==='POST'&&/^\/api\/(server-workers|connections\/[^/]+\/sync|browse\/(pages|categories|quality|details|transfers|runner)|panels\/[^/]+\/authorize|jobs(?:\/[^/]+\/(?:control|reference-code|metadata(?:\/(?:approve|enrich))?))?|watcher-configurations(?:\/[^/]+\/control)?|watchers\/[^/]+\/control|uploads\/[^/]+\/completion|github\/accounts\/[^/]+\/(control|provision))$/.test(path);
  const watcherEdited=request.method==='PUT'&&/^\/api\/watcher-configurations\/[^/]+$/.test(path);
  const accountRemoved=request.method==='DELETE'&&/^\/api\/github\/accounts\/[^/]+$/.test(path);
  const groupsChanged=request.method==='PUT'&&/^\/api\/panels\/[^/]+\/metadata-groups$/.test(path);
  if(response.ok&&(workChanged||watcherEdited||accountRemoved||groupsChanged)){
    after(async()=>{
      try{await maintain(env);await pool(env,'auto');await indexPendingMetadata(env,5);}
      catch{console.warn('Worker pool check deferred. See Workers for account status.');}
    });
  }
  if(response.ok&&!workChanged){
    const retiredAccount=response.headers.get('X-Flow-Retired-Account'),retiredRun=response.headers.get('X-Flow-Retired-Run');
    if((path==='/api/worker/retire'||path==='/api/worker/work-state'||path==='/api/worker/browse/claim')&&retiredAccount&&retiredRun)after(async()=>{
      try{await replaceRetiredRunner(env,retiredAccount,retiredRun);}catch{console.warn('Worker replacement deferred to the scheduled pool check.');}
    });
    const checkpoint=response.headers.get('X-Flow-Index-Media')==='1'&&path.match(/^\/api\/worker\/jobs\/([^/]+)\/checkpoint$/);
    if(checkpoint||request.method==='GET'&&path==='/api/library')after(async()=>{
      try{if(checkpoint)await indexMetadata(env,checkpoint[1]);else await indexPendingMetadata(env,25);}
      catch{console.warn('Metadata library indexing deferred');}
    });
  }
  return response;
}
export {handle as GET,handle as POST,handle as PUT,handle as PATCH,handle as DELETE};
