import { after } from 'next/server';
import { app,maintain } from '@/server/index';
import { database } from '@/server/database';
import { pool } from '@/server/github-pool';
import type { Env } from '@/server/types';

export const runtime='nodejs';
export const maxDuration=120;
let db:ReturnType<typeof database>|undefined;

async function handle(request:Request) {
  const {DATABASE_URL,SETUP_KEY,ENCRYPTION_KEY,PUBLIC_ORIGIN,NILEFRAME_DASHBOARD_URL,
    GITHUB_CLIENT_ID,GITHUB_CLIENT_SECRET,ALLOW_LOOPBACK}=process.env;
  if(!DATABASE_URL||!SETUP_KEY||!ENCRYPTION_KEY||!PUBLIC_ORIGIN)
    return Response.json({error:'Missing Flow server configuration.'},{status:503});
  db??=database(DATABASE_URL,4);
  const env:Env={DB:db,SETUP_KEY,ENCRYPTION_KEY,PUBLIC_ORIGIN,NILEFRAME_DASHBOARD_URL,
    GITHUB_CLIENT_ID,GITHUB_CLIENT_SECRET,ALLOW_LOOPBACK};
  const response=await app.fetch(request,env);
  const path=new URL(request.url).pathname;
  const workChanged=request.method==='POST'&&/^\/api\/(browse\/(pages|transfers)|jobs(?:\/[^/]+\/(?:control|reference-code|metadata(?:\/(?:approve|enrich))?))?|watchers\/[^/]+\/control|uploads\/[^/]+\/completion|github\/accounts\/[^/]+\/(control|provision))$/.test(path);
  const accountRemoved=request.method==='DELETE'&&/^\/api\/github\/accounts\/[^/]+$/.test(path);
  if(response.ok&&(workChanged||accountRemoved)){
    after(async()=>{
      try{await maintain(env);await pool(env,'auto');}
      catch{console.warn('Worker pool check deferred. See Workers for account status.');}
    });
  }
  return response;
}
export {handle as GET,handle as POST,handle as PUT,handle as PATCH,handle as DELETE};
