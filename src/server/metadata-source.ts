import type {MetadataCandidate} from './metadata-auto-policy';

const sources:Record<string,{hosts:string[];path:RegExp}>={
  'source-hqporner':{hosts:['hqporner.com','www.hqporner.com','m.hqporner.com'],path:/^\/hdporn\/[0-9]+-[a-zA-Z0-9_-]+[.]html$/},
  'source-rexporn':{hosts:['rexporn.pro','www.rexporn.pro'],path:/^\/watch\/[0-9]+\/?$/},
  'source-joysporn':{hosts:['joysporn.com','www.joysporn.com'],path:/^\/view\/[0-9]+\/?$/},
  'source-fullporn':{hosts:['www.fullporn.to'],path:/^\/videos\/[0-9]+\/[a-z0-9-]+\/?$/},
  'source-josporn':{hosts:['josporn.club','www.josporn.club'],path:/^\/videos\/[0-9]+(?:-[a-z0-9-]+)?\/?$/},
};
export function sourceMetadataProvider(provider:string){return Object.hasOwn(sources,provider);}
export function sourceMetadataForUrl(value:string){
  try{const url=new URL(value);return url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&!url.search&&!url.hash&&
    Object.values(sources).some(source=>source.hosts.includes(url.hostname)&&source.path.test(url.pathname));}catch{return false;}
}
// Static SQL only. Keep this conservative: it fences old workers from the
// source-page tasks they would otherwise misroute through JAV lookup.
export const sourceMetadataUrlSql="j.source_url ~ '^https://((www[.]|m[.]){0,1}hqporner[.]com/hdporn/[0-9]+-[a-zA-Z0-9_-]+[.]html|(www[.]){0,1}rexporn[.]pro/watch/[0-9]+/{0,1}|(www[.]){0,1}joysporn[.]com/view/[0-9]+/{0,1}|www[.]fullporn[.]to/videos/[0-9]+/[a-z0-9-]+/{0,1}|(www[.]){0,1}josporn[.]club/videos/[0-9]+(-[a-z0-9-]+){0,1}/{0,1})$'";
export function supportsSourceMetadata(header:string|undefined){return (header??'').split(',').some(value=>value.trim()==='source-page');}

// Reference-less videos are bound to the exact requested page, never to an
// empty release code shared by unrelated records. This is separate from JAV
// catalogue verification, whose provider/release proof stays unchanged.
export function verifiedSourceMetadata(value:MetadataCandidate,sourceUrl?:string){
  const config=sources[value.provider];
  if(!config||!sourceUrl||value.patch.referenceCode!==undefined)return false;
  try{
    const url=new URL(sourceUrl);
    if(url.protocol!=='https:'||url.username||url.password||url.port||url.search||url.hash||
      !config.hosts.includes(url.hostname)||!config.path.test(url.pathname))return false;
  }catch{return false;}
  const identity=value.projectData.sourceIdentity as {provider?:unknown;sourceUrl?:unknown}|undefined;
  if(identity?.provider!==value.provider||identity.sourceUrl!==sourceUrl)return false;
  const allowed=new Set(['title','semanticDescription','performers','tags','studio']);
  const fields=Object.keys(value.patch);
  if(!fields.length||fields.some(field=>!allowed.has(field)))return false;
  return fields.every(field=>{
    const data=value.patch[field as keyof typeof value.patch],proof=value.provenance[field];
    const timestamp=Date.parse(proof?.fetchedAt??'');
    return (Array.isArray(data)?data.length>0:typeof data==='string'&&data.trim().length>0)&&
      proof?.provider===value.provider&&proof.referenceCode===value.referenceCode&&proof.sourceUrl===sourceUrl&&
      Number.isFinite(timestamp)&&timestamp<=Date.now();
  });
}
