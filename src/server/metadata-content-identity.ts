import {normalizeReferenceCode} from '../lib/reference-code';
import {digest} from './security';

type IdentityFields={referenceCode:string;contentId:string;sourceUrl:string;fetchedAt:string};
export type MetadataContentIdentity=({provider:'r18dev'}&IdentityFields)|({provider:'libredmm';productUrl:string}&IdentityFields);
export async function metadataContentIdentityHash(identity:MetadataContentIdentity|null,policy='avdanyu-credit-v1'){
  if(!identity)return null;
  return digest(JSON.stringify(identity.provider==='r18dev'?[policy,identity.referenceCode,identity.contentId,identity.sourceUrl]:
    [policy,identity.provider,identity.referenceCode,identity.contentId,identity.sourceUrl,identity.productUrl]));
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
      if(!proof||!['r18dev','libredmm'].includes(proof.provider)||normalizeReferenceCode(String(proof.referenceCode??''))!==reference||typeof proof.sourceUrl!=='string'||typeof proof.fetchedAt!=='string')continue;
      const fetched=Date.parse(proof.fetchedAt);if(!Number.isFinite(fetched)||fetched>time)continue;
      let url:URL;try{url=new URL(proof.sourceUrl);}catch{continue;}
      if(url.protocol!=='https:'||url.username||url.password||url.port||url.search||url.hash)continue;
      if(proof.provider==='r18dev'){
        if(!['r18.dev','www.r18.dev'].includes(url.hostname))continue;
        const match=/^\/videos\/vod\/movies\/detail\/-\/combined=([A-Za-z0-9_-]{1,120})\/json$/.exec(url.pathname);
        if(match)identities.push({provider:'r18dev',referenceCode:reference,contentId:match[1],sourceUrl:url.href,fetchedAt:proof.fetchedAt});
        continue;
      }
      if(!['libredmm.com','www.libredmm.com'].includes(url.hostname)||decodeURIComponent(url.pathname)!=='/api/v1/movies/'+reference)continue;
      const record=data.projectData?.providerData?.libredmm,product=record?.preferredProduct,contentId=record?.contentId,contentProof=record?.fieldProvenance?.contentId;
      if(normalizeReferenceCode(String(record?.referenceCode??''))!==reference||typeof contentId!=='string'||!/^[A-Za-z0-9_-]{1,120}$/.test(contentId)||product?.contentId!==contentId||
        contentProof?.provider!=='libredmm'||normalizeReferenceCode(String(contentProof.referenceCode??''))!==reference||contentProof.sourceUrl!==proof.sourceUrl||
        !Number.isFinite(Date.parse(contentProof.fetchedAt))||Date.parse(contentProof.fetchedAt)>time||data.projectData?.contentId!==contentId)continue;
      let official:URL;try{official=new URL(product.sourceUrl);}catch{continue;}
      if(official.protocol!=='https:'||official.username||official.password||official.port||official.hash)continue;
      const modern=official.hostname==='video.dmm.co.jp'&&official.pathname==='/av/content/';
      const legacy=official.hostname==='www.dmm.co.jp'&&/^\/(?:digital\/(?:videoa|videoc|videovr)|mono\/dvd)\/-\/detail\/=\/cid=[A-Za-z0-9_-]+\/?$/.test(official.pathname);
      if(!modern&&!legacy)continue;
      const values=[...official.searchParams].filter(([key])=>key==='id'||key==='cid').map(([,value])=>value);
      values.push(...[...official.pathname.matchAll(/\/(?:cid|id)=([^/]+)(?:\/|$)/g)].map(match=>match[1]));
      if(values.length!==1||values[0]!==contentId)continue;
      identities.push({provider:'libredmm',referenceCode:reference,contentId,sourceUrl:url.href,fetchedAt:proof.fetchedAt,productUrl:official.href});
    }
    if(!identities.length||new Set(identities.map(value=>value.contentId)).size!==1)return null;
    return identities.find(identity=>identity.provider==='r18dev')??identities[0];
  }catch{return null;}
}
