import assert from 'node:assert/strict';
import {test} from 'node:test';
import {transferGroup,isTransferPending,hasTransferAttention} from '../src/lib/transfer-state';
import {transferProgress} from '../src/components/transfer-table';
const telemetry={status:'failed',stage:'processing',media_id:'exact-media',bytes:100,uploaded_bytes:100,total_bytes:100};
test('registered transfer completion remains separate from follow-up failures',()=>{
  for(const error of ['dashboard_authorization_required','panel_approval_required','metadata_sync_pending','processing_failed','request_failed']){
    const job={...telemetry,error};
    assert.equal(transferGroup(job),'completed');assert.equal(isTransferPending(job),false);assert.equal(hasTransferAttention(job),true);
    assert.notEqual(transferProgress(job).label,'Media ready');
  }
});
test('an upload without registration is never hidden as transferred',()=>{
  for(const stage of ['uploaded','registering','uploading']){
    const job={...telemetry,stage,error:'dashboard_authorization_required'};
    assert.equal(transferGroup(job),'attention');assert.equal(isTransferPending(job),true);
  }
  assert.equal(isTransferPending({...telemetry,media_id:null,error:'request_failed'}),true);
});
test('processed media with pending metadata is distinguished from failed processing',()=>{
  assert.equal(transferProgress({...telemetry,stage:'completed',error:'dashboard_authorization_required'}).label,'Media processed');
  assert.match(transferProgress({...telemetry,error:'processing_failed'}).detail,/processing failed/);
  assert.equal(hasTransferAttention({...telemetry,status:'queued',error:null}),false);
  assert.equal(transferGroup({...telemetry,status:'cancelled',error:'request_failed'}),'cancelled');
  assert.equal(isTransferPending({...telemetry,status:'cancelled'}),false);
});
