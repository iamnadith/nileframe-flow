import test from 'node:test';
import assert from 'node:assert/strict';
import {automaticFields,metadataCandidate,verifiedCandidate} from '../src/server/metadata-auto-policy';

test('specialty releases require exact distributor ID and canonical host',()=>{
  for(const [provider,referenceCode,sourceUrl] of [
    ['fc2','FC2-PPV-1234567','https://adult.contents.fc2.com/article/1234567/'],
    ['10musume','MUSUME-122526-01','https://www.10musume.com/dyn/phpauto/movie_details/movie_id/122526_01.json'],
    ['pacopacomama','PACOPACOMAMA-122526-100','https://www.pacopacomama.com/dyn/phpauto/movie_details/movie_id/122526_100.json']]){
    const proof={provider,referenceCode,sourceUrl,fetchedAt:new Date().toISOString()};
    const value=metadataCandidate.parse({provider,referenceCode,patch:{title:'Example',tags:[]},provenance:{title:proof},projectData:{presentation:{language:'en',formatVersion:7}}});
    const cleaned=automaticFields(value);
    assert.equal(verifiedCandidate(cleaned,referenceCode),true);
    assert.deepEqual(value.patch.tags,[]);assert.equal(cleaned.patch.tags,undefined);
    for(const url of [sourceUrl.replace(/\d+([/.]json|\/)$/,'999$1'),sourceUrl+'?other=true',sourceUrl.replace('https://','https://wrong.')]){
      cleaned.provenance.title.sourceUrl=url;
      assert.equal(verifiedCandidate(cleaned,referenceCode),false);
    }
  }
});
