import {sourceMetadataUrlSql} from './metadata-source';

// Compatibility negotiation only; credentials and exact claims still authorize
// every operation. Old pinned runs may finish work they already own.
export const sourceProtocolHeader='X-Flow-Source-Protocol';
export const currentSourceProtocol='3';
export function currentSourceWorker(header:string|undefined){return header==='2'||header===currentSourceProtocol;}
export function sourceTransferCompatibleSql(header:string|undefined,url='source_url',quality='quality'){
  if(currentSourceWorker(header))return 'true';
  return `(NOT (${url} ~ '^https://(www[.]|m[.]){0,1}hqporner[.]com/') AND
    NOT (${url} ~ '^https://(www[.]){0,1}(joysporn[.]com|rexporn[.]pro)/' AND ${quality}<>'provider-default'))`;
}
export function sourceMetadataCompatibleSql(header:string|undefined){return `(${currentSourceWorker(header)?'true':`NOT (${sourceMetadataUrlSql})`}) AND (${header==='3'?'true':'j.metadata_mapping_snapshot IS NULL'})`;}
export function sourceScanCompatibleSql(header:string|undefined){return `metadata_mapping_id IS NOT NULL AND (${currentSourceWorker(header)?'true':"provider<>'HQPorner'"})`;}
