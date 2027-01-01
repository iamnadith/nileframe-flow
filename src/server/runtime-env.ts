import {database} from './database';
import type {Env} from './types';

type RuntimeDatabase={url:string;db:ReturnType<typeof database>};
const runtime=globalThis as typeof globalThis&{__nileframeFlowDatabase?:RuntimeDatabase};

// Instrumentation and route bundles share one process-local pool, including
// during development reloads. Never create another pool on each scheduler tick.
export function getRuntimeEnv():Env|null{
  const {DATABASE_URL,SETUP_KEY,ENCRYPTION_KEY,PUBLIC_ORIGIN,NILEFRAME_DASHBOARD_URL,
    GITHUB_CLIENT_ID,GITHUB_CLIENT_SECRET,ALLOW_LOOPBACK,AUTH_RESEND_KEY,AUTH_EMAIL_FROM,
    AUTH_GOOGLE_ID,AUTH_GOOGLE_SECRET}=process.env;
  if(!DATABASE_URL||!SETUP_KEY||!ENCRYPTION_KEY||!PUBLIC_ORIGIN)return null;
  if(runtime.__nileframeFlowDatabase&&runtime.__nileframeFlowDatabase.url!==DATABASE_URL)
    throw Error('Restart Flow after changing its database configuration.');
  runtime.__nileframeFlowDatabase??={url:DATABASE_URL,db:database(DATABASE_URL,4)};
  return {DB:runtime.__nileframeFlowDatabase.db,SETUP_KEY,ENCRYPTION_KEY,PUBLIC_ORIGIN,NILEFRAME_DASHBOARD_URL,
    GITHUB_CLIENT_ID,GITHUB_CLIENT_SECRET,ALLOW_LOOPBACK,AUTH_RESEND_KEY,AUTH_EMAIL_FROM,
    AUTH_GOOGLE_ID,AUTH_GOOGLE_SECRET};
}
