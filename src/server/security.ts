import { HTTPException } from 'hono/http-exception';
import type { Env } from './types';

export const now = () => Math.floor(Date.now()/1000);
export const random = () => { const bytes = crypto.getRandomValues(new Uint8Array(32)); return btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replaceAll('=',''); };
export const digest = async (value: string) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))),b=>b.toString(16).padStart(2,'0')).join('');
export async function stableToken(env:Env,purpose:string,subject:string){
  if(!/^[a-f0-9]{64}$/i.test(env.ENCRYPTION_KEY??''))throw new HTTPException(503,{message:'ENCRYPTION_KEY must contain exactly 64 hexadecimal characters on the server.'});
  const secret=Uint8Array.from(env.ENCRYPTION_KEY.match(/../g)!,value=>parseInt(value,16));
  const material=await crypto.subtle.importKey('raw',secret,'HKDF',false,['deriveKey']);
  const key=await crypto.subtle.deriveKey({name:'HKDF',hash:'SHA-256',salt:new TextEncoder().encode('nileframe-flow-key-derivation-v1'),info:new TextEncoder().encode(purpose)},material,{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const signature=new Uint8Array(await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(subject)));
  return btoa(String.fromCharCode(...signature)).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
}
const b64 = (value: Uint8Array) => btoa(String.fromCharCode(...value));
const bytes = (value: string) => Uint8Array.from(atob(value),c=>c.charCodeAt(0));
async function key(env: Env) {
  if(!/^[a-f0-9]{64}$/i.test(env.ENCRYPTION_KEY ?? '')) throw new HTTPException(503,{message:'ENCRYPTION_KEY must contain exactly 64 hexadecimal characters on the server.'});
  return crypto.subtle.importKey('raw',Uint8Array.from(env.ENCRYPTION_KEY.match(/../g)!,v=>parseInt(v,16)),{name:'AES-GCM'},false,['encrypt','decrypt']);
}
export async function seal(env: Env, value: unknown, purpose: string) {
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const encrypted=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:new TextEncoder().encode(purpose)},await key(env),new TextEncoder().encode(JSON.stringify(value)));
  return b64(iv)+'.'+b64(new Uint8Array(encrypted));
}
export async function unseal<T>(env: Env, value: string, purpose: string): Promise<T> {
  const [iv,data]=value.split('.');
  return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes(iv),additionalData:new TextEncoder().encode(purpose)},await key(env),bytes(data))));
}
export function origin(value: string, env: Env) {
  const url=new URL(value);
  if(url.username || url.password || url.search || url.hash || url.pathname!=='/' ||
    (url.protocol!=='https:' && !(env.ALLOW_LOOPBACK==='true' && url.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname))))
    throw new HTTPException(400,{message:'Use a canonical HTTPS origin.'});
  return url.origin;
}
export async function boundedJson(request: Request, limit=32768): Promise<unknown> {
  if(!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) throw new HTTPException(415,{message:'Send application/json.'});
  const reader=request.body?.getReader(); if(!reader) throw new HTTPException(400,{message:'Missing JSON body.'});
  let size=0,text=''; const decoder=new TextDecoder();
  try { for(;;) { const chunk=await reader.read(); if(chunk.done) break; size+=chunk.value.byteLength;
    if(size>limit) {await reader.cancel();throw new HTTPException(413,{message:'Request too large.'});} text+=decoder.decode(chunk.value,{stream:true}); }
    return JSON.parse(text+decoder.decode());
  } catch(error) { if(error instanceof HTTPException) throw error; throw new HTTPException(400,{message:'Invalid JSON.'}); }
  finally { reader.releaseLock(); }
}
export async function externalJson(url: string, init: RequestInit={}) {
  const response=await fetch(url,{...init,redirect:'manual',signal:AbortSignal.timeout(12000)});
  if(!response.ok) throw new HTTPException(response.status===401||response.status===403?409:502,{message:response.status===401||response.status===403?'The remote connection needs authorization.':'The remote service could not complete the request.'});
  const text=await response.text(); if(text.length>2_000_000) throw new HTTPException(502,{message:'Remote response too large.'});
  return JSON.parse(text);
}
