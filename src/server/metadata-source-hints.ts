// Navigation hints are never identity proof: the worker must recheck the code.
export function metadataSourceHints(saved:string,referenceCode:string){
  const output:{javdb:string[]}={javdb:[]};
  try{
    const data=JSON.parse(saved);
    const sources=[...Object.values(data.provenance??{}),...(data.projectData?.cast??[]).flatMap((person:{sources?:unknown[]})=>person.sources??[])];
    for(const value of sources){
      if(!value||typeof value!=='object')continue;
      const source=value as Record<string,unknown>;
      if(source.provider!=='javdb'||String(source.referenceCode??'').toUpperCase()!==referenceCode.toUpperCase()||typeof source.sourceUrl!=='string')continue;
      const url=new URL(source.sourceUrl);
      if(url.protocol!=='https:'||url.username||url.password||url.port||!['javdb.com','www.javdb.com'].includes(url.hostname)||!/^\/v\/[A-Za-z0-9]+$/.test(url.pathname))continue;
      const canonical='https://javdb.com'+url.pathname+'?locale=en';
      if(!output.javdb.includes(canonical)&&output.javdb.length<3)output.javdb.push(canonical);
    }
  }catch{/* An invalid saved snapshot must not prevent a fresh lookup. */}
  return output;
}

export function metadataIdentityHints(saved:string,referenceCode:string,now=Date.now()){
  const output:Record<string,unknown>[]=[];
  try{
    const data=JSON.parse(saved);
    if(String(data.patch?.referenceCode??'').toUpperCase()!==referenceCode.toUpperCase())return output;
    const patterns:Record<string,RegExp>={releaseindex:/^https:\/\/releaseindex\.app\/performer\/[a-z0-9-]+$/,wikidata:/^https:\/\/www\.wikidata\.org\/wiki\/Q[1-9][0-9]*$/,javdatabase:/^https:\/\/www\.javdatabase\.com\/idols\/[a-z0-9-]+\/$/,javtrailers:/^https:\/\/javtrailers\.com\/casts\/[a-z0-9-]+$/};
    const seen=new Set<string>();
    for(const row of Array.isArray(data.projectData?.performerLookups)?data.projectData.performerLookups:[]){
      if(!row||row.status!=='verified'||!patterns[row.provider]?.test(row.sourceUrl))continue;
      const age=now-Date.parse(row.fetchedAt);
      if(!Number.isFinite(age)||age<0||age>86400000||typeof row.name!=='string'||!row.name.trim()||row.name.length>80||typeof row.originalName!=='string'||!row.originalName.trim()||row.originalName.length>80||typeof row.sourceId!=='string'||row.sourceId.length>255)continue;
      const key=JSON.stringify([row.provider,row.sourceId,row.originalName]);if(seen.has(key))continue;seen.add(key);
      output.push({provider:row.provider,sourceId:row.sourceId,sourceUrl:row.sourceUrl,name:row.name,originalName:row.originalName,fetchedAt:row.fetchedAt,status:'verified',aliases:Array.isArray(row.aliases)?row.aliases.filter((alias:unknown)=>typeof alias==='string'&&alias.length<=80).slice(0,30):[]});
      if(output.length>=1024)break;
    }
  }catch{/* Invalid historical evidence is not an identity cache. */}
  return output;
}
