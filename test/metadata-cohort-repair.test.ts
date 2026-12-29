import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {Hono} from 'hono';
import {connect,database} from '../src/server/database';
import {queueCohortRepair,mergeCohortRepair,verifiedCohortCandidate,type CohortJob} from '../src/server/metadata-cohort-repair';
import {reconcileAutomaticMetadata} from '../src/server/metadata-auto';
import {scheduleDeferredMetadata} from '../src/server/metadata-retry';
import {metadataCandidate} from '../src/server/metadata-auto-policy';
import {metadataRoutes,workerTasks} from '../src/server/tasks';
import {now} from '../src/server/security';
import type {ContextEnv,Env} from '../src/server/types';

const code='DSAM-030',cid='dsam00030';
const proof={provider:'r18dev',referenceCode:code,sourceUrl:'https://r18.dev/videos/vod/movies/detail/-/combined='+cid+'/json',fetchedAt:'2026-01-01T00:00:00.000Z'};
const oldProof={...proof,provider:'jav321',sourceUrl:'https://www.jav321.com/video/old-dsam030'};
const currentPerson={name:'Current Person',sources:[{...proof,sourceId:'current-person'}]};
function previous(){
  const patch={referenceCode:code,title:'Mixed title',performers:['Current Person','Wrong 2013 Person'],studio:'Wrong studio',tags:['Wrong genre'],caption:'Wrong caption',semanticDescription:'Wrong synopsis'};
  return {automatic:true,patch,provenance:Object.fromEntries(Object.keys(patch).map(field=>[field,['referenceCode','performers'].includes(field)?proof:oldProof])),projectData:{
    contentId:cid,cast:[currentPerson,{name:'Wrong 2013 Person',sources:[{...oldProof,sourceId:'wrong-2013-person'}]}],entities:[{provider:'avchecker',sourceId:'wrong-edition'}],
    original:{title:'Wrong original'},providerData:{avchecker:{releaseDate:'2013-01-01'}},releaseDate:'2013-01-01',director:'Wrong director',
    fieldProvenance:{releaseDate:oldProof,director:oldProof},presentation:{language:'en',formatVersion:7},localNote:'Retain this local field'}};
}
function incoming(){
  const fresh={...proof,contentId:cid,fetchedAt:new Date().toISOString()};
  const patch={referenceCode:code,title:'Current edition title',performers:['Current Person'],studio:'Current studio',tags:['Current genre']};
  return metadataCandidate.parse({provider:'multi-source',referenceCode:code,patch,provenance:Object.fromEntries(Object.keys(patch).map(field=>[field,fresh])),projectData:{
    contentId:cid,releaseCohortPolicyVersion:1,releaseCohort:{status:'verified',anchor:fresh,conflicts:[{provider:'jav321',reasons:['releaseDate'],facts:{releaseDate:'2013-01-01'},candidate:{provenance:{referenceCode:oldProof,performers:oldProof}}}]},
    cast:[currentPerson],entities:[{provider:'r18dev',sourceId:'current-person'}],providerData:{r18dev:{contentId:cid}},
    releaseDate:'2026-01-01',fieldProvenance:{releaseDate:fresh},presentation:{language:'en',formatVersion:7}}});
}
test('cohort repair rebuilds all source projections while retaining authored fields',()=>{
  const prior=previous(),value=incoming();
  Object.assign(prior.projectData,{translations:{title:{text:'Old translation'}},duration:900,translationErrors:[{field:'title',reason:'old-source-failure'}]});
  prior.patch.title='My title';delete (prior.provenance as Record<string,unknown>).title;
  prior.provenance.tags={...proof,provider:'manual'};prior.projectData.fieldProvenance.director={...proof,provider:'manual'};
  const merged=mergeCohortRepair(value,JSON.stringify(prior))!;
  assert.equal(merged.patch.title,'My title');assert.deepEqual(merged.patch.tags,['Wrong genre']);assert.equal(merged.patch.studio,'Current studio');
  assert.deepEqual(merged.patch.performers,['Current Person']);assert.equal(merged.patch.caption,'');assert.equal(merged.patch.semanticDescription,'');
  assert.equal(merged.projectData.director,'Wrong director');assert.equal(merged.projectData.localNote,'Retain this local field');
  assert.deepEqual(merged.projectData.cast,[currentPerson]);assert.equal(merged.projectData.original,undefined);
  assert.deepEqual(merged.projectData.providerData,value.projectData.providerData);
  for(const field of ['translations','duration','translationErrors'])assert.equal(Object.hasOwn(merged.projectData,field),false);
});
test('an optional 403 cannot clear valid prior text or silently discard unquarantined cast credits',()=>{
  const prior=previous();prior.patch.semanticDescription='Good verified description';prior.provenance.semanticDescription=proof;
  const merged=mergeCohortRepair(incoming(),JSON.stringify(prior))!;
  assert.equal(merged.patch.semanticDescription,'Good verified description');assert.deepEqual(merged.provenance.semanticDescription,proof);
  assert.ok(JSON.stringify(merged.projectData.releaseCohortRepair).includes('stale-source-retained'));
  prior.projectData.cast.push({name:'Another current person',sources:[{...proof,sourceId:'another-current-person'}]});prior.patch.performers.push('Another current person');
  assert.equal(mergeCohortRepair(incoming(),JSON.stringify(prior)),null);
});
test('a fresh canonical English name can replace an alias only through the exact retained source credit',()=>{
  const prior=previous(),value=incoming();
  value.patch.performers=['Canonical Current Person'];value.projectData.cast=[{...currentPerson,name:'Canonical Current Person'}];
  const merged=mergeCohortRepair(value,JSON.stringify(prior))!;assert.deepEqual(merged.patch.performers,['Canonical Current Person']);
  value.projectData.cast=[{name:'Canonical Current Person',sources:[{...proof,sourceId:'unrelated-current-person'}]}];
  assert.equal(mergeCohortRepair(value,JSON.stringify(prior)),null);
});
test('an exact verified person profile bridges catalog credit IDs while hostile or different profiles hold',()=>{
  const profile={provider:'releaseindex',sourceId:'/performer/current-person',sourceUrl:'https://releaseindex.app/performer/current-person',fetchedAt:new Date().toISOString()};
  const prior=previous();prior.projectData.cast=[{...currentPerson,nameProvenance:profile} as typeof currentPerson];prior.patch.performers=['Current Person'];
  for(const change of ['same','hostile','other','future']){
    const value=incoming(),fresh={...profile};
    if(change==='hostile')fresh.sourceUrl=fresh.sourceUrl.replace('releaseindex.app','releaseindex.app.evil.test');
    if(change==='other'){fresh.sourceId='/performer/other-person';fresh.sourceUrl='https://releaseindex.app/performer/other-person';}
    if(change==='future')fresh.fetchedAt=new Date(Date.now()+86400000).toISOString();
    value.patch.performers=['Canonical Current Person'];value.projectData.cast=[{name:'Canonical Current Person',sources:[{...proof,provider:'avchecker',sourceId:'other-catalog-credit'}],nameProvenance:fresh}];
    const merged=mergeCohortRepair(value,JSON.stringify(prior));
    if(change==='same')assert.deepEqual(merged!.patch.performers,['Canonical Current Person']);else assert.equal(merged,null,change);
  }
});
test('verified Javguru profile identity uses only the exact trusted actress path',()=>{
  for(const host of ['jav.guru','www.jav.guru','jav.guru.evil.test']){
    const profile={provider:'javguru',sourceId:'/actress/current-person/',sourceUrl:'https://'+host+'/actress/current-person/',fetchedAt:new Date().toISOString()};
    const prior=previous();prior.patch.performers=['Current Person'];prior.projectData.cast=[{...currentPerson,nameProvenance:profile} as typeof currentPerson];
    const value=incoming();value.patch.performers=['Canonical Person'];value.projectData.cast=[{name:'Canonical Person',sources:[{...proof,provider:'javguru',sourceId:'new-release-credit'}],nameProvenance:profile}];
    const merged=mergeCohortRepair(value,JSON.stringify(prior));
    if(host.endsWith('evil.test'))assert.equal(merged,null);else assert.deepEqual(merged!.patch.performers,['Canonical Person']);
  }
});
test('repair candidates require fresh authoritative anchor facts for the exact saved CID',()=>{
  const job={metadata:JSON.stringify(previous()),reference_code:code} as CohortJob;
  assert.equal(verifiedCohortCandidate(incoming(),job,now()),true);
  for(const field of ['contentId','anchor','time','host','policy']){
    const value=incoming(),cohort=value.projectData.releaseCohort as {anchor:Record<string,unknown>};
    if(field==='contentId')value.projectData.contentId='other00030';
    if(field==='anchor')cohort.anchor.contentId='other00030';
    if(field==='time')cohort.anchor.fetchedAt=new Date(Date.now()+86400000).toISOString();
    if(field==='host')cohort.anchor.sourceUrl='https://r18.dev.evil.test/videos/vod/movies/detail/-/combined='+cid+'/json';
    if(field==='policy')value.projectData.releaseCohortPolicyVersion=0;
    assert.equal(verifiedCohortCandidate(value,job,now()),false,field);
  }
  const libre=incoming(),anchor=(libre.projectData.releaseCohort as {anchor:Record<string,unknown>}).anchor;
  anchor.provider='libredmm';anchor.sourceUrl='https://www.libredmm.com/api/v1/movies/'+code;
  assert.equal(verifiedCohortCandidate(libre,job,now()),true);
});

