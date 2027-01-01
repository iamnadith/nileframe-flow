import {generateRegistrationOptions,verifyRegistrationResponse,generateAuthenticationOptions,verifyAuthenticationResponse,
  type RegistrationResponseJSON,type AuthenticationResponseJSON} from '@simplewebauthn/server';
import {HTTPException} from 'hono/http-exception';
import {digest,now,random} from './security';
import type {Env} from './types';

export function flowPasskeyParty(env:Env){
  const url=new URL(env.PUBLIC_ORIGIN);
  if(url.protocol!=='https:'&&!(url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname)))
    throw new HTTPException(503,{message:'Passkeys require HTTPS or a local development origin.'});
  return {origin:url.origin,rpID:url.hostname,rpName:'Nileframe Flow'};
}
export const passkeyUserHandle=async(id:string)=>Buffer.from(await digest('flow-passkey:'+id),'hex');
function rejectEmbedded(response:RegistrationResponseJSON|AuthenticationResponseJSON){
  let data:{crossOrigin?:unknown};
  try{data=JSON.parse(Buffer.from(response.response.clientDataJSON,'base64url').toString('utf8'));}
  catch{throw new HTTPException(400,{message:'Invalid passkey response.'});}
  if(data.crossOrigin===true)throw new HTTPException(400,{message:'Open Flow directly to use a passkey.'});
}
async function remember(env:Env,binding:string,purpose:'register'|'authenticate',challenge:string,id?:string){
  const token=random(),party=flowPasskeyParty(env);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM flow_passkey_challenges WHERE expires_at<=? OR binding=?').bind(now(),await digest(binding)),
    env.DB.prepare(`INSERT INTO flow_passkey_challenges(id_hash,binding,purpose,connection_id,challenge,origin,rp_id,expires_at)
      VALUES(?,?,?,?,?,?,?,?)`).bind(await digest(token),await digest(binding),purpose,id??null,challenge,party.origin,party.rpID,now()+300),
  ]);
  return token;
}
async function take(env:Env,binding:string,token:string,purpose:'register'|'authenticate',id?:string){
  const party=flowPasskeyParty(env);
  const row=await env.DB.prepare(`DELETE FROM flow_passkey_challenges WHERE id_hash=? AND binding=? AND purpose=?
    AND origin=? AND rp_id=? AND expires_at>? AND connection_id IS NOT DISTINCT FROM ? RETURNING challenge`)
    .bind(await digest(token),await digest(binding),purpose,party.origin,party.rpID,now(),id??null).first<{challenge:string}>();
  if(!row)throw new HTTPException(400,{message:'Passkey request expired or was already used. Start again.'});
  return {challenge:row.challenge,...party};
}
export async function beginFlowRegistration(env:Env,id:string,email:string,binding:string){
  const party=flowPasskeyParty(env);
  const keys=(await env.DB.prepare('SELECT credential_id FROM flow_passkeys WHERE connection_id=?').bind(id).all<{credential_id:string}>()).results;
  if(keys.length>=3)throw new HTTPException(409,{message:'Remove a passkey before adding another. Flow supports three per account.'});
  const options=await generateRegistrationOptions({rpID:party.rpID,rpName:party.rpName,userID:await passkeyUserHandle(id),
    userName:email,userDisplayName:email,attestationType:'none',supportedAlgorithmIDs:[-7,-257],
    authenticatorSelection:{residentKey:'required',userVerification:'required'},
    excludeCredentials:keys.map(key=>({id:key.credential_id})),timeout:60000});
  return {options,challengeId:await remember(env,binding,'register',options.challenge,id)};
}
export async function finishFlowRegistration(env:Env,id:string,binding:string,input:{challengeId:string;response:RegistrationResponseJSON;name:string}){
  const party=await take(env,binding,input.challengeId,'register',id);rejectEmbedded(input.response);
  const result=await verifyRegistrationResponse({response:input.response,expectedChallenge:party.challenge,expectedOrigin:party.origin,
    expectedRPID:party.rpID,requireUserVerification:true,supportedAlgorithmIDs:[-7,-257]});
  if(!result.verified||!result.registrationInfo?.userVerified)throw new HTTPException(400,{message:'Passkey verification failed.'});
  const key=result.registrationInfo.credential;
  await env.DB.batch([
    env.DB.prepare('SELECT connection_id FROM flow_auth_accounts WHERE connection_id=? FOR UPDATE').bind(id),
    env.DB.prepare(`INSERT INTO flow_passkeys(id,connection_id,slot,name,rp_id,credential_id,public_key,counter,transports,created_at)
      SELECT ?,?,(SELECT min(slot) FROM generate_series(1,3) slot WHERE slot NOT IN(SELECT slot FROM flow_passkeys WHERE connection_id=?)),?,?,?,?,?,?,?`)
      .bind(random(),id,id,input.name,party.rpID,key.id,Buffer.from(key.publicKey).toString('base64url'),key.counter,JSON.stringify(key.transports??[]),now()),
  ]);
}
export async function beginFlowAuthentication(env:Env,binding:string){
  const {rpID}=flowPasskeyParty(env);
  const options=await generateAuthenticationOptions({rpID,userVerification:'required',timeout:60000});
  return {options,challengeId:await remember(env,binding,'authenticate',options.challenge)};
}
export async function finishFlowAuthentication(env:Env,binding:string,input:{challengeId:string;response:AuthenticationResponseJSON}){
  const party=await take(env,binding,input.challengeId,'authenticate');rejectEmbedded(input.response);
  const key=await env.DB.prepare('SELECT * FROM flow_passkeys WHERE credential_id=? AND rp_id=?').bind(input.response.id,party.rpID)
    .first<{id:string;connection_id:string;public_key:string;credential_id:string;counter:number}>();
  if(!key||input.response.response.userHandle!==(await passkeyUserHandle(key.connection_id)).toString('base64url'))
    throw new HTTPException(401,{message:'Passkey does not match a Flow account.'});
  const result=await verifyAuthenticationResponse({response:input.response,expectedChallenge:party.challenge,expectedOrigin:party.origin,
    expectedRPID:party.rpID,requireUserVerification:true,credential:{id:key.credential_id,publicKey:Buffer.from(key.public_key,'base64url'),counter:key.counter}});
  if(!result.verified||!result.authenticationInfo.userVerified)throw new HTTPException(401,{message:'Passkey verification failed.'});
  const counter=result.authenticationInfo.newCounter;
  if((key.counter>0||counter>0)&&counter<=key.counter)throw new HTTPException(401,{message:'Passkey counter is invalid.'});
  const changed=await env.DB.prepare('UPDATE flow_passkeys SET counter=?,last_used_at=? WHERE id=? AND counter=? AND public_key=?')
    .bind(counter,now(),key.id,key.counter,key.public_key).run();
  if(!changed.meta.changes)throw new HTTPException(409,{message:'Passkey changed. Try signing in again.'});
  return {connectionId:key.connection_id,passkeyId:key.id};
}
