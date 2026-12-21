import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {app} from '../src/server/index';
import {connect,database} from '../src/server/database';
import {digest,now,seal} from '../src/server/security';
import {mappedGroups,assertGroupMapping,customGroupAssignmentsInput} from '../src/server/panel-groups';
import type {Env} from '../src/server/types';

type Settings={supported:boolean;revision:number|null;groups:Array<{id:string}>;mappings:Record<string,string>;version:number;sources:Array<{id:string}>};
type Saved={version:number;affectedJobs:number;queuedJobs:number};
test('custom groups map only existing panel identities and preserve exact media during settings changes',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL,'Use a disposable PostgreSQL database.');
  const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='groups_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
  const db=database(url.href,8),migration=connect(url.href),originalFetch=globalThis.fetch;
  t.after(async()=>{globalThis.fetch=originalFetch;await db.close();await migration.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await migration`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())
    await migration.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  const env={DB:db,ENCRYPTION_KEY:'a'.repeat(64),PUBLIC_ORIGIN:'https://flow.example.test',NILEFRAME_DASHBOARD_URL:'https://hub.example.test'} as Env;
  const installations:Record<string,string>={panel:crypto.randomUUID(),other:crypto.randomUUID(),old:crypto.randomUUID()},session='s'.repeat(43);
  await db.prepare('INSERT INTO sessions(hash,expires_at) VALUES(?,?)').bind(await digest(session),now()+3600).run();
  await db.prepare('INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES(?,?,?,?,?,?)')
    .bind('connection',env.NILEFRAME_DASHBOARD_URL!,'fixture','Fixture',await seal(env,{access_token:'fixture-access'},'connection:connection'),now()+3600).run();
  for(const id of ['panel','other','old'])await db.prepare('INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES(?,?,?,?,?,?)')
    .bind(id,'connection','Panel',id==='old'?'https://old.example.test':'https://panel.example.test',installations[id],'admin').run();
  const group=(id:string,scope='video',extra:Record<string,unknown>={})=>({id,label:id,slug:id,source:'custom',scope,enabled:true,removed:false,...extra});
  let catalog={revision:7,groups:[group('custom-director'),group('custom-series'),group('custom-label'),group('custom-language'),group('custom-year'),group('custom-people'),group('custom-tags','both'),group('custom-photo','photo'),group('custom-disabled','video',{enabled:false}),group('custom-removed','video',{removed:true})]};
  let requests=0;
  globalThis.fetch=async(address,init)=>{
    requests++;const url=String(address);
    assert.equal(init?.method??'GET','GET','Flow must never create or edit panel groups.');
    assert.ok(url==='https://panel.example.test/api/v1/integrations/groups'||url==='https://old.example.test/api/v1/integrations/groups');
    const headers=new Headers(init?.headers);assert.equal(headers.get('authorization'),'Bearer fixture-access');assert.equal(headers.get('X-Nileframe-Installation'),url.includes('old.example.test')?installations.old:installations.panel);
    return url.includes('old.example.test')?new Response(null,{status:404}):Response.json(catalog);
  };
  const call=(id:string,body?:unknown,authenticated=true,origin=true)=>app.request(env.PUBLIC_ORIGIN+'/api/panels/'+id+'/metadata-groups',{
    method:body===undefined?'GET':'PUT',headers:{...(authenticated?{cookie:'__Host-nileframe-flow='+session}:{}),...(origin?{origin:env.PUBLIC_ORIGIN}:{}),...(body===undefined?{}:{'Content-Type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body)},env);
  const expect=async<T=Record<string,unknown>>(response:Response,status:number):Promise<T>=>{const text=await response.text();assert.equal(response.status,status,text);assert.ok(text);return JSON.parse(text) as T;};
  const read=(id:string)=>db.prepare('SELECT * FROM jobs WHERE id=?').bind(id).first<Record<string,unknown>>();
  async function job(status:string,options:{panelId?:string;registered?:boolean;metadataStatus?:string}={}){
    const id=crypto.randomUUID(),metadata={requestId:crypto.randomUUID(),automatic:false,patch:{title:'Manual fixture title',referenceCode:'GROUP-001',tags:['Fixture Tag'],performers:['Fixture Actor']},projectData:{director:'Fixture Director',series:'Fixture Series'}};
    await db.prepare(`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,reference_code,panel_id,status,stage,generation,
      total_bytes,bytes,uploaded_bytes,sha256,object_key,media_id,metadata_revision,metadata,metadata_version,metadata_status,available_at,created_at,updated_at)
      VALUES(?,?,?,?,'https://jable.tv/videos/group-fixture/','highest','Fixture','GROUP-001',?,?,?,7,1000,1000,1000,?,'fixture-key',?,1,?,1,?,9999999999,?,?)`)
      .bind(id,crypto.randomUUID(),crypto.randomUUID(),id,options.panelId??'panel',status,options.registered===false?'queued':'processing','a'.repeat(64),options.registered===false?null:'media-'+id,JSON.stringify(metadata),options.metadataStatus??'synced',now(),now()).run();
    return (await read(id))!;
  }
  const saved=async(mappings:Record<string,string>,expectedVersion:number,revision:number|null=7)=>expect<Saved>(await call('panel',{mappings,expectedVersion,revision}),200);
  await t.test('session and origin protections reject access before any panel request',async()=>{
    const before=requests;await expect(await call('panel',undefined,false),401);await expect(await call('panel',{revision:7,expectedVersion:0,mappings:{}},true,false),403);assert.equal(requests,before);
  });
  await t.test('discovery reads only enabled video custom groups and old panels report unsupported',async()=>{
    const data=await expect<Settings>(await call('panel'),200);
    assert.equal(data.supported,true);assert.equal(data.revision,7);assert.equal(data.version,0);assert.deepEqual(data.mappings,{});
    assert.ok(data.groups.some(group=>group.id==='custom-director'));assert.ok(!data.groups.some(group=>['custom-photo','custom-disabled','custom-removed'].includes(group.id)));
    assert.ok(data.sources.some(source=>source.id==='director'));assert.ok(!data.sources.some(source=>source.id==='categories'));
    assert.equal((await expect<Settings>(await call('old'),200)).supported,false);
    assert.equal(await db.prepare('SELECT count(*)::integer AS n FROM panel_group_mappings').first('n'),0);
  });
  let fixtures:Record<string,Record<string,unknown>>;
  await t.test('saving queues metadata only and preserves paused, active, failed-download and exact identity state',async()=>{
    fixtures={completed:await job('completed'),paused:await job('paused'),running:await job('running'),failed:await job('failed',{registered:false}),blocked:await job('blocked'),cancelled:await job('cancelled'),pending:await job('completed',{metadataStatus:'pending'}),other:await job('completed',{panelId:'other'})};
    const result=await saved({director:'custom-director'},0);assert.equal(result.version,1);assert.equal(result.affectedJobs,5);assert.equal(result.queuedJobs,1);
    for(const [name,before] of Object.entries(fixtures)){
      const after=(await read(String(before.id)))!;
      for(const field of ['id','asset_id','upload_id','media_id','stage','generation','sha256','object_key','bytes','total_bytes','uploaded_bytes'])assert.deepEqual(after[field],before[field],name+':'+field);
      if(['cancelled','pending','other'].includes(name)){assert.equal(after.metadata,before.metadata);assert.equal(after.status,before.status);continue;}
      assert.equal(after.metadata_version,2);assert.equal(after.metadata_status,'approved');assert.equal(after.status,name==='completed'?'queued':before.status);
      const prior=JSON.parse(String(before.metadata)),next=JSON.parse(String(after.metadata));
      assert.notEqual(next.requestId,prior.requestId);assert.deepEqual(next.patch,prior.patch);assert.deepEqual(next.projectData,prior.projectData);assert.equal(next.automatic,false);
    }
    const same=await saved({director:'custom-director'},1);assert.equal(same.version,1);assert.equal(same.affectedJobs,0);
  });
  await t.test('stale versions, stale catalogs, unavailable and duplicate targets never change jobs',async()=>{
    const before=(await read(String(fixtures.completed.id)))!.metadata_version;
    await expect(await call('panel',{mappings:{director:'custom-director'},expectedVersion:0,revision:7}),409);
    await expect(await call('panel',{mappings:{director:'custom-director'},expectedVersion:1,revision:6}),409);
    for(const target of ['custom-photo','custom-disabled','custom-removed','custom-unknown'])await expect(await call('panel',{mappings:{director:target},expectedVersion:1,revision:7}),409);
    await expect(await call('panel',{mappings:{director:'custom-director',series:'custom-director'},expectedVersion:1,revision:7}),400);
    await expect(await call('panel',{mappings:{categories:'custom-director'},expectedVersion:1,revision:7}),400);
    await expect(await call('panel',JSON.parse('{"mappings":{"__proto__":"custom-director"},"expectedVersion":1,"revision":7}')),400);
    assert.equal((await read(String(fixtures.completed.id)))!.metadata_version,before);
  });
  await t.test('competing mapping saves have one winner and queue each job once',async()=>{
    const before=Number((await read(String(fixtures.completed.id)))!.metadata_version);
    const responses=await Promise.all([call('panel',{mappings:{series:'custom-series'},expectedVersion:1,revision:7}),call('panel',{mappings:{label:'custom-label'},expectedVersion:1,revision:7})]);
    assert.deepEqual(responses.map(response=>response.status).sort(),[200,409]);
    assert.equal((await read(String(fixtures.completed.id)))!.metadata_version,before+1);
    assert.equal((await expect<Settings>(await call('panel'),200)).version,2);
  });
  await t.test('mapped values use source fields, omit blanks, preserve names and honor explicit clears',async()=>{
    await saved({director:'custom-director',series:'custom-series',label:'custom-label',releaseYear:'custom-year',language:'custom-language',performers:'custom-people',tags:'custom-tags'},2);
    const target={panel_id:'panel',reference_code:'GROUP-001'},metadata={patch:{performers:['Actor One','Actor Two'],tags:['Tag One','Tag One']},projectData:{director:'Source Director',series:' ',releaseDate:'2026-06-01',presentation:{language:'en'}}};
    const value=await mappedGroups(env,target,metadata);
    assert.equal(value.mappingVersion,3);assert.equal(value.groupCatalogRevision,7);
    assert.deepEqual(value.customGroups,{'custom-director':['Source Director'],'custom-year':['2026'],'custom-people':['Actor One','Actor Two'],'custom-tags':['Tag One']});
    assert.ok(!Object.hasOwn(value.customGroups!,'custom-language'),'Requested presentation language must not become a video language.');
  });
  await t.test('explicit values override automatic assignments and missing English does not clear groups',async()=>{
    const value=await mappedGroups(env,{panel_id:'panel',reference_code:'GROUP-001'},{patch:{performers:['Actor One','Actor Two'],tags:['Tag One','Tag One'],customGroups:{'custom-director':['Manual Director'],'custom-series':[]}},projectData:{director:'Source Director',series:'Source Series',label:'',releaseDate:'2026-06-01',presentation:{language:'en'}}});
    assert.deepEqual(value.customGroups,{'custom-director':['Manual Director'],'custom-series':[],'custom-year':['2026'],'custom-people':['Actor One','Actor Two'],'custom-tags':['Tag One']});
    assert.equal(value.groupCatalogRevision,7);assert.equal(value.mappingVersion,3);
    const skipped=await mappedGroups(env,{panel_id:'panel',reference_code:''},{projectData:{director:'Director One, Director Two'}});
    assert.deepEqual(skipped,{mappingVersion:3,warnings:[{field:'customGroups.custom-director',source:'director',reason:'invalid_group_value'}]});
    assert.equal(customGroupAssignmentsInput.safeParse({'custom-director':['bad/value']}).success,false);
    assert.equal(customGroupAssignmentsInput.safeParse({'custom-director':['..']}).success,false);
    assert.equal(customGroupAssignmentsInput.safeParse(JSON.parse('{"__proto__":["Value"]}')).success,false);
    await assert.rejects(mappedGroups(env,{panel_id:'panel',reference_code:''},{patch:{customGroups:{'custom-unknown':['Value']}}}));
    await assert.rejects(mappedGroups(env,{panel_id:'panel',reference_code:''},{patch:{customGroups:{'custom-director':['Director One, Director Two']}}}));
  });
  await t.test('invalid automatic groups warn independently while valid fields and explicit overrides survive',async()=>{
    const value=await mappedGroups(env,{panel_id:'panel',reference_code:'GROUP-001'},{
      patch:{performers:Array.from({length:128},(_,index)=>'Actor '+index),tags:['Valid Tag']},
      projectData:{director:'Director One, Director Two',series:'Series, Volume 2',label:'Valid Label'},
    });
    assert.deepEqual(value.customGroups,{'custom-label':['Valid Label'],'custom-tags':['Valid Tag']});
    assert.equal(value.mappingVersion,3);assert.equal(value.groupCatalogRevision,7);
    assert.deepEqual(value.warnings,[
      {field:'customGroups.custom-director',source:'director',reason:'invalid_group_value'},
      {field:'customGroups.custom-series',source:'series',reason:'invalid_group_value'},
      {field:'customGroups.custom-people',source:'performers',reason:'invalid_group_value'},
    ]);
    const overridden=await mappedGroups(env,{panel_id:'panel',reference_code:''},{patch:{customGroups:{'custom-director':['Manual Director']}},projectData:{director:'Director One, Director Two'}});
    assert.deepEqual(overridden.customGroups,{'custom-director':['Manual Director']});assert.equal(overridden.warnings,undefined);
  });
  await t.test('disabled catalog targets fail clearly and old-version mapping callbacks are fenced',async()=>{
    await assertGroupMapping(env,'panel',3);
    catalog={...catalog,revision:8,groups:catalog.groups.map(group=>group.id==='custom-director'?{...group,enabled:false}:group)};
    await assert.rejects(mappedGroups(env,{panel_id:'panel',reference_code:''},{projectData:{director:'Director'}}),error=>error instanceof Error&&error.message.includes('disabled'));
    await saved({},3,null);await assert.rejects(assertGroupMapping(env,'panel',3));
    const before=requests;assert.deepEqual(await mappedGroups(env,{panel_id:'panel',reference_code:'GROUP-001'},{projectData:{director:'Director'}}),{});assert.equal(requests,before);
  });
  await t.test('unsupported panels can disable mappings without remote calls and configured sync cannot silently ignore them',async()=>{
    await db.prepare("INSERT INTO panel_group_mappings(panel_id,mappings,version,catalog_revision,change_id,updated_at) VALUES('old',?::text::jsonb,1,7,'fixture',?)").bind(JSON.stringify({director:'custom-director'}),now()).run();
    await assert.rejects(mappedGroups(env,{panel_id:'old',reference_code:''},{projectData:{director:'Director'}}),error=>error instanceof Error&&error.message.includes('cannot synchronize'));
    const before=requests;const result=await expect<Saved>(await call('old',{mappings:{},expectedVersion:1,revision:null}),200);assert.equal(result.version,2);assert.equal(requests,before);
  });
  await t.test('malformed catalog and huge response are rejected without saving settings',async()=>{
    const previous=globalThis.fetch;
    try{
      globalThis.fetch=async()=>Response.json({revision:9,groups:[group('custom-repeat'),group('custom-repeat')]});await expect(await call('panel'),502);
      globalThis.fetch=async()=>new Response(' '.repeat(128001));await expect(await call('panel'),502);
      globalThis.fetch=async()=>new Response('<html>Not JSON</html>');await expect(await call('panel'),502);
    }finally{globalThis.fetch=previous;}
  });
  await t.test('the database rejects a double-encoded mapping object without replacing valid settings',async()=>{
    const before=await db.prepare("SELECT mappings,version FROM panel_group_mappings WHERE panel_id='panel'").first();
    await assert.rejects(db.prepare("UPDATE panel_group_mappings SET mappings='\"wrong encoding\"'::jsonb WHERE panel_id='panel'").run(),{code:'23514'});
    assert.deepEqual(await db.prepare("SELECT mappings,version FROM panel_group_mappings WHERE panel_id='panel'").first(),before);
  });
});
