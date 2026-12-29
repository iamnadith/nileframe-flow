import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {connect,database} from '../src/server/database';
import {cleanSourceMetadataTags,reconcileTechnicalTags} from '../src/server/metadata-tag-cleanup';
import type {Env} from '../src/server/types';

const code='TEST-001',proof={provider:'javdb',referenceCode:code,sourceUrl:'https://javdb.com/v/test',fetchedAt:'2026-01-01T00:00:00.000Z'};
const source={automatic:true,patch:{title:'My title',tags:['Drama','LTX Crack','4K','Unknown good tag']},provenance:{tags:proof},projectData:{presentation:{language:'en',formatVersion:7},original:{tags:['Drama','LTX Crack','4K']},entities:[{kind:'tag',name:'4K'},{kind:'tag',name:'Drama'},{kind:'performer',name:'4K'}]}};
test('source cleanup removes only exact technical labels and preserves evidence/manual fields',()=>{
  const cleaned=cleanSourceMetadataTags(JSON.stringify(source),code)!;
  assert.ok(cleaned);
  const value=JSON.parse(JSON.stringify(cleaned));
  assert.deepEqual(value.patch.tags,['Drama','Unknown good tag']);assert.equal(value.patch.title,'My title');
  assert.deepEqual(value.projectData.original,source.projectData.original);
  assert.equal(value.projectData.entities.length,2);assert.equal(value.projectData.excludedTags.length,2);
  assert.equal(cleanSourceMetadataTags(JSON.stringify(value),code),null);
  for(const provenance of [{},{tags:{...proof,provider:'manual'}},{tags:{...proof,referenceCode:'WRONG-001'}},{tags:{...proof,sourceUrl:'https://attacker.test/'}}])
    assert.equal(cleanSourceMetadataTags(JSON.stringify({...source,provenance}),code),null);
  assert.equal(cleanSourceMetadataTags('broken',code),null);
});

test('technical cleanup is bounded, exact-media fenced, repeat-safe and lookup-free in PostgreSQL',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL);
  const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='tags_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
  const migration=connect(url.href),db=database(url.href,8),env={DB:db} as Env;
  t.after(async()=>{await db.close();await migration.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await migration`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())await migration.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  await db.prepare("INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('connection','https://hub.test','sample','Sample','unused',0)").run();
  await db.prepare("INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('panel','connection','Panel','https://panel.test',?,'admin')").bind(crypto.randomUUID()).run();
  async function fixture(metadata:unknown=source,taskStatus?:string){
    const id=crypto.randomUUID();await db.prepare(`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,reference_code,panel_id,status,stage,media_id,object_key,sha256,metadata_revision,metadata_synced_version,metadata_version,metadata,metadata_status,available_at,created_at,updated_at)
      VALUES(?,?,?,?,'https://jable.tv/videos/test/','highest','Source title',?,'panel','completed','completed',?,'object',?,4,2,2,?,'synced',0,0,0)`)
      .bind(id,crypto.randomUUID(),crypto.randomUUID(),id,code,'media-'+id,'b'.repeat(64),JSON.stringify(metadata)).run();
    if(taskStatus)await db.prepare('INSERT INTO metadata_tasks(id,job_id,status,created_at) VALUES(?,?,?,0)').bind(crypto.randomUUID(),id,taskStatus).run();return id;
  }
  const read=async(id:string)=>{const row=await db.prepare('SELECT * FROM jobs WHERE id=?').bind(id).first<{metadata:string;metadata_version:number;asset_id:string;upload_id:string;media_id:string;object_key:string;stage:string;status:string;attempts:number}>();assert.ok(row);return row;};
  await t.test('taskless record queues metadata only, without another lookup or identity mutation',async()=>{
    const id=await fixture(),before=await read(id);assert.equal((await reconcileTechnicalTags(env,50)).changed,1);
    const after=await read(id);for(const field of ['asset_id','upload_id','media_id','object_key','stage'] as const)assert.equal(after[field],before[field]);
    assert.equal(after.status,'queued');assert.equal(after.metadata_version,3);assert.deepEqual(JSON.parse(after.metadata).patch.tags,['Drama','Unknown good tag']);
    assert.equal(await db.prepare('SELECT count(*)::int n FROM metadata_tasks').first('n'),0);
    assert.equal((await reconcileTechnicalTags(env,50)).changed,0);assert.equal((await read(id)).metadata_version,3);
    assert.equal((await reconcileTechnicalTags(env,50)).reviewed,0);
    await db.prepare('UPDATE jobs SET metadata_version=metadata_version+1 WHERE id=?').bind(id).run();
    assert.equal((await reconcileTechnicalTags(env,50)).reviewed,1);
    assert.equal((await reconcileTechnicalTags(env,50)).reviewed,0);
  });
  await t.test('manual tags, active lookup, paused and deleted records remain untouched',async()=>{
    const manual=await fixture({...source,provenance:{tags:{...proof,provider:'manual'}}}),missingProof=await fixture({...source,provenance:{}}),running=await fixture(source,'running'),paused=await fixture(),deleted=await fixture();
    await db.prepare("UPDATE jobs SET status='paused' WHERE id=?").bind(paused).run();await db.prepare('UPDATE jobs SET panel_deleted_at=1 WHERE id=?').bind(deleted).run();
    await reconcileTechnicalTags(env,50);for(const id of [manual,missingProof,running,paused,deleted])assert.equal((await read(id)).metadata_version,2);
  });
  await t.test('opt-out prevents cleanup and bounded scan eventually reaches an older record',async()=>{
    const id=await fixture();await db.prepare('UPDATE metadata_preferences SET auto_fetch_new=0 WHERE id=1').run();assert.equal((await reconcileTechnicalTags(env,50)).changed,0);assert.equal((await read(id)).metadata_version,2);
    await db.prepare('UPDATE metadata_preferences SET auto_fetch_new=1 WHERE id=1').run();
    for(let i=0;i<12;i++)await reconcileTechnicalTags(env,1);assert.equal((await read(id)).metadata_version,3);
  });
  await t.test('concurrent cleanup publishes one metadata version',async()=>{
    const id=await fixture();await Promise.all([reconcileTechnicalTags(env,50),reconcileTechnicalTags(env,50)]);assert.equal((await read(id)).metadata_version,3);
    assert.equal(await db.prepare("SELECT count(*)::int n FROM events WHERE job_id=? AND kind='metadata_tags_cleaned'").bind(id).first('n'),1);
  });
  await t.test('a manual edit between scan and write wins the metadata compare-and-swap',async()=>{
    const id=await fixture(),manual={...source,patch:{...source.patch,tags:['My 4K custom tag']},provenance:{tags:{...proof,provider:'manual'}}};
    let edited=false;
    const racing={...env,DB:{...db,batch:async(statements:Parameters<typeof db.batch>[0])=>{
      if(!edited){edited=true;await db.prepare('UPDATE jobs SET metadata=?,metadata_version=metadata_version+1 WHERE id=?').bind(JSON.stringify(manual),id).run();}
      return db.batch(statements);
    }}} as Env;
    await reconcileTechnicalTags(racing,50);const row=await read(id);assert.equal(row.metadata_version,3);assert.deepEqual(JSON.parse(row.metadata).patch.tags,['My 4K custom tag']);
    assert.equal(await db.prepare("SELECT count(*)::int n FROM events WHERE job_id=? AND kind='metadata_tags_cleaned'").bind(id).first('n'),0);
  });
});
