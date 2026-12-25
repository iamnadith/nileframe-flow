import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {connect,database} from '../src/server/database';
import {recoverMetadataCastCredits} from '../src/server/metadata-cast-recovery';
import type {Env} from '../src/server/types';

test('saved cast recovery preserves raw credits and repairs only exact approved generations',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL);
  const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='text_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
  const migration=connect(url.href),db=database(url.href,8),env={DB:db} as Env;
  t.after(async()=>{await db.close();await migration.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await migration`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())await migration.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  await db.prepare("INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('connection','https://hub.test','s','Sample','unused',0)").run();
  await db.prepare("INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('panel','connection','Panel','https://panel.test',?,'admin')").bind(crypto.randomUUID()).run();
  const proof={provider:'libredmm',referenceCode:'TEXT-001',sourceUrl:'https://www.libredmm.com/api/v1/movies/TEXT-001',fetchedAt:'2026-01-01T00:00:00.000Z'};
  const patch={referenceCode:'TEXT-001',title:'English title',semanticDescription:'Published English synopsis.'};
  const provenance=Object.fromEntries(Object.keys(patch).map(field=>[field,proof]));
  const confirmed={name:'MARINA',identityVerified:true,englishAvailable:true,originalNames:['MARINA'],aliases:['MARINA'],sources:[{provider:'r18dev',sourceId:'24032',referenceCode:'TEXT-001',sourceUrl:'https://r18.dev/videos/vod/movies/detail/-/combined=fixture/json'}]};
  const synthetic={name:'MARINA',identityVerified:true,englishAvailable:true,originalNames:['MARINA'],aliases:['MARINA'],sources:[{provider:'jav321',sourceId:'credit/TEXT-001/6955a90eee39555a4c78e56b',referenceCode:'TEXT-001',sourceUrl:'https://www.jav321.com/video/fixture'}]};
  const evidence={patch,provenance,projectData:{cast:[synthetic],presentation:{language:'en',formatVersion:7,untranslatedFields:[]}}};
  const saved={automatic:true,requestId:'original',patch,provenance,projectData:{custom:'keep',cast:[confirmed,synthetic],castSummary:{count:2},entities:[{kind:'performer',name:'MARINA',provider:'jav321',sourceId:'original-source'}],presentation:{language:'en',formatVersion:7}}};
  async function fixture(options:{status?:string;task?:string;created?:number;manual?:boolean;changed?:boolean;candidate?:string;duplicate?:boolean;conflict?:boolean;flagged?:boolean;attempts?:number;claim?:boolean;deleted?:boolean}={}){
    const id=crypto.randomUUID(),metadata=JSON.parse(JSON.stringify(saved));
    if(options.manual)metadata.provenance.semanticDescription={...proof,provider:'manual'};
    if(options.changed)metadata.projectData.cast[1].aliases=['Changed since lookup'];
    await db.prepare(`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,reference_code,panel_id,status,stage,media_id,metadata,metadata_version,metadata_synced_version,metadata_status,available_at,created_at,updated_at,panel_deleted_at)
      VALUES(?,?,?,?,'https://jable.tv/videos/test/','highest','Source','TEXT-001','panel',?,'completed',?,?,2,2,?,0,0,0,?)`)
      .bind(id,crypto.randomUUID(),crypto.randomUUID(),id,options.status??'completed','media-'+id,JSON.stringify(metadata),options.conflict?'conflict':'partial',options.deleted?1:0).run();
    await db.prepare('INSERT INTO metadata_tasks(id,job_id,status,attempts,created_at,claim_hash) VALUES(?,?,?,?,10,?)').bind(crypto.randomUUID(),id,options.task??'approved',options.attempts??2,options.claim?'x':null).run();
    const candidate=JSON.parse(JSON.stringify(evidence));if(options.flagged)candidate.projectData.cast=[];
    for(let i=0;i<(options.duplicate?2:1);i++)await db.prepare("INSERT INTO metadata_candidates(id,job_id,provider,reference_code,data,provenance,status,created_at) VALUES(?,?,'multi-source','TEXT-001',?,?,?,?)")
      .bind(crypto.randomUUID(),id,JSON.stringify(candidate),JSON.stringify(provenance),options.candidate??'approved',options.created??11).run();
    return id;
  }
  const good=await fixture(),exhausted=await fixture({attempts:3});
  const blocked=[];
  for(const options of [{manual:true},{changed:true},{status:'paused'},{status:'running'},{status:'cancelled'},{task:'review'},{task:'lookup_failed'},{created:9},{candidate:'review'},{duplicate:true},{conflict:true},{flagged:true},{claim:true},{deleted:true}])blocked.push(await fixture(options));
  await db.prepare('UPDATE metadata_preferences SET auto_fetch_new=0 WHERE id=1').run();
  assert.equal(await recoverMetadataCastCredits(env,50),0);
  await db.prepare('UPDATE metadata_preferences SET auto_fetch_new=1 WHERE id=1').run();
  const repairs=await Promise.all([recoverMetadataCastCredits(env,50),recoverMetadataCastCredits(env,50)]);
  assert.equal(repairs.reduce((a,b)=>a+b,0),2,'Concurrent checks repair each version once; exhausted lookup budgets stay unchanged.');
  for(const id of [good,exhausted]){
    const row=await db.prepare('SELECT metadata,metadata_version,status FROM jobs WHERE id=?').bind(id).first<{metadata:string;metadata_version:number;status:string}>();
    const result=JSON.parse(row!.metadata);
    assert.deepEqual(result.patch,patch);assert.deepEqual(result.provenance,provenance);
    assert.equal(result.projectData.custom,'keep');
    assert.deepEqual(result.projectData.cast,[confirmed]);assert.deepEqual(result.projectData.unresolvedCastCredits,[synthetic]);
    assert.deepEqual(result.projectData.entities,saved.projectData.entities);assert.equal(result.projectData.castSummary.count,1);
    assert.equal(row!.metadata_version,3);assert.equal(row!.status,'queued');
    assert.equal(await db.prepare('SELECT attempts FROM metadata_tasks WHERE job_id=?').bind(id).first('attempts'),id===good?2:3);
    await db.prepare("UPDATE jobs SET status='completed',metadata_status='partial',metadata_synced_version=metadata_version WHERE id=?").bind(id).run();
  }
  for(const id of blocked)assert.equal(await db.prepare('SELECT metadata_version FROM jobs WHERE id=?').bind(id).first('metadata_version'),2);
  assert.equal(await recoverMetadataCastCredits(env,50),0,'Polling does not repeat the repair or create more work.');
});
