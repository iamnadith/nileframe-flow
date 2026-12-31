import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {connect,database} from '../src/server/database';
import {blockUnavailableConnections,resumeConnectionJobs,resumePanelJobs} from '../src/server/connection-recovery';
import {app} from '../src/server/index';
import {digest,now} from '../src/server/security';
import type {Env} from '../src/server/types';

test('Dashboard recovery preserves registered transfers and never clears unrelated errors',async t=>{
 assert.ok(process.env.TEST_DATABASE_URL);
 const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='connection_'+crypto.randomUUID().replaceAll('-','');
 await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
 const db=database(url.href,12),migration=connect(url.href);
 t.after(async()=>{await db.close();await migration.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
 await migration`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
 for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())await migration.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
 const env={DB:db,ENCRYPTION_KEY:'a'.repeat(64),PUBLIC_ORIGIN:'https://flow.example.test'} as Env;
 await db.prepare("INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at,status) VALUES('connection','https://hub.example.test','fixture','Fixture','fixture',0,'reauthorize')").run();
 await db.prepare("INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('panel','connection','Fixture','https://panel.example.test',?,'admin')").bind(crypto.randomUUID()).run();
 async function insert(status='failed',error:string|null='request_failed',panelId='panel'){
  const id=crypto.randomUUID();await db.prepare(`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,panel_id,status,stage,error,media_id,generation,bytes,uploaded_bytes,metadata,metadata_version,available_at,created_at,updated_at)
   VALUES(?,?,?,?,'https://source.example.test/video','highest','Fixture',?,?,'processing',?,'existing-media',7,1000,1000,?,4,0,1,1)`)
   .bind(id,crypto.randomUUID(),crypto.randomUUID(),id,panelId,status,error,JSON.stringify({automatic:false,patch:{title:'My title'}})).run();return id;
 }
 const read=(id:string)=>db.prepare('SELECT * FROM jobs WHERE id=?').bind(id).first<Record<string,unknown>>();
 await t.test('legacy failures become blocked without losing receipts, bytes, or manual metadata',async()=>{
  const id=await insert(),before=await read(id),running=await insert('running'),paused=await insert('paused'),conflict=await insert('failed','metadata_conflict');
  await blockUnavailableConnections(env);const after=await read(id);
  assert.equal(after?.status,'blocked');assert.equal(after?.error,'dashboard_authorization_required');
  for(const key of ['asset_id','upload_id','media_id','generation','bytes','uploaded_bytes','metadata','metadata_version'])assert.equal(after?.[key],before?.[key],key);
  assert.equal((await read(running))?.status,'running');assert.equal((await read(paused))?.status,'paused');assert.equal((await read(conflict))?.error,'metadata_conflict');
 });
 await t.test('only a connected issuer and enabled matching destination resume blocked jobs once',async()=>{
  const id=await insert('blocked','dashboard_authorization_required');
  await resumeConnectionJobs(env,'connection');assert.equal((await read(id))?.status,'blocked');
  await db.prepare("UPDATE connections SET status='connected' WHERE id='connection'").run();
  await resumeConnectionJobs(env,'other');assert.equal((await read(id))?.status,'blocked');
  await db.prepare("UPDATE panels SET enabled=0 WHERE id='panel'").run();
  await resumeConnectionJobs(env,'connection');assert.equal((await read(id))?.status,'blocked');
  await db.prepare("UPDATE panels SET enabled=1 WHERE id='panel'").run();
  await Promise.all(Array.from({length:6},()=>resumeConnectionJobs(env,'connection')));
  const after=await read(id);assert.equal(after?.status,'queued');assert.equal(after?.error,null);assert.equal(after?.generation,7);assert.equal(after?.attempts,0);
  assert.equal(await db.prepare("SELECT count(*) AS n FROM events WHERE job_id=? AND kind='dashboard_connection_restored'").bind(id).first('n'),1);
 });
 await t.test('manual retry requeues only dashboard-blocked jobs for the exact panel',async()=>{
  const otherPanel='other-panel',otherPanelId=crypto.randomUUID();
  await db.prepare('INSERT INTO panels(id,connection_id,name,origin,installation_id,role,enabled) VALUES(?,?,?,?,?,?,1)')
    .bind(otherPanel,'connection','Other fixture','https://other-panel.example.test',otherPanelId,'admin').run();
  const selected=await insert('blocked','dashboard_authorization_required','panel');
  const other=await insert('blocked','dashboard_authorization_required',otherPanel);
  const queued=await resumePanelJobs(env,'panel');
  assert.equal(queued,1);
  assert.equal((await read(selected))?.status,'queued');
  assert.equal((await read(selected))?.error,null);
  assert.equal((await read(other))?.status,'blocked');
  assert.equal((await read(other))?.error,'dashboard_authorization_required');
 });
 await t.test('overview counts transferred bytes once and exposes independent follow-up attention',async()=>{
  const session='s'.repeat(43);await db.prepare('INSERT INTO sessions VALUES(?,?)').bind(await digest(session),now()+3600).run();
  const response=await app.request(env.PUBLIC_ORIGIN+'/api/overview',{headers:{cookie:'__Host-nileframe-flow='+session}},env);
  assert.equal(response.status,200);const data=await response.json();
  const transferred=data.counts.find((row:{status:string})=>row.status==='transferred'),attention=data.counts.find((row:{status:string})=>row.status==='followup_attention');
  assert.ok(transferred.total>0);assert.ok(attention.total>0);assert.equal(attention.bytes,0);assert.equal(attention.uploaded_bytes,0);
 });
});
