import test from 'node:test';
import assert from 'node:assert/strict';
import {candidateMatchesMapping} from '../src/server/metadata-job-mapping';

const snapshot={id:'baea731f-73c7-4f07-aa67-2b3ba4a4f414',name:'Selected providers',panelId:'panel',revision:1,system:'jav',providers:['libredmm'],mappings:[{source:'title',target:'title'}],groupCatalogRevision:null};
const source='https://rexporn.pro/watch/123';
test('authored metadata provider restrictions apply to result fields and system routing',()=>{
  const candidate={provider:'multi-source',patch:{title:'Verified title'},provenance:{title:{provider:'libredmm'}}};
  assert.equal(candidateMatchesMapping(snapshot,candidate,source),true);
  assert.equal(candidateMatchesMapping(snapshot,{...candidate,provenance:{title:{provider:'javbus'}}},source),false);
  assert.equal(candidateMatchesMapping(snapshot,{...candidate,provider:'javbus'},source),false);
  assert.equal(candidateMatchesMapping(snapshot,{...candidate,provider:'libredmm',provenance:{}},source),true); // Incomplete proof stays review-only; verifiedCandidate guards automatic application.
  const own={...candidate,provider:'source-rexporn',provenance:{title:{provider:'source-rexporn'}}};
  assert.equal(candidateMatchesMapping(snapshot,own,source),false);
  assert.equal(candidateMatchesMapping({...snapshot,system:'source',providers:[]},own,source),true);
  assert.equal(candidateMatchesMapping({...snapshot,system:'by-source'},own,source),true);
  assert.equal(candidateMatchesMapping({...snapshot,system:'by-source'},candidate,source),false);
  assert.equal(candidateMatchesMapping({...snapshot,system:'by-source'},candidate,'https://jable.tv/videos/abc-001/'),true);
  assert.equal(candidateMatchesMapping({...snapshot,providers:[]},candidate,source),false);
  assert.equal(candidateMatchesMapping(null,candidate,source),true);
});
