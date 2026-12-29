import { HTTPException } from 'hono/http-exception';
import type { Context } from 'hono';
import type { ContextEnv,Env } from './types';
import { digest,now,random,seal,unseal } from './security';
import {accountAccess,GitHubAuthenticationError,tokenEnvelope,type TokenGrant} from './github-token';

export type Account={
  id:string; state:string; login:string; repository:string|null; repository_id:string|null; branch:string;
  enabled:number; max_workers:number; github_id:string; token:string; workflow_sha:string; worker_version:string;
  visibility:string; runs:string; last_error:string|null; access?:string;
  capacity_protocol?:number;capacity_checked_at?:number|null;runner_slots?:number;
};
export type GitHubUser={id:number;login:string};
export type GitHubRepository={
  id:number;owner:GitHubUser;full_name:string;default_branch:string;private:boolean;fork:boolean;archived:boolean;disabled:boolean;
  source?:{id:number};parent?:{id:number};
};
export type GitHubRun={id:number;status:string;display_title?:string;html_url:string;run_attempt:number;path?:string;head_sha?:string;head_branch?:string;event?:string;created_at?:string};
export type GitHubContent={content:string};
export const source='iamnadith/nileframe-flow';
export const sourceId='1504166396';
export const configured=(env:Env)=>!!(env.GITHUB_CLIENT_ID&&env.GITHUB_CLIENT_SECRET);
export function conflict(message:string):never{throw new HTTPException(409,{message});}

class GrantError extends GitHubAuthenticationError {
  constructor(readonly reason:'scope'|'wrong-app',message:string){super(message);}
}
function checkGrant(token:string,scope:string|null){
  if(token.startsWith('ghu_')||token.startsWith('ghs_'))
    throw new GrantError('wrong-app','These credentials belong to a GitHub App. Set GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET from an OAuth App, redeploy, then reconnect.');
  if(scope===null)return;
  const granted=new Set(scope.split(/[,\s]+/));
  const missing=['repo','workflow'].filter(name=>!granted.has(name));
  if(missing.length)throw new GrantError('scope','GitHub OAuth permission missing: '+missing.join(', ')+'. Reconnect and approve both repo and workflow.');
}

function operation(path:string,method:string){
  if(path==='/user')return 'read the authorized account';
  if(path==='/user/repos')return 'create a repository';
  if(path.includes('/forks'))return method==='POST'?'create a worker fork':'list worker forks';
  if(path.endsWith('/merge-upstream'))return 'sync the worker fork with the Flow source';
  if(path.endsWith('/flow-worker.yml/enable'))return 'enable the worker workflow';
  if(path.endsWith('/flow-worker.yml/disable'))return 'disable the worker workflow';
  if(path.endsWith('/flow-worker.yml'))return 'read the worker workflow';
  if(path.includes('/actions/permissions'))return method==='PUT'?'enable Actions':'read Actions settings';
  if(path.includes('/dispatches'))return 'dispatch the worker';
  if(path.includes('/runs'))return 'check Actions runs';
  if(path.includes('/actions/'))return 'verify or enable the workflow';
  if(path.includes('/git/')&&method!=='GET')return 'publish the worker files';
  if(path.includes('/contents/'))return 'verify worker files';
  return 'read repository details';
}

