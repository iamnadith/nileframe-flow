import test from 'node:test';
import assert from 'node:assert/strict';
import {metadataCandidate,verifiedCandidate,mergeAutomaticMetadata} from '../src/server/metadata-auto-policy';

const url='https://rexporn.pro/watch/123';
function source(){
  const proof={provider:'source-rexporn',referenceCode:'',sourceUrl:url,fetchedAt:'2026-01-01T00:00:00.000Z'};
  return metadataCandidate.parse({provider:'source-rexporn',referenceCode:'',
    patch:{title:'Source video title',performers:['Credited person'],tags:['Drama']},
    provenance:{title:proof,performers:proof,tags:proof},projectData:{sourceIdentity:{provider:proof.provider,sourceUrl:url}}});
}
test('source metadata needs exact task URL and independent field provenance',()=>{
  assert.equal(verifiedCandidate(source(),'',url),true);
  assert.equal(verifiedCandidate(source(),''),false);
  assert.equal(verifiedCandidate(source(),'','https://rexporn.pro/watch/124'),false);
  for(const address of ['https://rexporn.pro.evil.test/watch/123','http://rexporn.pro/watch/123','https://rexporn.pro/watch/123?other=1','https://rexporn.pro/watch/123#other']){
    const value=source();value.projectData.sourceIdentity={provider:value.provider,sourceUrl:address};
    for(const proof of Object.values(value.provenance))proof.sourceUrl=address;
    assert.equal(verifiedCandidate(value,'',address),false);
  }
  const value=source();value.provenance.performers.sourceUrl='https://rexporn.pro/watch/124';
  assert.equal(verifiedCandidate(value,'',url),false);
});
test('reference-less sources never weaken catalogue checks or author hidden settings',()=>{
  assert.equal(metadataCandidate.safeParse({...source(),provider:'javtrailers'}).success,false);
  for(const field of ['customGroups','hidden','referenceCode']){
    const value=source();Object.assign(value.patch,{[field]:field==='customGroups'?{}:field==='hidden'?true:''});
    assert.equal(verifiedCandidate(value,'',url),false);
  }
  const value=source();value.patch.performers=[];
  assert.equal(verifiedCandidate(value,'',url),false);
});
test('source updates retain authored titles and previously known fields',()=>{
  const value=source(),merged=mergeAutomaticMetadata(value,JSON.stringify({patch:{title:'My title',semanticDescription:'My description'},projectData:{},provenance:{}}),'');
  assert.equal(merged?.patch.title,'My title');assert.equal(merged?.patch.semanticDescription,'My description');
  assert.deepEqual(merged?.patch.performers,['Credited person']);
});
