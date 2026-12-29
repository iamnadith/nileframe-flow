import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {ZodError} from 'zod';
import {connect,database} from '../src/server/database';
import {metadataVideoRoutes} from '../src/server/metadata-videos';
import type {ContextEnv,Env} from '../src/server/types';
test('video catalog keeps exact assets with combined filters and bounded pagination',async t=>{
 assert.ok(process.env.TEST_DATABASE_URL);const admin=connect(process.env.TEST_DATABASE_URL),schema='videos_'+crypto.randomUUID().replaceAll('-','');await admin`CREATE SCHEMA ${admin(schema)}`;
 const url=new URL(process.env.TEST_DATABASE_URL);url.searchParams.set('search_path',schema);const db=database(url.href,4),migration=connect(url.href);
 t.after(async()=>{await db.close();await migration.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
 await migration`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
 for(const name of(await readdir(new URL('../migrations/',import.meta.url))).filter(n=>n.endsWith('.sql')).sort())await migration.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
 await db.prepare("INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('c','https://hub.example.test','u','User','',0)").run();
 for(const id of ['p1','p2'])await db.prepare("INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES(?,'c',?,'https://panel.example.test',?,'admin')").bind(id,id,id).run();
 for(const [id,code,panel,metadata] of [['a','ABC-001','p1',{patch:{title:'Actual title',performers:['Lead','Actor'],studio:'Studio',tags:['Drama']},projectData:{releaseDate:'2024-02-01'}}],['b','ABC-001','p2',{patch:{title:'Second exact asset',performers:['Other'],tags:['Comedy']}}],['c','','p1',{}]] as const){
  await db.prepare("INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,panel_id,reference_code,metadata,status,stage,media_id,available_at,created_at,updated_at) VALUES(?,?,?,?,'https://source.example.test','highest','Source title',?,?,?,'completed','completed',?,0,0,1)").bind(id,'asset-'+id,'upload-'+id,id,panel,code,JSON.stringify(metadata),'media-'+id).run();
 }
 let statements=0;const counted={...db,prepare:(sql:string)=>{statements++;return db.prepare(sql);}};
 const app=new Hono<ContextEnv>().route('/api',metadataVideoRoutes);app.onError((error,c)=>error instanceof HTTPException?error.getResponse():c.json({error:error.message},error instanceof ZodError?400:500));
 const get=async(query='')=>{const response=await app.request('http://fixture/api/library/videos'+query,{}, {DB:counted} as Env);assert.equal(response.status,200,await response.clone().text());return response.json();};
 await t.test('unindexed and reference-free assets remain visible without grouping shared reference codes',async()=>{statements=0;const result=await get();assert.equal(result.total,3);assert.equal(statements,1);assert.equal(result.videos.filter((v:{referenceCode:string})=>v.referenceCode==='ABC-001').length,2);assert.ok(result.videos.some((v:{jobId:string})=>v.jobId==='c'));});
 await t.test('unchanged pages return only a revision and new filters return results',async()=>{
   const initial=await get('?revision=');
   const same=await get('?revision='+initial.revision);
   assert.deepEqual(same,{revision:initial.revision,unchanged:true});
   const changed=await get('?limit=1&revision='+initial.revision);
   assert.equal(changed.videos.length,1);
 });
 await t.test('all facets and combined exact filters refer to the same asset',async()=>{const result=await get('?q=Actual&tag=Drama&performer=Actor&studio=Studio&year=2024&panel=p1&status=completed');assert.equal(result.total,1);assert.equal(result.videos[0].assetId,'asset-a');assert.equal(result.videos[0].releaseYear,2024);assert.deepEqual(result.facets.years,['2024']);assert.deepEqual(result.facets.tags,['Comedy','Drama']);});
 await t.test('pagination sorting and literal wildcard searches are bounded and deterministic',async()=>{const first=await get('?sort=title_asc&limit=1'),next=await get('?sort=title_asc&limit=1&page=2');assert.equal(first.videos.length,1);assert.notEqual(first.videos[0].jobId,next.videos[0].jobId);assert.equal((await get('?q=%25')).total,0);assert.equal((await get('?q=%27%20OR%201%3D1')).total,0);});
 await t.test('automatic technical tags are excluded before filtering and counting while canonical genres are reused',async()=>{
  for(const [id,automatic,tags] of [['auto',true,['4K','Hi-Def','2020s(DOD)',' drama ','Drama','HDream','4P']],['manual',false,['4K','DRAMA']]] as const){
   await db.prepare("INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,panel_id,metadata,available_at,created_at,updated_at) VALUES(?,?,?,?,'https://source.example.test','highest','Tag fixture','p1',?,0,0,1)").bind(id,'asset-'+id,'upload-'+id,id,JSON.stringify({automatic,patch:{tags}})).run();
  }
  try{
   const all=await get(),auto=all.videos.find((row:{jobId:string})=>row.jobId==='auto');
   assert.equal(auto.tags.some((tag:string)=>/4k|hi-def|dod/i.test(tag)),false);assert.equal(auto.tags.filter((tag:string)=>tag.toLowerCase()==='drama').length,1);
   assert.ok(auto.tags.includes('HDream'));assert.ok(auto.tags.includes('4P'));
   assert.equal(all.facets.tags.filter((tag:string)=>tag.toLowerCase()==='drama').length,1);
   const selected=await get('?tag=%20drama%20&limit=1');assert.equal(selected.total,3);assert.equal(selected.videos.length,1);
   const technical=await get('?tag=4k');assert.equal(technical.total,1);assert.equal(technical.videos[0].jobId,'manual');
  }finally{await db.prepare("DELETE FROM jobs WHERE id IN ('auto','manual')").run();}
 });
 await t.test('malformed stored metadata cannot crash the shared catalog',async()=>{await db.prepare("UPDATE jobs SET metadata='not-json' WHERE id='c'").run();assert.equal((await get()).total,3);});
 await t.test('invalid pagination is rejected',async()=>{for(const query of ['?page=0','?limit=101','?sort=unknown'])assert.equal((await app.request('http://fixture/api/library/videos'+query,{}, {DB:db} as Env)).status,400);});
});
