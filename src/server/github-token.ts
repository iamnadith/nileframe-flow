import {HTTPException} from 'hono/http-exception';
import type {Env} from './types';
import type {Account,GitHubUser} from './github-oauth';
import {now,random,seal,unseal} from './security';

export class GitHubAuthenticationError extends HTTPException {
  constructor(message='GitHub authorization expired or was revoked. Reconnect this account.'){super(409,{message});}
}
export class GitHubTransientError extends HTTPException {
  constructor(){super(502,{message:'GitHub authorization could not be refreshed. Retry shortly.'});}
}
export type TokenGrant={access_token?:string;refresh_token?:string;expires_in?:number;refresh_token_expires_in?:number;scope?:string;error?:string};
type TokenEnvelope={version:1;accessToken:string;refreshToken?:string;expiresAt?:number;refreshExpiresAt?:number;scope?:string;clientId?:string;pendingValidation?:boolean};
export function tokenEnvelope(grant:TokenGrant,clientId?:string):TokenEnvelope {
  if(!grant.access_token)throw new GitHubTransientError();
  const expiry=(seconds:unknown)=>typeof seconds==='number'&&Number.isFinite(seconds)&&seconds>0?now()+Math.floor(seconds):undefined;
  return {version:1,clientId,accessToken:grant.access_token,refreshToken:grant.refresh_token,
    expiresAt:expiry(grant.expires_in),refreshExpiresAt:expiry(grant.refresh_token_expires_in),scope:grant.scope};
}
type Verify=(token:string,scope?:string)=>Promise<GitHubUser>;
// The encrypted token itself is the generation/CAS key. A reconnect or removal
// invalidates an in-flight refresh even when it reuses the same account ID.
export async function accountAccess(env:Env,account:Account,verify:Verify,rejected?:string):Promise<string>{
  const deadline=Date.now()+22000;
  while(Date.now()<deadline){
    const row=await env.DB.prepare('SELECT token,state,github_id FROM accounts WHERE id=?').bind(account.id).first<Account>();
    if(!row?.token||row.state==='removed')throw new GitHubAuthenticationError();
    const raw=await unseal<string|TokenEnvelope>(env,row.token,'github:'+account.id);
    const grant:TokenEnvelope=typeof raw==='string'?{version:1,accessToken:raw}:raw;
    if(grant.version!==1||typeof grant.accessToken!=='string')throw new GitHubAuthenticationError();
    account.token=row.token;account.access=grant.pendingValidation?undefined:grant.accessToken;
    if(grant.clientId&&grant.clientId!==env.GITHUB_CLIENT_ID)throw new GitHubAuthenticationError('The GitHub OAuth App changed. Reconnect this account.');
    const forced=rejected===grant.accessToken;
    if(!grant.pendingValidation&&!forced&&(!grant.expiresAt||grant.expiresAt>now()+60))return grant.accessToken;
    if(!grant.pendingValidation&&(!grant.refreshToken||grant.refreshExpiresAt!==undefined&&grant.refreshExpiresAt<=now()))throw new GitHubAuthenticationError();
    if(!env.GITHUB_CLIENT_ID||!env.GITHUB_CLIENT_SECRET)throw new GitHubTransientError();
    const key=random();
    const locked=await env.DB.prepare(`UPDATE accounts SET token_refresh_key=?,token_refresh_until=?
      WHERE id=? AND token=? AND state!='removed' AND (token_refresh_until IS NULL OR token_refresh_until<?) RETURNING id`)
      .bind(key,now()+60,account.id,row.token,now()).first();
    if(!locked){await new Promise(resolve=>setTimeout(resolve,100));continue;}
    try{
      let envelope=grant;
      if(!grant.pendingValidation){
        let response:Response;
        try{response=await fetch('https://github.com/login/oauth/access_token',{method:'POST',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(15000),
          headers:{accept:'application/json','Content-Type':'application/json'},body:JSON.stringify({client_id:env.GITHUB_CLIENT_ID,
            client_secret:env.GITHUB_CLIENT_SECRET,grant_type:'refresh_token',refresh_token:grant.refreshToken})});}
        catch{throw new GitHubTransientError();}
        if(response.status>=500||response.status===429)throw new GitHubTransientError();
        let next:TokenGrant;
        try{next=await response.json() as TokenGrant;}catch{throw new GitHubTransientError();}
        if(next.error){
          if(['bad_refresh_token','invalid_grant','expired_token','invalid_refresh_token'].includes(next.error))throw new GitHubAuthenticationError();
          throw new GitHubTransientError();
        }
        if(!response.ok)throw new GitHubTransientError();
        envelope=tokenEnvelope(next,env.GITHUB_CLIENT_ID);
        // Rotating refresh grants must include their replacement refresh token.
        if(!envelope.refreshToken)throw new GitHubTransientError();
        envelope.scope??=grant.scope;
        envelope.pendingValidation=true;
        const pending=await seal(env,envelope,'github:'+account.id);
        const staged=await env.DB.prepare(`UPDATE accounts SET token=? WHERE id=? AND token=? AND token_refresh_key=? AND state!='removed' RETURNING id`)
          .bind(pending,account.id,row.token,key).first();
        if(!staged)continue;
        row.token=pending;account.token=pending;
      }
      const user=await verify(envelope.accessToken,envelope.scope);
      if(String(user.id)!==row.github_id)throw new GitHubAuthenticationError('GitHub refreshed a different account. Reconnect this account.');
      envelope.pendingValidation=false;
      const encrypted=await seal(env,envelope,'github:'+account.id);
      const saved=await env.DB.prepare(`UPDATE accounts SET token=?,token_refresh_key=NULL,token_refresh_until=NULL
        WHERE id=? AND token=? AND token_refresh_key=? AND state!='removed' RETURNING id`)
        .bind(encrypted,account.id,row.token,key).first();
      if(saved){account.token=encrypted;account.access=envelope.accessToken;return envelope.accessToken;}
      // A concurrent reconnect wins. Reload it rather than using the rotated grant.
    }finally{
      await env.DB.prepare('UPDATE accounts SET token_refresh_key=NULL,token_refresh_until=NULL WHERE id=? AND token_refresh_key=?')
        .bind(account.id,key).run();
    }
  }
  throw new GitHubTransientError();
}
