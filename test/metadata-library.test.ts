import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile,readdir} from 'node:fs/promises';
import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {ZodError} from 'zod';
import {connect,database} from '../src/server/database';
import {indexMetadata,indexPendingMetadata,metadataLibraryRoutes} from '../src/server/metadata-library';
import type {ContextEnv,Env} from '../src/server/types';

test('metadata library preserves provider identity and exact media tracing',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL,'Requires disposable TEST_DATABASE_URL.');
  const schema='library_'+crypto.randomUUID().replaceAll('-','');
  const admin=connect(process.env.TEST_DATABASE_URL);
  await admin`SET client_min_messages='warning'`;
  await admin`CREATE SCHEMA ${admin(schema)}`;
  const url=new URL(process.env.TEST_DATABASE_URL);
  url.searchParams.set('search_path',schema);
  const migration=connect(url.href),db=database(url.href,4);
  t.after(async()=>{await db.close();await migration.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await migration`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  const dir=new URL('../migrations/',import.meta.url);
  for(const name of (await readdir(dir)).filter(n=>n.endsWith('.sql')).sort())await migration.unsafe(await readFile(new URL(name,dir),'utf8')).simple();
  const env={DB:db} as Env;
  const app=new Hono<ContextEnv>().route('/api',metadataLibraryRoutes);
  app.onError((error,c)=>error instanceof HTTPException?error.getResponse():c.json({error:error.message},error instanceof ZodError?400:500));
  const get=async(path:string)=>{
    const response=await app.request('http://fixture/api'+path,{},env);
    assert.equal(response.status,200,await response.clone().text());
    return response.json();
  };
  const put=async(path:string,data:unknown)=>{
    const response=await app.request('http://fixture/api'+path,{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify(data)},env);
    assert.equal(response.status,200,await response.clone().text());
    return response.json();
  };
  await db.prepare("INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('connection','https://hub.example.test','subject','Fixture','{}',0)").run();
  await db.prepare("INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('panel','connection','Fixture panel','https://panel.example.test',?,'admin')").bind(crypto.randomUUID()).run();
  async function job(code:string,metadata:Record<string,unknown>,status='approved'){
    metadata=JSON.parse(JSON.stringify(metadata));
    const patch=metadata.patch as Record<string,unknown>|undefined;
    if(patch?.referenceCode)patch.referenceCode=code;
    const id=crypto.randomUUID(),asset=crypto.randomUUID(),upload=crypto.randomUUID();
    await db.prepare(`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,reference_code,panel_id,status,stage,
      available_at,created_at,updated_at,metadata,metadata_version,metadata_status)
      VALUES(?,?,?,?,'https://jable.tv/videos/library-fixture/','highest','Original fixture',?,'panel','completed','completed',0,1,1,?,1,?)`)
      .bind(id,asset,upload,id,code,JSON.stringify(metadata),status).run();
    return {id,asset,upload,metadata};
  }
  const performer={kind:'performer',provider:'javbus',sourceId:'actor-101',name:'English Name',originalName:'\u539f\u540d',aliases:['Sample Alias'],sourceUrl:'https://www.javbus.com/star/actor-101'};
  const modern={patch:{title:'English release title',referenceCode:'ABC-001',performers:['English Name'],studio:'Example Studio',tags:['Example Tag']},projectData:{releaseDate:'2026-01-01',presentation:{language:'en',formatVersion:2},entities:[performer,
    {...performer,provider:'javdb',sourceUrl:'https://javdb.com/actors/actor-101'},
    {kind:'studio',provider:'r18dev',sourceId:'studio-1',name:'Example Studio',sourceUrl:'https://r18.dev/studios/studio-1'},
    {kind:'series',provider:'javdb',sourceId:'series-1',name:'Example Series',sourceUrl:'https://javdb.com/series/series-1'},
    {kind:'tag',provider:'javdb',sourceId:'tag-1',name:'Example Tag',sourceUrl:'https://javdb.com/tags/tag-1'},
  ]}};
  const first=await job('abc_001',modern);
  await t.test('canonical approved tags reuse one identity across providers without merging people',async()=>{
    const make=(provider:string,name:string)=>({automatic:true,patch:{title:'Canonical tags',tags:[name,'4K','Exclusive Distribution']},projectData:{entities:[{kind:'tag',provider,sourceId:'source-tag',name,sourceUrl:provider==='javdb'?'https://javdb.com/tags/source-tag':'https://www.javbus.com/genre/source-tag'},{kind:'tag',provider:'javdb',sourceId:'format',name:'4K'}],original:{tags:['4K']}}});
    const a=await job('TAGS-001',make('javdb','Shared - Genre')),b=await job('TAGS-002',make('javbus','  SHARED-genre  '));
    await Promise.all([indexMetadata(env,a.id),indexMetadata(env,b.id)]);
    const one=await get('/library/movies/TAGS-001'),two=await get('/library/movies/TAGS-002');
    const tags=(value:{entities:{id:string;kind:string;provider:string}[]})=>value.entities.filter(entity=>entity.kind==='tag');
    assert.equal(tags(one).length,1);assert.equal(tags(two).length,1);assert.equal(tags(one)[0].id,tags(two)[0].id);assert.equal(tags(one)[0].provider,'flow');
    assert.deepEqual(one.movie.patch.tags,['Shared - Genre']);assert.equal(one.movie.projectData.tagSources[0].provider,'javdb');assert.equal(two.movie.projectData.tagSources[0].provider,'javbus');
    const manual=await job('TAGS-003',{automatic:false,patch:{title:'Manual tags',tags:['4K','Shared / Genre','Shared-Genre']}});
    await indexMetadata(env,manual.id);const three=await get('/library/movies/TAGS-003');
    assert.equal(tags(three).length,3);assert.ok(three.entities.some((entity:{name:string})=>entity.name==='4K'));
    await db.prepare("UPDATE library_assets SET signature='library-v2:legacy' WHERE job_id=?").bind(a.id).run();
    const backfill=await indexPendingMetadata(env,100);assert.ok(backfill.indexed>0);
    const signature=await db.prepare('SELECT signature FROM library_assets WHERE job_id=?').bind(a.id).first<string>('signature');assert.match(signature!,/^library-v3:/);
  });

  await t.test('English source and translation evidence is separate from original text and rejects untrusted links',async()=>{
    const proof={provider:'javdatabase',sourceUrl:'https://www.javdatabase.com/movies/TEXT-001/',referenceCode:'TEXT-001',fetchedAt:new Date().toISOString()};
    const entry=await job('TEXT-001',{patch:{title:'Actual English title'},projectData:{presentation:{language:'en',formatVersion:6},textSources:[
      {field:'title',language:'en',value:'Actual English title',sourceField:'title',translationStatus:'not-declared',...proof},
      {field:'semanticDescription',language:'en',value:'Translated synopsis',sourceField:'semanticDescription',translationStatus:'machine-translated',...proof},
      {field:'semanticDescription',language:'ja',value:'説明',sourceField:'description_ja',...proof},
      {field:'title',language:'en',value:'Untrusted',...proof,sourceUrl:'https://evil.example/title'},
      {field:'title',language:'en',value:'Unknown provider',...proof,provider:'unknown-provider'},
    ],translationPending:['caption'],translations:{semanticDescription:{engine:'mymemory',reviewed:false}},unresolvedCastCredits:[{name:'Unmatched spelling'}]}});
    await indexMetadata(env,entry.id);
    const detail=await get('/library/movies/TEXT-001');
    const data=detail.movie.projectData;
    assert.equal(data.textSources.length,3);assert.equal(data.textSources[1].translationStatus,'machine-translated');
    assert.equal(data.textSources[2].value,'説明');assert.deepEqual(data.translationPending,['caption']);
    assert.equal(data.translations.semanticDescription.reviewed,false);assert.equal(data.unresolvedCastCredits[0].name,'Unmatched spelling');
  });
  await t.test('independent English actor profiles preserve the credited source identity',async()=>{
    const proof={provider:'releaseindex',sourceId:'/performer/example-actor',sourceUrl:'https://releaseindex.app/performer/example-actor',fetchedAt:new Date().toISOString()};
    const entity={...performer,provider:'avchecker',sourceId:'/actor/male-credit/',name:'English Actor',originalName:'男優',sourceUrl:'https://av-checker.com/actor/male-credit/',nameProvenance:proof};
    const entry=await job('NAMEPROOF-001',{patch:{title:'A source title',performers:['English Actor']},projectData:{presentation:{language:'en',formatVersion:7},entities:[entity],cast:[{name:'English Actor',originalNames:['男優'],englishAvailable:true,sources:[{provider:'avchecker',sourceId:'/actor/male-credit/',sourceUrl:'https://av-checker.com/actor/male-credit/'}],nameProvenance:proof}]}});
    await indexMetadata(env,entry.id);const detail=await get('/library/movies/NAMEPROOF-001');
    assert.equal(detail.movie.projectData.cast[0].nameProvenance.sourceUrl,proof.sourceUrl);
    const actor=detail.entities.find((entity:Record<string,unknown>)=>entity.sourceId==='/actor/male-credit/');
    assert.equal(actor.provider,'avchecker');assert.equal(actor.nameProvenance.provider,'releaseindex');
  });
  await t.test('release-linked Javguru profile proof survives indexing without admitting a lookalike host',async()=>{
    const proof={provider:'javguru',sourceId:'/actress/example-credit/',sourceUrl:'https://jav.guru/actress/example-credit/',fetchedAt:new Date().toISOString()};
    const entity={...performer,provider:'javguru',sourceId:'/actress/example-credit/',name:'Example Credit',originalName:'Source alias',sourceUrl:proof.sourceUrl,nameProvenance:proof};
    const entry=await job('GURUPROOF-001',{patch:{title:'Source title',performers:['Example Credit']},projectData:{entities:[entity],
      performerLookups:[{...proof,name:'Example Credit',originalName:'Source alias',status:'verified'},{...proof,sourceUrl:'https://jav.guru.evil.test/actress/example-credit/',name:'Wrong host',status:'verified'}]}});
    await indexMetadata(env,entry.id);const detail=await get('/library/movies/GURUPROOF-001');
    const actor=detail.entities.find((item:Record<string,unknown>)=>item.sourceId===proof.sourceId);
    assert.equal(actor.nameProvenance.sourceUrl,proof.sourceUrl);
    assert.equal(detail.movie.projectData.performerLookups[0].sourceUrl,proof.sourceUrl);
    assert.equal(detail.movie.projectData.performerLookups[1].status,'unavailable');
    assert.equal(detail.movie.projectData.performerLookups[1].sourceUrl,undefined);
  });
  await t.test('Wikidata name proof and deferred native identities survive indexing',async()=>{
    const proof={provider:'wikidata',sourceId:'Q11430122',sourceUrl:'https://www.wikidata.org/wiki/Q11430122',fetchedAt:new Date().toISOString()};
    const entity={...performer,sourceId:'wikidata-proof-fixture',name:'Verified Name',nameProvenance:proof};
    const entry=await job('WIKIPROOF-001',{patch:{title:'Source title',performers:['Verified Name']},projectData:{entities:[entity],performerLookups:[{...proof,name:'Verified Name',originalName:'Native identity',status:'verified'},{provider:'wikidata',originalName:'Deferred identity',status:'deferred',reason:'identity_budget_exhausted'}]}});
    await indexMetadata(env,entry.id);const detail=await get('/library/movies/WIKIPROOF-001');
    assert.equal(detail.movie.projectData.performerLookups[0].sourceUrl,proof.sourceUrl);
    assert.equal(detail.movie.projectData.performerLookups[1].status,'deferred');
    assert.equal(detail.movie.projectData.performerLookups[1].originalName,'Deferred identity');
    assert.equal(detail.entities.find((item:Record<string,unknown>)=>item.sourceId==='wikidata-proof-fixture').nameProvenance.provider,'wikidata');
  });
  await t.test('same display name on different providers remains two linked performers',async()=>{
    assert.deepEqual(await indexMetadata(env,first.id),{indexed:true});
    const detail=await get('/library/movies/ABC-001');
    assert.equal(detail.movie.title,'English release title');
    assert.equal(detail.movie.projectData.releaseDate,'2026-01-01');
    assert.equal(detail.assets.length,1);
    assert.deepEqual([detail.assets[0].jobId,detail.assets[0].assetId,detail.assets[0].uploadId],[first.id,first.asset,first.upload]);
    const actors=detail.entities.filter((e:Record<string,unknown>)=>e.kind==='performer');
    assert.equal(actors.length,2);assert.notEqual(actors[0].id,actors[1].id);
    assert.ok(detail.entities.some((e:Record<string,unknown>)=>e.kind==='studio'&&e.provider==='r18dev'));
    assert.equal(detail.movie.performers.length,2);
    assert.equal(detail.movie.studio.name,'Example Studio');
  });
  await t.test('verified cast mapping displays one credit while retaining every provider identity',async()=>{
    const entry=await job('GROUPED-001',{...modern,projectData:{...modern.projectData,entities:modern.projectData.entities.filter(entity=>entity.kind==='performer').map(entity=>({...entity,sourceId:'grouped-101'})),cast:[{name:'English Name',sources:[{provider:'javbus',sourceId:'grouped-101'},{provider:'javdb',sourceId:'grouped-101'}]}]}});
    await indexMetadata(env,entry.id);
    const detail=await get('/library/movies/GROUPED-001');
    assert.equal(detail.movie.performers.length,1);
    assert.equal(detail.movie.performers[0].identities.length,2);
    assert.equal(detail.entities.filter((entity:Record<string,unknown>)=>entity.kind==='performer').length,2);
  });
  await t.test('backfilling old text cannot overwrite a newer English movie or entity',async()=>{
    const old=await job('ABC-001',{patch:{title:'\u53e4\u3044\u984c\u540d',performers:['\u53e4\u3044\u540d\u524d','English Name']},projectData:{entities:[{...performer,name:'\u53e4\u3044\u540d\u524d'},
      {...performer,sourceId:'different-actor',name:'English Name',sourceUrl:'https://javbus.com/star/different-actor'}]}});
    await indexMetadata(env,old.id);
    const detail=await get('/library/movies/abc_001');
    assert.equal(detail.movie.title,'English release title');
    assert.equal(detail.assets.length,2);assert.equal(detail.movie.assetCount,2);
    assert.equal(detail.entities.filter((e:Record<string,unknown>)=>e.kind==='performer').length,3);
    const stableActor=detail.entities.find((e:Record<string,unknown>)=>e.provider==='javbus'&&e.sourceId==='actor-101');
    assert.equal(stableActor.name,'English Name');
    assert.ok(stableActor.aliases.includes('\u53e4\u3044\u540d\u524d'));
    const found=await get('/library?q='+encodeURIComponent('\u53e4\u3044\u540d\u524d')+'&kind=performer');
    assert.ok(found.entities.some((e:Record<string,unknown>)=>e.id===stableActor.id));
    const related=await get('/library/entities/'+stableActor.id);
    assert.equal(related.movies.length,1);assert.equal(related.assets.length,2);
  });
  await t.test('actual native titles and proper names remain visible and malformed identities are skipped',async()=>{
    const entry=await job('LEG-001',{patch:{title:'\u65e5\u672c\u8a9e\u984c\u540d',performers:['\u65e5\u672c\u540d']},projectData:{presentation:{formatVersion:2,language:'ja'},entities:[
      {...performer,sourceId:'legacy-name',name:'\u65e5\u672c\u540d',originalName:undefined,sourceUrl:'https://javbus.com/star/legacy-name'},
      {...performer,sourceId:'unsafe-source',sourceUrl:'https://evil.example.test/actor'},
      {...performer,provider:'unregistered',sourceId:'unknown'},
    ]}});
    await indexMetadata(env,entry.id);
    const detail=await get('/library/movies/LEG-001');
    assert.equal(detail.movie.title,'\u65e5\u672c\u8a9e\u984c\u540d');
    assert.equal(detail.movie.englishTitleAvailable,false);assert.equal(detail.movie.titleLanguage,'original');
    assert.equal(detail.movie.projectData.originalTitle,'\u65e5\u672c\u8a9e\u984c\u540d');
    assert.equal(detail.entities.length,1);assert.equal(detail.entities[0].name,'\u65e5\u672c\u540d');
    assert.equal(detail.entities[0].englishAvailable,false);assert.equal(detail.entities[0].displayLanguage,'original');
    assert.equal(detail.entities[0].originalName,'\u65e5\u672c\u540d');
  });
  await t.test('stale metadata and unapproved candidates never enter the library',async()=>{
    assert.deepEqual(await indexMetadata(env,first.id,undefined,0),{indexed:false});
    assert.deepEqual(await indexMetadata(env,first.id,{patch:{title:'Injected'}}),{indexed:false});
    const pending=await job('PEND-001',modern,'review');
    assert.deepEqual(await indexMetadata(env,pending.id),{indexed:false});
    const stale=await job('STALE-001',modern);
    const intercepted={...env,DB:{...db,batch:async(...args:Parameters<typeof db.batch>)=>{
      await db.prepare('UPDATE jobs SET metadata_version=2 WHERE id=?').bind(stale.id).run();
      return db.batch(...args);
    }}};
    assert.deepEqual(await indexMetadata(intercepted,stale.id),{indexed:false});
    assert.equal(await db.prepare('SELECT job_id FROM library_assets WHERE job_id=?').bind(stale.id).first(),null);
  });
  await t.test('media IDs are live and a changed approval hides old relationships until reindexed',async()=>{
    await db.prepare('UPDATE jobs SET media_id=? WHERE id=?').bind('registered-media-id',first.id).run();
    let detail=await get('/library/movies/ABC-001');
    assert.equal(detail.assets.find((a:Record<string,unknown>)=>a.jobId===first.id).mediaId,'registered-media-id');
    const next={...modern,patch:{...modern.patch,referenceCode:'NEW-001'}};
    await db.prepare('UPDATE jobs SET reference_code=?,metadata=?,metadata_version=2 WHERE id=?').bind('NEW-001',JSON.stringify(next),first.id).run();
    detail=await get('/library/movies/ABC-001');
    assert.ok(!detail.assets.some((a:Record<string,unknown>)=>a.jobId===first.id));
    await indexMetadata(env,first.id);
    detail=await get('/library/movies/NEW-001');
    assert.deepEqual([detail.assets[0].assetId,detail.assets[0].uploadId,detail.assets[0].mediaId],[first.asset,first.upload,'registered-media-id']);
    const twice=await indexMetadata(env,first.id);assert.equal(twice.indexed,true);
    assert.equal((await get('/library/movies/NEW-001')).assets.length,1);
  });
  await t.test('background backfill isolates a failing record and continues with other records',async()=>{
    await job('BATCH-001',modern);await job('BATCH-002',modern);
    let fail=true;
    const interrupted={...env,DB:{...db,batch:async(...args:Parameters<typeof db.batch>)=>{
      if(fail){fail=false;throw new Error('Fixture row failure');}
      return db.batch(...args);
    }}};
    const summary=await indexPendingMetadata(interrupted);
    assert.equal(summary.failed,1);assert.ok(summary.indexed>=1);
    const recovery=await indexPendingMetadata(env);assert.equal(recovery.failed,0);assert.ok(recovery.indexed>=1);
    const filtered=await get('/library?kind=studio&q=Example');
    assert.ok(filtered.entities.every((e:Record<string,unknown>)=>e.kind==='studio'));
    assert.ok(filtered.counts.assets>=5);
    assert.equal((await app.request('http://fixture/api/library?kind=unknown',{},env)).status,400);
  });
  await t.test('manual cast edits remove stale entity links without merging by the replacement name',async()=>{
    const next={...modern,patch:{...modern.patch,referenceCode:'NEW-001',performers:['Manually changed name']}};
    await db.prepare('UPDATE jobs SET metadata=?,metadata_version=3 WHERE id=?').bind(JSON.stringify(next),first.id).run();
    await indexMetadata(env,first.id);
    const detail=await get('/library/movies/NEW-001');
    assert.equal(detail.entities.filter((entity:Record<string,unknown>)=>entity.kind==='performer').length,0);
    assert.deepEqual(detail.movie.performers,[]);
    assert.ok(detail.entities.some((entity:Record<string,unknown>)=>entity.kind==='studio'));
    const mismatch=await job('MISMATCH-001',{patch:{title:'Fixture',referenceCode:'MISMATCH-001'}});
    await db.prepare('UPDATE jobs SET reference_code=? WHERE id=?').bind('DIFFERENT-001',mismatch.id).run();
    assert.deepEqual(await indexMetadata(env,mismatch.id),{indexed:false});
    assert.equal(await db.prepare('SELECT job_id FROM library_assets WHERE job_id=?').bind(mismatch.id).first(),null);
  });
  await t.test('verified automatic original cast remains linked while manual cast removal is respected',async()=>{
    const originalName='\u539f\u6587\u6f14\u54e1';
    const metadata={automatic:true,patch:{title:'English fixture',referenceCode:'AUTO-001'},projectData:{presentation:{formatVersion:2,language:'en',original:{performers:[originalName]}},entities:[
      {...performer,sourceId:'untranslated-actor',name:originalName,originalName,aliases:[],sourceUrl:'https://javbus.com/star/untranslated-actor'},
    ]}};
    const entry=await job('AUTO-001',metadata);
    await indexMetadata(env,entry.id);
    let detail=await get('/library/movies/AUTO-001');
    assert.equal(detail.entities.length,1);
    assert.equal(detail.entities[0].name,originalName);
    assert.equal(detail.entities[0].englishAvailable,false);
    assert.ok(detail.entities[0].aliases.includes(originalName));
    const entityId=detail.entities[0].id;
    await db.prepare('UPDATE library_entities SET name=?,display_priority=0 WHERE id=?').bind('Performer untranslated-actor',entityId).run();
    detail=await get('/library/movies/AUTO-001');
    assert.equal(detail.entities[0].name,originalName);
    assert.equal(detail.movie.performers[0].name,originalName);
    const legacy=await get('/library/entities/'+entityId);
    assert.equal(legacy.entity.name,originalName);assert.equal(legacy.entity.englishAvailable,false);
    assert.equal(await db.prepare('SELECT name FROM library_entities WHERE id=?').bind(entityId).first('name'),'Performer untranslated-actor','Read repair must not mutate the database.');
    const manual={...metadata,automatic:false,patch:{...metadata.patch,performers:['Replacement actor']}};
    await db.prepare('UPDATE jobs SET metadata=?,metadata_version=2 WHERE id=?').bind(JSON.stringify(manual),entry.id).run();
    await indexMetadata(env,entry.id);
    detail=await get('/library/movies/AUTO-001');
    assert.equal(detail.entities.length,0);
  });
  await t.test('runtime, categories and curated source fields survive indexing and same-version backfill',async()=>{
    const release={patch:{title:'A factual video title',performers:['English Name'],categories:['Documentary'],tags:['Sample tag'],contentType:['Video']},projectData:{
      referenceCode:'FIELDS-001',contentId:'source-fields001',releaseDate:'2026-12-20',durationMinutes:123,series:'Sample series',director:'Sample director',label:'Sample label',
      sourceTitle:'Source fixture title',englishTitleSource:'source-published',titleTranslationStatus:'not-declared',
      performerLookups:[{provider:'javtrailers',sourceId:'fixture-profile',name:'English Name',originalName:'Original Name',sourceUrl:'https://javtrailers.com/casts/fixture-profile',status:'verified',fetchedAt:'2026-12-20T00:00:00Z'},
        {provider:'untrusted',sourceId:'untrusted-profile',sourceUrl:'https://untrusted.example.test/private',status:'verified'}],
      presentation:{language:'en',formatVersion:3,original:{title:'\u539f\u984c'}},artwork:{cover:'https://images.example.test/cover.jpg',unsafe:'http://127.0.0.1/private'},
      providerData:{javdb:{referenceCode:'FIELDS-001',durationMinutes:123,series:'Sample series',rawHtml:'<html>not catalog data</html>',cookies:'not catalog data'}},
      completeness:{availableFields:['title','performers','categories','tags','durationMinutes'],missingFields:[],englishFields:['title','performers','categories','tags'],partialEnglishFields:[]},
      fieldProvenance:{durationMinutes:{provider:'javdb',referenceCode:'FIELDS-001',sourceUrl:'https://javdb.com/v/fields',fetchedAt:'2026-12-20T00:00:00Z'}},
      entities:[{...performer,nameProvenance:{provider:'javtrailers',sourceId:'fixture-profile',sourceUrl:'https://javtrailers.com/casts/fixture-profile',fetchedAt:'2026-12-20T00:00:00Z'}}],
    }};
    const entry=await job('FIELDS-001',release);await indexMetadata(env,entry.id);
    let detail=await get('/library/movies/FIELDS-001');
    const project=detail.movie.projectData;
    assert.equal(detail.movie.title,'A factual video title');assert.equal(detail.movie.referenceCode,'FIELDS-001');
    assert.equal(project.durationMinutes,123);assert.equal(project.duration,123);assert.equal(project.series,'Sample series');assert.equal(project.director,'Sample director');assert.equal(project.label,'Sample label');assert.equal(project.contentId,'source-fields001');
    assert.deepEqual(detail.movie.patch.categories,['Documentary']);assert.deepEqual(detail.movie.patch.tags,['Sample tag']);
    assert.equal(project.artwork.cover,'https://images.example.test/cover.jpg');assert.equal(project.artwork.unsafe,undefined);
    assert.equal(project.providerData.javdb.durationMinutes,123);assert.equal(project.providerData.javdb.rawHtml,undefined);assert.equal(project.providerData.javdb.cookies,undefined);
    assert.equal(project.fieldProvenance.durationMinutes.sourceUrl,'https://javdb.com/v/fields');assert.deepEqual(project.completeness.missingFields,[]);
    assert.equal(project.sourceTitle,'Source fixture title');assert.equal(project.titleTranslationStatus,'not-declared');
    assert.equal(project.performerLookups.length,1);assert.equal(project.performerLookups[0].name,'English Name');
    assert.equal(project.performerLookups[0].sourceUrl,'https://javtrailers.com/casts/fixture-profile');
    const sourced=detail.entities.find((entity:Record<string,unknown>)=>entity.sourceId===performer.sourceId);
    assert.equal(sourced.nameProvenance.sourceUrl,'https://javtrailers.com/casts/fixture-profile');
    const profile=await get('/library/entities/'+sourced.id);
    assert.equal(profile.entity.nameProvenance.sourceId,'fixture-profile');
    await db.prepare("UPDATE library_movies SET project_data='{}'::jsonb WHERE reference_code='FIELDS-001'").run();
    await db.prepare("UPDATE library_assets SET signature='old-index-format' WHERE job_id=?").bind(entry.id).run();
    assert.ok((await indexPendingMetadata(env)).indexed>=1);
    detail=await get('/library/movies/FIELDS-001');assert.equal(detail.movie.projectData.durationMinutes,123);
    assert.equal(detail.assets[0].jobId,entry.id);assert.equal(detail.assets[0].assetId,entry.asset);assert.equal(detail.assets[0].uploadId,entry.upload);
  });
  await t.test('AVDanyu cast evidence survives indexing with exact trusted source links',async()=>{
    const proof={provider:'avdanyu',referenceCode:'CREDIT-001',sourceUrl:'https://avdanyuwiki.com/fixture-credit/',fetchedAt:'2026-12-21T00:00:00Z'};
    const person={name:'Fixture Credited Person',originalNames:['Native Credit'],englishAvailable:true,sources:[{...proof,sourceId:'credit/CREDIT-001/0123456789abcdef01234567'}]};
    const entry=await job('CREDIT-001',{automatic:true,patch:{title:'Fixture release',referenceCode:'CREDIT-001',performers:[person.name]},provenance:{performers:proof},projectData:{cast:[person],unidentifiedCastCredits:[{gender:'female',marker:'Unknown',provenance:proof}],entities:[{kind:'performer',provider:'avdanyu',sourceId:'credit/CREDIT-001/0123456789abcdef01234567',name:person.name,sourceUrl:proof.sourceUrl}]}});
    await indexMetadata(env,entry.id);
    const detail=await get('/library/movies/CREDIT-001');
    assert.equal(detail.movie.projectData.cast[0].sources[0].provider,'avdanyu');
    assert.equal(detail.movie.projectData.unidentifiedCastCredits[0].marker,'Unknown');
    assert.equal(detail.movie.projectData.cast[0].sources[0].sourceUrl,proof.sourceUrl);
    assert.equal(detail.entities.filter((entity:Record<string,unknown>)=>entity.provider==='avdanyu').length,1);
  });
  await t.test('full cast, individual language gaps and safe name evidence survive the library projection',async()=>{
    const source={provider:'javdb',referenceCode:'CAST-001',sourceUrl:'https://javdb.com/v/cast-fixture',fetchedAt:'2026-12-21T00:00:00Z'};
    const cast=Array.from({length:128},(_,index)=>({name:index===127?'\u4f50\u85e4\u592a\u90ce':'Actor Number '+index,originalNames:['Original '+index],aliases:['Alias '+index],englishAvailable:true,
      ...(index===127?{nameVariants:[{value:'\u4f50\u85e4\u592a\u90ce',language:'ja',script:'Jpan',preferred:true,source:{...source,sourceId:'cast-127'}},{value:'Taro Sato',language:'en',script:'Latn',preferred:false,source:{provider:'releaseindex',sourceId:'/performer/taro-sato',sourceUrl:'https://releaseindex.app/performer/taro-sato',referenceCode:'CAST-001',fetchedAt:source.fetchedAt}}]}:{}),
      sources:[{...source,sourceId:'cast-'+index}],...(index===0?{nameProvenance:{provider:'javtrailers',sourceId:'profile-zero',sourceUrl:'https://javtrailers.com/casts/profile-zero',fetchedAt:source.fetchedAt}}:{})}));
    const entry=await job('CAST-001',{automatic:true,patch:{title:'A sample film',referenceCode:'CAST-001',performers:cast.map(person=>person.name),tags:['Documentary'],caption:'Source caption.',semanticDescription:'Source description.'},projectData:{
      cast,castSummary:{count:1,englishNames:128,needsIdentityReview:false},titleCleanup:{originalTitle:'A sample film - Actor Number 0',removedNames:['Actor Number 0'],method:'verified-cast-names'},
      presentation:{language:'en',formatVersion:4,original:{performers:cast.map(person=>person.originalNames[0])}},
      entities:cast.map((person,index)=>({kind:'performer',provider:'javdb',sourceId:'cast-'+index,name:person.name,originalName:person.originalNames[0],aliases:person.aliases,sourceUrl:source.sourceUrl})),
    }});
    await indexMetadata(env,entry.id);
    const detail=await get('/library/movies/CAST-001'),project=detail.movie.projectData;
    assert.equal(project.cast.length,128);assert.equal(project.castSummary.count,128);assert.equal(project.castSummary.englishNames,127);
    assert.equal(project.cast[127].englishAvailable,false);assert.equal(project.cast[127].sources[0].sourceId,'cast-127');
    assert.deepEqual(project.cast[127].nameVariants.map((variant:{value:string;language:string})=>[variant.value,variant.language]),[['\u4f50\u85e4\u592a\u90ce','ja'],['Taro Sato','en']]);
    assert.equal(project.cast[0].nameProvenance.sourceUrl,'https://javtrailers.com/casts/profile-zero');
    assert.equal(project.presentation.original.performers.length,128);
    assert.equal(project.titleCleanup.originalTitle,'A sample film - Actor Number 0');
    assert.equal(detail.entities.filter((entity:Record<string,unknown>)=>entity.kind==='performer').length,128);
    assert.equal(detail.movie.patch.caption,'Source caption.');assert.equal(detail.movie.patch.semanticDescription,'Source description.');
  });
  await t.test('a reviewed English name follows one exact source identity and queues synced metadata',async()=>{
    const proof={provider:'javdatabase',referenceCode:'MANUAL-NAME-001',sourceUrl:'https://www.javdatabase.com/movies/MANUAL-NAME-001/',fetchedAt:new Date().toISOString()};
    const performer={kind:'performer',provider:'javdatabase',sourceId:'/idols/fixture-person/',name:'\u5c71\u7530\u592a\u90ce',originalName:'\u5c71\u7530\u592a\u90ce',aliases:[],sourceUrl:'https://www.javdatabase.com/idols/fixture-person/'};
    const person={name:'\u5c71\u7530\u592a\u90ce',originalNames:['\u5c71\u7530\u592a\u90ce'],aliases:[],englishAvailable:false,
      sources:[{...proof,sourceId:performer.sourceId}],nameVariants:[{value:'\u5c71\u7530\u592a\u90ce',language:'ja',script:'Jpan',preferred:true,source:{...proof,sourceId:performer.sourceId}}]};
    const entry=await job('MANUAL-NAME-001',{automatic:true,patch:{referenceCode:'MANUAL-NAME-001',title:'Fixture release',performers:[person.name]},provenance:{performers:proof},projectData:{presentation:{language:'en',formatVersion:7},entities:[performer],cast:[person],castSummary:{count:1,englishNames:0,needsIdentityReview:false}}});
    await indexMetadata(env,entry.id);
    const before=await get('/library/movies/MANUAL-NAME-001');
    const entity=before.entities.find((value:Record<string,unknown>)=>value.sourceId===performer.sourceId);
    assert.ok(entity);
    const result=await put('/library/entities/'+encodeURIComponent(entity.id as string)+'/english-name',{name:'Taro Yamada',expectedName:person.name});
    assert.equal(result.saved,true);assert.equal(result.updatedReleases,1);
    const after=await get('/library/movies/MANUAL-NAME-001');
    assert.deepEqual(after.movie.patch.performers,['Taro Yamada']);
    assert.equal(after.movie.projectData.cast[0].name,'Taro Yamada');
    assert.equal(after.movie.projectData.cast[0].manualNameReview.value,'Taro Yamada');
    assert.ok(after.movie.projectData.cast[0].originalNames.includes(person.name));
    assert.equal(after.entities.find((value:Record<string,unknown>)=>value.sourceId===performer.sourceId).name,'Taro Yamada');
  });
  await t.test('legacy code titles repair to factual source data without treating a product bundle as the video title',async()=>{
    const actual='\u539f\u984c\u306e\u6620\u753b';
    const entry=await job('TITLE-001',{patch:{title:'TITLE-001'},projectData:{presentation:{language:'en',formatVersion:2,untranslatedFields:['title'],original:{title:actual}}}});
    await indexMetadata(env,entry.id);
    let detail=await get('/library/movies/TITLE-001');assert.equal(detail.movie.title,actual);assert.equal(detail.movie.referenceCode,'TITLE-001');
    await db.prepare("UPDATE library_movies SET title='TITLE-001',display_priority=2 WHERE reference_code='TITLE-001'").run();
    detail=await get('/library/movies/TITLE-001');assert.equal(detail.movie.title,actual);assert.equal(detail.movie.titleLanguage,'original');
    await indexMetadata(env,entry.id);assert.equal(await db.prepare("SELECT title FROM library_movies WHERE reference_code='TITLE-001'").first('title'),actual);
    const bundle=await job('TITLE-002',{patch:{title:'TITLE-002'},projectData:{presentation:{language:'en',formatVersion:2,original:{title:'Product photo set'},notes:['The provider title may describe a physical edition. Review the release identity.']}}});
    await db.prepare('UPDATE jobs SET title=? WHERE id=?').bind('The actual source video title',bundle.id).run();
    await indexMetadata(env,bundle.id);
    detail=await get('/library/movies/TITLE-002');assert.equal(detail.movie.title,'The actual source video title');assert.notEqual(detail.movie.title,detail.movie.referenceCode);
  });
  await t.test('parallel movies lock shared entities in a consistent order and preserve English display priority',async()=>{
    const cast=['a','b','c'].map(id=>({kind:'performer',provider:'javdb',sourceId:'concurrent-'+id,name:'Concurrent '+id,
      aliases:['Alias '+id,'Other '+id],sourceUrl:'https://javdb.com/actors/concurrent-'+id}));
    const make=(reverse=false,title='Concurrent English movie',english=true)=>({patch:{title,performers:cast.map(actor=>actor.name)},
      projectData:{presentation:{language:english?'en':'ja',formatVersion:english?2:1},entities:reverse?[...cast].reverse().map(actor=>({...actor,aliases:[...actor.aliases].reverse()})):cast}});
    await migration.unsafe(`CREATE FUNCTION library_test_pause() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN PERFORM pg_sleep(0.02); RETURN NEW; END$$;
      CREATE TRIGGER library_test_pause BEFORE INSERT ON library_entities FOR EACH ROW EXECUTE FUNCTION library_test_pause();`).simple();
    try{
      const [a,b]=await Promise.all([job('RACE-001',make()),job('RACE-002',make(true))]);
      const results=await Promise.all([indexMetadata(env,a.id),indexMetadata(env,b.id)]);
      assert.ok(results.every(result=>result.indexed));
      for(const code of ['RACE-001','RACE-002'])assert.equal((await get('/library/movies/'+code)).entities.length,3);
      const [legacy,english]=await Promise.all([job('RACE-003',make(true,'\u65e7\u984c\u540d',false)),job('RACE-003',make(false,'English title retained'))]);
      const sameCode=await Promise.all([indexMetadata(env,legacy.id),indexMetadata(env,english.id)]);
      assert.ok(sameCode.every(result=>result.indexed));
      const detail=await get('/library/movies/RACE-003');
      assert.equal(detail.movie.title,'English title retained');
      assert.equal(detail.assets.length,2);
      assert.equal(detail.entities.length,3);
    }finally{
      await migration.unsafe('DROP TRIGGER library_test_pause ON library_entities; DROP FUNCTION library_test_pause();').simple();
    }
  });
});
