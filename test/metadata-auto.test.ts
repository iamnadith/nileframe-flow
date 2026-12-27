import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {Hono} from 'hono';
import {connect,database} from '../src/server/database';
import {workerTasks,metadataRoutes} from '../src/server/tasks';
import {reconcileAutomaticMetadata} from '../src/server/metadata-auto';
import {resumeInterruptedRefreshes,resumeInitialSourceMetadata} from '../src/server/metadata-source-recovery';
import {mergeAutomaticMetadata,metadataCandidate,englishSupplement,verifiedCandidate,deferUnlinkedSupplementalCast} from '../src/server/metadata-auto-policy';
import {applyManualPerformerName} from '../src/server/metadata-performer-name';
import {digest,now} from '../src/server/security';
import type {ContextEnv,Env} from '../src/server/types';

const code='AUTO-001';
const proof={provider:'javtrailers',referenceCode:code,sourceUrl:'https://javtrailers.com/video/auto001',fetchedAt:'2026-01-01T00:00:00.000Z'};
function candidate(title='Published English title',formatVersion=7){
  const patch={referenceCode:code,title,tags:['Drama']};
  return metadataCandidate.parse({provider:'multi-source',referenceCode:code,patch,
    provenance:Object.fromEntries(Object.keys(patch).map(field=>[field,proof])),
    projectData:{presentation:{language:'en',formatVersion},tagPolicyVersion:1}});
}

test('a display preview never downgrades a full title and a full title clears the preview',()=>{
  const next=candidate('Short preview ...');
  next.projectData.titleDisplay={method:'panel-preview',fullTitle:'Example '.repeat(40)};
  const current=candidate('Full release title');
  for(const [a,b] of [[current,next],[next,current]]){
    const value=mergeAutomaticMetadata(a,JSON.stringify({...b,automatic:true}),code);
    assert.equal(value?.patch.title,current.patch.title);
    assert.equal(value?.projectData.titleDisplay,undefined);
  }
});

test('fresh verified fields clear stale pending flags before the first sync',()=>{
  const saved=candidate();
  saved.projectData.translationPending=['title','semanticDescription','caption'];
  const next=candidate();
  next.patch.semanticDescription='Completed translation';next.provenance.semanticDescription=proof;
  const merged=mergeAutomaticMetadata(next,JSON.stringify({...saved,automatic:true}),code);
  assert.deepEqual(merged?.projectData.translationPending,['caption']);
});

test('a translation preview fills only an empty description and never sticks to a later complete translation',()=>{
  const incoming=candidate(),preview='First sentence. …';
  incoming.patch.semanticDescription=preview;incoming.provenance.semanticDescription=proof;
  incoming.projectData.translations={semanticDescription:{text:'Full translation',panelPreview:preview}};
  assert.equal(mergeAutomaticMetadata(incoming,'{}',code)?.patch.semanticDescription,preview);
  const saved=JSON.stringify({patch:{semanticDescription:'Published synopsis'},provenance:{semanticDescription:proof}});
  const retained=mergeAutomaticMetadata(incoming,saved,code)!;
  assert.equal(retained.patch.semanticDescription,'Published synopsis');
  incoming.patch.semanticDescription='New synopsis';
  incoming.projectData.translations={semanticDescription:{text:'New synopsis'}};
  const updated=mergeAutomaticMetadata(incoming,JSON.stringify(retained),code)!;
  assert.equal(updated.patch.semanticDescription,'New synopsis');
  assert.deepEqual(updated.projectData.translations,incoming.projectData.translations);
});

test('automatic merge preserves manual fields repeatedly and retains omitted source descriptions',()=>{
  const incoming=candidate(),previous={patch:{title:'My title',caption:'My caption',semanticDescription:'Published JPD description'},
    provenance:{caption:{...proof,provider:'manual'},semanticDescription:proof},projectData:{presentation:{language:'en',formatVersion:7},
      original:{semanticDescription:'Original source description'},textSources:[{field:'semanticDescription',provider:'javdatabase',language:'en',value:'Published JPD description'}]}};
  const first=mergeAutomaticMetadata(incoming,JSON.stringify(previous),code)!;
  assert.equal(first.patch.title,'My title');assert.equal(first.patch.caption,'My caption');
  assert.equal(first.provenance.title,undefined);assert.equal(first.provenance.caption.provider,'manual');
  assert.equal(first.patch.semanticDescription,'Published JPD description');assert.deepEqual(first.projectData.original,previous.projectData.original);
  assert.deepEqual(first.projectData.textSources,previous.projectData.textSources);
  const second=mergeAutomaticMetadata(candidate('Another source title'),JSON.stringify({...first,automatic:true}),code)!;
  assert.equal(second.patch.title,'My title');assert.equal(second.patch.semanticDescription,'Published JPD description');
});