async function api<T>(token:string,path:string,method='GET',body?:unknown,allow404=false,scope?:string):Promise<T|null>{
  checkGrant(token,null);
  const step=operation(path,method);
  let response:Response;
  try{response=await fetch('https://api.github.com'+path,{method,cache:'no-store',headers:{
    authorization:'Bearer '+token,accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28',
    'User-Agent':'Nileframe-Flow','Content-Type':'application/json'
  },body:body?JSON.stringify(body):undefined,redirect:'manual',signal:AbortSignal.timeout(15000)});}
  catch{throw new HTTPException(502,{message:'GitHub connection interrupted while trying to '+step+'. Retry shortly.'});}
  if(response.status===401)throw new GitHubAuthenticationError('GitHub rejected the token while trying to '+step+' (401). Reconnect this account.');
  if(response.status===429||response.status===403&&(response.headers.get('x-ratelimit-remaining')==='0'||response.headers.has('retry-after')))
    conflict('GitHub rate-limited the request to '+step+'. Wait before retrying.');
  if(response.status===403&&response.headers.has('x-github-sso'))
    conflict('GitHub requires organization SSO authorization to '+step+'. Authorize the OAuth App for your organization.');
  const granted=response.headers.get('x-oauth-scopes')??scope;
  if(path==='/user'&&response.ok&&granted===undefined)conflict('GitHub did not confirm the OAuth scopes. Use an OAuth App with repo and workflow access.');
  if(response.ok||response.status===403)checkGrant(token,granted??null);
  if(response.status===404&&allow404)return null;
  if(response.status===409&&path.endsWith('/merge-upstream'))
    conflict('GitHub found an upstream sync conflict. Resolve the fork conflict before dispatch; Flow did not overwrite it.');
  if(!response.ok){
    if(response.status===403)conflict('GitHub denied permission to '+step+' (403). Check account access and repository Actions policies.');
    if(response.status===422)conflict('GitHub rejected the request to '+step+' (422). Check the fork network and Actions settings, then sync again.');
    throw new HTTPException(502,{message:'GitHub returned '+response.status+' while trying to '+step+'. Retry synchronization.'});
  }
  const text=await response.text();
  return text?JSON.parse(text):null;
}
export function github<T>(env:Env,account:Account,path:string,method?:string,body?:unknown,allow404?:false):Promise<T>;
export function github<T>(env:Env,account:Account,path:string,method:string,body:unknown,allow404:true):Promise<T|null>;
export async function github<T>(env:Env,account:Account,path:string,method='GET',body?:unknown,allow404=false):Promise<T|null>{
  if(!account.token)conflict('Reconnect this account through GitHub.');
  const verify=async(token:string,scope?:string)=>(await api<GitHubUser>(token,'/user','GET',undefined,false,scope))!;
  const access=await accountAccess(env,account,verify);
  try{return await api<T>(access,path,method,body,allow404);}
  catch(error){
    if(!(error instanceof GitHubAuthenticationError))throw error;
    const refreshed=await accountAccess(env,account,verify,access);
    return api<T>(refreshed,path,method,body,allow404);
  }
}

