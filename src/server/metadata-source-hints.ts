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
