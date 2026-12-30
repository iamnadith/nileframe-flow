import { z } from 'zod';
import type { Env } from './types';
import { externalJson, origin } from './security';
import { DashboardAuthorizationError, dashboardTokens } from './dashboard-credentials';
import { memberAuthorization } from './dashboard-access';

export { DashboardAuthorizationError, dashboardTokens, getSettings, getSettingsRecord, saveSettings, settingsInput } from './dashboard-credentials';

export async function syncPanels(env: Env, connectionId: string) {
  const grant=await env.DB.prepare('SELECT flow_grant_id FROM connections WHERE id=?')
    .bind(connectionId).first<string>('flow_grant_id');
  if(grant){
    const current=await memberAuthorization(env,connectionId,grant);
    if(!current)throw new DashboardAuthorizationError();
    return current.member.panels.length;
  }
  const {token,dashboard}=await dashboardTokens(env,connectionId);
  const result=await externalJson(dashboard+'/api/v1/panels',{headers:{authorization:'Bearer '+token}});
  const shape=z.object({panels:z.array(z.object({id:z.uuid(),name:z.string().max(200),origin:z.string().url(),role:z.string()})).max(1000)}).parse(result);
  const statements=[env.DB.prepare('UPDATE panels SET enabled=0 WHERE connection_id=?').bind(connectionId)];
  for(const panel of shape.panels) {
    statements.push(env.DB.prepare(`INSERT INTO panels(id,connection_id,name,origin,installation_id,role,enabled) VALUES(?,?,?,?,?,?,1)
      ON CONFLICT(connection_id,installation_id) DO UPDATE SET name=excluded.name,origin=excluded.origin,role=excluded.role,enabled=1`)
      .bind(connectionId+':'+panel.id,connectionId,panel.name,origin(panel.origin,env),panel.id,panel.role));
  }
  await env.DB.batch(statements);
  return shape.panels.length;
}
// An operator's source-only metadata lookup can run offline. Delegated work
// always needs an enabled panel and connection, including source-only work.
function eligiblePanel(kind:'transfer'|'scan'|'lookup'){
  return `(${kind==='lookup'?'issuer.flow_grant_id IS NULL OR ':''}target.enabled=1 AND issuer.status='connected')`;
}

// Dispatch demand, idle probes and claims must agree on eligibility.
export function workerPanelEnabled(kind:'transfer'|'scan'|'lookup'){
  const owner={transfer:'jobs',scan:'watchers',lookup:'j'}[kind];
  return `EXISTS (
    SELECT 1 FROM panels target JOIN connections issuer ON issuer.id=target.connection_id
    WHERE target.id=${owner}.panel_id AND ${eligiblePanel(kind)}
  )`;
}

// A background worker can run after the person has signed out. Resolve the
// current panel and the token that Dashboard checked in the same operation.
export async function panelAuthorization(env:Env,panelId:string,kind:'transfer'|'scan'|'lookup'='transfer'){
  const panel=await env.DB.prepare(`SELECT target.connection_id,target.installation_id,target.origin,issuer.flow_grant_id
    FROM panels target JOIN connections issuer ON issuer.id=target.connection_id
    WHERE target.id=? AND ${eligiblePanel(kind)}`).bind(panelId)
    .first<{connection_id:string;installation_id:string;origin:string;flow_grant_id:string|null}>();
  if(!panel)throw new DashboardAuthorizationError('This destination is unavailable. Sync the connection and select an accessible panel.');
  if(!panel.flow_grant_id)return {panel,token:null};
  const current=await memberAuthorization(env,panel.connection_id,panel.flow_grant_id);
  const permitted=current?.member.panels.find(item=>item.id===panelId&&item.installation_id===panel.installation_id);
  if(!current||!permitted)throw new DashboardAuthorizationError('This panel is no longer available to this Flow account.');
  return {panel:{...panel,origin:permitted.origin},token:current.token};
}

export async function destination(env: Env, panelId: string) {
  const {panel,token}=await panelAuthorization(env,panelId);
  return {url:panel.origin,installationId:panel.installation_id,
    token:token??(await dashboardTokens(env,panel.connection_id)).token};
}
