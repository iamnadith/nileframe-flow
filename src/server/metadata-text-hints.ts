import {createHash} from 'node:crypto';
import {normalizeReferenceCode} from '../lib/reference-code';

const hosts:Record<string,string[]>={libredmm:['libredmm.com'],r18dev:['r18.dev'],javtrailers:['javtrailers.com'],javdb:['javdb.com'],jav321:['jav321.com','jp.jav321.com'],javdatabase:['javdatabase.com'],javmost:['javmost.ws','javmost.com'],javguru:['jav.guru'],javlibrary:['javlibrary.com'],javbus:['javbus.com']};
const sourceFields:Record<string,string[]>={title:['title','title_ja','title_jp','japaneseTitle','originalTitle'],semanticDescription:['semanticDescription','description','plot','synopsis','summary','story','introduction'],caption:['caption']};
export type MetadataTextHint={field:string;sourceField:string;language:'ja';value:string;provider:string;referenceCode:string;sourceUrl:string;fetchedAt:string;sourceHash:string};
export function metadataTextHints(saved:string,referenceCode:string,time=Date.now()):MetadataTextHint[]{
  const output:MetadataTextHint[]=[];
  try{
    const data=JSON.parse(saved),reference=normalizeReferenceCode(referenceCode);
    if(!reference||normalizeReferenceCode(String(data.patch?.referenceCode??''))!==reference)return output;
    let bytes=0;
    for(const row of Array.isArray(data.projectData?.textSources)?data.projectData.textSources:[]){
      if(!row||typeof row!=='object'||!Object.hasOwn(sourceFields,row.field)||!sourceFields[row.field].includes(row.sourceField)||typeof row.value!=='string'||!row.value.trim()||row.value.length>1000||row.value!==row.value.trim()||/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(row.value)||/<[a-z!\/][^>]*>/i.test(row.value))continue;
      if(output.some(hint=>hint.field===row.field)||normalizeReferenceCode(String(row.referenceCode??''))!==reference||!Object.hasOwn(hosts,row.provider)||typeof row.fetchedAt!=='string')continue;
      const date=Date.parse(row.fetchedAt);if(!Number.isFinite(date)||date>time)continue;
      if(row.language!=='ja'&&!(row.language==='original'&&/[\u3040-\u30ff]/.test(row.value)))continue;
      if(!/[\u3040-\u30ff\u3400-\u9fff]/.test(row.value))continue;
      let url:URL;try{url=new URL(row.sourceUrl);}catch{continue;}
      if(url.protocol!=='https:'||url.username||url.password||url.port||url.hash||!hosts[row.provider].includes(url.hostname.replace(/^www\./,'')))continue;
      if(row.field==='title'&&/(\*{2,}|\u25cf{2,}|\u25a0{2,}|\[(?:censored|redacted)\])/i.test(row.value))continue;
      const patch=data.patch??{},current=patch[row.field],proof=data.provenance?.[row.field];
      if(Object.hasOwn(patch,row.field)&&(!proof||!Object.hasOwn(hosts,proof.provider)||normalizeReferenceCode(String(proof.referenceCode??''))!==reference))continue;
      const censored=row.field==='title'&&typeof current==='string'&&/(\*{2,}|\u25cf{2,}|\u25a0{2,}|\[(?:censored|redacted)\])/i.test(current);
      if(typeof current==='string'&&current.trim()&&!censored&&!/[\u3040-\u30ff\u3400-\u9fff]/.test(current))continue;
      const size=Buffer.byteLength(row.value,'utf8');if(bytes+size>12000)continue;
      output.push({field:row.field,sourceField:row.sourceField,language:'ja',value:row.value,provider:row.provider,referenceCode:reference,sourceUrl:url.href,fetchedAt:row.fetchedAt,sourceHash:createHash('sha256').update(row.value,'utf8').digest('hex')});bytes+=size;
      if(output.length===3)break;
    }
  }catch{/* Invalid saved evidence is not a translation cache. */}
  return output;
}
