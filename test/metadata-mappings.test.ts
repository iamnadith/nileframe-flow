import test from 'node:test';
import {jobMetadataMapping} from '../src/server/metadata-job-mapping';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {ZodError} from 'zod';
import {connect,database} from '../src/server/database';
import {seal,now} from '../src/server/security';
import {metadataMappingRoutes,metadataMappingDefinition,metadataMappingSnapshot,applyMetadataMapping,metadataMappingOptions} from '../src/server/metadata-mappings';
import {transferConfigurationRoutes} from '../src/server/transfer-configurations';
import type {ContextEnv,Env} from '../src/server/types';
import {sourceCatalog} from '../src/lib/source-catalog';
import {siteFieldLabel,metadataPlatformForSite,fieldsForMetadataPlatform,commonMetadataFields,mappingCoversSite} from '../src/lib/metadata-platforms';

test('platform capabilities reflect selected collectors and preserve original names',()=>{
 for(const site of sourceCatalog){
   const fields=fieldsForMetadataPlatform(metadataPlatformForSite(site.id),['javbus']);
   assert.ok(fields.some(field=>field.id==='title'),site.id);
   assert.equal(new Set(fields.map(field=>field.id)).size,fields.length);
   assert.ok(fields.every(field=>siteFieldLabel(site.id,field)&&field.originalName));
 }
 const shared=commonMetadataFields(['JAVGuru','FullPorner']);
 assert.ok(!shared.some(f=>f.id==='director'));
 const definition={name:'Mixed',panelId:'panel',system:'source',platforms:['JAVGuru','FullPorner'],providers:[],groupCatalogRevision:1};
 const title={source:'title',target:'title',platform:'common'};
 for(const platform of ['common','FullPorner','JAVGuru']){
   assert.equal(metadataMappingDefinition.safeParse({...definition,mappings:[title,{source:'director',target:'group:custom-director',platform}]}).success,platform==='JAVGuru');
 }
 const castOnly=fieldsForMetadataPlatform('jav',['avdanyu']);
 assert.deepEqual(castOnly.map(field=>field.id),['referenceCode','performers']);
 assert.ok(castOnly.every(field=>field.providers?.includes('avdanyu')));
 const own=commonMetadataFields(['HQPorner','JoysPorn']);
 assert.ok(own.some(field=>field.id==='title'));assert.equal(own.some(field=>field.id==='referenceCode'),false);
 assert.match(fieldsForMetadataPlatform('JoysPorn').find(field=>field.id==='performers')!.originalName,/vid_info/);
 assert.equal(mappingCoversSite({system:'source',platforms:['JoysPorn']},'JoysPorn'),true);
 assert.equal(mappingCoversSite({system:'source',platforms:['JoysPorn']},'HQPorner'),false);
 assert.equal(mappingCoversSite({system:'jav',platforms:['jav']},'RetiredSource'),false);
});

test('mapping definitions require explicit system/providers, unique typed destinations and caption distinction',()=>{
 const value={name:'Explicit',panelId:'panel',system:'jav',providers:['javtrailers'],mappings:[{source:'caption',target:'caption'}],groupCatalogRevision:null};
 assert.ok(metadataMappingDefinition.safeParse(value).success);
 for(const change of [{system:undefined},{providers:[]},{system:'source'},{mappings:[{source:'performers',target:'title'}]},{mappings:[{source:'title',target:'title'},{source:'description',target:'title'}]}])assert.equal(metadataMappingDefinition.safeParse({...value,...change}).success,false);
 assert.ok(metadataMappingDefinition.safeParse({...value,system:'source',providers:[]}).success);
});

