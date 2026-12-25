import {normalizeReferenceCode} from '../lib/reference-code';
import {digest} from './security';

export type MetadataContentIdentity={provider:'r18dev';referenceCode:string;contentId:string;sourceUrl:string;fetchedAt:string};
export async function metadataContentIdentityHash(identity:MetadataContentIdentity|null){
  return identity?digest(JSON.stringify(['avdanyu-credit-v1',identity.referenceCode,identity.contentId,identity.sourceUrl])):null;
}
// Release identity comes from an exact approved-source URL, never code padding
// or a guessed distributor prefix. Conflicting IDs fail closed.
export function metadataContentIdentity(saved:string,referenceCode:string,time=Date.now()):MetadataContentIdentity|null{
  try{
    const data=JSON.parse(saved),reference=normalizeReferenceCode(referenceCode);
    if(!reference||!data||typeof data!=='object'||Array.isArray(data)||!data.patch||normalizeReferenceCode(String(data.patch.referenceCode??''))!==reference)return null;
    const identities:MetadataContentIdentity[]=[];
    for(const field of Object.keys(data.patch)){
      const proof=data.provenance?.[field];
      if(!proof||proof.provider!=='r18dev'||normalizeReferenceCode(String(proof.referenceCode??''))!==reference||typeof proof.sourceUrl!=='string'||typeof proof.fetchedAt!=='string')continue;
      const fetched=Date.parse(proof.fetchedAt);if(!Number.isFinite(fetched)||fetched>time)continue;
      let url:URL;try{url=new URL(proof.sourceUrl);}catch{continue;}
      if(url.protocol!=='https:'||url.username||url.password||url.port||url.search||url.hash||!['r18.dev','www.r18.dev'].includes(url.hostname))continue;
      const match=/^\/videos\/vod\/movies\/detail\/-\/combined=([A-Za-z0-9_-]{1,120})\/json$/.exec(url.pathname);
      if(!match)continue;
      identities.push({provider:'r18dev',referenceCode:reference,contentId:match[1],sourceUrl:url.href,fetchedAt:proof.fetchedAt});
    }
    if(!identities.length||new Set(identities.map(value=>value.contentId)).size!==1)return null;
    return identities[0];
  }catch{return null;}
}
