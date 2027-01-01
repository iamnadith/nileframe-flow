import {z} from 'zod';
import {HTTPException} from 'hono/http-exception';
import type {DashboardMember} from '../lib/flow-access';
import {dashboardTokens,DashboardAuthorizationError,getSettings} from './dashboard-credentials';
import {resumeConnectionJobs} from './connection-recovery';
import {digest,origin,unseal} from './security';
import type {FlowSession} from './sessions';
import type {Env} from './types';

const liveAccess=z.object({
  issuer:z.string(),clientId:z.string(),subject:z.string().min(1).max(512),grantId:z.uuid(),
  name:z.string().min(1).max(512),email:z.string().nullable(),panelMode:z.enum(['selected','all']).optional(),
  installationOwner:z.boolean().optional(),
  panels:z.array(z.object({
    id:z.uuid(),name:z.string().min(1).max(200),origin:z.string(),role:z.enum(['admin','superadmin']),
    verificationRequired:z.boolean().optional(),
    methods:z.object({
      signIn:z.array(z.enum(['Password','Google','Email','Passkey'])).max(4),
      verification:z.array(z.enum(['Email','SMS','Authenticator','Passkey'])).max(4),
    }).nullish(),
  })).min(1).max(1000),
});
export type LiveAccess=z.infer<typeof liveAccess>;
function unavailable():never{
  throw new HTTPException(503,{message:'Dashboard could not verify panel access. Retry when the connection is available.'});
}
export async function dashboardAccess(env:Env,issuer:string,clientId:string,token:string){
  let response:Response;
  try{
    response=await fetch(issuer+'/api/v1/flow/access',{headers:{authorization:'Bearer '+token},
      redirect:'error',signal:AbortSignal.timeout(10000),cache:'no-store'});
  }catch{unavailable();}
  if(response.status===401||response.status===403)return null;
  if(!response.ok)unavailable();
  const raw=await response.text();
  if(raw.length>1_000_000)unavailable();
  const checked=liveAccess.safeParse(JSON.parse(raw));
  if(!checked.success||checked.data.issuer!==issuer||checked.data.clientId!==clientId)unavailable();
  const data=checked.data;
  if(new Set(data.panels.map(p=>p.id)).size!==data.panels.length)unavailable();
  for(const panel of data.panels)panel.origin=origin(panel.origin,env);
  return data;
}

export function memberFrom(data:LiveAccess,connectionId:string):DashboardMember{
  return {name:data.name,email:data.email,dashboard:data.issuer,connectionId,panelMode:data.panelMode,installationOwner:data.installationOwner===true,panels:data.panels.map(panel=>({
    ...panel,id:connectionId+':'+panel.id,installation_id:panel.id,enabled:1,connection_id:connectionId,
  }))};
}

// Only the current grant may update its catalog. Keep the same row IDs and
// foreign keys for removed panels and avoid rewriting an unchanged inventory.
export async function memberCatalog(env:Env,connectionId:string,data:LiveAccess){
  // Account method labels are live, display-only information. Keep them out
  // of the persistent panel inventory and avoid writes for method changes.
  const inventory=data.panels.map(({id,name,origin,role})=>({id,name,origin,role}));
  const hash=await digest(JSON.stringify([data.name,inventory]));
  const statement=env.DB.prepare(`WITH permitted AS (
    UPDATE connections SET flow_catalog_hash=?,name=?
    WHERE id=? AND flow_grant_id=? AND status='connected' AND flow_catalog_hash IS DISTINCT FROM ? RETURNING id
  ), incoming AS (
    SELECT permitted.id AS connection_id,p.*
    FROM permitted CROSS JOIN jsonb_to_recordset(?::jsonb) AS p(id text,name text,origin text,role text)
  ), withdrawn AS (
    UPDATE panels SET enabled=0 WHERE connection_id IN (SELECT id FROM permitted)
      AND enabled=1 AND installation_id NOT IN (SELECT id FROM incoming)
  )
  INSERT INTO panels(id,connection_id,name,origin,installation_id,role,enabled)
    SELECT connection_id||':'||id,connection_id,name,origin,id,role,1 FROM incoming
    ON CONFLICT(connection_id,installation_id) DO UPDATE SET
      name=excluded.name,origin=excluded.origin,role=excluded.role,enabled=1`)
    .bind(hash,data.name,connectionId,data.grantId,hash,JSON.stringify(inventory));
  return {hash,statement};
}