test('mapping profiles preserve immutable job snapshots, hold missing mappings and validate actual panel catalog',async t=>{
 assert.ok(process.env.TEST_DATABASE_URL,'Use a disposable database.');
 const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='mapping_'+crypto.randomUUID().replaceAll('-','');
 await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
 const sql=connect(url.href),db=database(url.href,4),previous=globalThis.fetch;
 t.after(async()=>{globalThis.fetch=previous;await db.close();await sql.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
 await sql`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
 for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())await sql.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
 const env={DB:db,NILEFRAME_DASHBOARD_URL:'https://hub.example.test',ENCRYPTION_KEY:'a'.repeat(64),PUBLIC_ORIGIN:'https://flow.example.test'} as Env;
 await db.prepare("INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('connection','https://hub.example.test','fixture','Fixture',?,?)").bind(await seal(env,{access_token:'fixture'},'connection:connection'),now()+3600).run();
 await db.prepare("INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('panel','connection','Panel','https://panel.example.test',?,'admin')").bind(crypto.randomUUID()).run();
 let revision=7,referenceEnabled=false,enabled=true;
 globalThis.fetch=async address=>String(address).endsWith('/groups')?Response.json({revision,groups:[{id:'custom-director',label:'Director',scope:'video',enabled,removed:false}]}):Response.json({metadataFields:['title','semanticDescription','caption','performers','tags','referenceCode','customGroups'],referenceEnabled});
 const app=new Hono<ContextEnv>();app.onError((error,c)=>c.json({error:error.message},error instanceof HTTPException?error.status:error instanceof ZodError?400:500));app.route('/',metadataMappingRoutes);app.route('/',transferConfigurationRoutes);
 const call=async(path:string,body?:unknown,method=body?'POST':'GET')=>{const response=await app.request('https://flow.example.test'+path,{method,headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined},env);return {status:response.status,data:await response.json()};};
 const value={name:'Explicit',panelId:'panel',system:'by-source',providers:['javtrailers'],mappings:[{source:'title',target:'title'},{source:'description',target:'semanticDescription'},{source:'caption',target:'caption'},{source:'director',target:'group:custom-director'}],groupCatalogRevision:7};
 const options=await metadataMappingOptions(env,'panel');assert.equal(options.targets.some(target=>target.id==='referenceCode'),false);
 referenceEnabled=true;assert.ok((await metadataMappingOptions(env,'panel')).targets.some(target=>target.id==='referenceCode'));
 const created=await call('/metadata-mappings',value);assert.equal(created.status,201);const id=created.data.profile.id;
 const assign=(site:string,revision=1,panelId='panel')=>call('/metadata-mappings/'+id+'/default',{site,revision,panelId},'PUT');
 assert.equal((await assign('JoysPorn')).status,200);
 assert.equal((await assign('JoysPorn',2)).status,409);
 assert.equal((await assign('UnknownSite')).status,409);
 assert.notEqual((await assign('JoysPorn',1,'other')).status,200);
 assert.deepEqual((await call('/metadata-mappings?panelId=panel')).data.profiles[0].defaultSites,['JoysPorn']);
 assert.equal((await jobMetadataMapping(env,{sourceUrl:'https://joysporn.com/view/123',panelId:'panel'})).id,id);
 await assert.rejects(()=>jobMetadataMapping(env,{sourceUrl:'https://fullporner.com/watch/example',panelId:'panel'}),/mapping_required/);
 const snapshot=await metadataMappingSnapshot(env,'panel',id);assert.equal(snapshot.revision,1);
 assert.equal((await call('/metadata-mappings/'+id,{...value,name:'Renamed',revision:1},'PUT')).status,200);
 assert.equal((await call('/metadata-mappings/'+id,{...value,revision:1},'PUT')).status,409);
 const jobId=crypto.randomUUID();await db.prepare("INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,reference_code,panel_id,status,stage,attempts,available_at,created_at,updated_at) VALUES(?,?,?,?,'https://jable.tv/videos/fixture/','highest','Original','TEST-001','panel','failed','downloading',5,0,0,0)").bind(jobId,crypto.randomUUID(),crypto.randomUUID(),jobId).run();
 const job={id:jobId,panel_id:'panel',reference_code:'TEST-001'};
 await assert.rejects(()=>applyMetadataMapping(env,job,{patch:{title:'Source'}}),/mapping_required/);
 assert.deepEqual(await db.prepare('SELECT status,attempts,metadata_status FROM jobs WHERE id=?').bind(jobId).first(),{status:'failed',attempts:5,metadata_status:'mapping_required'});
 await db.prepare('UPDATE jobs SET metadata_mapping_snapshot=?::jsonb WHERE id=?').bind(JSON.stringify(snapshot),jobId).run();
 const mapped=await applyMetadataMapping(env,job,{patch:{title:'Manual title',semanticDescription:'Synopsis',caption:'Caption',tags:['Unmapped']},projectData:{director:'Director One'}});
 assert.deepEqual(mapped.patch,{title:'Manual title',semanticDescription:'Synopsis',caption:'Caption',customGroups:{'custom-director':['Director One']}});assert.equal(mapped.snapshot.revision,1);

 const overridden=await applyMetadataMapping(env,job,{patch:{customGroups:{'custom-director':[],'custom-unmapped':['Never sync']}}});
 assert.deepEqual(overridden.patch.customGroups,{'custom-director':[]},'A selected group honors explicit manual clears but cannot introduce an unmapped group.');
 const original={title:'x'.repeat(300)};
 const oversized=await applyMetadataMapping(env,job,{patch:original});
 assert.equal(oversized.patch.title,undefined);assert.equal(original.title.length,300);
 assert.ok(oversized.warnings.some(warning=>warning.field==='title'&&warning.reason==='invalid_field_value'));
 await db.prepare('UPDATE jobs SET metadata_mapping_snapshot=?::jsonb WHERE id=?').bind(JSON.stringify({...snapshot,mappings:[{source:'performers',target:'tags'}]}),jobId).run();
 const largeCast=Array.from({length:50},(_,index)=>'Credited '+index),bounded=await applyMetadataMapping(env,job,{patch:{performers:largeCast}});
 assert.equal(bounded.patch.tags,undefined);assert.ok(bounded.warnings.some(warning=>warning.field==='tags'&&warning.reason==='invalid_field_value'));assert.equal(largeCast.length,50);
 await db.prepare('UPDATE jobs SET metadata_mapping_snapshot=?::jsonb WHERE id=?').bind(JSON.stringify(snapshot),jobId).run();
 revision=8;await assert.rejects(()=>applyMetadataMapping(env,job,{patch:{title:'Source'}}),/catalog changed/);revision=7;enabled=false;await assert.rejects(()=>metadataMappingSnapshot(env,'panel',id),/unavailable/);enabled=true;
 const configBody={name:'Fixture',settings:{siteMode:'selected',sites:['JoysPorn'],quality:'ask',panelIds:['panel'],metadataMappingIds:{panel:id}}};
 const config=await call('/transfer-configurations',configBody);assert.equal(config.status,201);
 assert.equal(await db.prepare('SELECT count(*)::int AS n FROM transfer_configuration_metadata_mappings WHERE configuration_id=?').bind(config.data.id).first('n'),1);
 await assert.rejects(()=>db.prepare('DELETE FROM metadata_mapping_profiles WHERE id=?').bind(id).run(),error=>(error as {code:string}).code==='23503','Database FK protects concurrent references.');
 assert.equal((await call('/transfer-configurations/'+config.data.id,{...configBody,name:'Edited',revision:1},'PUT')).status,200);
 assert.equal((await call('/transfer-configurations/'+config.data.id,{...configBody,revision:1},'PUT')).status,409);
 assert.equal(await db.prepare('SELECT count(*)::int AS n FROM transfer_configuration_metadata_mappings WHERE configuration_id=?').bind(config.data.id).first('n'),1);

 assert.equal((await call('/metadata-mappings/'+id,{revision:2},'DELETE')).status,409);
 await db.prepare('DELETE FROM transfer_configurations').run();assert.equal((await call('/metadata-mappings/'+id,{revision:2},'DELETE')).status,200);
 assert.equal((await applyMetadataMapping(env,job,{patch:{title:'Still mapped'}})).patch.title,'Still mapped','Deleting a profile cannot change an existing immutable job snapshot.');
 const siteSnapshot={...snapshot,system:'source',providers:[],platforms:['HQPorner','JoysPorn'],groupCatalogRevision:null,
  mappings:[{platform:'common',source:'title',target:'title'},{platform:'HQPorner',source:'originalTitle',target:'title'}]};
 assert.ok(metadataMappingDefinition.safeParse(siteSnapshot).success===false,'Snapshot identity fields are not accepted as new authored definitions');
 await db.prepare('UPDATE jobs SET metadata_mapping_snapshot=?::jsonb WHERE id=?').bind(JSON.stringify(siteSnapshot),jobId).run();
 const sourceValues={patch:{title:'Common source title'},projectData:{originalTitle:'Exact HQ original title'}};
 assert.equal((await applyMetadataMapping(env,{...job,source_url:'https://hqporner.com/hdporn/1-fixture.html'},sourceValues)).patch.title,'Exact HQ original title');
 assert.equal((await applyMetadataMapping(env,{...job,source_url:'https://joysporn.com/view/1'},sourceValues)).patch.title,'Common source title');
 const missingOverride=await applyMetadataMapping(env,{...job,source_url:'https://hqporner.com/hdporn/1-fixture.html'},{patch:{title:'Do not silently override operator intent'}});
 assert.equal(missingOverride.patch.title,undefined);assert.ok(missingOverride.warnings.some(warning=>warning.source==='originalTitle'));
 await assert.rejects(()=>applyMetadataMapping(env,{...job,source_url:'https://jable.tv/videos/not-selected/'},sourceValues),/does not cover/);
 await db.prepare('UPDATE jobs SET metadata_mapping_snapshot=?::jsonb WHERE id=?').bind(JSON.stringify(snapshot),jobId).run();
 const normalFetch=globalThis.fetch;
 globalThis.fetch=async(address,init)=>String(address).endsWith('/groups')?new Response(null,{status:503}):normalFetch(address,init);
 try{const partial=await metadataMappingOptions(env,'panel');assert.ok(partial.targets.some(target=>target.id==='title'));assert.ok(partial.warnings.length>0);}
 finally{globalThis.fetch=normalFetch;}
 // The page saves field assignments and only fills unassigned sites. Exercise
 // real panel lookup, fresh reads, revisions and worker-side field resolution.
 const website={creationId:crypto.randomUUID(),name:'Two websites',system:'source',panelId:'panel',platformMode:'selected',providers:[],
   platforms:['JAVGuru','FullPorner'],assignIfEmpty:['JAVGuru','FullPorner'],groupCatalogRevision:7,
   mappings:[{source:'title',target:'title',platform:'common'},
     {source:'director',target:'group:custom-director',platform:'JAVGuru'},
     {source:'originalTitle',target:'title',platform:'FullPorner'}]};
 assert.equal((await call('/metadata-mappings',{...website,assignIfEmpty:['local']})).status,409);
 const write=await call('/metadata-mappings',website);
 assert.equal(write.status,201);
 const savedId=write.data.profile.id;
 const fresh=async()=> (await call('/metadata-mappings?panelId=panel')).data.profiles.find((profile:{id:string})=>profile.id===savedId);
 assert.deepEqual((await fresh()).defaultSites.sort(),['FullPorner','JAVGuru']);
 const replay=await call('/metadata-mappings',website);
 assert.equal(replay.data.profile.id,savedId);
 assert.equal((await call('/metadata-mappings',{...website,name:'Conflicting draft'})).status,409);
 const another=await call('/metadata-mappings',{...website,creationId:crypto.randomUUID(),name:'Other mapping'});
 assert.equal(another.status,201);
 const sourceJob=(url:string)=>jobMetadataMapping(env,{panelId:'panel',sourceUrl:url});
 const assigned=await sourceJob('https://jav.guru/31/sample/');
 assert.equal(assigned.id,savedId);
 assert.equal(Object.hasOwn(assigned,'assignIfEmpty'),false);
 await db.prepare('UPDATE jobs SET metadata_mapping_snapshot=?::jsonb WHERE id=?').bind(JSON.stringify(assigned),jobId).run();
 const data={patch:{title:'Shared'},projectData:{director:'A director',originalTitle:'Specific'}};
 assert.deepEqual((await applyMetadataMapping(env,{...job,source_url:'https://jav.guru/31/sample/'},data)).patch,
   {title:'Shared',customGroups:{'custom-director':['A director']}});
 assert.deepEqual((await applyMetadataMapping(env,{...job,source_url:'https://fullporner.com/watch/example'},data)).patch,{title:'Specific'});
 const editing={...website,creationId:undefined};
 const narrower={...editing,platforms:['FullPorner'],assignIfEmpty:[],mappings:[website.mappings[0]],revision:1};
 assert.equal((await call('/metadata-mappings/'+savedId,narrower,'PUT')).status,200);
 assert.equal((await call('/metadata-mappings/'+savedId,{...editing,revision:1},'PUT')).status,409);
 assert.deepEqual((await fresh()).defaultSites,['FullPorner']);
 assert.equal((await sourceJob('https://fullporner.com/watch/example')).revision,2);
 await assert.rejects(()=>sourceJob('https://jav.guru/31/sample/'),/mapping_required/);
 assert.equal((await applyMetadataMapping(env,{...job,source_url:'https://fullporner.com/watch/example'},data)).patch.title,'Specific');
 const retained=(await call('/metadata-mappings',value)).data.profile;
 await db.prepare("INSERT INTO sessions(hash,expires_at) VALUES('reset-session',?)").bind(now()+3600).run();
 await db.prepare("INSERT INTO flow_operator(id,username,password_hash,salt) VALUES(1,'fixture','reset-password','salt')").run();
 await db.prepare("SELECT flow_reset_workspace('workspace','reset-session','reset-password')").run();
 assert.ok(await db.prepare('SELECT id FROM metadata_mapping_profiles WHERE id=?').bind(retained.id).first(),'Workspace reset preserves reusable panel profiles.');
 await db.prepare("SELECT flow_reset_workspace('factory','reset-session','reset-password')").run();
 assert.equal(await db.prepare('SELECT count(*)::int AS n FROM metadata_mapping_profiles').first('n'),0,'Factory reset clears profiles with their panels.');

});
