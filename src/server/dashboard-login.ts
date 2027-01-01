import type {Context} from 'hono';
import {deleteCookie,getCookie,setCookie} from 'hono/cookie';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import {getSettings} from './connections';
import {resumeConnectionJobs} from './connection-recovery';
import {connectionReplacement,dashboardAccess,memberCatalog,revokeConnectionToken,revokeDashboardToken} from './dashboard-access';
import {boundedJson,digest,externalJson,now,random,seal} from './security';
import {prepareSession} from './sessions';
import {flowEmailAuthEnabled} from './flow-email-auth';
import {syncFlowAuthIdentity} from './flow-auth-identity';
import {flowGoogleEnabled} from './flow-google';
import type {ContextEnv,Env} from './types';

type Ctx=Context<ContextEnv>;
const scopes=['profile','email','panels:read','media:upload','media:metadata','offline_access','flow:access'];
const method=z.enum(['dashboard','password','passkey','google','email']);
const callback=(env:Env)=>env.PUBLIC_ORIGIN+'/api/connect/callback';
const cookie=(env:Env)=>env.PUBLIC_ORIGIN.startsWith('https:')?'__Host-nileframe-flow-login':'nileframe-flow-login';
const cookieSettings=(env:Env)=>({path:'/',secure:env.PUBLIC_ORIGIN.startsWith('https:'),sameSite:'Lax' as const,httpOnly:true});
const options=z.object({issuer:z.string(),enabled:z.literal(true),directSignIn:z.boolean().optional(),methods:z.object({
  password:z.boolean(),passkey:z.boolean(),google:z.boolean(),email:z.boolean(),
})});
const result=z.object({
  access_token:z.string().regex(/^nf_at_[A-Za-z0-9_-]{43}$/),
  refresh_token:z.string().regex(/^nf_rt_[A-Za-z0-9_-]{43}$/),
  expires_in:z.number().int().positive().max(86400),scope:z.string(),token_type:z.literal('Bearer'),
});

async function localApplication(env:Env){
  const settings=await getSettings(env);
  if(!settings?.clientId||!settings.clientSecret||!await env.DB.prepare('SELECT 1 FROM flow_operator WHERE id=1').first())return null;
  return {...settings,clientId:settings.clientId};
}
async function configured(env:Env){
  const settings=await localApplication(env);
  if(!settings)return null;
  const url=settings.dashboard+'/api/v1/flow/options?'+new URLSearchParams({client_id:settings.clientId,redirect_uri:callback(env)});
  const response=await externalJson(url,{cache:'no-store'});
  if(response?.enabled===false)return null;
  const methods=options.safeParse(response);
  if(!methods.success||methods.data.issuer!==settings.dashboard)throw new HTTPException(502,{message:'Check the configured Dashboard sign-in service.'});
  return {...settings,clientId:settings.clientId,directSignIn:methods.data.directSignIn,methods:methods.data.methods};
}
export async function loginOptions(c:Ctx){
  const flowEmailPassword=flowEmailAuthEnabled(c.env);
  if(flowEmailPassword){
    // Normal Flow authentication belongs to this installation. Loading its
    // sign-in page must not depend on a Dashboard round trip. The optional
    // identity-link action validates the remote application when selected;
    // successful sign-in and protected requests still check live panel access.
    const local=await localApplication(c.env);
    return c.json({enabled:!!local,...(local?{dashboard:local.dashboard}:{}),flowEmailPassword:true,
      flowPasskeys:true,...(flowGoogleEnabled(c.env)?{flowGoogle:true}:{})});
  }
  let settings:Awaited<ReturnType<typeof configured>>=null;
  try{settings=await configured(c.env);}catch(error){
    const saved=await getSettings(c.env);
    if(!saved?.clientId||!saved.clientSecret)throw error;
    // Keep the email/password panel entry available during a temporary
    // Dashboard options outage. OAuth still verifies the account and grant.
    settings={...saved,clientId:saved.clientId,directSignIn:false,
      methods:{password:true,google:false,passkey:false,email:false}};
  }
  return c.json(settings?{enabled:true,dashboard:settings.dashboard,directSignIn:settings.directSignIn,methods:settings.methods,flowEmailPassword:false}:{enabled:false,flowEmailPassword:false});
}
export async function startDashboardLogin(c:Ctx){
  const {method:choice}=z.object({method}).strict().parse(await boundedJson(c.req.raw,1024));
  let settings:Awaited<ReturnType<typeof configured>>=null;
  try{settings=await configured(c.env);}catch(error){
    if(choice!=='password')throw error;
    const saved=await getSettings(c.env);
    if(saved?.clientId&&saved.clientSecret)settings={...saved,clientId:saved.clientId,directSignIn:false,
      methods:{password:true,google:false,passkey:false,email:false}};
    else throw error;
  }
  if(!settings||choice!=='dashboard'&&!settings.methods[choice])
    throw new HTTPException(409,{message:'This sign-in option is unavailable. Refresh and choose another method.'});
  const verifier=random(),state='f_'+random(),binding=random();
  const codeChallenge=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier))).toString('base64url');
  const previous=getCookie(c,cookie(c.env));
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM oauth_states WHERE sign_in AND (session_hash=? OR expires_at<=?)').bind(await digest(previous??''),now()),
    c.env.DB.prepare(`INSERT INTO oauth_states(hash,session_hash,verifier,expires_at,dashboard,expected_client,instance_id,sign_in)
      VALUES(?,?,?,?,?,?,?,true)`).bind(await digest(state),await digest(binding),verifier,now()+600,settings.dashboard,settings.clientId,settings.instanceId),
  ]);
  setCookie(c,cookie(c.env),binding,{...cookieSettings(c.env),maxAge:600});
  const url=new URL('/oauth/authorize',settings.dashboard);
  url.search=new URLSearchParams({response_type:'code',client_id:settings.clientId,redirect_uri:callback(c.env),
    scope:scopes.join(' '),state,code_challenge:codeChallenge,code_challenge_method:'S256',method:choice}).toString();
  return c.json({url:url.href,directSignIn:settings.directSignIn});
}

