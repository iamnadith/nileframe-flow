import test from 'node:test';
import assert from 'node:assert/strict';
import {sourcePerformerSlug} from '../src/lib/source-performer';
import {sourceQualityInput} from '../src/lib/source-quality';

test('source navigation preserves explicit profile identity and rejects unrelated URLs',()=>{
  assert.equal(sourcePerformerSlug(' Lexi Luna '),'lexi-luna');
  assert.equal(sourcePerformerSlug('https://hqporner.com/actress/Lexi_Luna'),'Lexi_Luna');
  for(const value of ['https://hqporner.com.evil.test/actress/person','https://hqporner.com/category/person','https://hqporner.com/actress/person?token=x','https://user@hqporner.com/actress/person','http://hqporner.com/actress/person','../person',''])assert.equal(sourcePerformerSlug(value),null,value);
});
test('quality policies stay distinct from all canonical source-advertised heights',()=>{
  for(const quality of ['highest','lowest','provider-default','240','720','1440','2160','4320'])assert.equal(sourceQualityInput.safeParse(quality).success,true,quality);
  for(const quality of ['0','-720','0720','720p','720.0','10000','arbitrary'])assert.equal(sourceQualityInput.safeParse(quality).success,false,quality);
});
