import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {metadataTextHints} from '../src/server/metadata-text-hints';
const code='URAD-056',source={field:'semanticDescription',sourceField:'semanticDescription',language:'ja',value:'確認された日本語の説明。',provider:'libredmm',referenceCode:code,sourceUrl:'https://www.libredmm.com/api/v1/movies/URAD-056',fetchedAt:'2026-01-01T00:00:00.000Z'};
const record=(row:unknown=source,patch:Record<string,unknown>={referenceCode:code},provenance:unknown={})=>JSON.stringify({patch,provenance,projectData:{textSources:[row]}});
test('saved synopsis uses exact plaintext hash and original source provenance',()=>{
  const hints=metadataTextHints(record(),code);assert.equal(hints.length,1);assert.equal(hints[0].sourceHash,createHash('sha256').update(source.value,'utf8').digest('hex'));assert.equal(hints[0].sourceUrl,source.sourceUrl);
});
test('complete native title repairs only a source-backed censored title',()=>{
  const row={...source,field:'title',sourceField:'title',value:'確認された題名。'};
  const patch={referenceCode:code,title:'Censored ** title'};
  assert.equal(metadataTextHints(record(row,patch,{title:source}),code).length,1);
  assert.equal(metadataTextHints(record(row,patch,{title:{...source,provider:'manual'}}),code).length,0);
  assert.equal(metadataTextHints(record(row,{...patch,title:'An existing actual title'},{title:source}),code).length,0);
});
test('manual empty or missing-proof authored fields and existing English are preserved',()=>{
  for(const provenance of [{},{semanticDescription:{...source,provider:'manual'}}])assert.equal(metadataTextHints(record(source,{referenceCode:code,semanticDescription:''},provenance),code).length,0);
  assert.equal(metadataTextHints(record(source,{referenceCode:code,semanticDescription:'Existing English synopsis'},{semanticDescription:source}),code).length,0);
});
test('mismatch, hostile hosts, future evidence and invalid size are rejected',()=>{
  for(const row of [{...source,referenceCode:'WRONG-001'},{...source,sourceUrl:'https://libredmm.com.evil.test/'},{...source,sourceUrl:'https://user@libredmm.com/'},{...source,fetchedAt:'2999-01-01T00:00:00Z'},{...source,value:'日'.repeat(1001)},{...source,sourceField:'title'},{...source,value:'<script>日本語</script>'}])assert.equal(metadataTextHints(record(row),code).length,0);
  assert.equal(metadataTextHints(record(), 'WRONG-001').length,0);assert.deepEqual(metadataTextHints('invalid',code),[]);
});
