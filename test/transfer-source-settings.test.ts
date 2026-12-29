import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {ZodError} from 'zod';
import {database,connect} from '../src/server/database';
import {transferConfigurationRoutes,transferConfigurationInput} from '../src/server/transfer-configurations';
import {jobMetadataMapping} from '../src/server/metadata-job-mapping';
import {browseRoutes} from '../src/server/browse';
import {configurationSourceSite,configurationPresetId,type TransferConfigurationSettings} from '../src/lib/transfer-configuration';
import {sourceCatalog} from '../src/lib/source-catalog';
import {digest,now} from '../src/server/security';
import type {ContextEnv,Env} from '../src/server/types';

test('configuration source helpers use exact hosts and explicit per-site overrides',()=>{
  for(const [host,site] of Object.entries({'jable.tv':'JableTV','fs1.app':'JableTV','www.missav.ai':'MissAV','supjav.com':'SupJav','www.hqporner.com':'HQPorner','m.hqporner.com':'HQPorner','josporn.club':'JOSPorn','joysporn.com':'JoysPorn','rexporn.pro':'RexPorn','www.fullporn.to':'FullPorn'}))assert.equal(configurationSourceSite('https://'+host+'/video'),site);
  for(const value of ['https://hanime1.me/video','https://huangguoai.com/video','', 'not-a-url','https://joysporn.com.evil.test/view/1','http://localhost/file','ftp://joysporn.com/view/1','https://user@joysporn.com/view/1','https://joysporn.com:8443/view/1'])assert.equal(configurationSourceSite(value),undefined);
  const settings:TransferConfigurationSettings={siteMode:'ask',sites:['JoysPorn'],quality:'ask',panelIds:['p'],metadataMappingIds:{p:'global'},metadataMappingIdsBySite:{JoysPorn:{p:'site'}}};
  assert.equal(configurationPresetId(settings,'p','JoysPorn'),'site');
  assert.equal(configurationPresetId(settings,'p','JableTV'),'global');assert.equal(configurationPresetId(settings,'p'),'global');
  assert.equal(configurationPresetId(settings,'other','JoysPorn'),undefined);
});

