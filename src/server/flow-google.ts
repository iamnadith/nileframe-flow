import {createRemoteJWKSet,jwtVerify,type JWTVerifyGetKey} from 'jose';
import {z} from 'zod';
import type {Env} from './types';
import type {ContextEnv} from './types';
import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {getCookie,setCookie,deleteCookie} from 'hono/cookie';
import {digest,now,random,seal,unseal,externalJson} from './security';
import {flowEmailAuthEnabled,startGoogleEmailProof,authAttemptLimit} from './flow-email-auth';

const googleKeys=createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
const claims=z.object({
  sub:z.string().min(1).max(255),email:z.string().trim().email().max(254),
  email_verified:z.literal(true),nonce:z.string().min(1),azp:z.string().optional(),
});
export const flowGoogleEnabled=(env:Env)=>!!env.AUTH_GOOGLE_ID?.trim()&&!!env.AUTH_GOOGLE_SECRET?.trim();
export const flowGoogleCallback=(env:Env)=>new URL('/api/auth/callback/google',env.PUBLIC_ORIGIN).href;

// Production always uses Google's HTTPS signing keys. The optional resolver
// supports offline signed-token interoperability and rejection tests.
export async function verifiedGoogleIdentity(env:Env,token:string,nonce:string,key:JWTVerifyGetKey=googleKeys){
  if(!flowGoogleEnabled(env)||!nonce)throw new Error('Google sign-in is unavailable.');
  const audience=env.AUTH_GOOGLE_ID!.trim();
  const {payload}=await jwtVerify(token,key,{
    issuer:['https://accounts.google.com','accounts.google.com'],audience,
    algorithms:['RS256'],requiredClaims:['exp','iat','sub','nonce','email','email_verified'],
    maxTokenAge:'10m',clockTolerance:5,
  });
  const identity=claims.parse(payload);
  if(identity.nonce!==nonce||identity.azp!==undefined&&identity.azp!==audience||Array.isArray(payload.aud)&&payload.aud.length>1&&identity.azp!==audience)
    throw new Error('Google identity does not match this sign-in request.');
  return {subject:identity.sub,email:identity.email.toLowerCase()};
}

export const flowGoogleRoutes=new Hono<ContextEnv>();
const cookie=(env:Env)=>env.PUBLIC_ORIGIN.startsWith('https:')?'__Host-flow-google-state':'flow-google-state';
const cookieOptions=(env:Env)=>({path:'/',secure:env.PUBLIC_ORIGIN.startsWith('https:'),httpOnly:true,sameSite:'Lax' as const});
flowGoogleRoutes.post('/auth/google/start',async c=>{
  if(!flowGoogleEnabled(c.env)||!flowEmailAuthEnabled(c.env))throw new HTTPException(503,{message:'Flow Google sign-in and email verification must be configured on this server.'});
  await authAttemptLimit(c.env);
  const state=random(),binding=random(),verifier=random(),nonce=random();
  const challenge=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier))).toString('base64url');
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM flow_google_states WHERE expires_at<=? OR binding=?').bind(now(),await digest(getCookie(c,cookie(c.env))??'')),
    c.env.DB.prepare('INSERT INTO flow_google_states(id_hash,binding,verifier,nonce,expires_at) VALUES(?,?,?,?,?)')
      .bind(await digest(state),await digest(binding),await seal(c.env,{verifier},'flow-google:'+state),nonce,now()+600),
  ]);
  setCookie(c,cookie(c.env),binding,{...cookieOptions(c.env),maxAge:600});
  const url=new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search=new URLSearchParams({client_id:c.env.AUTH_GOOGLE_ID!.trim(),redirect_uri:flowGoogleCallback(c.env),
    response_type:'code',scope:'openid email',state,nonce,code_challenge:challenge,code_challenge_method:'S256'}).toString();
  return c.json({url:url.href});
});
flowGoogleRoutes.get('/auth/callback/google',googleCallback);
// Retain the previous endpoint for requests already started before deployment.
flowGoogleRoutes.get('/auth/google/callback',googleCallback);
async function googleCallback(c:import('hono').Context<ContextEnv>){
  const state=c.req.query('state')??'',binding=getCookie(c,cookie(c.env));
  deleteCookie(c,cookie(c.env),cookieOptions(c.env));
  if(!flowGoogleEnabled(c.env)||!binding||!/^[-\w]{43}$/.test(state))return c.redirect('/?flowGoogle=failed');
  const request=await c.env.DB.prepare(`DELETE FROM flow_google_states WHERE id_hash=? AND binding=? AND expires_at>?
    RETURNING verifier,nonce`).bind(await digest(state),await digest(binding),now()).first<{verifier:string;nonce:string}>();
  if(!request||c.req.query('error'))return c.redirect('/?flowGoogle=failed');
  const code=c.req.query('code')??'';
  if(!code||code.length>4096)return c.redirect('/?flowGoogle=failed');
  try{
    const {verifier}=await unseal<{verifier:string}>(c.env,request.verifier,'flow-google:'+state);
    const tokens=z.object({id_token:z.string().max(32000)}).parse(await externalJson('https://oauth2.googleapis.com/token',{
      method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({
        grant_type:'authorization_code',code,client_id:c.env.AUTH_GOOGLE_ID!.trim(),client_secret:c.env.AUTH_GOOGLE_SECRET!.trim(),
        redirect_uri:c.req.path.endsWith('/auth/google/callback')?new URL('/api/auth/google/callback',c.env.PUBLIC_ORIGIN).href:flowGoogleCallback(c.env),code_verifier:verifier,
      }),
    }));
    const identity=await verifiedGoogleIdentity(c.env,tokens.id_token,request.nonce);
    await startGoogleEmailProof(c,identity);
    return c.redirect('/?flowGoogle=verify');
  }catch{return c.redirect('/?flowGoogle=failed');}
}
