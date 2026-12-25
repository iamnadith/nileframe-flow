import test from 'node:test';
import assert from 'node:assert/strict';
import {metadataContentIdentity,metadataContentIdentityHash} from '../src/server/metadata-content-identity';
const reference='ID-001',time=Date.parse('2026-01-02T00:00:00Z');
const proof={provider:'r18dev',referenceCode:reference,sourceUrl:'https://r18.dev/videos/vod/movies/detail/-/combined=h_123id00001/json',fetchedAt:'2026-01-01T00:00:00.000Z'};
const saved=(source:Record<string,unknown>=proof)=>JSON.stringify({patch:{referenceCode:reference},provenance:{referenceCode:source}});
test('content identity derives only from matching saved R18 source provenance',()=>{
  assert.deepEqual(metadataContentIdentity(saved(),'id-001',time),{provider:'r18dev',referenceCode:reference,contentId:'h_123id00001',sourceUrl:proof.sourceUrl,fetchedAt:proof.fetchedAt});
  for(const source of [{...proof,provider:'manual'},{...proof,referenceCode:'OTHER-001'},{...proof,fetchedAt:'2026-01-03T00:00:00Z'},...['http://r18.dev','https://r18.dev.evil.test','https://user:secret@r18.dev','https://r18.dev:444'].map(origin=>({...proof,sourceUrl:origin+'/videos/vod/movies/detail/-/combined=id001/json'})),{...proof,sourceUrl:proof.sourceUrl+'?x=1'},{...proof,sourceUrl:proof.sourceUrl+'#fragment'},{...proof,sourceUrl:proof.sourceUrl.replace('h_123id00001','%2Fid001')},{...proof,sourceUrl:'https://r18.dev/videos/vod/movies/detail/-/dvd_id=id001/json'}])assert.equal(metadataContentIdentity(saved(source),reference,time),null);
  assert.equal(metadataContentIdentity(JSON.stringify({patch:{referenceCode:reference},projectData:{contentId:'id001'}}),reference,time),null);
  assert.equal(metadataContentIdentity(saved(),'OTHER-001',time),null);
  assert.equal(metadataContentIdentity('{broken',reference,time),null);
});
test('unused or conflicting content proofs cannot choose a guessed identity',()=>{
  assert.equal(metadataContentIdentity(JSON.stringify({patch:{referenceCode:reference},provenance:{unused:proof}}),reference,time),null);
  assert.equal(metadataContentIdentity(JSON.stringify({patch:{referenceCode:reference,title:'Title'},provenance:{referenceCode:proof,title:{...proof,sourceUrl:proof.sourceUrl.replace('h_123id00001','other001')}}}),reference,time),null);
});
test('the shared queued identity hash binds reference, CID and URL while timestamp refresh retains its generation',async()=>{
  const identity=metadataContentIdentity(saved(),reference,time)!;
  const hash=await metadataContentIdentityHash(identity);
  assert.equal(hash,await metadataContentIdentityHash({...identity,fetchedAt:'2026-01-02T00:00:00Z'}));
  for(const change of [{contentId:'other001'},{referenceCode:'OTHER-001'},{sourceUrl:identity.sourceUrl.replace('r18.dev','www.r18.dev')}])
    assert.notEqual(hash,await metadataContentIdentityHash({...identity,...change}));
  assert.equal(await metadataContentIdentityHash(null),null);
});
