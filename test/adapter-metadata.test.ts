import test from 'node:test';
import assert from 'node:assert/strict';
import {verifiedCandidate,metadataCandidate} from '../src/server/metadata-auto-policy';

test('JAV source evidence belongs to the exact job page and release',()=>{
  for(const [provider,host] of [['source-jabletv','jable.tv'],['source-missav','missav.ai'],['source-supjav','supjav.com']]){
    const sourceUrl='https://'+host+'/sample/',referenceCode='ABC-123';
    const candidate=metadataCandidate.parse({provider:'multi-source',referenceCode,patch:{title:'Test title'},
      provenance:{title:{provider,referenceCode,sourceUrl,fetchedAt:new Date().toISOString()}},
      projectData:{presentation:{language:'en',formatVersion:7}}});
    assert.equal(verifiedCandidate(candidate,referenceCode,sourceUrl),true);
    assert.equal(verifiedCandidate(candidate,referenceCode,sourceUrl+'another'),false);
    assert.equal(verifiedCandidate(candidate,'ABC-456',sourceUrl),false);
    assert.equal(verifiedCandidate(candidate,referenceCode),false);
    candidate.provenance.title.sourceUrl='https://example.org/sample/';
    assert.equal(verifiedCandidate(candidate,referenceCode,candidate.provenance.title.sourceUrl),false);
  }
});