test('a manual English performer name stays attached to its exact source identity and survives refresh',()=>{
  const identity={provider:'avchecker',sourceId:'actor-42'},nameProof={provider:'avchecker',referenceCode:code,sourceUrl:'https://av-checker.com/actor/actor-42/',fetchedAt:'2026-12-27T00:00:00.000Z'};
  const native='\u4e09\u6d66 \u592a\u90ce';
  const person={name:native,originalNames:[native],aliases:[],englishAvailable:false,sources:[{...nameProof,sourceId:identity.sourceId}],
    nameVariants:[{value:native,language:'ja',script:'Jpan',preferred:true,source:{...nameProof,sourceId:identity.sourceId}}]};
  const original=metadataCandidate.parse({provider:'multi-source',referenceCode:code,patch:{referenceCode:code,title:'A source title',performers:[native]},
    provenance:{referenceCode:proof,performers:nameProof},projectData:{cast:[person],castSummary:{count:1,englishNames:0,needsIdentityReview:true}}});
  const reviewed=applyManualPerformerName(original,identity,'Taro Miura','2026-12-27T01:00:00.000Z');
  assert.ok(reviewed);
  assert.deepEqual((reviewed.patch as {performers:string[]}).performers,['Taro Miura']);
  const reviewedPerson=(reviewed.projectData as {cast:{name:string;originalNames:string[];manualNameReview:{value:string};nameVariants:{value:string;preferred:boolean}[]}[]}).cast[0];
  assert.equal(reviewedPerson.name,'Taro Miura');assert.ok(reviewedPerson.originalNames.includes(native));
  assert.ok(reviewedPerson.nameVariants.some(variant=>variant.value===native&&!variant.preferred));
  assert.ok(reviewedPerson.nameVariants.some(variant=>variant.value==='Taro Miura'&&variant.preferred));
  assert.equal(reviewedPerson.manualNameReview.value,'Taro Miura');

  const refreshed=metadataCandidate.parse({provider:'multi-source',referenceCode:code,patch:{referenceCode:code,title:'A better title',performers:[native]},
    provenance:{referenceCode:proof,performers:nameProof},projectData:{cast:[person],castSummary:{count:1,englishNames:0,needsIdentityReview:true}}});
  const merged=mergeAutomaticMetadata(refreshed,JSON.stringify({...reviewed,automatic:true}),code)!;
  assert.deepEqual(merged.patch.performers,['Taro Miura']);
  assert.equal((merged.projectData.cast as {name:string;manualNameReview:{value:string};originalNames:string[]}[])[0].name,'Taro Miura');
  assert.equal(((merged.projectData.cast as {manualNameReview:{value:string}}[])[0].manualNameReview.value),'Taro Miura');
  assert.ok((merged.projectData.cast as {originalNames:string[]}[])[0].originalNames.includes(native));
});

test('supplemental cast refresh retains a reviewed English name and source spellings',()=>{
  const identity={provider:'avchecker',sourceId:'actor-42'},source={provider:'avchecker',sourceId:identity.sourceId,referenceCode:code,
    sourceUrl:'https://av-checker.com/actor/actor-42/',fetchedAt:'2026-12-27T00:00:00.000Z'};
  const native='\u4e09\u6d66 \u592a\u90ce';
  const person={name:native,originalNames:[native],aliases:[],englishAvailable:false,sources:[source],
    nameVariants:[{value:native,language:'ja',script:'Jpan',preferred:true,source}]};
  const base=metadataCandidate.parse({provider:'multi-source',referenceCode:code,patch:{referenceCode:code,title:'A source title',performers:[native]},
    provenance:{referenceCode:proof,performers:source},projectData:{cast:[person],castSummary:{count:1,englishNames:0}}});
  const reviewed=applyManualPerformerName(base,identity,'Taro Miura','2026-12-27T01:00:00.000Z');
  assert.ok(reviewed);
  const supplement=metadataCandidate.parse({provider:'multi-source',referenceCode:code,patch:{referenceCode:code,performers:['Miura Taro']},
    provenance:{referenceCode:proof,performers:{...source,provider:'javdatabase',sourceUrl:'https://javdatabase.com/movies/AUTO-001/'}},
    projectData:{cast:[{...person,name:'Miura Taro',englishAvailable:true,aliases:[native],
      sources:[...person.sources,{provider:'javdatabase',sourceId:'performer-42',referenceCode:code,sourceUrl:'https://javdatabase.com/performer/performer-42/',fetchedAt:source.fetchedAt}],
      nameVariants:[...person.nameVariants,{value:'Miura Taro',language:'en',script:'Latn',preferred:true}]}],castSummary:{count:1,englishNames:1}}});
  const merged=mergeAutomaticMetadata(supplement,JSON.stringify({...reviewed,automatic:true}),code,{supplemental:true});
  assert.deepEqual(merged?.patch.performers,['Taro Miura']);
  const cast=(merged?.projectData.cast as {name:string;originalNames:string[];manualNameReview:{value:string};sources:unknown[]}[])??[];
  assert.equal(cast.length,1);assert.equal(cast[0].name,'Taro Miura');
  assert.equal(cast[0].manualNameReview.value,'Taro Miura');assert.ok(cast[0].originalNames.includes(native));assert.equal(cast[0].sources.length,2);
});

test('an exact-release native cast fallback passes server verification while wrong source identity fails closed',()=>{
  const native='\u5c71\u7530\u304b\u306a\u5b50',source={provider:'javdatabase',referenceCode:code,sourceUrl:'https://www.javdatabase.com/movies/AUTO-001/',fetchedAt:'2026-12-27T00:00:00.000Z'};
  const make=(proof:typeof source)=>metadataCandidate.parse({provider:'multi-source',referenceCode:code,patch:{referenceCode:code,performers:[native]},provenance:{referenceCode:proof,performers:proof},
    projectData:{presentation:{language:'en',formatVersion:7,untranslatedFields:['performers']},cast:[{name:native,originalNames:[native],aliases:[native],sources:[{...proof,sourceId:'idols/person-1'}],
      nameVariants:[{value:native,language:'ja',script:'Jpan',preferred:true,source:{...proof,sourceId:'idols/person-1'}}]}]}});
  const value=make(source);
  assert.equal(verifiedCandidate(value,code),true);
  assert.deepEqual(englishSupplement(value).patch.performers,[native]);
  assert.equal(verifiedCandidate(make({...source,sourceUrl:'https://evil.example/movies/AUTO-001/'}),code),false);
});

