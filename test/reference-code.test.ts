import test from 'node:test';
import assert from 'node:assert/strict';
import {inferReferenceCode,normalizeReferenceCode,referenceCode} from '../src/lib/reference-code';
import {sourceReferenceCode,catalogCode} from '../src/lib/reference-code';

test('watcher and manual inference retain the complete distributor identifier',()=>{
  for(const [slug,expected] of [['c-3005','C-3005'],['musume-122526_01','MUSUME-122526-01'],['pacopacomama-122526_100','PACOPACOMAMA-122526-100'],['roe-536-uncensored-leak','ROE-536']]){
    assert.equal(sourceReferenceCode('https://missav.ai/en/'+slug),expected);
    assert.equal(inferReferenceCode(slug+' Example'),expected);
    assert.ok(catalogCode.test(expected));
  }
  for(const bad of ['musume-122526','pacopacomama-122526_1000','C-30045','C-3004 ABC-002'])assert.equal(inferReferenceCode(bad),'');
  assert.equal(sourceReferenceCode('https://missav.ai/abc-123-xyz-456'),'');
});

test('reference inference recognizes release URLs and filenames without joining separate assets',()=>{
  assert.equal(inferReferenceCode('https://missav.ws/en/ssis-123/'),'SSIS-123');
  assert.equal(inferReferenceCode('SSIS_123 - example.mp4'),'SSIS-123');
  assert.equal(inferReferenceCode('https://jable.tv/videos/ABC001/'),'ABC-001');
  assert.equal(inferReferenceCode('FC2-PPV-1234567 sample.mkv'),'FC2-PPV-1234567');
  assert.equal(inferReferenceCode('fc2_ppv_1234567.mp4'),'FC2-PPV-1234567');
  assert.equal(inferReferenceCode('Example title without a release code'),'');
  assert.equal(inferReferenceCode('2026-12-21 video 1080p h264.mp4'),'');
});
test('explicit reference codes remain authoritative over inferred file and URL hints',()=>{
  assert.equal(referenceCode('custom-009','ABC-001.mp4'),'custom-009');
  assert.equal(referenceCode('','https://missav.ws/en/ABC-001/','DEF-002'),'ABC-001');
  assert.equal(normalizeReferenceCode('  abc_001 '),'ABC-001');
});

test('title codes outrank URL identifiers and ambiguous compilations remain unresolved',()=>{
  for(const [title,expected] of [['IPTD-318 Example','IPTD-318'],['FSET-335 Example','FSET-335'],['PSD-309 Example','PSD-309'],['KIBD-016 Example','KIBD-016']])assert.equal(inferReferenceCode('https://example.test/dm-13',title),expected);
  assert.equal(inferReferenceCode('ABC-001 DEF-002','https://example.test/dm-13'),'');
  assert.equal(inferReferenceCode('EP 10 HD1080 Example'),'');
  assert.equal(inferReferenceCode('https://cdn-dm-13.example.test/watch?id=ABC-001'),'');
});

test('MissAV route identifiers exclude dm routing prefixes and do not depend on titles',()=>{
 assert.equal(inferReferenceCode('Wrong heading ABC-001','https://missav.ai/dm80/iptd-318'),'IPTD-318');
 assert.equal(inferReferenceCode('https://missav.ws/dm13/en/fset-335'),'FSET-335');
 assert.equal(inferReferenceCode('https://notmissav.ai/dm80/iptd-318'),'');
});
