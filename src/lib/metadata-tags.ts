// Whole-label policy mirrored from workers/flow-worker.py; no substring matching.
export const tagKey=(value:string)=>value.normalize('NFKC').toLowerCase().trim().replace(/[\u2010-\u2015\u2212]/g,'-').replace(/\s+/g,' ').replace(/\s*-\s*/g,'-');
const formats=new Set<string>(["ltxcrack","ltx\u7834\u89e3","1080p", "2160p", "4k", "4k\u5bfe\u5fdc", "4k\u914d\u4fe1", "8k", "bd", "bluray", "blurayondemand", "bluray\u7248", "bod", "discondemand", "dod", "dvd", "dvd\u7248", "fhd", "fullhd", "fullhighdefinition", "hd", "hd\u914d\u4fe1", "hidef", "highdefinition", "uhd", "ultrahd", "ultrahighdefinition", "\u30c7\u30a3\u30b9\u30af\u30aa\u30f3\u30c7\u30de\u30f3\u30c9", "\u30cf\u30a4\u30d3\u30b8\u30e7\u30f3", "\u30d5\u30eb\u30cf\u30a4\u30d3\u30b8\u30e7\u30f3", "\u30d6\u30eb\u30fc\u30ec\u30a4", "\u30d6\u30eb\u30fc\u30ec\u30a4\u7248", "\u8d85\u9ad8\u753b\u8cea", "\u9ad8\u753b\u8cea"]);
const retail=new Set<string>(["bonusbundle", "bonusdisc", "bonusdvd", "bonusvideo", "bundleset", "digitaldownload", "digitalexclusive", "downloadexclusive", "downloadonly", "downloadsale", "dvdondemand", "dvdset", "dvd\u30bb\u30c3\u30c8", "exclusivedistribution", "exclusive\u914d\u4fe1", "preview", "sample", "samplevideo", "trailer", "\u30b5\u30f3\u30d7\u30eb", "\u30b5\u30f3\u30d7\u30eb\u52d5\u753b", "\u30bb\u30c3\u30c8\u5546\u54c1", "\u30bb\u30c3\u30c8\u8ca9\u58f2", "\u4e88\u544a\u7de8", "\u5148\u884c\u914d\u4fe1", "\u5358\u72ec\u914d\u4fe1", "\u671f\u9593\u9650\u5b9a\u914d\u4fe1", "\u7279\u5178", "\u7279\u5178\u6620\u50cf", "\u72ec\u5360\u914d\u4fe1", "\u914d\u4fe1\u9650\u5b9a", "\u9650\u5b9a\u914d\u4fe1"]);
export function nonContentTagReason(value:unknown):'technical_format'|'retail_or_preview'|null{
  if(typeof value!=='string')return null;
  const key=value.normalize('NFKC').toLowerCase().replace(/[\s\-_.\u30fb]+/g,'').trim();
  if(formats.has(key)||/^(?:(?:\d{2,4})?\u5e74\u4ee3|(?:19|20)\d{2}s)\((?:dod|bod)\)$/.test(key))return 'technical_format';
  return retail.has(key)?'retail_or_preview':null;
}

export const nonContentTagKeys=[...formats,...retail];
