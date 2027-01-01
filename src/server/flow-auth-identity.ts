import {now} from './security';
import type {Env} from './types';

// Execute inside the same transaction as the verified identity reconnect.
// The unique email index rejects cross-account collisions and rolls back the
// whole reconnect; credentials are never transferred between subjects.
export function syncFlowAuthIdentity(env:Env,connectionId:string,email:string){
  const address=email.trim().toLowerCase(),time=now();
  return [
    env.DB.prepare(`DELETE FROM flow_auth_challenges WHERE connection_id=? AND EXISTS(
      SELECT 1 FROM flow_auth_accounts WHERE connection_id=? AND email<>?)`).bind(connectionId,connectionId,address),
    env.DB.prepare(`DELETE FROM sessions WHERE dashboard_connection=? AND EXISTS(
      SELECT 1 FROM flow_auth_accounts WHERE connection_id=? AND email<>?)`).bind(connectionId,connectionId,address),
    env.DB.prepare(`INSERT INTO flow_auth_accounts(connection_id,email,created_at,updated_at) VALUES(?,?,?,?)
      ON CONFLICT(connection_id) DO UPDATE SET email=excluded.email,
      password_hash=CASE WHEN flow_auth_accounts.email=excluded.email THEN flow_auth_accounts.password_hash END,
      salt=CASE WHEN flow_auth_accounts.email=excluded.email THEN flow_auth_accounts.salt END,
      email_verified_at=CASE WHEN flow_auth_accounts.email=excluded.email THEN flow_auth_accounts.email_verified_at END,
      last_email_at=CASE WHEN flow_auth_accounts.email=excluded.email THEN flow_auth_accounts.last_email_at END,
      updated_at=excluded.updated_at
      WHERE flow_auth_accounts.email<>excluded.email`).bind(connectionId,address,time,time),
  ];
}
