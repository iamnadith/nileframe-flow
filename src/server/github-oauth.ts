import { HTTPException } from 'hono/http-exception';
import type { Context } from 'hono';
import type { ContextEnv,Env } from './types';
import { digest,now,random,seal,unseal } from './security';

export type Account={
  id:string; state:string; login:string; repository:string|null; repository_id:string|null; branch:string;
  enabled:number; max_workers:number; github_id:string; token:string; workflow_sha:string;
  visibility:string; runs:string; access?:string;
};
export const source='iamnadith/nileframe-flow';
export const sourceId='1504166396';
export const configured=(env:Env)=>!!(env.GITHUB_CLIENT_ID&&env.GITHUB_CLIENT_SECRET);
export function conflict(message:string):never{throw new HTTPException(409,{message});}

async function api(token:string,path:string,method='GET',body?:unknown,allow404=false):Promise<any>{
  const response=await fetch('https://api.github.com'+path,{method,headers:{
    authorization:'Bearer '+token,accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28',
    'User-Agent':'Nileframe-Flow','Content-Type':'application/json'
  },body:body?JSON.stringify(body):undefined,redirect:'manual',signal:AbortSignal.timeout(15000)});
  if(response.status===404&&allow404)return null;
  if(!response.ok){
    if(response.status===401||response.status===403)conflict('Check the GitHub OAuth authorization, repository permissions and rate limits.');
    if(response.status===422)conflict('GitHub rejected this operation. Check the fork network and Actions settings, then sync again.');
    throw new HTTPException(502,{message:'GitHub returned '+response.status+'. Retry synchronization.'});
  }
  return response.status===204?null:response.json();
}
export async function github(env:Env,account:Account,path:string,method='GET',body?:unknown,allow404=false){
  if(!account.token)conflict('Reconnect this account through GitHub.');
  account.access??=await unseal<string>(env,account.token,'github:'+account.id);
  return api(account.access!,path,method,body,allow404);
}

type Ctx=Context<ContextEnv>;
export async function connectGitHub(c:Ctx){
  if(!configured(c.env))conflict('Configure the GitHub OAuth client first.');
  const state=random(),verifier=random();
  const challenge=btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier)))))
    .replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
  await c.env.DB.prepare('INSERT INTO github_states VALUES(?,?,?,?)')
    .bind(await digest(state),c.get('session'),verifier,now()+600).run();
  const params=new URLSearchParams({client_id:c.env.GITHUB_CLIENT_ID!,redirect_uri:c.env.PUBLIC_ORIGIN+'/api/github/callback',
    scope:'repo workflow',state,code_challenge:challenge,code_challenge_method:'S256'});
  params.set('prompt','select_account');
  return c.redirect('https://github.com/login/oauth/authorize?'+params);
}
export async function callback(c:Ctx,provision:(env:Env,account:Account)=>Promise<unknown>){
  const state=await c.env.DB.prepare('DELETE FROM github_states WHERE hash=? AND session_hash=? AND expires_at>? RETURNING *')
    .bind(await digest(c.req.query('state')??''),c.get('session'),now()).first<{verifier:string}>();
  if(!state)conflict('This connection request expired. Start again in Workers.');
  const code=c.req.query('code');
  if(!code)return c.redirect('/?view=workers&github=cancelled');
  const response=await fetch('https://github.com/login/oauth/access_token',{method:'POST',
    headers:{accept:'application/json','Content-Type':'application/json'},redirect:'error',signal:AbortSignal.timeout(15000),
    body:JSON.stringify({client_id:c.env.GITHUB_CLIENT_ID,client_secret:c.env.GITHUB_CLIENT_SECRET,code,code_verifier:state.verifier,
      redirect_uri:c.env.PUBLIC_ORIGIN+'/api/github/callback'})});
  const token=response.ok?(await response.json() as {access_token?:string}).access_token:null;
  if(!token)conflict('GitHub authorization failed. Reconnect the account.');
  const user=await api(token,'/user');
  if(!Number.isSafeInteger(user.id)||!/^[a-z0-9-]+$/i.test(user.login))conflict('Invalid GitHub account.');
  const previous=await c.env.DB.prepare('SELECT * FROM accounts WHERE github_id=? OR lower(login)=lower(?) ORDER BY github_id NULLS LAST LIMIT 1')
    .bind(String(user.id),user.login).first<Account>();
  if(previous?.github_id&&previous.github_id!==String(user.id))conflict('This username belongs to a different GitHub identity.');
  const id=previous?.id??crypto.randomUUID();
  const account=await c.env.DB.prepare(`INSERT INTO accounts(id,login,github_id,token,updated_at) VALUES(?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET login=excluded.login,github_id=excluded.github_id,token=excluded.token,
    enabled=CASE WHEN accounts.state='reconnect' THEN 1 ELSE accounts.enabled END,updated_at=excluded.updated_at
    WHERE accounts.github_id IS NULL OR accounts.github_id=excluded.github_id RETURNING *`)
    .bind(id,user.login,String(user.id),await seal(c.env,token,'github:'+id),now()).first<Account>();
  if(!account)conflict('Reconnect the GitHub account.');
  try{await provision(c.env,{...account,access:token});}
  catch{return c.redirect('/?view=workers&github=retry');}
  return c.redirect('/?view=workers&github=connected');
}
