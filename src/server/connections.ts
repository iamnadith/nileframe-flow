import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import type { Env } from './types';
import { externalJson, now, origin, random, seal, unseal } from './security';

export const settingsInput = z.object({ dashboard: z.string().url(), clientId: z.string().regex(/^nf_client_[a-f0-9]{32}$/).optional(),
  clientSecret: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(), instanceId: z.uuid().optional() });
type Settings = z.infer<typeof settingsInput> & {instanceId:string};
type Tokens = { access_token: string; refresh_token?: string; expires_in: number };
export async function getSettings(env: Env): Promise<Settings | null> {
  let row=await env.DB.prepare('SELECT value FROM settings WHERE id=1').first<{value:string}>();
  if(!row && env.NILEFRAME_DASHBOARD_URL) {
    const value={dashboard:origin(env.NILEFRAME_DASHBOARD_URL,env),instanceId:crypto.randomUUID()};
    await env.DB.prepare('INSERT INTO settings(id,value,updated_at) VALUES(1,?,?) ON CONFLICT(id) DO NOTHING').bind(await seal(env,value,'settings'),now()).run();
    row=await env.DB.prepare('SELECT value FROM settings WHERE id=1').first<{value:string}>();
  }
  if(!row) return null;
  const saved=await unseal<Settings>(env,row.value,'settings');
  const configured=env.NILEFRAME_DASHBOARD_URL?origin(env.NILEFRAME_DASHBOARD_URL,env):saved.dashboard;
  return configured===saved.dashboard?saved:{dashboard:configured,instanceId:saved.instanceId};
}
export async function saveSettings(env: Env, input: z.infer<typeof settingsInput>) {
  const old=await getSettings(env); const value={...input,instanceId:old?.instanceId??input.instanceId??crypto.randomUUID(),dashboard:origin(env.NILEFRAME_DASHBOARD_URL||input.dashboard,env)};
  if(value.clientId===undefined&&old?.dashboard===value.dashboard)value.clientId=old.clientId;
  if(!value.clientSecret && old && old.clientId===value.clientId && old.dashboard===value.dashboard) value.clientSecret=old.clientSecret;
  await env.DB.prepare('INSERT INTO settings(id,value,updated_at) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at')
    .bind(await seal(env,value,'settings'),now()).run();
}
export async function dashboardTokens(env: Env, id: string): Promise<{ token: string; dashboard: string }> {
  for(let attempt=0;attempt<45;attempt++) {
    const row=await env.DB.prepare('SELECT * FROM connections WHERE id=?').bind(id).first<{dashboard:string;tokens:string;expires_at:number;status:string}>();
    if(!row || row.status!=='connected') throw new HTTPException(409,{message:'Reconnect this Nileframe Dashboard account.'});
    const configured=await getSettings(env);
    if(!configured || configured.dashboard!==row.dashboard) throw new HTTPException(409,{message:'The Dashboard domain changed. Reconnect; existing media destinations remain bound to the previous issuer.'});
    const tokens=await unseal<Tokens>(env,row.tokens,'connection:'+id);
    if(row.expires_at>now()+60) return {token:tokens.access_token,dashboard:row.dashboard};
    const lock=random();
    const acquired=await env.DB.prepare('UPDATE connections SET refresh_lock=?,refresh_until=? WHERE id=? AND (refresh_until IS NULL OR refresh_until<?) AND tokens=?')
      .bind(lock,now()+30,id,now(),row.tokens).run();
    if(!acquired.meta.changes) { await new Promise(resolve=>setTimeout(resolve,100));continue; }
    try {
      const settings=await getSettings(env);
      if(!settings || settings.dashboard!==row.dashboard || !tokens.refresh_token) throw Error('Reconnect');
      const refreshed=await externalJson(row.dashboard+'/api/v1/oauth/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},
        body:new URLSearchParams({grant_type:'refresh_token',client_id:settings.clientId!,client_secret:settings.clientSecret!,refresh_token:tokens.refresh_token})}) as Tokens;
      if(!refreshed.access_token || !refreshed.refresh_token) throw Error('Invalid token response');
      await env.DB.prepare('UPDATE connections SET tokens=?,expires_at=?,refresh_lock=NULL,refresh_until=NULL WHERE id=? AND refresh_lock=?')
        .bind(await seal(env,refreshed,'connection:'+id),now()+refreshed.expires_in,id,lock).run();
      return {token:refreshed.access_token,dashboard:row.dashboard};
    } catch {
      // An uncertain refresh response cannot safely be replayed; rotation may
      // already have consumed it. Require explicit authorization to recover.
      await env.DB.prepare("UPDATE connections SET status='reauthorize',refresh_lock=NULL,refresh_until=NULL WHERE id=? AND refresh_lock=?").bind(id,lock).run();
      throw new HTTPException(409,{message:'Dashboard authorization expired or was interrupted. Reconnect the account.'});
    }
  }
  throw new HTTPException(503,{message:'Dashboard authorization is refreshing. Retry shortly.'});
}
export async function syncPanels(env: Env, connectionId: string) {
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
export async function destination(env: Env, panelId: string) {
  const panel=await env.DB.prepare('SELECT * FROM panels WHERE id=? AND enabled=1').bind(panelId)
    .first<{connection_id:string;installation_id:string;origin:string;name:string}>();
  if(!panel) throw new HTTPException(409,{message:'This destination panel is unavailable. Sync the connection and select an accessible panel.'});
  const {token}=await dashboardTokens(env,panel.connection_id);
  return {url:panel.origin,installationId:panel.installation_id,token};
}