test('automatic tag policy blocks stale technical labels while preserving authored tags',()=>{
  const incoming=candidate();incoming.patch.tags=['Drama','4K','LTX Crack','DOD','4K documentary'];
  assert.deepEqual(mergeAutomaticMetadata(incoming,'{}',code)!.patch.tags,['Drama','4K documentary']);
  for(const provenance of [{},{tags:{...proof,provider:'manual'}}]){
    const saved=JSON.stringify({patch:{tags:['4K','My tag']},provenance});
    assert.deepEqual(mergeAutomaticMetadata(incoming,saved,code)!.patch.tags,['4K','My tag']);
  }
});

test('an older result cannot replace newer verified fields even alongside a manual override',()=>{
  const prior=candidate('Current verified title',7);
  const previous={...prior,automatic:true,patch:{...prior.patch,studio:'My studio'},projectData:{...prior.projectData,cast:[{name:'Verified actor'}]}};
  const merged=mergeAutomaticMetadata(candidate('Obsolete title',5),JSON.stringify(previous),code)!;
  assert.equal(merged.patch.title,'Current verified title');assert.equal(merged.patch.studio,'My studio');
  assert.equal((merged.projectData.presentation as {formatVersion:number}).formatVersion,7);
  assert.deepEqual(merged.projectData.cast,previous.projectData.cast);
});