type CleanupCall={
  <T>(path:string,method?:string,body?:unknown,allow404?:false):Promise<T>;
  <T>(path:string,method:string,body:unknown,allow404:true):Promise<T|null>;
};
export function githubCleanup(env:Env,account:Account,removalKey:string):CleanupCall {
  const snapshot=account.token,id=account.id,repositoryId=account.repository_id,githubId=account.github_id;
  let verifiedRepository:string|undefined;
  return (async<T>(path:string,method='GET',body?:unknown,allow404=false):Promise<T|null>=>{
    if(!repositoryId||!/^\d+$/.test(repositoryId)||body!==undefined)
      throw new GitHubAuthenticationError('GitHub cleanup operation is not authorized.');
    const repositoryLookup=method==='GET'&&path==='/repositories/'+repositoryId;
    const base=verifiedRepository&&'/repos/'+verifiedRepository;
    const suffix=base&&path.startsWith(base+'/')?path.slice(base.length):'';
    const allowed=repositoryLookup||!!base&&(
      method==='GET'&&(suffix==='/contents/nileframe-flow-worker.json'||suffix==='/actions/workflows/flow-worker.yml/runs?per_page=100'||
        /^\/actions\/workflows\/flow-worker\.yml\/runs\?per_page=100&page=(?:[1-9]|10)&status=(?:queued|in_progress|waiting|pending|requested|completed)(?:&created=%3E%3D(?:[0-9TZ.:-]|%[0-9A-Fa-f]{2})+)?$/.test(suffix)||/^\/actions\/runs\/\d+$/.test(suffix))||
      method==='PUT'&&suffix==='/actions/workflows/flow-worker.yml/disable'||
      method==='POST'&&/^\/actions\/runs\/\d+\/cancel$/.test(suffix));
    if(!allowed)throw new GitHubAuthenticationError('GitHub cleanup operation is not authorized.');
    const raw=await unseal<string|{version:number;accessToken:string;expiresAt?:number;pendingValidation?:boolean;clientId?:string}>(env,snapshot,'github:'+id);
    if(typeof raw!=='string'&&(raw.version!==1||raw.pendingValidation||raw.expiresAt!==undefined&&raw.expiresAt<=now()||raw.clientId&&raw.clientId!==env.GITHUB_CLIENT_ID))
      throw new GitHubAuthenticationError();
    const access=typeof raw==='string'?raw:raw.accessToken;
    if(!access)throw new GitHubAuthenticationError();
    const guard=await env.DB.prepare("SELECT id FROM accounts WHERE id=? AND state='removed' AND sync_key=? AND sync_until>?")
      .bind(id,removalKey,now()).first();
    if(!guard)throw new GitHubAuthenticationError('GitHub cleanup authorization ended.');
    const result=await api<T>(access,path,method,undefined,allow404);
    if(repositoryLookup){
      const repo=result as GitHubRepository|null;
      if(!repo||String(repo.id)!==repositoryId||String(repo.owner?.id)!==githubId||!repo.full_name||!/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(repo.full_name)||
        repositoryId===sourceId&&(repo.full_name.toLowerCase()!==source.toLowerCase()||repo.private||repo.fork))
        throw new GitHubAuthenticationError('GitHub cleanup repository ownership changed.');
      verifiedRepository=repo.full_name;
    }
    return result;
  }) as CleanupCall;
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
    scope:'repo workflow offline_access',state,code_challenge:challenge,code_challenge_method:'S256'});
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
  const grant=response.ok?await response.json() as TokenGrant:null;
  const token=grant?.access_token;
  if(!token)return c.redirect('/?view=workers&github=exchange');
  let user:GitHubUser;
  try{user=(await api<GitHubUser>(token,'/user','GET',undefined,false,grant?.scope))!;}
  catch(error){
    if(error instanceof GrantError)return c.redirect('/?view=workers&github='+error.reason);
    throw error;
  }
  if(!Number.isSafeInteger(user.id)||!/^[a-z0-9-]+$/i.test(user.login))conflict('Invalid GitHub account.');
  const previous=await c.env.DB.prepare('SELECT * FROM accounts WHERE github_id=? OR lower(login)=lower(?) ORDER BY github_id NULLS LAST LIMIT 1')
    .bind(String(user.id),user.login).first<Account>();
  if(previous?.github_id&&previous.github_id!==String(user.id))conflict('This username belongs to a different GitHub identity.');
  if(previous?.state==='removed'&&await c.env.DB.prepare('SELECT id FROM accounts WHERE id=? AND sync_until>?').bind(previous.id,now()).first())
    conflict('Account removal is finishing. Reconnect shortly.');
  const id=previous?.id??crypto.randomUUID();
  const account=await c.env.DB.prepare(`INSERT INTO accounts(id,login,github_id,token,updated_at) VALUES(?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET login=excluded.login,github_id=excluded.github_id,token=excluded.token,
    token_refresh_key=NULL,token_refresh_until=NULL,sync_key=NULL,sync_until=NULL,
    repository=CASE WHEN accounts.state='removed' THEN NULL ELSE accounts.repository END,
    repository_id=CASE WHEN accounts.state='removed' THEN NULL ELSE accounts.repository_id END,
    workflow_sha=CASE WHEN accounts.state='removed' THEN '' ELSE accounts.workflow_sha END,
    worker_version=CASE WHEN accounts.state='removed' THEN '' ELSE accounts.worker_version END,
    capacity_protocol=CASE WHEN accounts.state='removed' THEN 0 ELSE accounts.capacity_protocol END,
    capacity_checked_at=CASE WHEN accounts.state='removed' THEN NULL ELSE accounts.capacity_checked_at END,
    last_error=CASE WHEN accounts.state='removed' THEN NULL ELSE accounts.last_error END,
    enabled=CASE WHEN accounts.state IN ('reconnect','removed') THEN 1 ELSE accounts.enabled END,
    state=CASE WHEN accounts.state='removed' THEN 'connected' ELSE accounts.state END,updated_at=excluded.updated_at
    WHERE accounts.github_id IS NULL OR accounts.github_id=excluded.github_id RETURNING *`)
    .bind(id,user.login,String(user.id),await seal(c.env,tokenEnvelope(grant!,c.env.GITHUB_CLIENT_ID),'github:'+id),now()).first<Account>();
  if(!account)conflict('Reconnect the GitHub account.');
  try{await provision(c.env,{...account,access:token});}
  catch{return c.redirect('/?view=workers&github=retry');}
  return c.redirect('/?view=workers&github=connected');
}
