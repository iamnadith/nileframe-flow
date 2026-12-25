import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {connect,database} from '../src/server/database';
import {metadataCandidate,mergeAutomaticMetadata} from '../src/server/metadata-auto-policy';

const code='MNT-010',proof={provider:'jav321',referenceCode:code,sourceUrl:'https://www.jav321.com/video/h_259mnt00010',fetchedAt:'2026-01-01T00:00:00.000Z'};
const oldProof={...proof,provider:'r18dev',sourceUrl:'https://r18.dev/videos/vod/movies/detail/-/combined=h_259mnt00010/json'};
const person=(name:string,id:string,native='')=>({name,originalNames:native?[native]:[],aliases:[],englishAvailable:true,sources:[{...proof,sourceId:id}]});
function incoming(names=['New Credited Actor'],cast=names.map((name,index)=>person(name,'new'+index))){
  const patch={title:'Another source title',semanticDescription:'Another source synopsis',referenceCode:code,performers:names,studio:'New studio'};
  return metadataCandidate.parse({provider:'jav321',referenceCode:code,patch,provenance:Object.fromEntries(Object.keys(patch).map(field=>[field,proof])),projectData:{presentation:{language:'en',formatVersion:7},director:'New director',series:'New series',fieldProvenance:{director:proof,series:proof},cast}});
}
function prior(){return {automatic:true,patch:{title:'Existing actual title',semanticDescription:'Existing synopsis',referenceCode:code,performers:['Existing Actor'],studio:'Existing studio',tags:['Drama']},provenance:Object.fromEntries(['title','semanticDescription','referenceCode','performers','studio','tags'].map(field=>[field,oldProof])),projectData:{presentation:{language:'en',formatVersion:7},label:'Existing label',cast:[person('Existing Actor','old')],castSummary:{needsIdentityReview:false}}};}
test('supplement fills missing fields with provenance while retaining old cast/title/description',()=>{
  const next=incoming();Object.assign((next.projectData.cast as Record<string,unknown>[])[0],{nameProvenance:{provider:'wikidata',sourceId:'Q12345',sourceUrl:'https://www.wikidata.org/wiki/Q12345'}});
  const merged=mergeAutomaticMetadata(next,JSON.stringify(prior()),code,{supplemental:true})!;
  assert.deepEqual(merged.patch.performers,['Existing Actor','New Credited Actor']);assert.equal(merged.patch.title,'Existing actual title');assert.equal(merged.patch.semanticDescription,'Existing synopsis');assert.equal(merged.patch.studio,'Existing studio');
  assert.equal(merged.projectData.series,'New series');assert.equal(merged.projectData.director,'New director');
  assert.deepEqual((merged.projectData.fieldProvenance as Record<string,unknown>).series,proof);
});
test('a matching identity with another English alias stays one performer',()=>{
  const old=prior(),next=incoming(['Alternate Romanized Name'],[person('Alternate Romanized Name','old')]);
  const merged=mergeAutomaticMetadata(next,JSON.stringify(old),code,{supplemental:true})!;
  assert.deepEqual(merged.patch.performers,['Existing Actor']);
  const cast=merged.projectData.cast as {name:string;aliases:string[]}[];assert.equal(cast.length,1);assert.ok(cast[0].aliases.includes('Alternate Romanized Name'));
});
test('ambiguous native homonyms remain separate evidence without appending a guessed performer',()=>{
  const old=prior();old.projectData.cast=[person('Existing Actor','one','山田'),person('Other Actor','two','山田')];old.patch.performers.push('Other Actor');
  const merged=mergeAutomaticMetadata(incoming(['Unresolved Alias'],[person('Unresolved Alias','third','山田')]),JSON.stringify(old),code,{supplemental:true})!;
  assert.deepEqual(merged.patch.performers,['Existing Actor','Other Actor']);assert.equal((merged.projectData.cast as unknown[]).length,3);
  assert.equal((merged.projectData.castSummary as {needsIdentityReview:boolean}).needsIdentityReview,true);
});
test('manual empty narrative and cast fields remain authoritative',()=>{
  const old=prior();old.patch.semanticDescription='';old.patch.performers=[];
  old.provenance.semanticDescription={...oldProof,provider:'manual'};old.provenance.performers={...oldProof,provider:'manual'};
  old.projectData.castSummary.needsIdentityReview=true;
  const merged=mergeAutomaticMetadata(incoming(),JSON.stringify(old),code,{supplemental:true})!;
  assert.equal(merged.patch.semanticDescription,'');assert.deepEqual(merged.patch.performers,[]);assert.equal((merged.projectData.castSummary as {needsIdentityReview:boolean}).needsIdentityReview,true);
});
test('incoming native homonyms cannot merge into a unique old native credit',()=>{
  const old=prior();old.projectData.cast=[person('Existing Actor','old','山田')];
  const next=incoming(['Alias One','Alias Two'],[person('Alias One','new1','山田'),person('Alias Two','new2','山田')]);
  const merged=mergeAutomaticMetadata(next,JSON.stringify(old),code,{supplemental:true})!;
  assert.deepEqual(merged.patch.performers,['Existing Actor']);assert.equal((merged.projectData.cast as unknown[]).length,3);
});
test('unresolved new Romanized names stay evidence rather than guessed cast additions',()=>{
  const merged=mergeAutomaticMetadata(incoming(),JSON.stringify(prior()),code,{supplemental:true})!;
  assert.deepEqual(merged.patch.performers,['Existing Actor']);assert.equal((merged.projectData.cast as unknown[]).length,2);
  assert.equal((merged.projectData.castSummary as {needsIdentityReview:boolean}).needsIdentityReview,true);
});
test('source-backed native narratives recover English while manual fields stay authoritative',()=>{
  const old=prior();old.patch.title='\u65e5\u672c\u8a9e';old.patch.semanticDescription='\u65e5\u672c\u8a9e';
  const restored=mergeAutomaticMetadata(incoming(),JSON.stringify(old),code,{supplemental:true})!;
  assert.equal(restored.patch.title,'Another source title');assert.equal(restored.patch.semanticDescription,'Another source synopsis');
  old.provenance.semanticDescription={...oldProof,provider:'manual'};
  assert.equal(mergeAutomaticMetadata(incoming(),JSON.stringify(old),code,{supplemental:true})!.patch.semanticDescription,'\u65e5\u672c\u8a9e');
});