test('automatic metadata promotion uses current exact verified candidates with isolated PostgreSQL',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL,'Use a disposable PostgreSQL database.');
  const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='auto_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
  const sql=connect(url.href),db=database(url.href,8);
  t.after(async()=>{await db.close();await sql.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await sql`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())
    await sql.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  const env={DB:db,PUBLIC_ORIGIN:'https://flow.example.test'} as Env;
  await db.prepare("INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('connection','https://hub.example.test','sample','Sample','unused',0)").run();
  await db.prepare("INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('panel','connection','Panel','https://panel.example.test',?,'admin')").bind(crypto.randomUUID()).run();
  await db.prepare("INSERT INTO accounts(id,login,token,updated_at) VALUES('account','fixture','unused',0)").run();
  const api=new Hono<ContextEnv>();api.use('*',async(c,next)=>{c.set('account','account');c.set('workerRun',null);await next();});api.route('/',workerTasks);api.route('/',metadataRoutes);
  const token='a'.repeat(43),hash=await digest(token);
  async function fixture(metadata:unknown={},version=0,status='running'){
    await db.prepare("UPDATE metadata_tasks SET status=CASE WHEN provider_scope IS NULL THEN 'approved' ELSE 'scoped_approved' END").run();
    await db.prepare('UPDATE metadata_preferences SET auto_fetch_new=1 WHERE id=1').run();
    const id=crypto.randomUUID(),taskId=crypto.randomUUID(),created=now()-60;
    await db.prepare(`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,reference_code,panel_id,status,stage,media_id,object_key,sha256,metadata_revision,metadata_synced_version,metadata_version,metadata,available_at,created_at,updated_at)
      VALUES(?,?,?,?,'https://jable.tv/videos/fixture/','highest','Source title',?,'panel','completed','completed',?,'original-object',?,9,?,?,?,0,0,0)`)
      .bind(id,crypto.randomUUID(),crypto.randomUUID(),id,code,'media-'+id,'b'.repeat(64),version-1,version,JSON.stringify(metadata)).run();
    await db.prepare(`INSERT INTO metadata_tasks(id,job_id,status,claim_hash,account_id,lease_until,require_review,created_at) VALUES(?,?,?,?,'account',?,1,?)`)
      .bind(taskId,id,status,hash,now()+3600,created).run();
    return {id,taskId,created};
  }
  await t.test('upgrade resumes only the same recent manual request with distributor proof once',async()=>{
    const original=candidate();
    original.provenance.referenceCode={...proof,provider:'r18dev',sourceUrl:'https://r18.dev/videos/vod/movies/detail/-/combined=auto001/json'};
    const f=await fixture({...original,automatic:true},2,'lookup_failed');
    const error=JSON.stringify([{provider:'source-identifier',error:'The source identifier could not be verified. Review its source record before matching metadata.'}]);
    await db.prepare("UPDATE jobs SET metadata_status='partial',metadata_synced_version=2 WHERE id=?").bind(f.id).run();
    await db.prepare("UPDATE metadata_tasks SET error=?,attempts=1,claim_hash=NULL,lease_until=NULL WHERE id=?").bind(error,f.taskId).run();
    assert.equal(await resumeInterruptedRefreshes(env,'account'),0);
    await db.prepare("INSERT INTO events(job_id,kind,data,dedupe,created_at) VALUES(?,'metadata_lookup_requested',?,?,?)").bind(f.id,JSON.stringify({referenceCode:code}),crypto.randomUUID(),now()).run();
    assert.equal(await resumeInterruptedRefreshes(env,'other'),0);
    assert.equal(await resumeInterruptedRefreshes(env,'account'),1);
    assert.equal(await resumeInterruptedRefreshes(env,'account'),0);
    await db.prepare("UPDATE metadata_tasks SET status='lookup_failed',error=?,account_id='account',attempts=2 WHERE id=?").bind(error,f.taskId).run();
    assert.equal(await resumeInterruptedRefreshes(env,'account'),0);
  });
  async function result(f:{taskId:string},values:unknown[],currentEnv=env){
    const response=await api.request('/metadata/'+f.taskId+'/result',{method:'POST',headers:{'Content-Type':'application/json','X-Flow-Metadata-Scopes':'jav321,saved-text'},body:JSON.stringify({claimToken:token,candidates:values})},currentEnv);
    const text=await response.text();assert.equal(response.status,200,text);return JSON.parse(text);
  }
  async function read(id:string){const row=await db.prepare('SELECT * FROM jobs WHERE id=?').bind(id).first<{metadata:string;metadata_version:number;media_id:string;object_key:string;metadata_revision:number}>();assert.ok(row);return {...row,metadata:JSON.parse(row.metadata)};}
  async function save(f:{id:string;created:number},value:ReturnType<typeof candidate>,offset=1){
    const id=crypto.randomUUID();await db.prepare('INSERT INTO metadata_candidates(id,job_id,provider,reference_code,data,provenance,created_at) VALUES(?,?,?,?,?,?,?)')
      .bind(id,f.id,value.provider,value.referenceCode,JSON.stringify({patch:value.patch,projectData:value.projectData}),JSON.stringify(value.provenance),f.created+offset).run();return id;
  }
  await t.test('saved-text claims carry exact source evidence and retain an existing title on sync preparation',async()=>{
    const previous=candidate('Existing title');
    const f=await fixture({...previous,automatic:true,projectData:{...previous.projectData,textSources:[{field:'semanticDescription',sourceField:'semanticDescription',language:'ja',value:'\u3053\u308c\u306f\u8aac\u660e\u3067\u3059',provider:'libredmm',referenceCode:code,sourceUrl:'https://www.libredmm.com/api/v1/movies/AUTO-001',fetchedAt:'2026-01-01T00:00:00.000Z'}]}},1,'queued');
    await db.prepare("UPDATE metadata_tasks SET provider_scope='saved-text',status='scoped_queued' WHERE id=?").bind(f.taskId).run();
    const claimed=await api.request('/metadata/claim',{method:'POST',headers:{'Content-Type':'application/json','X-Flow-Metadata-Scopes':'jav321,saved-text'},body:'{}'},env);
    assert.equal(claimed.status,200);const {task}=await claimed.json();assert.equal(task.id,f.taskId);
    assert.deepEqual(task.lookupProviders,['saved-text']);assert.equal(task.textHints.length,1);assert.equal(task.textHints[0].referenceCode,code);
    const value=candidate('Different title');value.patch.semanticDescription='Recovered English synopsis';value.provenance.semanticDescription=proof;
    const applied=await api.request('/metadata/'+f.taskId+'/result',{method:'POST',headers:{'Content-Type':'application/json','X-Flow-Metadata-Scopes':'jav321,saved-text'},body:JSON.stringify({claimToken:task.claimToken,candidates:[value]})},env);
    assert.equal(applied.status,200);assert.equal((await applied.json()).autoApproved,true);
    const job=await read(f.id);assert.equal(job.metadata.patch.title,'Existing title');assert.equal(job.metadata.patch.semanticDescription,'Recovered English synopsis');
  });
  await t.test('explicit Fetch expands queued provider scope once and never hijacks a running lookup',async()=>{
    const f=await fixture({},0,'queued');
    await db.prepare("UPDATE metadata_tasks SET provider_scope='jav321',status='scoped_queued',attempts=2 WHERE id=?").bind(f.taskId).run();
    const fetch=()=>api.request('/jobs/'+f.id+'/metadata/enrich',{method:'POST',headers:{'Content-Type':'application/json','X-Flow-Metadata-Scopes':'jav321,saved-text'},body:'{}'},env);
    assert.equal((await fetch()).status,200);
    assert.equal(await db.prepare('SELECT provider_scope FROM metadata_tasks WHERE id=?').bind(f.taskId).first('provider_scope'),null);
    assert.equal(await db.prepare('SELECT attempts FROM metadata_tasks WHERE id=?').bind(f.taskId).first('attempts'),0);
    assert.equal((await (await fetch()).json()).alreadyQueued,true);
    await db.prepare("UPDATE metadata_tasks SET provider_scope='jav321',status='scoped_running',lease_until=? WHERE id=?").bind(now()+3600,f.taskId).run();
    assert.equal((await (await fetch()).json()).alreadyQueued,true);
    assert.equal(await db.prepare('SELECT provider_scope FROM metadata_tasks WHERE id=?').bind(f.taskId).first('provider_scope'),'jav321');
  });
  await t.test('durable provider scope supplements a saved record without replacing its title',async()=>{
    const previous=candidate('Existing published title'),f=await fixture({...previous,automatic:true},2);
    await db.prepare("UPDATE metadata_tasks SET provider_scope='jav321',status='scoped_running' WHERE id=?").bind(f.taskId).run();
    const incoming=candidate('Different source title');incoming.patch.studio='Additional verified studio';
    incoming.provenance.studio=proof;
    assert.equal((await result(f,[incoming])).autoApproved,true);
    const saved=await read(f.id);assert.equal(saved.metadata.patch.title,'Existing published title');
    assert.equal(saved.metadata.patch.studio,'Additional verified studio');
  });
  await t.test('manual Apply settles an automatic scoped review without repeated review state',async()=>{
    const f=await fixture({},0,'review');
    await db.prepare("UPDATE metadata_tasks SET provider_scope='jav321',status='scoped_review',require_review=0 WHERE id=?").bind(f.taskId).run();
    const applied=await api.request('/jobs/'+f.id+'/metadata/approve',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({expectedVersion:0,patch:{referenceCode:code,title:'Reviewed title'}})},env);
    assert.equal(applied.status,200,await applied.text());
    assert.equal(await db.prepare('SELECT status FROM metadata_tasks WHERE id=?').bind(f.taskId).first('status'),'scoped_approved');
    const current=await api.request('/jobs/'+f.id+'/metadata',{},env);assert.equal((await current.json()).task.status,'approved');
    assert.deepEqual(await reconcileAutomaticMetadata(env),{reviewed:0,approved:0});
  });
  await t.test('wrong-router initial failures recover once and only source-capable workers can claim them',async()=>{
    const f=await fixture(),error=JSON.stringify([{provider:'source-identifier',error:'No unambiguous release identity could be established. Check the source and reference code.'}]);
    await db.prepare("UPDATE jobs SET source_url='https://rexporn.pro/watch/123',reference_code='',media_id=NULL,status='failed',stage='downloading',attempts=5,error='source_download_failed' WHERE id=?").bind(f.id).run();
    await db.prepare("UPDATE metadata_tasks SET status='lookup_failed',error=?,attempts=1,claim_hash=NULL,lease_until=NULL WHERE id=?").bind(error,f.taskId).run();
    await resumeInitialSourceMetadata(env);await resumeInitialSourceMetadata(env);
    assert.equal(await db.prepare('SELECT status FROM metadata_tasks WHERE id=?').bind(f.taskId).first('status'),'queued');
    assert.equal(await db.prepare('SELECT attempts FROM metadata_tasks WHERE id=?').bind(f.taskId).first('attempts'),1);
    assert.equal(await db.prepare("SELECT count(*)::int AS n FROM events WHERE job_id=? AND kind='metadata_source_routing_recovered'").bind(f.id).first('n'),1);
    const claim=async(capability:string)=>{const response=await api.request('/metadata/claim',{method:'POST',headers:{'Content-Type':'application/json','X-Flow-Metadata-Scopes':capability,...(capability.includes('source-page')?{'X-Flow-Source-Protocol':'2'}:{})},body:'{}'},env);assert.equal(response.status,200);return response.json();};
    assert.equal((await claim('jav321,saved-text')).task,null);
    assert.equal((await claim('jav321,saved-text,source-page')).task.jobId,f.id);
    assert.equal(await db.prepare('SELECT attempts FROM jobs WHERE id=?').bind(f.id).first('attempts'),5);
    await db.prepare("UPDATE metadata_tasks SET status='lookup_failed',error=?,claim_hash=NULL,lease_until=NULL WHERE id=?").bind(error,f.taskId).run();
    await resumeInitialSourceMetadata(env);
    assert.equal(await db.prepare('SELECT status FROM metadata_tasks WHERE id=?').bind(f.taskId).first('status'),'lookup_failed','Recovery is once per original task even if an old error reappears.');
    for(const guard of ['paused','cancelled','deleted','budget','optout']){
      const skipped=await fixture();
      await db.prepare("UPDATE jobs SET source_url='https://rexporn.pro/watch/125',reference_code='' WHERE id=?").bind(skipped.id).run();
      await db.prepare("UPDATE metadata_tasks SET status='lookup_failed',error=?,attempts=1,claim_hash=NULL,lease_until=NULL WHERE id=?").bind(error,skipped.taskId).run();
      if(guard==='paused'||guard==='cancelled')await db.prepare('UPDATE jobs SET status=? WHERE id=?').bind(guard,skipped.id).run();
      if(guard==='deleted')await db.prepare('UPDATE jobs SET panel_deleted_at=1 WHERE id=?').bind(skipped.id).run();
      if(guard==='budget')await db.prepare('UPDATE metadata_tasks SET attempts=3 WHERE id=?').bind(skipped.taskId).run();
      if(guard==='optout')await db.prepare('UPDATE metadata_preferences SET auto_fetch_new=0 WHERE id=1').run();
      await resumeInitialSourceMetadata(env);
      assert.equal(await db.prepare('SELECT status FROM metadata_tasks WHERE id=?').bind(skipped.taskId).first('status'),'lookup_failed',guard);
    }
    const authored=await fixture({patch:{title:'Manual title'}});
    await db.prepare("UPDATE jobs SET source_url='https://rexporn.pro/watch/124' WHERE id=?").bind(authored.id).run();
    await db.prepare("UPDATE metadata_tasks SET status='lookup_failed',error=?,attempts=1,claim_hash=NULL,lease_until=NULL WHERE id=?").bind(error,authored.taskId).run();
    await resumeInitialSourceMetadata(env);
    assert.equal(await db.prepare('SELECT status FROM metadata_tasks WHERE id=?').bind(authored.taskId).first('status'),'lookup_failed');
  });
  await t.test('reference-less source metadata approves exact fields without retrying a failed download',async()=>{
    const f=await fixture(),sourceUrl='https://www.fullporn.to/videos/123/example-title/';
    await db.prepare("UPDATE jobs SET reference_code='',source_url=?,status='failed',stage='downloading',attempts=5,error='source_download_failed',media_id=NULL WHERE id=?").bind(sourceUrl,f.id).run();
    const sourceProof={provider:'source-fullporn',referenceCode:'',sourceUrl,fetchedAt:new Date().toISOString()};
    const value={provider:'source-fullporn',referenceCode:'',patch:{title:'Exact source title',performers:['First credit','Second credit']},provenance:{title:sourceProof,performers:sourceProof},projectData:{sourceIdentity:{provider:'source-fullporn',sourceUrl}}};
    const response=await result(f,[value]);assert.equal(response.autoApproved,true);
    const stored=await db.prepare('SELECT status,attempts,error,metadata,reference_code,media_id FROM jobs WHERE id=?').bind(f.id).first<{status:string;attempts:number;error:string;metadata:string;reference_code:string;media_id:string|null}>();
    assert.ok(stored);assert.equal(stored.status,'failed');assert.equal(stored.attempts,5);assert.equal(stored.error,'source_download_failed');
    assert.equal(stored.reference_code,'');assert.equal(stored.media_id,null);assert.deepEqual(JSON.parse(stored.metadata).patch.performers,['First credit','Second credit']);
    assert.equal(await db.prepare("SELECT count(*)::int AS n FROM library_movies WHERE reference_code=''").first('n'),0);
  });
  await t.test('expanded provider warnings do not reject a matching verified result',async()=>{
    const f=await fixture(),errors=Array.from({length:11},(_,i)=>({provider:'provider-'+i,error:'Provider request failed (HTTP 403).'}));
    const response=await api.request('/metadata/'+f.taskId+'/result',{method:'POST',headers:{'Content-Type':'application/json','X-Flow-Metadata-Scopes':'jav321,saved-text'},body:JSON.stringify({claimToken:token,candidates:[candidate()],errors})},env);
    assert.equal(response.status,200);assert.equal((await response.json()).autoApproved,true);
    const stored=await db.prepare('SELECT error FROM metadata_tasks WHERE id=?').bind(f.taskId).first<string>('error');
    assert.equal(JSON.parse(stored!).length,11);
  });
  await t.test('verified manual-request result autoapproves and preserves asset identity and saved descriptions',async()=>{
    const f=await fixture({patch:{title:'My editorial title',semanticDescription:'Published JPD description'},provenance:{semanticDescription:proof},projectData:{original:{semanticDescription:'Original JPD source'}}},3);
    assert.equal((await result(f,[candidate()])).autoApproved,true);
    const job=await read(f.id);assert.equal(job.metadata.patch.title,'My editorial title');assert.equal(job.metadata.patch.semanticDescription,'Published JPD description');
    assert.equal(job.metadata_version,4);assert.equal(job.media_id,'media-'+f.id);assert.equal(job.object_key,'original-object');assert.equal(job.metadata_revision,9);
    assert.equal(await db.prepare('SELECT require_review FROM metadata_tasks WHERE id=?').bind(f.taskId).first('require_review'),0);
    assert.equal(await db.prepare('SELECT indexed_version FROM library_assets WHERE job_id=?').bind(f.id).first('indexed_version'),4);
  });
  await t.test('disabled first fetch still syncs an explicitly requested verified result',async()=>{
    const f=await fixture();await db.prepare('UPDATE metadata_preferences SET auto_fetch_new=0 WHERE id=1').run();
    assert.equal((await result(f,[candidate()])).autoApproved,true);assert.equal((await read(f.id)).metadata_version,1);
    assert.equal((await reconcileAutomaticMetadata(env)).approved,0);
  });
  await t.test('missing proof and multiple candidates remain review work',async()=>{
    const f=await fixture();const invalid={...candidate(),provenance:{}};
    assert.equal((await result(f,[invalid])).autoApproved,undefined);
    assert.equal((await read(f.id)).metadata_version,0);assert.equal((await reconcileAutomaticMetadata(env)).approved,0);
    const multiple=await fixture();assert.equal((await result(multiple,[candidate(),candidate('Other title')])).autoApproved,undefined);
    assert.equal((await reconcileAutomaticMetadata(env)).approved,0);
  });
  await t.test('latest single current lookup is promoted without refetching historical candidates',async()=>{
    const f=await fixture({},0,'review');await save(f,candidate('Earlier candidate'),-1);
    await save(f,candidate('Previous attempt'),1);const selected=await save(f,candidate('Latest verified candidate'),2);
    assert.deepEqual(await reconcileAutomaticMetadata(env),{reviewed:1,approved:1});
    const job=await read(f.id);assert.equal(job.metadata.patch.title,'Latest verified candidate');assert.equal(job.media_id,'media-'+f.id);
    assert.equal(await db.prepare('SELECT status FROM metadata_candidates WHERE id=?').bind(selected).first('status'),'approved');
    assert.equal(await db.prepare("SELECT count(*)::int n FROM events WHERE job_id=? AND kind='metadata_auto_approved'").bind(f.id).first('n'),1);
    assert.equal((await reconcileAutomaticMetadata(env)).approved,0);
  });
  await t.test('a candidate predating this lookup or belonging to another code cannot be promoted',async()=>{
    const f=await fixture({},0,'review');await save(f,candidate(),-1);assert.equal((await reconcileAutomaticMetadata(env)).approved,0);
    await save(f,{...candidate(),referenceCode:'OTHER-001'},2);assert.equal((await reconcileAutomaticMetadata(env)).approved,0);
    assert.equal((await read(f.id)).metadata_version,0);
  });
  await t.test('concurrent reconciliation approves once under task and job locks',async()=>{
    const f=await fixture({},0,'review');await save(f,candidate());
    const outcomes=await Promise.all([reconcileAutomaticMetadata(env),reconcileAutomaticMetadata(env)]);
    assert.equal(outcomes.reduce((sum,value)=>sum+value.approved,0),1);assert.equal((await read(f.id)).metadata_version,1);
  });
  await t.test('bounded reconciliation makes fair progress past newer invalid reviews',async()=>{
    const valid=await fixture({},0,'review');await save(valid,candidate(),1);
    await db.prepare('UPDATE metadata_tasks SET created_at=? WHERE id=?').bind(valid.created-100,valid.taskId).run();
    const tasks=[valid.taskId];
    for(let index=0;index<6;index++){
      const invalid=await fixture({},0,'review');await save(invalid,{...candidate(),provenance:{}},1);tasks.push(invalid.taskId);
    }
    for(const id of tasks)await db.prepare("UPDATE metadata_tasks SET status='review',auto_checked_at=0 WHERE id=?").bind(id).run();
    let approvals=0;
    for(let pass=0;pass<4;pass++)approvals+=(await reconcileAutomaticMetadata(env,2)).approved;
    assert.equal(approvals,1);assert.equal((await read(valid.id)).metadata_version,1);
  });
  await t.test('concurrent manual approval and reconciliation serialize without losing the winning edit',async()=>{
    const f=await fixture({},0,'review');await save(f,candidate());
    const [automatic,manual]=await Promise.all([reconcileAutomaticMetadata(env),api.request('/jobs/'+f.id+'/metadata/approve',{
      method:'POST',headers:{'Content-Type':'application/json','X-Flow-Metadata-Scopes':'jav321,saved-text'},body:JSON.stringify({expectedVersion:0,patch:{title:'Concurrent authored title'}}),
    },env)]);
    const text=await manual.text();assert.ok([200,409].includes(manual.status),text);
    const job=await read(f.id);assert.equal(job.metadata_version,1);
    if(manual.status===200){assert.equal(job.metadata.patch.title,'Concurrent authored title');assert.equal(automatic.approved,0);}
    else{assert.equal(job.metadata.patch.title,'Published English title');assert.equal(automatic.approved,1);}
  });
  await t.test('a manual edit between result read and commit wins its version fence',async()=>{
    const f=await fixture();let changed=false;
    const racing={...env,DB:{...db,batch:async(statements:Parameters<typeof db.batch>[0])=>{
      if(!changed){changed=true;await db.prepare('UPDATE jobs SET metadata=?,metadata_version=metadata_version+1 WHERE id=?').bind(JSON.stringify({patch:{title:'Concurrent manual title'}}),f.id).run();}
      return db.batch(statements);
    }}} as Env;
    assert.equal((await result(f,[candidate()],racing)).autoApproved,undefined);
    assert.equal((await read(f.id)).metadata.patch.title,'Concurrent manual title');assert.equal((await read(f.id)).metadata_version,1);
  });
  await t.test('reference changes between reconciliation read and commit invalidate the saved candidate',async()=>{
    const f=await fixture({},0,'review');await save(f,candidate());let changed=false;
    const racing={...env,DB:{...db,batch:async(statements:Parameters<typeof db.batch>[0])=>{
      if(!changed){changed=true;await db.prepare("UPDATE jobs SET reference_code='OTHER-001',metadata_version=metadata_version+1 WHERE id=?").bind(f.id).run();}
      return db.batch(statements);
    }}} as Env;
    assert.equal((await reconcileAutomaticMetadata(racing)).approved,0);assert.equal((await read(f.id)).metadata_version,1);
  });
});


test('supplemental English text clears only resolved stale language flags',()=>{
  const incoming=candidate();
  incoming.patch.semanticDescription='An English source synopsis.';
  incoming.provenance.semanticDescription=proof;
  const previous={automatic:true,patch:{title:'Existing English title'},provenance:{title:proof},projectData:{presentation:{language:'en',formatVersion:7,untranslatedFields:['semanticDescription','caption']},translationPending:['semanticDescription','caption']}};
  const merged=mergeAutomaticMetadata(incoming,JSON.stringify(previous),code,{supplemental:true})!;
  assert.equal(merged.patch.semanticDescription,'An English source synopsis.');
  assert.deepEqual((merged.projectData.presentation as {untranslatedFields:string[]}).untranslatedFields,['caption']);
  assert.deepEqual(merged.projectData.translationPending,['caption']);
});


test('supplemental fields are verified independently without mutating source evidence',()=>{
  const raw=candidate();raw.patch.tags=['\u65e5\u672c\u8a9e'];raw.patch.performers=['\u65e5\u672c\u8a9e'];
  raw.provenance.tags=proof;raw.provenance.performers=proof;
  assert.equal(verifiedCandidate(raw,code),false);
  const english=englishSupplement(raw);
  assert.equal(verifiedCandidate(english,code),true);
  assert.equal(english.patch.tags,undefined);assert.equal(english.patch.performers,undefined);
  assert.deepEqual(raw.patch.tags,['\u65e5\u672c\u8a9e']);
  const bad={...english,provenance:{...english.provenance,title:{...proof,referenceCode:'WRONG-001'}}};
  assert.equal(verifiedCandidate(bad,code),false);
});


test('partial supplements cannot mark a retained English title as untranslated',()=>{
  const incoming=candidate();delete incoming.patch.title;delete incoming.provenance.title;
  incoming.projectData.presentation={language:'en',formatVersion:7,untranslatedFields:['title']};
  incoming.projectData.translationPending=['title'];
  const previous=candidate('Existing English title');
  const merged=mergeAutomaticMetadata(incoming,JSON.stringify({...previous,automatic:true}),code,{supplemental:true})!;
  assert.equal(merged.patch.title,'Existing English title');
  assert.deepEqual((merged.projectData.presentation as {untranslatedFields:string[]}).untranslatedFields,[]);
  assert.deepEqual(merged.projectData.translationPending,[]);
});


function supplementalCredit(name='MARINA',sourceId='credit/AUTO-001/6955a90eee39555a4c78e56b'){
  return {name,identityVerified:true,englishAvailable:true,originalNames:[name],aliases:[name],sources:[{provider:'jav321',sourceId,referenceCode:code,sourceUrl:'https://www.jav321.com/video/fixture'}]};
}
function confirmedCredit(name='MARINA',sourceId='24032'){
  return {name,identityVerified:true,englishAvailable:true,originalNames:[name],aliases:[name],sources:[{provider:'r18dev',sourceId,referenceCode:code,sourceUrl:'https://r18.dev/videos/vod/movies/detail/-/combined=fixture/json'}]};
}
test('unlinked same-name supplemental credit is retained as evidence rather than another person',()=>{
  const prior=candidate();prior.patch.performers=['MARINA'];prior.provenance.performers=proof;
  prior.projectData.cast=[confirmedCredit()];prior.projectData.castSummary={count:1};
  const incoming=candidate();incoming.patch.performers=['MARINA'];incoming.provenance.performers=proof;
  incoming.projectData.cast=[supplementalCredit()];incoming.projectData.entities=[{kind:'performer',provider:'jav321',sourceId:'original-entity'}];
  const merged=mergeAutomaticMetadata(incoming,JSON.stringify({...prior,automatic:true}),code,{supplemental:true})!;
  assert.equal((merged.projectData.cast as unknown[]).length,1);
  assert.deepEqual(merged.projectData.unresolvedCastCredits,[supplementalCredit()]);
  assert.deepEqual(merged.patch.performers,['MARINA']);
  assert.deepEqual(merged.projectData.entities,incoming.projectData.entities);
  assert.equal((incoming.projectData.cast as unknown[]).length,1);
});
test('saved synthetic duplicate can be deferred once without merging real homonyms or losing proof',()=>{
  const unlinked=supplementalCredit(),confirmed=confirmedCredit(),other=confirmedCredit('MARINA','24033');
  const project={cast:[confirmed,other,unlinked],castSummary:{count:3,englishNames:3},providerData:{keep:true},unresolvedCastCredits:[{name:'Other spelling'}]};
  const fixed=deferUnlinkedSupplementalCast(project,code)!;
  assert.deepEqual(fixed.cast,[confirmed,other]);
  assert.deepEqual(fixed.unresolvedCastCredits,[{name:'Other spelling'},unlinked]);
  assert.deepEqual(fixed.providerData,{keep:true});
  assert.equal((fixed.castSummary as {count:number}).count,2);
  assert.equal(deferUnlinkedSupplementalCast(fixed,code),null);
  assert.equal(project.cast.length,3);
});
test('synthetic classification fails closed on wrong reference, profile evidence, other provider or missing confirmed identity',()=>{
  for(const person of [supplementalCredit('MARINA','credit/OTHER-001/6955a90eee39555a4c78e56b'),{...supplementalCredit(),nameProvenance:{provider:'wikidata',sourceId:'Q123'}},{...supplementalCredit(),sources:[{provider:'javdb',sourceId:'real-second-person',referenceCode:code,sourceUrl:'https://javdb.com/v/fixture'}]}]){
    assert.equal(deferUnlinkedSupplementalCast({cast:[confirmedCredit(),person]},code),null);
  }
  assert.equal(deferUnlinkedSupplementalCast({cast:[{...confirmedCredit(),identityVerified:false},supplementalCredit()]},code),null);
  assert.equal(deferUnlinkedSupplementalCast({cast:[supplementalCredit('Unique Name')]},code),null);
});


test('saved deferral never drops malformed or oversized evidence',()=>{
  const cast=[confirmedCredit(),supplementalCredit()];
  for(const project of [{cast:[...cast,'opaque-credit']},{cast,unresolvedCastCredits:['opaque-credit']},{cast,castSummary:[]},{cast,unresolvedCastCredits:Array.from({length:1024},(_,i)=>({name:'Credit '+i}))}]){
    assert.equal(deferUnlinkedSupplementalCast(project,code),null);
  }
});


test('a supplemental English cast subset remains usable while unresolved native credits stay in evidence',()=>{
  const incoming=candidate();incoming.patch.performers=['Verified New Person'];incoming.provenance.performers=proof;
  incoming.projectData.presentation={language:'en',formatVersion:7,untranslatedFields:['performers']};
  const linked={name:'Verified New Person',englishAvailable:true,originalNames:[],sources:[{provider:'avdanyu',sourceId:'credit/AUTO-001/new'}],nameProvenance:{provider:'wikidata',sourceId:'Q123',sourceUrl:'https://www.wikidata.org/wiki/Q123'}};
  const unresolved={name:'\u65e5\u672c\u8a9e',englishAvailable:false,originalNames:['\u65e5\u672c\u8a9e'],sources:[{provider:'avdanyu',sourceId:'credit/AUTO-001/unresolved'}]};
  incoming.projectData.cast=[linked,unresolved];
  const usable=englishSupplement(incoming);assert.deepEqual(usable.patch.performers,['Verified New Person']);assert.equal(verifiedCandidate(usable,code),true);
  const prior=candidate();prior.patch.performers=['Existing Person'];prior.provenance.performers=proof;prior.projectData.cast=[{name:'Existing Person',englishAvailable:true,sources:[{provider:'r18dev',sourceId:'123'}]}];
  const merged=mergeAutomaticMetadata(usable,JSON.stringify({...prior,automatic:true}),code,{supplemental:true})!;
  assert.deepEqual(merged.patch.performers,['Existing Person','Verified New Person']);
  assert.equal((merged.projectData.cast as unknown[]).length,3);
  assert.equal((merged.projectData.castSummary as {needsIdentityReview:boolean}).needsIdentityReview,true);
  assert.ok((merged.projectData.presentation as {untranslatedFields:string[]}).untranslatedFields.includes('performers'));
  const native=metadataCandidate.parse({...incoming,patch:{...incoming.patch,performers:['\u65e5\u672c\u8a9e']}});
  assert.equal(englishSupplement(native).patch.performers,undefined);
});

test('supplemental English credits fill an empty list while additions beside existing people retain profile gates',()=>{
  const value=candidate();value.patch.performers=['Source English Person'];value.provenance.performers=proof;
  value.projectData.cast=[{name:'Source English Person',englishAvailable:true,sources:[{provider:'avdanyu',sourceId:'credit/AUTO-001/english'}]}];
  const empty=candidate();empty.patch.performers=[];empty.provenance.performers=proof;empty.projectData.cast=[];
  assert.deepEqual(mergeAutomaticMetadata(value,JSON.stringify({...empty,automatic:true}),code,{supplemental:true})!.patch.performers,['Source English Person']);
  const prior=candidate();prior.patch.performers=['Existing Person'];prior.provenance.performers=proof;
  prior.projectData.cast=[{name:'Existing Person',sources:[{provider:'r18dev',sourceId:'123'}]}];
  const merged=mergeAutomaticMetadata(value,JSON.stringify({...prior,automatic:true}),code,{supplemental:true})!;
  assert.deepEqual(merged.patch.performers,['Existing Person']);assert.equal((merged.projectData.cast as unknown[]).length,2);
  assert.equal((merged.projectData.castSummary as {needsIdentityReview:boolean}).needsIdentityReview,true);
  prior.provenance.performers={...proof,provider:'manual'};
  assert.deepEqual(mergeAutomaticMetadata(value,JSON.stringify({...prior,automatic:true}),code,{supplemental:true})!.patch.performers,['Existing Person']);
});