test('mixed-source configurations route exact immutable snapshots, fence edits and protect presets',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL,'Use a disposable database.');
  const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='sources_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
  const sql=connect(url.href),db=database(url.href,6),original=globalThis.fetch;
  t.after(async()=>{globalThis.fetch=original;await db.close();await sql.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await sql`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())await sql.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  await sql`INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('c','https://hub.example.test','fixture','Fixture','unused',0)`;
  for(const id of ['p','p2'])await sql`INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES(${id},'c',${id},'https://panel.example.test',${id},'admin')`;
  const ids={jav:crypto.randomUUID(),joy:crypto.randomUUID(),hq:crypto.randomUUID(),legacy:crypto.randomUUID(),replacement:crypto.randomUUID()};
  for(const [id,panel,system,platforms] of [[ids.jav,'p','jav',['jav']],[ids.joy,'p','source',['JoysPorn']],[ids.hq,'p','source',['HQPorner']],[ids.replacement,'p','source',['JoysPorn']],[ids.legacy,'p2','by-source',undefined]] as const){
    const definition={system,platforms,providers:system==='source'?[]:['javtrailers'],mappings:[{source:'title',target:'title',...(platforms?{platform:'common'}:{})}],groupCatalogRevision:null};
    await db.prepare('INSERT INTO metadata_mapping_profiles(id,panel_id,name,definition,created_at,updated_at) VALUES(?,?,?,?::jsonb,0,0)').bind(id,panel,id,JSON.stringify(definition)).run();
  }
  let beforeCapabilities:(()=>Promise<void>)|undefined;
  globalThis.fetch=async input=>{
    assert.equal(String(input),'https://panel.example.test/api/v1/integrations/capabilities','No external requests are allowed.');
    if(beforeCapabilities){const hook=beforeCapabilities;beforeCapabilities=undefined;await hook();}
    return Response.json({metadataFields:['title']});
  };
  const env={DB:db,ENCRYPTION_KEY:'a'.repeat(64),PUBLIC_ORIGIN:'https://flow.example.test'} as Env;
  const app=new Hono<ContextEnv>();
  app.onError((error,c)=>c.json({error:error.message},error instanceof HTTPException?error.status:error instanceof ZodError?400:500));
  app.route('/',transferConfigurationRoutes);app.route('/',browseRoutes);
  async function call(path:string,value?:unknown,method=value?'POST':'GET'){
    const response=await app.request('https://flow.example.test'+path,{method,headers:{'Content-Type':'application/json'},body:value?JSON.stringify(value):undefined},env);
    return {status:response.status,data:await response.json()};
  }
  const jableCategory=sourceCatalog.find(site=>site.id==='JableTV')!.groups[0].targets[0].id;
  const settings:TransferConfigurationSettings={siteMode:'ask',sites:['JableTV','JoysPorn','HQPorner'],quality:'highest',panelIds:['p','p2'],metadataMappingIds:{p2:ids.legacy},metadataMappingIdsBySite:{JableTV:{p:ids.jav},JoysPorn:{p:ids.joy},HQPorner:{p:ids.hq}},sourceTargets:{JableTV:{categoryMode:'selected',categories:[jableCategory]},JoysPorn:{categoryMode:'all',categories:[]},HQPorner:{categoryMode:'all',categories:[]}}};
  let id='',revision=1;
  await t.test('save explicit per-site presets for multiple destinations and retain every FK',async()=>{
    const result=await call('/transfer-configurations',{name:'Mixed',settings});assert.equal(result.status,201,JSON.stringify(result.data));id=result.data.id;
    const saved=await db.prepare('SELECT settings FROM transfer_configurations WHERE id=?').bind(id).first<{settings:unknown}>();assert.deepEqual(saved!.settings,settings);
    assert.equal(await db.prepare('SELECT count(*)::int n FROM transfer_configuration_metadata_mappings WHERE configuration_id=?').bind(id).first('n'),4);
    for(const profile of [ids.jav,ids.joy,ids.hq,ids.legacy])await assert.rejects(()=>db.prepare('DELETE FROM metadata_mapping_profiles WHERE id=?').bind(profile).run(),error=>(error as {code:string}).code==='23503');
  });
  await t.test('actual source chooses its preset while explicit mismatches and unconfigured sources fail',async()=>{
    for(const [sourceUrl,expected] of [['https://jable.tv/videos/abc-001/',ids.jav],['https://joysporn.com/view/9001',ids.joy],['https://hqporner.com/hdporn/100-fixture.html',ids.hq]]){
      assert.equal((await jobMetadataMapping(env,{panelId:'p',configurationId:id,sourceUrl})).id,expected);
    }
    await assert.rejects(()=>jobMetadataMapping(env,{panelId:'p',configurationId:id,sourceUrl:'https://jable.tv/videos/abc-001/',metadataMappingId:ids.joy}),/differs/);
    await assert.rejects(()=>jobMetadataMapping(env,{panelId:'p2',configurationId:id,sourceUrl:'https://rexporn.pro/watch/123/'}),/source saved/);
    await assert.rejects(()=>jobMetadataMapping(env,{panelId:'p',configurationId:id,sourceUrl:''}),/mapping_required/);
    assert.equal((await jobMetadataMapping(env,{panelId:'p2',configurationId:id,sourceUrl:''})).id,ids.legacy);
  });
  await t.test('schema and source coverage reject incomplete or unknown site/panel assignments',async()=>{
    assert.equal(transferConfigurationInput.safeParse({name:'Bad',settings:{...settings,panelIds:['p','p']}}).success,false);
    assert.equal(transferConfigurationInput.safeParse({name:'Bad',settings:{...settings,metadataMappingIdsBySite:{JoysPorn:{unknown:ids.joy}}}}).success,false);
    const invalid={...settings,metadataMappingIdsBySite:{...settings.metadataMappingIdsBySite,JableTV:{p:ids.joy}}};
    assert.equal((await call('/transfer-configurations',{name:'Wrong source',settings:invalid})).status,409);
    assert.equal((await call('/transfer-configurations',{name:'Missing destination',settings:{...settings,metadataMappingIds:{}}})).status,409);
    const badTarget={...settings,sourceTargets:{JoysPorn:{categoryMode:'selected',categories:['category:not-verified']}}};
    assert.equal((await call('/transfer-configurations',{name:'Wrong category',settings:badTarget})).status,409);
  });
  await t.test('selected dynamic categories require a fresh verified source catalog without constraining native global search',async()=>{
    const cache=crypto.randomUUID();
    await db.prepare("INSERT INTO source_pages(id,cache_key,provider,category,page_number,status,items,fetched_at,created_at,updated_at) VALUES(?,?,'JoysPorn','__categories__',1,'ready',?,?,?,?)")
      .bind(cache,cache,JSON.stringify([{id:'category:verified',name:'Verified category',url:'https://joysporn.com/cat/verified/'}]),now(),now(),now()).run();
    settings.sourceTargets={...settings.sourceTargets,JoysPorn:{categoryMode:'selected',categories:['category:verified']}};
    const saved=await call('/transfer-configurations/'+id,{name:'Mixed',settings,revision},'PUT');assert.equal(saved.status,200,JSON.stringify(saved.data));revision++;
    await db.prepare('UPDATE source_pages SET fetched_at=0 WHERE id=?').bind(cache).run();
    assert.equal((await call('/transfer-configurations/'+id,{name:'Stale catalog',settings,revision},'PUT')).status,409);
    await db.prepare('UPDATE source_pages SET fetched_at=? WHERE id=?').bind(now(),cache).run();
    // Later tests enqueue exact-site results from feed/global-search pages,
    // even though the saved normal browse category is category:verified.
  });
  async function sourcePage(provider:string,sourceUrl:string,title:string,category='feed:latest'){
    const pageId=crypto.randomUUID(),videoId=await digest(sourceUrl),item={id:videoId,url:sourceUrl,title,thumbnail:'',duration:'',referenceCode:''};
    await db.prepare("INSERT INTO source_pages(id,cache_key,provider,category,page_number,status,items,fetched_at,created_at,updated_at) VALUES(?,?,?,?,1,'ready',?,?,?,?)")
      .bind(pageId,pageId,provider,category,JSON.stringify([item]),now(),now(),now()).run();
    return {pageId,videoId};
  }
  const first=await sourcePage('JableTV','https://jable.tv/videos/abc-001/','JAV fixture');
  const second=await sourcePage('JoysPorn','https://joysporn.com/view/9001','Source fixture');
  await t.test('one bulk selection writes distinct per-file snapshots and repeats without rewriting identity',async()=>{
    const payload={configurationId:id,configurationRevision:revision,panelId:'p',quality:'highest',items:[first,second]};
    const result=await call('/browse/transfers',payload);assert.equal(result.status,201,JSON.stringify(result.data));assert.equal(result.data.jobs.length,2);
    const rows=await db.prepare('SELECT id,asset_id,upload_id,source_url,metadata_mapping_snapshot AS mapping FROM jobs ORDER BY source_url').all<{id:string;asset_id:string;upload_id:string;source_url:string;mapping:{id:string}}>();
    assert.equal(rows.results[0].mapping.id,ids.jav);assert.equal(rows.results[1].mapping.id,ids.joy);
    assert.equal(new Set(rows.results.flatMap(row=>[row.id,row.asset_id,row.upload_id])).size,6);
    const repeated=await call('/browse/transfers',payload);assert.equal(repeated.status,201);assert.deepEqual(repeated.data.jobs.map((job:{id:string})=>job.id).sort(),result.data.jobs.map((job:{id:string})=>job.id).sort());
    assert.deepEqual((await db.prepare('SELECT id,asset_id,upload_id,source_url,metadata_mapping_snapshot AS mapping FROM jobs ORDER BY source_url').all()).results,rows.results);
  });
  await t.test('a stale prepared batch cannot survive a configuration revision change',async()=>{
    const item=await sourcePage('JoysPorn','https://joysporn.com/view/9002','Stale fixture');
    const before=await db.prepare('SELECT count(*)::int n FROM jobs').first('n');
    beforeCapabilities=async()=>{await db.prepare('UPDATE transfer_configurations SET revision=revision+1 WHERE id=?').bind(id).run();revision++;};
    const result=await call('/browse/transfers',{configurationId:id,configurationRevision:revision,panelId:'p',quality:'highest',items:[item]});
    assert.equal(result.status,409,JSON.stringify(result.data));assert.equal(await db.prepare('SELECT count(*)::int n FROM jobs').first('n'),before);
    assert.equal((await call('/browse/transfers',{configurationId:id,configurationRevision:revision-1,panelId:'p',quality:'highest',items:[item]})).status,409);
  });
  await t.test('a failed file insertion rolls back the complete bulk batch and links',async()=>{
    const good=await sourcePage('JoysPorn','https://joysporn.com/view/9003','Good transaction fixture'),bad=await sourcePage('JoysPorn','https://joysporn.com/view/9004','Reject bulk');
    const count=await db.prepare('SELECT count(*)::int n FROM jobs').first('n');
    await sql.unsafe("CREATE FUNCTION reject_source_fixture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.title='Reject bulk' THEN RAISE EXCEPTION 'fixture rejected'; END IF; RETURN NEW; END $$");
    await sql.unsafe('CREATE TRIGGER reject_source_fixture BEFORE INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION reject_source_fixture()');
    try{assert.equal((await call('/browse/transfers',{configurationId:id,configurationRevision:revision,panelId:'p',quality:'highest',items:[good,bad]})).status,500);assert.equal(await db.prepare('SELECT count(*)::int n FROM jobs').first('n'),count);}
    finally{await sql.unsafe('DROP TRIGGER reject_source_fixture ON jobs');await sql.unsafe('DROP FUNCTION reject_source_fixture()');}
  });
  await t.test('concurrent configuration edits have one CAS winner and preserve immutable job snapshots',async()=>{
    const replacement={...settings,metadataMappingIdsBySite:{...settings.metadataMappingIdsBySite,JoysPorn:{p:ids.replacement}}};
    const replies=await Promise.all([call('/transfer-configurations/'+id,{name:'Edit one',settings:replacement,revision},'PUT'),call('/transfer-configurations/'+id,{name:'Edit two',settings:replacement,revision},'PUT')]);
    assert.deepEqual(replies.map(reply=>reply.status).sort(),[200,409]);revision++;
    assert.equal((await jobMetadataMapping(env,{configurationId:id,configurationRevision:revision,panelId:'p',sourceUrl:'https://joysporn.com/view/9001'})).id,ids.replacement);
    assert.equal((await db.prepare("SELECT metadata_mapping_snapshot->>'id' AS profile FROM jobs WHERE source_url='https://joysporn.com/view/9001'").first<{profile:string}>())!.profile,ids.joy);
    assert.equal(await db.prepare('SELECT count(*)::int n FROM transfer_configuration_metadata_mappings WHERE configuration_id=?').bind(id).first('n'),4);
    await assert.rejects(()=>db.prepare('DELETE FROM metadata_mapping_profiles WHERE id=?').bind(ids.replacement).run(),error=>(error as {code:string}).code==='23503');
  });
});