test('only a known source-censored title is replaced during supplementation',()=>{
  const old=prior();old.patch.title='Censored ** title';
  assert.equal(mergeAutomaticMetadata(incoming(),JSON.stringify(old),code,{supplemental:true})!.patch.title,'Another source title');
  old.provenance.title={...oldProof,provider:'manual'};
  assert.equal(mergeAutomaticMetadata(incoming(),JSON.stringify(old),code,{supplemental:true})!.patch.title,'Censored ** title');
});

test('new-source migration queues finite eligible generations only',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL);const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='j321_'+crypto.randomUUID().replaceAll('-','');await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
  const migration=connect(url.href),db=database(url.href,8);t.after(async()=>{await db.close();await migration.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await migration`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  const files=(await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort();
  for(const name of files.filter(name=>name<'0033'))await migration.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  await db.prepare("INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('connection','https://hub.test','sample','Sample','unused',0)").run();await db.prepare("INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('panel','connection','Panel','https://panel.test',?,'admin')").bind(crypto.randomUUID()).run();
  function complete(){const value=prior();return {...value,projectData:{...value.projectData,series:'Known series',director:'Known director'}};}
  async function fixture(data:string,status='approved',jobStatus='completed'){
    const id=crypto.randomUUID();await db.prepare(`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,reference_code,panel_id,status,stage,media_id,metadata,metadata_version,metadata_status,available_at,created_at,updated_at)
      VALUES(?,?,?,?,'https://jable.tv/videos/test/','highest','Source',?,'panel',?,'completed',?,?,2,'synced',0,0,0)`)
      .bind(id,crypto.randomUUID(),crypto.randomUUID(),id,code,jobStatus,'media-'+id,data).run();
    await db.prepare('INSERT INTO metadata_tasks(id,job_id,status,attempts,require_review,created_at) VALUES(?,?,?,3,0,0)').bind(crypto.randomUUID(),id,status).run();return id;
  }
  const gap=complete();delete (gap.patch as Partial<typeof gap.patch>).semanticDescription;
  const eligible=await fixture(JSON.stringify(gap)),full=await fixture(JSON.stringify(complete())),review=await fixture(JSON.stringify(gap),'review'),running=await fixture(JSON.stringify(gap),'running'),paused=await fixture(JSON.stringify(gap),'approved','paused'),malformed=await fixture('malformed');
  const authored=complete();authored.patch.semanticDescription='';authored.provenance.semanticDescription={...oldProof,provider:'manual'};const manual=await fixture(JSON.stringify(authored));
  const script=await readFile(new URL('../migrations/0033_jav321_backfill.sql',import.meta.url),'utf8');await migration.unsafe(script).simple();
  assert.deepEqual(await db.prepare('SELECT status,attempts,provider_scope FROM metadata_tasks WHERE job_id=?').bind(eligible).first(),{status:'queued',attempts:0,provider_scope:'jav321'});
  for(const id of [full,review,running,paused,malformed,manual])assert.equal(await db.prepare('SELECT provider_scope FROM metadata_tasks WHERE job_id=?').bind(id).first('provider_scope'),null);
  // Migration history, not page reads, owns this one-time generation.
  assert.equal(files.filter(name=>name.startsWith('0033')).length,1);
  await db.prepare('UPDATE metadata_preferences SET auto_fetch_new=0 WHERE id=1').run();
  const optedOut=await fixture(JSON.stringify(gap));await migration.unsafe('ALTER TABLE metadata_tasks DROP COLUMN provider_scope').simple();await migration.unsafe(script).simple();
  assert.equal(await db.prepare('SELECT status FROM metadata_tasks WHERE job_id=?').bind(optedOut).first('status'),'approved');
});
