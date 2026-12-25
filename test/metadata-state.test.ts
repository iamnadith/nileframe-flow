import test from 'node:test';
import assert from 'node:assert/strict';
import {metadataState,metadataLabel} from '../src/lib/metadata-state';

test('the list and filter reflect the latest request even with an older receipt',()=>{
  for(const metadata_status of ['synced','partial']){
    for(const lookup_status of ['queued','running','review','no_match','lookup_failed']){
      const job={metadata_status,lookup_status};
      assert.equal(metadataState(job),lookup_status);
      assert.doesNotMatch(metadataLabel(job),/synced/i);
      assert.equal(metadataLabel(job).includes('previous version retained'),!['queued','running'].includes(lookup_status));
    }
  }
});
test('a lookup approval alone never indicates delivery and conflicts remain visible',()=>{
  for(const metadata_status of ['approved','synced','partial','conflict'])
    assert.equal(metadataState({metadata_status,lookup_status:'approved'}),metadata_status);
  assert.equal(metadataState({metadata_status:'conflict',lookup_status:'no_match'}),'conflict');
  assert.equal(metadataLabel({lookup_status:'lookup_failed'}),'Fetch failed');
  assert.equal(metadataLabel({}),'Not fetched');
});
