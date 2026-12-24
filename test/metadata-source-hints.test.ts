import test from 'node:test';
import assert from 'node:assert/strict';
import {metadataSourceHints} from '../src/server/metadata-source-hints';
test('source hints require exact code and trusted detail URL, deduplicating canonical URLs',()=>{
  const proof={provider:'javdb',referenceCode:'MNT-010',sourceUrl:'https://javdb.com/v/mep15?locale=en'};
  const hints=metadataSourceHints(JSON.stringify({provenance:{performers:proof,title:proof},projectData:{cast:[{sources:[proof]}]}}),'mnt-010');
  assert.deepEqual(hints,{javdb:[proof.sourceUrl]});
  for(const sourceUrl of ['http://javdb.com/v/mep15','https://evil.test/v/mep15','https://javdb.com/search?q=MNT-010','https://user@javdb.com/v/mep15']){
    assert.deepEqual(metadataSourceHints(JSON.stringify({provenance:{title:{...proof,sourceUrl}}}),'MNT-010'),{javdb:[]});
  }
  assert.deepEqual(metadataSourceHints(JSON.stringify({provenance:{title:proof}}),'MNT-011'),{javdb:[]});
  assert.deepEqual(metadataSourceHints('invalid','MNT-010'),{javdb:[]});
});
