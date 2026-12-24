import test from 'node:test';
import assert from 'node:assert/strict';
import {metadataSourceHints,metadataIdentityHints} from '../src/server/metadata-source-hints';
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

test('identity continuation is exact-release, fresh, bounded and verified',()=>{
  const now=Date.now(),proof={provider:'wikidata',sourceId:'Q1',sourceUrl:'https://www.wikidata.org/wiki/Q1',originalName:'Native',name:'English Name',status:'verified',fetchedAt:new Date(now-1000).toISOString()};
  const saved=(rows:unknown[])=>JSON.stringify({patch:{referenceCode:'ABC-001'},projectData:{performerLookups:rows}});
  assert.equal(metadataIdentityHints(saved([proof,proof]),'ABC-001',now).length,1);
  assert.equal(metadataIdentityHints(saved([proof]),'ABC-002',now).length,0);
  for(const change of [{status:'deferred'},{sourceUrl:'https://evil.test/wiki/Q1'},{fetchedAt:new Date(now-86400001).toISOString()},{fetchedAt:new Date(now+1).toISOString()}])assert.equal(metadataIdentityHints(saved([{...proof,...change}]),'ABC-001',now).length,0);
});
