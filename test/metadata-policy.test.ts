import test from 'node:test';
import assert from 'node:assert/strict';
import {metadataRetryAt,metadataRetryLimit} from '../src/server/metadata-policy';

test('matching and review metadata never schedules another provider lookup',()=>{
 for(const matched of [true,false])for(const review of [true,false]){
  if(!matched&&!review)continue;
  assert.equal(metadataRetryAt(1,matched,review,[{error:'TimeoutError'}],100),0);
 }
});
test('temporary provider failures have a finite delayed retry budget',()=>{
 assert.equal(metadataRetryLimit,3);
 for(const error of ['TimeoutError','URLError','Provider request failed (HTTP 503).','Provider request failed (HTTP 429).']){
  assert.equal(metadataRetryAt(1,false,false,[{error}],100),700);
  assert.equal(metadataRetryAt(2,false,false,[{error}],100),1900);
  assert.equal(metadataRetryAt(3,false,false,[{error}],100),0);
 }
 for(const error of ['Provider request failed (HTTP 403).','The provider returned a different reference code','ValueError'])assert.equal(metadataRetryAt(1,false,false,[{error}],100),0);
});