test('finite release-cohort repair is snapshot-fenced in disposable PostgreSQL',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL);
  const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='cohort_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
  const sql=connect(url.href),db=database(url.href,8),env={DB:db} as Env;
  t.after(async()=>{await db.close();await sql.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await sql`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')&&name<'0037').sort())
    await sql.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  await db.prepare("INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('connection','https://hub.test','s','Sample','unused',0)").run();
  await db.prepare("INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('panel','connection','Panel','https://panel.test',?,'admin')").bind(crypto.randomUUID()).run();
  await db.prepare("INSERT INTO accounts(id,login,token,updated_at) VALUES('account','fixture','unused',0)").run();
  const api=new Hono<ContextEnv>();api.use('*',async(c,next)=>{c.set('account','account');c.set('workerRun',null);await next();});api.route('/',workerTasks);api.route('/',metadataRoutes);
  const call=(path:string,body:unknown={},scope='release-cohort',currentEnv=env)=>api.request(path,{method:'POST',headers:{'Content-Type':'application/json','X-Flow-Metadata-Scopes':scope},body:JSON.stringify(body)},currentEnv);
  async function fixture(data:unknown=previous()){
    await db.prepare('UPDATE jobs SET panel_deleted_at=1').run();await db.prepare('UPDATE metadata_preferences SET auto_fetch_new=1 WHERE id=1').run();
    const id=crypto.randomUUID();
    await db.prepare(`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,reference_code,panel_id,status,stage,media_id,metadata,metadata_version,metadata_synced_version,metadata_status,available_at,created_at,updated_at)
      VALUES(?,?,?,?,'https://jable.tv/videos/unsafe-current-page/','highest','Do not reuse source title',?,'panel','completed','registered',?,?,2,2,'partial',0,0,0)`)
      .bind(id,crypto.randomUUID(),crypto.randomUUID(),id,code,'media-'+id,JSON.stringify(data)).run();
    await db.prepare('UPDATE jobs SET generation=1 WHERE id=?').bind(id).run();return id;
  }
  const legacy=await fixture();
  await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,provider_scope,attempts,created_at) VALUES('legacy',?,'scoped_lookup_failed','avdanyu',2,0)").bind(legacy).run();
  await assert.rejects(db.prepare("UPDATE metadata_tasks SET provider_scope='release-cohort' WHERE id='legacy'").run(),/provider_scope_check/);
  await sql.unsafe(await readFile(new URL('../migrations/0037_release_cohort_repair.sql',import.meta.url),'utf8')).simple();
  assert.equal(await db.prepare("SELECT attempts FROM metadata_tasks WHERE id='legacy'").first('attempts'),2);
  await assert.rejects(db.prepare("UPDATE metadata_tasks SET provider_scope='release-cohort',status='queued' WHERE id='legacy'").run(),/scope_state_check/);
  // Keep the migration-37 upgrade assertions above, then exercise today's API
  // against today's schema rather than stopping the fixture before mappings.
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')&&name>'0037_release_cohort_repair.sql').sort())
    await sql.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  const job=async(id:string)=>(await db.prepare('SELECT * FROM jobs WHERE id=?').bind(id).first<{metadata:string;metadata_version:number;cohort_repair_audit:string|null;media_id:string;asset_id:string}>())!;
  const claim=async()=>{const response=await call('/metadata/claim');assert.equal(response.status,200,await response.clone().text());return (await response.json()).task;};
  const result=(task:{id:string;claimToken:string},values:unknown[]=[],errors:unknown[]=[],currentEnv=env)=>call('/metadata/'+task.id+'/result',{claimToken:task.claimToken,candidates:values,errors},'release-cohort',currentEnv);
  await t.test('capability fencing and clean claim payload bind this exact registered asset',async()=>{
    const id=await fixture();assert.equal(await queueCohortRepair(env),1);
    assert.equal((await (await call('/metadata/claim',{},'jav321,saved-text,avdanyu')).json()).task,null);
    const task=await claim();assert.equal(task.jobId,id);assert.deepEqual(task.lookupProviders,['release-cohort']);assert.equal(task.contentIdentity.contentId,cid);
    for(const field of ['sourceUrl','sourceTitle','textHints','providerHints','identityHints','cohort_repair_audit'])assert.equal(Object.hasOwn(task,field),false,field);
    assert.equal((await call('/metadata/'+task.id+'/result',{claimToken:task.claimToken,candidates:[]},'avdanyu')).status,409);
  });
  await t.test('current repair replaces polluted all-field graph, preserves exact original audit and never renews',async()=>{
    const id=await fixture(),before=await job(id);await queueCohortRepair(env);const task=await claim();
    const response=await result(task,[incoming()]);assert.equal(response.status,200,await response.clone().text());assert.equal((await response.json()).autoApproved,true);
    const after=await job(id),data=JSON.parse(after.metadata),audit=JSON.parse(after.cohort_repair_audit!);
    assert.equal(after.metadata_version,3);assert.equal(after.asset_id,before.asset_id);assert.equal(after.media_id,before.media_id);
    assert.equal(audit.metadata,before.metadata);assert.equal(audit.metadataVersion,2);
    assert.deepEqual(data.patch.performers,['Current Person']);assert.equal(data.patch.studio,'Current studio');assert.equal(data.patch.caption,'');
    assert.deepEqual(data.projectData.cast,[currentPerson]);assert.equal(data.projectData.director,undefined);assert.equal(data.projectData.original,undefined);
    assert.equal(data.projectData.providerData.avchecker,undefined);assert.equal(data.projectData.releaseDate,'2026-01-01');
    assert.equal(JSON.stringify(data).includes('Wrong 2013 Person'),false);
    await db.prepare("UPDATE jobs SET status='completed',metadata_synced_version=metadata_version,metadata_status='partial' WHERE id=?").bind(id).run();
    await scheduleDeferredMetadata(env);assert.equal(await queueCohortRepair(env),0);
    assert.equal(await db.prepare('SELECT status FROM metadata_tasks WHERE id=?').bind(task.id).first('status'),'scoped_approved');
  });
  await t.test('ambiguous reference-only repair holds review and blocks raw manual candidate application',async()=>{
    const id=await fixture(),before=await job(id);await queueCohortRepair(env);const task=await claim(),value=incoming();
    value.patch={referenceCode:code};value.projectData.release_identity_conflict=true;value.projectData.releaseCohort={status:'ambiguous',conflicts:[{provider:'avchecker'}]};
    const response=await result(task,[value]);assert.equal(response.status,200);assert.equal((await response.json()).autoApproved,undefined);
    assert.equal((await job(id)).metadata,before.metadata);assert.equal((await job(id)).cohort_repair_audit,null);
    assert.deepEqual(await db.prepare('SELECT status,require_review,next_retry_at FROM metadata_tasks WHERE id=?').bind(task.id).first(),{status:'scoped_review',require_review:1,next_retry_at:0});
    assert.equal((await reconcileAutomaticMetadata(env)).approved,0);assert.equal(await queueCohortRepair(env),0);
    const candidateId=await db.prepare('SELECT id FROM metadata_candidates WHERE job_id=?').bind(id).first<string>('id');
    assert.equal((await call('/jobs/'+id+'/metadata/approve',{candidateId,expectedVersion:2,patch:{title:'Copied raw candidate'},projectData:{}})).status,409);
    assert.equal((await call('/jobs/'+id+'/metadata/approve',{expectedVersion:2,patch:{title:'Raw'},projectData:value.projectData})).status,409);
    assert.equal((await job(id)).metadata,before.metadata);
  });
  await t.test('same identity timestamp changes cannot replenish attempts; normal clean records skip repair',async()=>{
    const id=await fixture();await queueCohortRepair(env);const task=await claim();await result(task,[],[{provider:'release-cohort',error:'HTTP 403'}]);
    const data=previous();for(const field of Object.keys(data.provenance))data.provenance[field]={...proof,fetchedAt:new Date().toISOString()};
    await db.prepare('UPDATE jobs SET metadata=? WHERE id=?').bind(JSON.stringify(data),id).run();assert.equal(await queueCohortRepair(env),0);
    assert.equal(await db.prepare('SELECT attempts FROM metadata_tasks WHERE id=?').bind(task.id).first('attempts'),1);
    const clean={...previous(),projectData:{...previous().projectData,releaseCohortPolicyVersion:1}};await fixture(clean);assert.equal(await queueCohortRepair(env),0);
  });
  await t.test('stale version, same-version content, asset, generation and CID snapshots settle without overwrite',async()=>{
    for(const change of ["metadata_version=3,metadata_synced_version=3","metadata=replace(metadata,'Mixed title','Edited title')","media_id='different-media'","generation=generation+1","metadata=replace(metadata,'dsam00030','dsam00031')"]){
      const id=await fixture();await queueCohortRepair(env);const task=await claim();await db.prepare('UPDATE jobs SET '+change+' WHERE id=?').bind(id).run();
      const before=await job(id),response=await result(task,[incoming()]);assert.equal(response.status,200,change+': '+await response.clone().text());
      assert.equal((await response.json()).accepted,0);assert.equal((await job(id)).metadata,before.metadata);assert.equal((await job(id)).cohort_repair_audit,null);
      assert.equal(await db.prepare('SELECT status FROM metadata_tasks WHERE id=?').bind(task.id).first('status'),'scoped_no_match');
      assert.equal(await queueCohortRepair(env),change.includes('dsam00031')?1:0);
    }
  });
  await t.test('preclaim snapshot changes make no catalog task and concurrent scans queue once',async()=>{
    const id=await fixture();assert.equal((await Promise.all([queueCohortRepair(env),queueCohortRepair(env)])).reduce((a,b)=>a+b,0),1);
    await db.prepare('UPDATE jobs SET metadata_version=3,metadata_synced_version=3 WHERE id=?').bind(id).run();assert.equal(await claim(),null);
    assert.equal(await queueCohortRepair(env),0);
  });
  await t.test('late manual review, pause, conflict, deletion and preference changes cannot approve',async()=>{
    for(const change of ["status='paused'","metadata_status='conflict'","panel_deleted_at=1"]){
      const id=await fixture();await queueCohortRepair(env);const task=await claim(),before=await job(id);
      await db.prepare('UPDATE jobs SET '+change+' WHERE id=?').bind(id).run();assert.equal((await result(task,[incoming()])).status,200);
      assert.equal((await job(id)).metadata,before.metadata);assert.equal((await reconcileAutomaticMetadata(env)).approved,0);
    }
    const id=await fixture();await queueCohortRepair(env);const task=await claim(),before=await job(id);
    await db.prepare('UPDATE metadata_tasks SET require_review=1 WHERE id=?').bind(task.id).run();await result(task,[incoming()]);assert.equal((await job(id)).metadata,before.metadata);
  });
  await t.test('a racing metadata edit blocks both approval and stale settlement under the locks',async()=>{
    const id=await fixture();await queueCohortRepair(env);const task=await claim();
    const race={...env,DB:{...db,async batch(statements:Parameters<typeof db.batch>[0]){
      await db.prepare("UPDATE jobs SET metadata=replace(metadata,'Mixed title','Concurrent manual edit'),metadata_version=3,metadata_synced_version=3 WHERE id=?").bind(id).run();return db.batch(statements);
    }}} as Env;
    assert.equal((await result(task,[incoming()],[],race)).status,409);assert.equal((await job(id)).metadata_version,3);assert.equal((await job(id)).cohort_repair_audit,null);
  });
  await t.test('temporary failures retain the three-attempt budget and terminal failures do not retry',async()=>{
    const id=await fixture();await queueCohortRepair(env);
    for(let attempt=1;attempt<=3;attempt++){
      if(attempt>1)await db.prepare("UPDATE metadata_tasks SET status='scoped_queued',next_retry_at=0 WHERE job_id=?").bind(id).run();
      const task=await claim();assert.equal((await result(task,[],[{provider:'release-cohort',error:'HTTP 503'}])).status,200);
      const row=await db.prepare('SELECT attempts,next_retry_at FROM metadata_tasks WHERE id=?').bind(task.id).first<{attempts:number;next_retry_at:number}>();
      assert.equal(row!.attempts,attempt);assert.equal(row!.next_retry_at>0,attempt<3);assert.equal(await queueCohortRepair(env),0);
    }
  });
  await t.test('unrelated authored records and existing AVDanyu work are never taken over',async()=>{
    await fixture({...previous(),automatic:false});assert.equal(await queueCohortRepair(env),0);
    const id=await fixture();await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,provider_scope,attempts,created_at) VALUES(?,?,'scoped_running','avdanyu',2,0)").bind(crypto.randomUUID(),id).run();
    assert.equal(await queueCohortRepair(env),0);
    assert.deepEqual(await db.prepare('SELECT status,provider_scope,attempts FROM metadata_tasks WHERE job_id=?').bind(id).first(),{status:'scoped_running',provider_scope:'avdanyu',attempts:2});
  });
  await t.test('unproven cast omissions hold review without modifying known-good saved metadata',async()=>{
    const data=previous();data.patch.performers.push('Other verified person');data.projectData.cast.push({name:'Other verified person',sources:[{...proof,sourceId:'another-person'}]});
    const id=await fixture(data),before=await job(id);await queueCohortRepair(env);const task=await claim();
    const response=await result(task,[incoming()]);assert.equal(response.status,200);assert.equal((await response.json()).autoApproved,undefined);
    assert.equal((await job(id)).metadata,before.metadata);
    assert.deepEqual(await db.prepare('SELECT status,require_review FROM metadata_tasks WHERE id=?').bind(task.id).first(),{status:'scoped_review',require_review:1});
    assert.equal((await reconcileAutomaticMetadata(env)).approved,0);assert.equal(await queueCohortRepair(env),0);
  });
  await t.test('reconciliation repairs a current exact snapshot once and settles a stale queued version',async()=>{
    for(const stale of [false,true]){
      const id=await fixture();await queueCohortRepair(env);const task=await claim(),value=incoming();
      await db.prepare("UPDATE metadata_tasks SET status='scoped_review' WHERE id=?").bind(task.id).run();
      await db.prepare('INSERT INTO metadata_candidates(id,job_id,provider,reference_code,data,provenance,created_at) VALUES(?,?,?,?,?,?,?)')
        .bind(crypto.randomUUID(),id,value.provider,code,JSON.stringify({patch:value.patch,projectData:value.projectData}),JSON.stringify(value.provenance),now()+1).run();
      if(stale)await db.prepare('UPDATE jobs SET metadata_version=3,metadata_synced_version=3 WHERE id=?').bind(id).run();
      assert.equal((await reconcileAutomaticMetadata(env)).approved,stale?0:1);
      const record=await job(id);assert.equal(record.metadata_version,3);assert.equal(record.cohort_repair_audit!==null,!stale);
      assert.equal(await db.prepare('SELECT status FROM metadata_tasks WHERE id=?').bind(task.id).first('status'),stale?'scoped_no_match':'scoped_approved');
      assert.equal((await reconcileAutomaticMetadata(env)).approved,0);
    }
  });
  await t.test('LibreDMM-only saved targets queue and repair with their real product proof without a fabricated R18 URL',async()=>{
    const data=previous(),api='https://www.libredmm.com/api/v1/movies/'+code,source={...proof,provider:'libredmm',sourceUrl:api};
    data.provenance.referenceCode=source;data.provenance.performers=source;
    data.projectData.providerData={libredmm:{referenceCode:code,contentId:cid,preferredProduct:{contentId:cid,sourceUrl:'https://video.dmm.co.jp/av/content/?id='+cid},fieldProvenance:{contentId:source}}} as unknown as typeof data.projectData.providerData;
    const id=await fixture(data);assert.equal(await queueCohortRepair(env),1);const task=await claim();
    assert.equal(task.contentIdentity.provider,'libredmm');assert.equal(task.contentIdentity.sourceUrl,api);assert.equal(Object.keys(task.contentIdentity).length,6);
    const value=incoming();(value.projectData.releaseCohort as {anchor:unknown}).anchor={...source,contentId:cid,fetchedAt:new Date().toISOString()};
    const response=await result(task,[value]);assert.equal(response.status,200,await response.clone().text());assert.equal((await response.json()).autoApproved,true);
    assert.deepEqual(JSON.parse((await job(id)).metadata).patch.performers,['Current Person']);
  });
});
