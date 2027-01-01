import test from 'node:test';
import assert from 'node:assert/strict';
import {assignedProfile,coveredSites,initialPlatforms,mappingLink,nextMapSite,scopeRules,selectedProfile,sourcePlatforms,unsupportedReason,type MetadataMappingProfile} from '../src/lib/mapping-editor';
import {effectiveMapping,fieldsForMetadataPlatform,mappingSections,type MappingRule} from '../src/lib/metadata-platforms';

const shared:MappingRule={platform:'common',source:'title',target:'title'};
const director:MappingRule={platform:'common',source:'director',target:'group:custom-director'};
const lookup:MetadataMappingProfile={system:'jav',panelId:'test',name:'Lookup',id:'one',revision:1,platforms:['jav'],providers:['javbus'],mappings:[shared],groupCatalogRevision:null};

test('all website combinations retain the complete union, split into shared and specific fields',()=>{
  const websites=sourcePlatforms.map(item=>item.id);
  for(let selection=1;selection<2**websites.length;selection++){
    const selected=websites.filter((_,index)=>selection&(1<<index));
    const {shared,sites}=mappingSections(selected);
    assert.deepEqual(sites.map(item=>item.platform),selected);
    for(const section of sites){
      const fields=fieldsForMetadataPlatform(section.platform);
      assert.deepEqual([...section.shared,...section.extra].map(f=>f.id).sort(),fields.map(f=>f.id).sort());
      assert.deepEqual(section.shared.map(f=>f.id).sort(),shared.map(f=>f.id).sort());
    }
  }
  assert.deepEqual(mappingSections(['JAVGuru','FullPorner']).sites[0].extra.map(f=>f.id),['director','series','releaseDate','releaseYear']);
  assert.deepEqual(mappingSections(['jav'],['avdanyu','javbus']).shared.find(f=>f.id==='title')?.providers,['javbus']);
});

test('rules retain real exceptions and stale targets for review when editing selection',()=>{
  const rules=scopeRules([shared,director],['JAVGuru','HQPorner'],[]);
  assert.deepEqual(rules,[shared,{...director,platform:'JAVGuru'}]);
  const changed=scopeRules(rules,['HQPorner'],[]);
  assert.equal(changed.length,2);
  assert.match(unsupportedReason(changed[1],['HQPorner'],[],[])!,/removed/);
  const original:MappingRule={platform:'HQPorner',source:'originalTitle',target:'title'};
  assert.deepEqual(effectiveMapping([...rules,original],'HQPorner'),[original]);
  assert.deepEqual(effectiveMapping([...rules,original],'JAVGuru'),rules);
  assert.equal(unsupportedReason(shared,['JAVGuru'],[],[{id:'title',type:'text',label:'Title'}]),null);
  assert.equal(unsupportedReason(shared,['JAVGuru'],[],[{id:'title',type:'list',label:'People'}]),'Incompatible destination');
  assert.equal(unsupportedReason(shared,['JAVGuru'],[],[]),'Destination unavailable');
  assert.equal(unsupportedReason(director,['JAVGuru','FullPorner'],[],[]),'Unavailable from the selected sources');
});

test('transfer can explicitly select any saved profile compatible with its source',()=>{
  const first:MetadataMappingProfile={...lookup,id:'first',name:'First'};
  const second:MetadataMappingProfile={...lookup,id:'second',name:'Second'};
  assert.equal(assignedProfile([first,second],'JableTV'),undefined);
  assert.equal(selectedProfile([first,second],'JableTV','second')?.id,'second');
  assert.equal(selectedProfile([first,second],'JOSPorn','second'),undefined);
});

test('panel links, explicit assignments and legacy profile coverage resolve predictably',()=>{
  assert.deepEqual(initialPlatforms(null,''),[]);
  assert.deepEqual(initialPlatforms(null,'JAVGuru'),['JAVGuru']);
  assert.deepEqual(coveredSites(lookup).map(item=>item.id).sort(),['JableTV','MissAV','SupJav','local']);
  assert.equal(nextMapSite(lookup,'local'),'local');
  assert.equal(nextMapSite(lookup,'FullPorner'),'');
  const second={...lookup,id:'two',defaultSites:['local']};
  assert.equal(assignedProfile([lookup,second],'local')?.id,'two');
  assert.equal(assignedProfile([lookup,second],'JableTV'),undefined);
  assert.equal(assignedProfile([lookup],'FullPorner'),undefined);
  const profile:MetadataMappingProfile={...lookup,system:'source',providers:[],platforms:['FullPorner']};
  assert.equal(nextMapSite(profile,'local'),'FullPorner');
  assert.equal(mappingLink('p&a','FullPorner','m'),'/?view=mappings&panel=p%26a&site=FullPorner&mapping=m');
});
