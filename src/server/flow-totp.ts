import {Secret,TOTP} from 'otpauth';
import {randomBytes} from 'node:crypto';
import {now,seal,unseal,stableToken} from './security';
import type {Env} from './types';

export const newAuthenticatorSecret=()=>new Secret({size:20}).base32;
export function flowAuthenticator(secret:string,email:string){
  return new TOTP({issuer:'Nileframe Flow',label:email,secret:Secret.fromBase32(secret),algorithm:'SHA1',digits:6,period:30});
}
// Match Media Panel/Dashboard's single adjacent step and persist the exact
// accepted counter so the same code cannot be used concurrently or replayed.
export function authenticatorCounter(secret:string,code:string,previous:number|null,timestamp=Date.now()){
  if(!/^\d{6}$/.test(code))return null;
  const delta=flowAuthenticator(secret,'Flow').validate({token:code,timestamp,window:1});
  if(delta===null)return null;
  const counter=Math.floor(timestamp/30000)+delta;
  return previous!==null&&counter<=previous?null:counter;
}

export async function consumeAuthenticator(env:Env,connectionId:string,code:string){
  if(/^[a-f0-9]{4}(?:-[a-f0-9]{4}){7}$/i.test(code)){
    const hash=await stableToken(env,'flow-totp-recovery',connectionId+':'+code.toLowerCase());
    const used=await env.DB.prepare(`UPDATE flow_auth_accounts SET totp_recovery=totp_recovery-?,updated_at=?
      WHERE connection_id=? AND totp_secret IS NOT NULL AND totp_recovery @> jsonb_build_array(?::text)`)
      .bind(hash,now(),connectionId,hash).run();
    return used.meta.changes===1;
  }
  const row=await env.DB.prepare(`SELECT totp_secret,totp_counter FROM flow_auth_accounts
    WHERE connection_id=? AND totp_secret IS NOT NULL`).bind(connectionId)
    .first<{totp_secret:string;totp_counter:number|null}>();
  if(!row)return false;
  const secret=await unseal<{secret:string}>(env,row.totp_secret,'flow-totp:'+connectionId);
  const counter=authenticatorCounter(secret.secret,code,row.totp_counter);
  if(counter===null)return false;
  const used=await env.DB.prepare(`UPDATE flow_auth_accounts SET totp_counter=?,updated_at=?
    WHERE connection_id=? AND totp_secret=? AND (totp_counter IS NULL OR totp_counter<?)`)
    .bind(counter,now(),connectionId,row.totp_secret,counter).run();
  return used.meta.changes===1;
}

export async function prepareAuthenticator(env:Env,connectionId:string,email:string){
  const secret=newAuthenticatorSecret();
  const encrypted=await seal(env,{secret},'flow-totp:'+connectionId);
  const saved=await env.DB.prepare(`UPDATE flow_auth_accounts SET totp_pending=?,totp_pending_until=?
    WHERE connection_id=? AND totp_secret IS NULL`).bind(encrypted,now()+600,connectionId).run();
  if(!saved.meta.changes)throw new Error('Authenticator setup is unavailable for this account.');
  return {secret,uri:flowAuthenticator(secret,email).toString()};
}

export async function enableAuthenticator(env:Env,id:string,code:string){
  const row=await env.DB.prepare(`SELECT totp_pending FROM flow_auth_accounts
    WHERE connection_id=? AND totp_secret IS NULL AND totp_pending_until>?`).bind(id,now()).first<{totp_pending:string|null}>();
  if(!row?.totp_pending)return null;
  const {secret}=await unseal<{secret:string}>(env,row.totp_pending,'flow-totp:'+id);
  const counter=authenticatorCounter(secret,code,null);
  if(counter===null)return null;
  const codes=Array.from({length:8},()=>randomBytes(16).toString('hex').match(/.{4}/g)!.join('-'));
  const hashes=await Promise.all(codes.map(code=>stableToken(env,'flow-totp-recovery',id+':'+code)));
  const enabled=await env.DB.prepare(`UPDATE flow_auth_accounts SET totp_secret=totp_pending,totp_counter=?,
    totp_recovery=?::jsonb,totp_pending=NULL,totp_pending_until=NULL WHERE connection_id=? AND totp_secret IS NULL
    AND totp_pending=? AND totp_pending_until>?`).bind(counter,JSON.stringify(hashes),id,row.totp_pending,now()).run();
  return enabled.meta.changes===1?codes:null;
}
