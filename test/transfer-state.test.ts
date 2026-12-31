import assert from 'node:assert/strict';
import {test} from 'node:test';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import type {Job} from '../src/lib/api';
import {transferGroup,isTransferPending,hasTransferAttention} from '../src/lib/transfer-state';
import {TransferTable,transferProgress} from '../src/components/transfer-table';
Object.assign(globalThis,{React});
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
test('blocked Dashboard transfers expose a manual connection-checked retry',()=>{
  const job={...telemetry,id:'job',asset_id:'asset',upload_id:'upload',panel_id:'panel',title:'Fixture transfer',reference_code:'',
    source_url:'https://source.example.test/video',quality:'highest',segments_done:null,segments_total:null,metadata_status:'approved',
    updated_at:1,created_at:1,status:'blocked',stage:'uploading',error:'dashboard_authorization_required'} as unknown as Job;
  const html=renderToStaticMarkup(React.createElement(TransferTable,{jobs:[job],onTrace(){},onChange(){},title:'Transfer files'}));
  assert.match(html,/Retry blocked transfers/);
  assert.match(html,/Flow could not confirm this panel connection/);
  assert.match(html,/Connections/);
});
