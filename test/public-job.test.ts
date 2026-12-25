import test from 'node:test';
import assert from 'node:assert/strict';
import {publicJob} from '../src/server/jobs';

test('job responses exclude private cohort audit and claim state without changing the stored row',()=>{
  const row={id:'asset-job',metadata:'current safe metadata',title:'Current title',claim_hash:'private claim',
    cohort_repair_audit:'prior rejected provider graph',cohort_lookup_hash:'private repair marker',cohort_checked_at:123};
  const response=publicJob(row);
  assert.deepEqual(response,{id:'asset-job',metadata:'current safe metadata',title:'Current title'});
  assert.equal(row.cohort_repair_audit,'prior rejected provider graph');
  assert.equal(row.claim_hash,'private claim');
  assert.deepEqual(publicJob({id:'older-job',title:'Legacy trace'}),{id:'older-job',title:'Legacy trace'});
});
