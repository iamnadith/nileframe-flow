import assert from 'node:assert/strict';
import test from 'node:test';
import {tagKey,nonContentTagReason} from '../src/lib/metadata-tags';
test('canonical taxonomy folds typography without inventing semantic equivalence',()=>{
  assert.equal(tagKey(' Shared - GENRE '),tagKey('shared\u2013genre'));
  assert.equal(tagKey('\uff24\uff32\uff21\uff2d\uff21'),'drama');
  assert.notEqual(tagKey('Shared / Genre'),tagKey('Shared-Genre'));
  assert.notEqual(tagKey('Romance'),tagKey('Romantic'));
});
test('non-content policy matches whole labels only, including native and retail forms',()=>{
  for(const tag of ['LTX Crack','LTX\u7834\u89e3','4K','Hi-Def','1080p','Blu-Ray','4K\u914d\u4fe1','\u9ad8\u753b\u8cea','1990s(DOD)'])assert.equal(nonContentTagReason(tag),'technical_format',tag);
  for(const tag of ['Exclusive Distribution','Sample Video','\u7279\u5178\u6620\u50cf'])assert.equal(nonContentTagReason(tag),'retail_or_preview',tag);
  for(const tag of ['Drama','High School','4K Experience Story','HD romance','Preview of Love','Compilation'])assert.equal(nonContentTagReason(tag),null,tag);
});