type Binding={subject:string;dashboard:string;flow_grant_id:string;flow_client_id:string;flow_catalog_hash:string|null;display_name:string|null};
async function resolveMember(env:Env,connectionId:string,grantId:string){
  const binding=await env.DB.prepare(`SELECT c.subject,c.dashboard,c.flow_grant_id,c.flow_client_id,c.flow_catalog_hash,a.display_name
    FROM connections c LEFT JOIN flow_auth_accounts a ON a.connection_id=c.id
    WHERE c.id=? AND c.flow_grant_id=? AND c.status='connected'`).bind(connectionId,grantId).first<Binding>();
  if(!binding)return null;
  let access:LiveAccess|null,credential:string;
  try{
    const {token,dashboard}=await dashboardTokens(env,connectionId);
    credential=token;
    access=await dashboardAccess(env,dashboard,binding.flow_client_id,token);
  }catch(error){
    if(error instanceof DashboardAuthorizationError)return null;
    throw error;
  }
  if(!access||access.subject!==binding.subject||access.grantId!==grantId){
    await env.DB.batch([
      env.DB.prepare("UPDATE connections SET status='reauthorize',flow_catalog_hash=NULL WHERE id=? AND flow_grant_id=? AND status='connected'").bind(connectionId,grantId),
      env.DB.prepare('UPDATE panels SET enabled=0 WHERE connection_id=? AND EXISTS(SELECT 1 FROM connections WHERE id=? AND flow_grant_id=?)').bind(connectionId,connectionId,grantId),
    ]);
    return null;
  }
  const catalog=await memberCatalog(env,connectionId,access);
  if(catalog.hash!==binding.flow_catalog_hash){
    await catalog.statement.run();
  }
  // Reconcile stale transfer authorization state even when Dashboard returns
  // the same panel catalog. A previous failed claim can leave a job blocked
  // after the user has already restored access to that exact panel.
  await resumeConnectionJobs(env,connectionId);
  const member=memberFrom(access,connectionId);
  if(binding.display_name)member.name=binding.display_name;
  return {member,token:credential};
}

// Collapse simultaneous requests for a single grant. A subsequent request
// always asks Dashboard again, including after revocation or demotion.
type Authorization=ReturnType<typeof resolveMember>;
const pending=new WeakMap<Env['DB'],Map<string,Authorization>>();
export async function sessionMember(env:Env,session:FlowSession){
  const {dashboard_connection:id,dashboard_grant:grant}=session;
  if(!id||!grant)return null;
  return (await memberAuthorization(env,id,grant))?.member??null;
}

export async function memberAuthorization(env:Env,id:string,grant:string){
  const current=pending.get(env.DB)??new Map<string,Authorization>();
  pending.set(env.DB,current);
  const key=id+':'+grant;
  let work=current.get(key);
  if(!work){
    work=resolveMember(env,id,grant).finally(()=>current.delete(key));
    current.set(key,work);
  }
  const member=await work;
  // Keep a current account's expired authorization session available only for
  // the middleware's explicit reconnect/remove routes. Replaced or removed
  // grants are terminal and must lose their sessions entirely.
  if(!member)await env.DB.prepare(`DELETE FROM sessions WHERE dashboard_connection=? AND dashboard_grant=?
    AND NOT EXISTS(SELECT 1 FROM connections WHERE id=? AND flow_grant_id=? AND status<>'removed')`)
    .bind(id,grant,id,grant).run();
  return member;
}

// Serialize replacement even for a first sign-in, when there is no row to lock.
// Return the previous credentials inside the same transaction for revocation.
export function connectionReplacement(env:Env,id:string){
  return [
    env.DB.prepare('SELECT pg_advisory_xact_lock(731643,hashtext(?))').bind(id),
    env.DB.prepare('SELECT dashboard,tokens,flow_grant_id FROM connections WHERE id=? FOR UPDATE').bind(id),
  ];
}

export async function revokeConnectionToken(env:Env,id:string,dashboard:string,encrypted:string){
  const settings=await getSettings(env);
  if(!encrypted||settings?.dashboard!==dashboard||!settings.clientId||!settings.clientSecret)return false;
  const tokens=await unseal<{access_token:string;refresh_token?:string}>(env,encrypted,'connection:'+id);
  return revokeDashboardToken(dashboard,settings.clientId,settings.clientSecret,tokens.refresh_token??tokens.access_token);
}

export async function revokeDashboardToken(dashboard:string,clientId:string,clientSecret:string,token:string){
  const response=await fetch(dashboard+'/api/v1/oauth/revoke',{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
    headers:{'Content-Type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({client_id:clientId,client_secret:clientSecret,token}),
  });
  return response.ok;
}