const failure=(c:Ctx,reason:'expired'|'denied'|'unavailable')=>c.redirect('/?signIn='+reason);
export async function finishDashboardLogin(c:Ctx){
  const state=c.req.query('state')??'',binding=getCookie(c,cookie(c.env));
  if(!binding||!/^f_[A-Za-z0-9_-]{43}$/.test(state)||['state','code','iss','error'].some(key=>(c.req.queries(key)?.length??0)>1))return failure(c,'expired');
  const entry=await c.env.DB.prepare(`DELETE FROM oauth_states WHERE sign_in AND hash=? AND session_hash=? AND expires_at>?
    RETURNING verifier,dashboard,expected_client,instance_id`).bind(await digest(state),await digest(binding),now())
    .first<{verifier:string;dashboard:string;expected_client:string;instance_id:string}>();
  if(!entry)return failure(c,'expired');
  deleteCookie(c,cookie(c.env),cookieSettings(c.env));
  const settings=await getSettings(c.env);
  if(!settings?.clientId||!settings.clientSecret||entry.dashboard!==settings.dashboard||entry.expected_client!==settings.clientId||
     c.req.query('iss')!==entry.dashboard||entry.instance_id!==settings.instanceId)return failure(c,'expired');
  if(c.req.query('error'))return failure(c,'denied');
  const code=c.req.query('code')??'';
  if(!/^[A-Za-z0-9_-]{43}$/.test(code))return failure(c,'expired');
  let unassigned:string|undefined;
  try{
    const tokens=result.parse(await externalJson(settings.dashboard+'/api/v1/oauth/token',{
      method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},
      body:new URLSearchParams({grant_type:'authorization_code',client_id:settings.clientId,client_secret:settings.clientSecret,
        code,code_verifier:entry.verifier,redirect_uri:callback(c.env)}),
    }));
    unassigned=tokens.refresh_token;
    const granted=new Set(tokens.scope.split(/\s+/));
    if(granted.size!==scopes.length||scopes.some(scope=>!granted.has(scope)))return failure(c,'denied');
    const identity=await dashboardAccess(c.env,settings.dashboard,settings.clientId,tokens.access_token);
    if(!identity)return failure(c,'denied');
    // Never replace the local operator's independently approved transfer
    // grant or another installation's account even for the same email.
    const connectionId=await digest(JSON.stringify(['member',identity.issuer,identity.clientId,identity.subject]));
    const catalog=await memberCatalog(c.env,connectionId,identity);
    const session=await prepareSession(c,{connectionId,grantId:identity.grantId});
    const [,old]=await c.env.DB.batch([
      ...connectionReplacement(c.env,connectionId),
      c.env.DB.prepare(`INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at,flow_client_id,flow_grant_id)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET tokens=excluded.tokens,expires_at=excluded.expires_at,
        flow_grant_id=excluded.flow_grant_id,flow_catalog_hash=NULL,name=excluded.name,status='connected',refresh_lock=NULL,refresh_until=NULL`)
        .bind(connectionId,identity.issuer,identity.subject,identity.name,await seal(c.env,tokens,'connection:'+connectionId),
          now()+tokens.expires_in,identity.clientId,identity.grantId),
      ...(identity.email?syncFlowAuthIdentity(c.env,connectionId,identity.email):[]),
      catalog.statement,
      c.env.DB.prepare('DELETE FROM sessions WHERE dashboard_connection=? AND dashboard_grant<>?').bind(connectionId,identity.grantId),
      ...session.statements,
    ]);
    unassigned=undefined;
    session.publish();
    const previous=old.results[0];
    if(previous?.tokens&&previous.flow_grant_id!==identity.grantId)
      await revokeConnectionToken(c.env,connectionId,identity.issuer,String(previous.tokens)).catch(()=>false);
    await resumeConnectionJobs(c.env,connectionId).catch(()=>console.warn('Flow will retry connection recovery.'));
    return c.redirect('/?view=transfers');
  }catch{
    return failure(c,'unavailable');
  }finally{
    // A denied access check or rolled-back transaction cannot leave an unused
    // offline grant in Dashboard. Revoke only this one-use exchange's grant.
    if(unassigned){
      const revoked=await revokeDashboardToken(settings.dashboard,settings.clientId,settings.clientSecret,unassigned).catch(()=>false);
      if(!revoked)console.warn('Flow could not confirm cleanup of an incomplete Dashboard sign-in.');
    }
  }
}
