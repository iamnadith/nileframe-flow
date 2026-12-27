import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {app} from '../src/server/index';
import {maintain} from '../src/server/maintenance';
import {connect,database,DatabaseTimeoutError} from '../src/server/database';
import {digest,now,seal} from '../src/server/security';
import type {Env,Job} from '../src/server/types';

test('registered metadata recovers uncertain acknowledgements without crossing asset or edit versions',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL,'Use a disposable PostgreSQL database.');
  const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='sync_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;
  url.searchParams.set('search_path',schema);
  const db=database(url.href,12),migration=connect(url.href);
  t.after(async()=>{await db.close();await migration.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await migration`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())
    await migration.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  // These protocol fixtures supply each lookup task explicitly. Keep automatic
  // backlog collection opted out so maintenance cannot author extra claims.
  await db.prepare('UPDATE metadata_preferences SET auto_fetch_new=0 WHERE id=1').run();
  const env={DB:db,ENCRYPTION_KEY:'a'.repeat(64),PUBLIC_ORIGIN:'https://flow.example.test',NILEFRAME_DASHBOARD_URL:'https://hub.example.test'} as Env;
  const installation=crypto.randomUUID(),workerToken='w'.repeat(43);
  await db.prepare('INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES(?,?,?,?,?,?)')
    .bind('connection',env.NILEFRAME_DASHBOARD_URL!,'fixture','Fixture',await seal(env,{access_token:'fixture-access'},'connection:connection'),now()+3600).run();
  await db.prepare("INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('panel','connection','Panel','https://panel.example.test',?,'admin')").bind(installation).run();
  await db.prepare("INSERT INTO accounts(id,login,token,updated_at) VALUES('account','fixture','fixture',?)").bind(now()).run();
  await db.prepare("INSERT INTO worker_credentials(hash,account_id,expires_at) VALUES(?,'account',?)").bind(await digest(workerToken),now()+3600).run();
  const expect=async(response:Response,status:number)=>{const text=await response.text();assert.equal(response.status,status,text);return text?JSON.parse(text):null;};
  const call=(path:string,data:unknown,currentEnv=env)=>app.request(env.PUBLIC_ORIGIN+'/api/worker'+path,{method:'POST',headers:{authorization:'Bearer '+workerToken,'Content-Type':'application/json','X-Flow-Source-Protocol':'3'},body:JSON.stringify(data)},currentEnv);
  const read=async(id:string)=>{const job=await db.prepare('SELECT * FROM jobs WHERE id=?').bind(id).first<Job&{metadata_receipt:string|null;metadata_status:string}>();assert.ok(job);return job;};
  function failNextReceiptWrite(){
    let failed=false;
    return {...env,DB:{...db,prepare(query:string){
      const statement=db.prepare(query);
      if(query.startsWith('UPDATE jobs SET metadata_receipt=')){
        const bind=statement.bind.bind(statement);
        statement.bind=(...values:Parameters<typeof statement.bind>)=>{
          const bound=bind(...values),run=bound.run.bind(bound);
          bound.run=async()=>{if(!failed){failed=true;throw new DatabaseTimeoutError();}return run();};
          return bound;
        };
      }
      return statement;
    }}} as Env;
  }
  function panelFetch(handler:typeof fetch):typeof fetch{return async(address,init)=>{
    if(String(address)==='https://panel.example.test/api/v1/integrations/capabilities')return Response.json({metadataFields:['title','referenceCode','studio','performers','tags','semanticDescription','caption','customGroups'],referenceEnabled:true});
    return handler(address,init);
  };}
  async function fixture(legacyCategories=false){
    const id=crypto.randomUUID(),asset=crypto.randomUUID(),upload=crypto.randomUUID(),requestId=crypto.randomUUID();
    const mappingSnapshot={id:crypto.randomUUID(),name:'Explicit fixture',revision:1,panelId:'panel',system:'jav',providers:['javtrailers','libredmm','r18dev','javdb','javbus','jav321','avdanyu','javguru','avchecker'],groupCatalogRevision:null as number|null,mappings:['title','referenceCode','studio','performers','tags'].map(source=>({source,target:source}))};
    const projectData={flowMapping:{id:mappingSnapshot.id,revision:1,system:'jav'},presentation:{language:'en',formatVersion:legacyCategories?3:4},original:{categories:['Original Category'],tags:['Original Tag']},releaseDate:'2026-12-20',entities:[{kind:'performer',provider:'r18dev',sourceId:'fixture-actor',name:'Example Performer'}]};
    const patch={referenceCode:'SYNC-001',title:'Example release',studio:'Example Studio',performers:['Example Performer'],...(legacyCategories?{categories:['Example Category']}:{}),tags:['Example Tag']};
    const proof={provider:'javtrailers',referenceCode:'SYNC-001',sourceUrl:'https://javtrailers.com/video/fixture00001',fetchedAt:new Date().toISOString()};
    const metadata={requestId,automatic:true,patch,provenance:Object.fromEntries(Object.keys(patch).map(key=>[key,proof])),projectData};
    await db.prepare("INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,reference_code,panel_id,status,stage,total_bytes,bytes,uploaded_bytes,sha256,object_key,media_id,metadata_revision,metadata,metadata_version,metadata_status,available_at,created_at,updated_at) VALUES(?,?,?,?,'https://jable.tv/videos/sync-fixture/','highest','Fixture','SYNC-001','panel','queued','registered',1000,1000,1000,?,'fixture-key',?,1,?,1,'approved',0,?,?)")
      .bind(id,asset,upload,id,'a'.repeat(64),'media-'+id,JSON.stringify(metadata),now(),now()).run();
    await db.prepare('UPDATE jobs SET metadata_mapping_snapshot=?::jsonb WHERE id=?').bind(JSON.stringify(mappingSnapshot),id).run();
    const claim=(await expect(await call('/claim',{workerId:'fixture'}),200)).job as Job&{claimToken:string};
    assert.equal(claim.id,id);
    const sync=(currentEnv=env)=>call('/jobs/'+id+'/sync-metadata',{claimToken:claim.claimToken,generation:claim.generation},currentEnv);
    const receipt={assetId:asset,uploadId:upload,mediaId:claim.media_id!,revision:2,applied:Object.keys(metadata.patch).filter(key=>key!=='categories'),ignored:[],conflicts:{}};
    const uploadReceipt=(revision:number)=>({status:'registered',assetId:asset,uploadId:upload,workId:id,mediaId:claim.media_id,installationId:installation,generation:claim.generation,declaredSha256:claim.sha256,objectKey:claim.object_key,metadataRevision:revision});
    async function mapGroups(mappings:Record<string,string>,revision=1,catalogRevision=7){
      mappingSnapshot.revision=revision;mappingSnapshot.groupCatalogRevision=catalogRevision;
      mappingSnapshot.mappings=[...['title','referenceCode','studio','performers','tags'].map(source=>({source,target:source})),...Object.entries(mappings).map(([source,target])=>({source,target:'group:'+target}))];
      projectData.flowMapping.revision=revision;
      await db.prepare('UPDATE jobs SET metadata_mapping_snapshot=?::jsonb WHERE id=?').bind(JSON.stringify(mappingSnapshot),id).run();
    }
    return {id,claim,metadata,projectData,receipt,sync,uploadReceipt,mappingSnapshot,mapGroups};
  }
  await t.test('a supplied English description clears stale pending-translation diagnostics',async()=>{
    const f=await fixture(),original=globalThis.fetch;
    const metadata={...f.metadata,patch:{...f.metadata.patch,semanticDescription:'Verified English synopsis'},projectData:{...f.projectData,presentation:{language:'en',formatVersion:7},translationPending:['semanticDescription']}};
    await db.prepare('UPDATE jobs SET metadata=? WHERE id=?').bind(JSON.stringify(metadata),f.id).run();
    globalThis.fetch=panelFetch(async(url,init)=>init?.method==='PATCH'?Response.json({...f.receipt,applied:[...f.receipt.applied,'semanticDescription']}):Response.json(f.uploadReceipt(1)));
    f.mappingSnapshot.mappings.push({source:'description',target:'semanticDescription'});await db.prepare('UPDATE jobs SET metadata_mapping_snapshot=?::jsonb WHERE id=?').bind(JSON.stringify(f.mappingSnapshot),f.id).run();
    try{await expect(await f.sync(),200);assert.equal((await read(f.id)).metadata_status,'synced');}
    finally{globalThis.fetch=original;}
  });
  await t.test('an existing explicit review fence blocks panel synchronization until manual approval',async()=>{
    const f=await fixture(),original=globalThis.fetch;let requests=0;
    await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,require_review,created_at) VALUES(?,?,'review',1,?)").bind(crypto.randomUUID(),f.id,now()).run();
    globalThis.fetch=panelFetch(async()=>{requests++;throw Error('Panel must not be called before Apply');});
    try{assert.deepEqual(await expect(await f.sync(),200),{synced:false,reviewRequired:true});assert.equal(requests,0);assert.equal((await read(f.id)).metadata_version,1);}
    finally{globalThis.fetch=original;await db.prepare('DELETE FROM metadata_tasks WHERE job_id=?').bind(f.id).run();}
  });
  await t.test('a Flow503 after the panel applies metadata retries the same request once and records its exact receipt',async()=>{
    const f=await fixture(),original=globalThis.fetch;
    let requests=0,applied=0;
    const requestIds=new Set<string>();
    globalThis.fetch=panelFetch(async(url,init)=>{
      if(String(url)==='https://panel.example.test/api/v1/integrations/uploads/'+f.claim.upload_id)return Response.json(f.uploadReceipt(1));
      assert.equal(String(url),'https://panel.example.test/api/v1/integrations/uploads/'+f.claim.upload_id+'/metadata');
      assert.equal(init?.method,'PATCH');
      const headers=new Headers(init?.headers);assert.equal(headers.get('X-Nileframe-Generation'),String(f.claim.generation));assert.equal(headers.get('X-Nileframe-Installation'),installation);
      const body=JSON.parse(String(init?.body));requests++;
      assert.notEqual(body.requestId,f.metadata.requestId);assert.equal(body.revision,1);
      assert.deepEqual(body.patch,Object.fromEntries(Object.entries(f.metadata.patch).filter(([key])=>key!=='categories')));
      assert.deepEqual(body.provenance,Object.fromEntries(Object.entries(f.metadata.provenance).filter(([key])=>key!=='categories')));
      assert.equal('categories' in body.patch,false);assert.equal('categories' in body.provenance,false);
      assert.deepEqual(body.patch.tags,['Example Tag']);assert.deepEqual(body.patch.performers,['Example Performer']);assert.deepEqual(body.projectData,f.projectData);
      if(!requestIds.has(body.requestId)){applied++;requestIds.add(body.requestId);}
      return Response.json(f.receipt);
    });
    const failingEnv=failNextReceiptWrite();
    try{
      await expect(await f.sync(failingEnv),503);
      let row=await read(f.id);assert.equal(row.metadata_synced_version,-1);assert.equal(row.metadata_revision,1);assert.equal(row.metadata_receipt,null);
      assert.equal(row.asset_id,f.claim.asset_id);assert.equal(row.upload_id,f.claim.upload_id);assert.equal(row.media_id,f.claim.media_id);assert.equal(row.stage,'registered');
      assert.equal(applied,1);
      assert.deepEqual(await expect(await f.sync(),200),{status:'synced',revision:2});
      row=await read(f.id);assert.equal(row.metadata_synced_version,1);assert.equal(row.metadata_revision,2);assert.deepEqual(JSON.parse(row.metadata_receipt!),f.receipt);
      assert.equal(JSON.parse(row.metadata).patch.categories,undefined);
      assert.equal(row.asset_id,f.claim.asset_id);assert.equal(row.upload_id,f.claim.upload_id);assert.equal(row.media_id,f.claim.media_id);assert.equal(row.uploaded_bytes,1000);
      assert.deepEqual(await expect(await f.sync(),200),{synced:true});
      assert.equal(requests,2);assert.equal(applied,1);
      assert.equal(await db.prepare("SELECT count(*) AS n FROM events WHERE job_id=? AND kind='metadata_synced'").bind(f.id).first('n'),1);
    }finally{globalThis.fetch=original;}
  });
  await t.test('English-only automatic coverage gaps stay partial without changing explicit manual approvals',async()=>{
    for(const automatic of [true,false])for(const issue of ['language','identity']){
      const f=await fixture(),original=globalThis.fetch;
      const metadata={...f.metadata,automatic,projectData:{...f.projectData,presentation:{language:'en',formatVersion:6,...(issue==='language'?{untranslatedFields:['performers']}:{})},...(issue==='language'?{translationPending:['semanticDescription']}:{castSummary:{needsIdentityReview:true}})}};
      await db.prepare('UPDATE jobs SET metadata=? WHERE id=?').bind(JSON.stringify(metadata),f.id).run();
      globalThis.fetch=panelFetch(async(url,init)=>Response.json(init?.method==='PATCH'?f.receipt:f.uploadReceipt(1)));
      try{
        const result=await expect(await f.sync(),200);
        assert.equal(result.status,automatic?'partial':'synced');
        const row=await read(f.id);assert.equal(row.metadata_status,automatic?'partial':'synced');
        assert.equal(row.asset_id,f.claim.asset_id);assert.equal(row.media_id,f.claim.media_id);
      }finally{globalThis.fetch=original;}
    }
  });
  await t.test('pending enrichment cannot publish an outdated automatic title-derived description',async()=>{
    const f=await fixture(),original=globalThis.fetch;
    const metadata={...f.metadata,patch:{...f.metadata.patch,title:'An old excerpt',semanticDescription:'The full source title'},projectData:{...f.projectData,presentation:{language:'en',formatVersion:5},titleDisplay:{method:'source-excerpt',fullTitle:'The full source title'}}};
    await db.prepare('UPDATE jobs SET metadata=? WHERE id=?').bind(JSON.stringify(metadata),f.id).run();
    await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,created_at) VALUES(?,?,'queued',?)").bind(crypto.randomUUID(),f.id,now()).run();
    let requests=0;globalThis.fetch=panelFetch(async()=>{requests++;return Response.json(f.receipt);});
    try{
      await expect(await f.sync(),503);assert.equal(requests,0);
      const row=await read(f.id);assert.equal(row.metadata_synced_version,-1);assert.equal(row.media_id,f.claim.media_id);assert.equal(row.asset_id,f.claim.asset_id);
    }finally{globalThis.fetch=original;await db.prepare("UPDATE metadata_tasks SET status='review' WHERE job_id=?").bind(f.id).run();}
  });
  await t.test('legacy manual approvals send tags and cast but never category updates or category provenance',async()=>{
    const f=await fixture(true),original=globalThis.fetch;
    await db.prepare('UPDATE jobs SET metadata=? WHERE id=?').bind(JSON.stringify({...f.metadata,automatic:false}),f.id).run();
    globalThis.fetch=panelFetch(async(url,init)=>{
      if(String(url)==='https://panel.example.test/api/v1/integrations/uploads/'+f.claim.upload_id)return Response.json(f.uploadReceipt(1));
      assert.equal(String(url),'https://panel.example.test/api/v1/integrations/uploads/'+f.claim.upload_id+'/metadata');
      const body=JSON.parse(String(init?.body));
      assert.equal('categories' in body.patch,false);assert.equal('categories' in body.provenance,false);
      assert.deepEqual(body.patch.tags,['Example Tag']);assert.deepEqual(body.patch.performers,['Example Performer']);
      assert.deepEqual(body.projectData.original.categories,['Original Category']);
      return Response.json(f.receipt);
    });
    try{
      await expect(await f.sync(),200);
      const row=await read(f.id);assert.equal(row.asset_id,f.claim.asset_id);assert.equal(row.upload_id,f.claim.upload_id);assert.equal(row.media_id,f.claim.media_id);
      assert.deepEqual(JSON.parse(row.metadata).patch.categories,['Example Category']);
    }finally{globalThis.fetch=original;}
  });
  await t.test('concurrent identical metadata requests acknowledge one exact version without a false stale failure',async()=>{
    const f=await fixture(),original=globalThis.fetch,applied=new Set<string>();
    globalThis.fetch=panelFetch(async(url,init)=>{
      if(String(url)==='https://panel.example.test/api/v1/integrations/uploads/'+f.claim.upload_id)return Response.json(f.uploadReceipt(1));
      assert.equal(String(url),'https://panel.example.test/api/v1/integrations/uploads/'+f.claim.upload_id+'/metadata');
      const body=JSON.parse(String(init?.body));assert.notEqual(body.requestId,f.metadata.requestId);applied.add(body.requestId);
      return Response.json(f.receipt);
    });
    try{
      for(const response of await Promise.all([f.sync(),f.sync()]))await expect(response,200);
      const job=await read(f.id);assert.equal(job.metadata_synced_version,1);assert.equal(job.metadata_revision,2);assert.equal(job.status,'running');
      assert.equal(job.asset_id,f.claim.asset_id);assert.equal(job.upload_id,f.claim.upload_id);assert.equal(job.media_id,f.claim.media_id);
      assert.equal(applied.size,1);assert.equal(await db.prepare("SELECT count(*) AS n FROM events WHERE job_id=? AND kind='metadata_synced'").bind(f.id).first('n'),1);
    }finally{globalThis.fetch=original;}
  });
  await t.test('a lost legacy category response starts one new stable tags-only request at the exact remote revision',async()=>{
    const f=await fixture(true),original=globalThis.fetch,requests:string[]=[];
    let remoteRevision=2,applied=0,cached:typeof f.receipt|undefined;
    globalThis.fetch=panelFetch(async(url,init)=>{
      const headers=new Headers(init?.headers);assert.equal(headers.get('X-Nileframe-Generation'),String(f.claim.generation));
      if(String(url)==='https://panel.example.test/api/v1/integrations/uploads/'+f.claim.upload_id)return Response.json(f.uploadReceipt(remoteRevision));
      assert.equal(String(url),'https://panel.example.test/api/v1/integrations/uploads/'+f.claim.upload_id+'/metadata');
      const body=JSON.parse(String(init?.body));requests.push(body.requestId);
      assert.notEqual(body.requestId,f.metadata.requestId,'The already-applied legacy payload keeps its old idempotency ID.');
      assert.match(body.requestId,/^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
      assert.equal(body.revision,remoteRevision);assert.equal('categories' in body.patch,false);assert.equal('categories' in body.provenance,false);
      assert.deepEqual(body.patch.tags,['Example Tag']);assert.deepEqual(body.patch.performers,['Example Performer']);assert.deepEqual(body.projectData,f.projectData);
      if(!cached){applied++;remoteRevision++;cached={...f.receipt,revision:remoteRevision};}
      return Response.json(cached);
    });
    try{
      await expect(await f.sync(failNextReceiptWrite()),503);
      let row=await read(f.id);assert.equal(row.metadata_revision,1);assert.equal(row.metadata_synced_version,-1);assert.equal(remoteRevision,3);
      assert.deepEqual(await expect(await f.sync(),200),{status:'synced',revision:3});
      row=await read(f.id);assert.equal(row.metadata_revision,3);assert.equal(row.metadata_synced_version,1);
      assert.equal(row.asset_id,f.claim.asset_id);assert.equal(row.upload_id,f.claim.upload_id);assert.equal(row.media_id,f.claim.media_id);
      assert.equal(applied,1);assert.equal(requests.length,2);assert.equal(new Set(requests).size,1);
      assert.deepEqual(await expect(await f.sync(),200),{synced:true});assert.equal(requests.length,2);
    }finally{globalThis.fetch=original;}
  });
  await t.test('legacy revision refresh rejects every mismatched registration binding before sending a PATCH',async()=>{
    const f=await fixture(true),original=globalThis.fetch;
    try{
      for(const override of [{assetId:crypto.randomUUID()},{uploadId:crypto.randomUUID()},{workId:'other-job'},{mediaId:'other-media'},{generation:f.claim.generation+1},{installationId:crypto.randomUUID()},{declaredSha256:'b'.repeat(64)},{objectKey:'other-key'},{metadataRevision:0},{status:'pending'}]){
        globalThis.fetch=panelFetch(async(url,init)=>{
          assert.equal(String(url),'https://panel.example.test/api/v1/integrations/uploads/'+f.claim.upload_id);
          assert.notEqual(init?.method,'PATCH');return Response.json({...f.uploadReceipt(2),...override});
        });
        await expect(await f.sync(),409);
        const row=await read(f.id);assert.equal(row.metadata_revision,1);assert.equal(row.metadata_synced_version,-1);assert.equal(row.metadata_receipt,null);
      }
    }finally{globalThis.fetch=original;}
  });
  for(const changeCatalog of [false,true])await t.test('mapped custom groups '+(changeCatalog?'use a new payload key when the catalog changes':'replay the same authored payload after a lost response'),async()=>{
    const f=await fixture(),original=globalThis.fetch,keys:string[]=[],bodies=new Map<string,string>();
    let catalogRevision=7,remoteRevision=1,applied=0;
    const receipts=new Map<string,typeof f.receipt>();
    await db.prepare("INSERT INTO panel_group_mappings(panel_id,mappings,version,catalog_revision,change_id,updated_at) VALUES('panel',?::text::jsonb,1,7,?,?)")
      .bind(JSON.stringify({director:'custom-director'}),crypto.randomUUID(),now()).run();
    await f.mapGroups({director:'custom-director'});
    await db.prepare('UPDATE jobs SET metadata=? WHERE id=?').bind(JSON.stringify({...f.metadata,projectData:{...f.projectData,director:'Example Director'}}),f.id).run();
    globalThis.fetch=panelFetch(async(url,init)=>{
      if(String(url)==='https://panel.example.test/api/v1/integrations/groups')return Response.json({revision:catalogRevision,groups:[{id:'custom-director',label:'Director',scope:'video',source:'custom',enabled:true,removed:false}]});
      if(String(url)==='https://panel.example.test/api/v1/integrations/uploads/'+f.claim.upload_id)return Response.json(f.uploadReceipt(remoteRevision));
      assert.equal(String(url),'https://panel.example.test/api/v1/integrations/uploads/'+f.claim.upload_id+'/metadata');
      const body=JSON.parse(String(init?.body));keys.push(body.requestId);
      assert.deepEqual(body.patch.customGroups,{'custom-director':['Example Director']});assert.equal(body.groupCatalogRevision,catalogRevision);
      assert.equal('categories' in body.patch,false);assert.equal('categories' in body.provenance,false);
      assert.deepEqual(body.patch.tags,['Example Tag']);assert.deepEqual(body.patch.performers,['Example Performer']);
      const authored=JSON.stringify({...body,revision:undefined});
      if(bodies.has(body.requestId))assert.equal(authored,bodies.get(body.requestId),'One request ID cannot author different custom group payloads.');
      else{
        assert.equal(body.revision,remoteRevision);bodies.set(body.requestId,authored);applied++;remoteRevision++;
        receipts.set(body.requestId,{...f.receipt,revision:remoteRevision,applied:[...f.receipt.applied,'customGroups.custom-director']});
      }
      return Response.json(receipts.get(body.requestId));
    });
    try{
      await expect(await f.sync(failNextReceiptWrite()),503);
      if(changeCatalog){catalogRevision=8;await expect(await f.sync(),409);await f.mapGroups({director:'custom-director'},1,8);}
      await expect(await f.sync(),200);
      const job=await read(f.id);assert.equal(job.metadata_synced_version,1);assert.equal(job.metadata_revision,changeCatalog?3:2);
      assert.equal(job.asset_id,f.claim.asset_id);assert.equal(job.upload_id,f.claim.upload_id);assert.equal(job.media_id,f.claim.media_id);
      assert.equal(applied,changeCatalog?2:1);assert.equal(keys.length,2);
      if(changeCatalog)assert.notEqual(keys[0],keys[1]);else assert.equal(keys[0],keys[1]);
    }finally{globalThis.fetch=original;await db.prepare("DELETE FROM panel_group_mappings WHERE panel_id='panel'").run();}
  });
  await t.test('a mapping change while the panel applies its update cannot acknowledge the old mapping locally',async()=>{
    const f=await fixture(),original=globalThis.fetch;
    let remoteRevision=1,applied=false;const keys:string[]=[];await f.mapGroups({studio:'custom-studio'});
    await db.prepare("INSERT INTO panel_group_mappings(panel_id,mappings,version,catalog_revision,change_id,updated_at) VALUES('panel',?::text::jsonb,1,7,?,?)")
      .bind(JSON.stringify({studio:'custom-studio'}),crypto.randomUUID(),now()).run();
    globalThis.fetch=panelFetch(async(url,init)=>{
      if(String(url)==='https://panel.example.test/api/v1/integrations/groups')return Response.json({revision:7,groups:[{id:'custom-studio',label:'Studio',scope:'both'},{id:'custom-studio-v2',label:'New studio group',scope:'both'}]});
      if(String(url)==='https://panel.example.test/api/v1/integrations/uploads/'+f.claim.upload_id)return Response.json(f.uploadReceipt(remoteRevision));
      assert.equal(String(url),'https://panel.example.test/api/v1/integrations/uploads/'+f.claim.upload_id+'/metadata');
      const body=JSON.parse(String(init?.body));keys.push(body.requestId);
      assert.equal(body.revision,remoteRevision);remoteRevision++;
      if(!applied){
        applied=true;
        await f.mapGroups({studio:'custom-studio-v2'},2);
        await db.prepare("UPDATE panel_group_mappings SET version=2,mappings=?::text::jsonb WHERE panel_id='panel'").bind(JSON.stringify({studio:'custom-studio-v2'})).run();
        await db.prepare('UPDATE jobs SET metadata_version=2,metadata=? WHERE id=?').bind(JSON.stringify({...f.metadata,requestId:crypto.randomUUID()}),f.id).run();
      }else assert.deepEqual(body.patch.customGroups,{'custom-studio-v2':['Example Studio']});
      return Response.json({...f.receipt,revision:remoteRevision});
    });
    try{
      await expect(await f.sync(),503);
      let job=await read(f.id);assert.equal(job.metadata_revision,1);assert.equal(job.metadata_synced_version,-1);assert.equal(job.metadata_receipt,null);assert.equal(job.status,'running');
      await expect(await f.sync(),200);
      job=await read(f.id);assert.equal(job.metadata_revision,3);assert.equal(job.metadata_synced_version,2);assert.equal(job.asset_id,f.claim.asset_id);assert.equal(job.upload_id,f.claim.upload_id);assert.equal(job.media_id,f.claim.media_id);
      assert.equal(keys.length,2);assert.notEqual(keys[0],keys[1]);
    }finally{globalThis.fetch=original;await db.prepare("DELETE FROM panel_group_mappings WHERE panel_id='panel'").run();}
  });
  for(const includeValidGroup of [false,true])await t.test('invalid optional auto group values preserve other metadata '+(includeValidGroup?'and valid group assignments':'when every automatic group is skipped'),async()=>{
    const f=await fixture(),original=globalThis.fetch,performers=Array.from({length:60},(_,index)=>'Example Performer '+index);
    const mappings={series:'custom-series',performers:'custom-cast',...(includeValidGroup?{director:'custom-director'}:{})};
    await f.mapGroups(mappings);
    const warnings=[{field:'customGroups.custom-series',source:'series',reason:'invalid_group_value'},{field:'customGroups.custom-cast',source:'performers',reason:'invalid_group_value'}];
    await db.prepare("INSERT INTO panel_group_mappings(panel_id,mappings,version,catalog_revision,change_id,updated_at) VALUES('panel',?::text::jsonb,1,7,?,?)")
      .bind(JSON.stringify(mappings),crypto.randomUUID(),now()).run();
    const metadata={...f.metadata,patch:{...f.metadata.patch,performers},projectData:{...f.projectData,series:'Series, original subtitle',director:'Example Director'}};
    await db.prepare('UPDATE jobs SET metadata=? WHERE id=?').bind(JSON.stringify(metadata),f.id).run();
    let patched=false;
    globalThis.fetch=panelFetch(async(url,init)=>{
      if(String(url)==='https://panel.example.test/api/v1/integrations/groups')return Response.json({revision:7,groups:['series','cast','director'].map(id=>({id:'custom-'+id,label:id,scope:'video'}))});
      if(String(url)==='https://panel.example.test/api/v1/integrations/uploads/'+f.claim.upload_id)return Response.json(f.uploadReceipt(1));
      assert.equal(String(url),'https://panel.example.test/api/v1/integrations/uploads/'+f.claim.upload_id+'/metadata');patched=true;
      const body=JSON.parse(String(init?.body));
      assert.deepEqual(body.patch.customGroups,includeValidGroup?{'custom-director':['Example Director']}:undefined);
      assert.equal(body.groupCatalogRevision,includeValidGroup?7:undefined);
      assert.deepEqual(body.patch.performers,performers);assert.deepEqual(body.patch.tags,['Example Tag']);assert.equal(body.patch.title,'Example release');
      assert.equal('categories' in body.patch,false);assert.deepEqual(body.projectData.groupMappingWarnings,warnings);
      assert.equal(body.projectData.series,'Series, original subtitle');
      return Response.json(f.receipt);
    });
    try{
      assert.deepEqual(await expect(await f.sync(),200),{status:'partial',revision:2});assert.equal(patched,true);
      const job=await read(f.id),receipt=JSON.parse(job.metadata_receipt!);
      assert.equal(job.metadata_status,'partial');assert.equal(job.metadata_synced_version,1);assert.equal(job.metadata_revision,2);assert.equal(job.status,'running');
      assert.deepEqual(receipt.warnings,warnings);assert.deepEqual(receipt.ignored,warnings.map(warning=>warning.field));
      assert.equal(job.asset_id,f.claim.asset_id);assert.equal(job.upload_id,f.claim.upload_id);assert.equal(job.media_id,f.claim.media_id);
    }finally{globalThis.fetch=original;await db.prepare("DELETE FROM panel_group_mappings WHERE panel_id='panel'").run();}
  });
  await t.test('an invalid explicit custom group assignment is rejected rather than downgraded to an automatic warning',async()=>{
    const f=await fixture(),original=globalThis.fetch;
    await f.mapGroups({series:'custom-series'});
    await db.prepare('UPDATE jobs SET metadata=? WHERE id=?').bind(JSON.stringify({...f.metadata,patch:{...f.metadata.patch,customGroups:{'custom-series':['Invalid, explicit value']}}}),f.id).run();
    let contactedPanel=false;
    globalThis.fetch=panelFetch(async()=>{contactedPanel=true;throw Error('Invalid explicit assignments must fail before a panel request.');});
    try{
      await expect(await f.sync(),400);assert.equal(contactedPanel,false);
      const job=await read(f.id);assert.equal(job.metadata_synced_version,-1);assert.equal(job.metadata_revision,1);assert.equal(job.metadata_receipt,null);
    }finally{globalThis.fetch=original;}
  });
  await t.test('a verified v4 larger mixed-language cast survives an earlier English-only subset',async()=>{
    const f=await fixture(),taskId=crypto.randomUUID();
    await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,created_at) VALUES(?,?,'queued',?)").bind(taskId,f.id,now()).run();
    const {task}=await expect(await call('/metadata/claim',{}),200);assert.equal(task.jobId,f.id);
    const performers=['Example Performer','\u5c71\u7530\u592a\u90ce','\u4f50\u85e4\u6b21\u90ce'];
    const patch={referenceCode:'SYNC-001',title:'New verified release',performers,tags:['Example Tag']};
    const entities=performers.map((name,index)=>({kind:'performer',provider:'r18dev',sourceId:index?'fixture-actor-'+index:'fixture-actor',name}));
    const mappingSnapshot={id:crypto.randomUUID(),name:'Explicit fixture',revision:1,panelId:'panel',system:'jav',providers:['javtrailers','libredmm','r18dev','javdb','javbus','jav321','avdanyu','javguru','avchecker'],groupCatalogRevision:null as number|null,mappings:['title','referenceCode','studio','performers','tags'].map(source=>({source,target:source}))};
    const projectData={flowMapping:{id:mappingSnapshot.id,revision:1,system:'jav'},presentation:{language:'en',formatVersion:4,untranslatedFields:['performers']},entities,
      completeness:{availableFields:['title','performers','tags'],missingFields:[],englishFields:['title','tags'],partialEnglishFields:['performers']}};
    const candidate={provider:'javtrailers',referenceCode:'SYNC-001',patch,provenance:Object.fromEntries(Object.keys(patch).map(key=>[key,f.metadata.provenance.tags])),projectData};
    const result=await expect(await call('/metadata/'+taskId+'/result',{claimToken:task.claimToken,candidates:[candidate]}),200);
    assert.equal(result.autoApproved,true);
    const job=await read(f.id),stored=JSON.parse(job.metadata);
    assert.deepEqual(stored.patch.performers,performers);assert.equal(stored.projectData.presentation.formatVersion,4);
    assert.ok(stored.projectData.presentation.untranslatedFields.includes('performers'));
    assert.ok(stored.projectData.completeness.partialEnglishFields.includes('performers'));
    assert.deepEqual(stored.projectData.entities.map((entity:{sourceId:string})=>entity.sourceId),entities.map(entity=>entity.sourceId));
    assert.equal(job.metadata_version,2);assert.equal(job.asset_id,f.claim.asset_id);assert.equal(job.upload_id,f.claim.upload_id);assert.equal(job.media_id,f.claim.media_id);
  });
  await t.test('a full 128-person cast with source evidence is accepted while cast and taxonomy limits remain distinct',async()=>{
    const f=await fixture(),taskId=crypto.randomUUID();
    await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,created_at) VALUES(?,?,'queued',?)").bind(taskId,f.id,now()).run();
    const {task}=await expect(await call('/metadata/claim',{}),200);
    const performers=Array.from({length:128},(_,index)=>('Example Performer '+index+' '+('Sample '.repeat(12))).slice(0,80));
    const patch={referenceCode:'SYNC-001',title:'Full-cast fixture',performers,tags:['Example Tag']};
    const entities=performers.map((name,index)=>({kind:'performer',provider:'javtrailers',sourceId:'cast-'+index,name,originalName:name,aliases:[name,name],
      sourceUrl:'https://javtrailers.com/casts/full-cast-fixture-'+index,nameProvenance:{provider:'javtrailers',sourceId:'cast-'+index,sourceUrl:'https://javtrailers.com/casts/full-cast-fixture-'+index,fetchedAt:f.metadata.provenance.tags.fetchedAt}}));
    const mappingSnapshot={id:crypto.randomUUID(),name:'Explicit fixture',revision:1,panelId:'panel',system:'jav',providers:['javtrailers','libredmm','r18dev','javdb','javbus','jav321','avdanyu','javguru','avchecker'],groupCatalogRevision:null as number|null,mappings:['title','referenceCode','studio','performers','tags'].map(source=>({source,target:source}))};
    const projectData={flowMapping:{id:mappingSnapshot.id,revision:1,system:'jav'},presentation:{language:'en',formatVersion:4,untranslatedFields:[]},entities,original:{performers},
      originals:Object.fromEntries(['r18dev','libredmm','javtrailers','javdb','javlibrary'].map(provider=>[provider,{performers}]))};
    const candidate={provider:'javtrailers',referenceCode:'SYNC-001',patch,provenance:Object.fromEntries(Object.keys(patch).map(key=>[key,f.metadata.provenance.tags])),projectData};
    const payload={claimToken:task.claimToken,candidates:[candidate]};
    assert.ok(Buffer.byteLength(JSON.stringify(payload))>128000,'Full source evidence exercises the expanded bounded request budget.');
    await expect(await call('/metadata/'+taskId+'/result',{...payload,candidates:[{...candidate,patch:{...patch,performers:[...performers,'One performer too many']}}]}),400);
    await expect(await call('/metadata/'+taskId+'/result',{...payload,candidates:[{...candidate,patch:{...patch,tags:Array.from({length:25},(_,index)=>'Tag '+index)}}]}),400);
    const result=await expect(await call('/metadata/'+taskId+'/result',payload),200);assert.equal(result.autoApproved,true);
    assert.deepEqual(JSON.parse((await read(f.id)).metadata).patch.performers,performers);
  });
  await t.test('a current v4 native cast keeps its exact membership over a different same-length older English cast',async()=>{
    const f=await fixture(),taskId=crypto.randomUUID(),native='\u5c71\u7530\u592a\u90ce';
    await db.prepare('UPDATE jobs SET metadata=? WHERE id=?').bind(JSON.stringify({...f.metadata,projectData:{...f.projectData,presentation:{language:'en',formatVersion:3,untranslatedFields:[]}}}),f.id).run();
    await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,created_at) VALUES(?,?,'queued',?)").bind(taskId,f.id,now()).run();
    const {task}=await expect(await call('/metadata/claim',{}),200);
    const source={provider:'javtrailers',sourceId:'current-actor',sourceUrl:'https://javtrailers.com/casts/current-actor'};
    const cast=[{name:native,originalNames:[native],aliases:[],englishAvailable:false,sources:[source]}];
    const patch={referenceCode:'SYNC-001',title:'Current release',performers:[native],tags:['Example Tag']};
    const candidate={provider:'javtrailers',referenceCode:'SYNC-001',patch,provenance:Object.fromEntries(Object.keys(patch).map(key=>[key,f.metadata.provenance.tags])),
      projectData:{presentation:{language:'en',formatVersion:4,untranslatedFields:['performers']},cast,entities:[{kind:'performer',...source,name:native,originalName:native}]}};
    const result=await expect(await call('/metadata/'+taskId+'/result',{claimToken:task.claimToken,candidates:[candidate]}),200);assert.equal(result.autoApproved,true);
    const job=await read(f.id),metadata=JSON.parse(job.metadata);
    assert.deepEqual(metadata.patch.performers,[native]);assert.deepEqual(metadata.projectData.cast,cast);
    assert.deepEqual(metadata.projectData.entities.filter((entry:{kind:string})=>entry.kind==='performer').map((entry:{sourceId:string})=>entry.sourceId),['current-actor']);
    assert.ok(metadata.projectData.presentation.untranslatedFields.includes('performers'));
    assert.equal(job.asset_id,f.claim.asset_id);assert.equal(job.upload_id,f.claim.upload_id);assert.equal(job.media_id,f.claim.media_id);
  });
  await t.test('format-6 source metadata repairs an automatic excerpt and clears only its derived description',async()=>{
    const f=await fixture(),taskId=crypto.randomUUID(),full='A complete source title that was previously reused as a synopsis.';
    const current={...f.metadata,patch:{...f.metadata.patch,title:'An old excerpt…',semanticDescription:full},
      provenance:{...f.metadata.provenance,semanticDescription:f.metadata.provenance.title},
      projectData:{...f.projectData,presentation:{language:'en',formatVersion:5},titleDisplay:{method:'source-excerpt',fullTitle:full}}};
    await db.prepare('UPDATE jobs SET metadata=? WHERE id=?').bind(JSON.stringify(current),f.id).run();
    await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,created_at) VALUES(?,?,'queued',?)").bind(taskId,f.id,now()).run();
    const {task}=await expect(await call('/metadata/claim',{}),200);
    const patch={referenceCode:'SYNC-001',title:'A published English title',tags:['Documentary']};
    const proof={...f.metadata.provenance.title,provider:'javguru',sourceUrl:'https://jav.guru/123/sync-001/'};
    const next={provider:'javguru',referenceCode:'SYNC-001',patch,provenance:Object.fromEntries(Object.keys(patch).map(field=>[field,proof])),projectData:{presentation:{language:'en',formatVersion:6}}};
    await expect(await call('/metadata/'+taskId+'/result',{claimToken:task.claimToken,candidates:[next]}),200);
    const result=JSON.parse((await read(f.id)).metadata);
    assert.equal(result.patch.title,'A published English title');assert.equal(result.patch.semanticDescription,'');
    assert.equal(result.projectData.titleDisplay,undefined);assert.deepEqual(result.projectData.repairedFields,['semanticDescription']);
  });
  await t.test('format-6 refresh does not restore legacy Japanese display values',async()=>{
    const f=await fixture(),taskId=crypto.randomUUID();
    const prior={...f.metadata,patch:{...f.metadata.patch,performers:['例名'],studio:'制作会社'},projectData:{...f.projectData,presentation:{language:'en',formatVersion:5,untranslatedFields:['performers','studio']}}};
    await db.prepare('UPDATE jobs SET metadata=? WHERE id=?').bind(JSON.stringify(prior),f.id).run();
    await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,created_at) VALUES(?,?,'queued',?)").bind(taskId,f.id,now()).run();
    const {task}=await expect(await call('/metadata/claim',{}),200);
    const patch={referenceCode:'SYNC-001',title:'A published English title'};
    const next={provider:'multi-source',referenceCode:'SYNC-001',patch,provenance:Object.fromEntries(Object.keys(patch).map(field=>[field,f.metadata.provenance.title])),projectData:{presentation:{language:'en',formatVersion:6,untranslatedFields:['performers','studio']},original:{performers:['例名'],studio:'制作会社'}}};
    await expect(await call('/metadata/'+taskId+'/result',{claimToken:task.claimToken,candidates:[next]}),200);
    const result=JSON.parse((await read(f.id)).metadata);
    assert.equal(result.patch.performers,undefined);assert.equal(result.patch.studio,undefined);
    assert.deepEqual(result.projectData.original.performers,['例名']);
  });
  await t.test('format-7 supplemental release credits are accepted and synchronize to the same registered asset',async()=>{
    const f=await fixture(),taskId=crypto.randomUUID(),original=globalThis.fetch;
    await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,created_at) VALUES(?,?,'queued',?)").bind(taskId,f.id,now()).run();
    const {task}=await expect(await call('/metadata/claim',{}),200);
    const proof={provider:'avchecker',referenceCode:'SYNC-001',sourceUrl:'https://av-checker.com/work/sync-001/',fetchedAt:new Date().toISOString()};
    const patch={referenceCode:'SYNC-001',performers:['English Lead','English Actor']};
    const cast=patch.performers.map((name,index)=>({name,englishAvailable:true,originalNames:[],aliases:[],sources:[{...proof,sourceId:index?'/actor/support/':'/actress/lead/'}]}));
    const next={provider:'multi-source',referenceCode:'SYNC-001',patch,provenance:{referenceCode:proof,performers:proof},projectData:{presentation:{language:'en',formatVersion:7},cast,castSummary:{count:2,englishNames:2,needsIdentityReview:false}}};
    await expect(await call('/metadata/'+taskId+'/result',{claimToken:task.claimToken,candidates:[next]}),200);
    let row=await read(f.id);const metadata=JSON.parse(row.metadata);
    assert.deepEqual(metadata.patch.performers,patch.performers);assert.equal(metadata.provenance.performers.provider,'avchecker');
    globalThis.fetch=panelFetch(async(url,init)=>{
      if(String(url)==='https://panel.example.test/api/v1/integrations/uploads/'+f.claim.upload_id)return Response.json(f.uploadReceipt(1));
      const body=JSON.parse(String(init?.body));assert.deepEqual(body.patch.performers,patch.performers);
      return Response.json({...f.receipt,applied:Object.keys(body.patch)});
    });
    try{
      await expect(await f.sync(),200);row=await read(f.id);
      assert.equal(row.asset_id,f.claim.asset_id);assert.equal(row.media_id,f.claim.media_id);assert.equal(row.metadata_synced_version,row.metadata_version);
    }finally{globalThis.fetch=original;}
  });
  for(const replacement of ['missing','different'])await t.test(`a same-version ${replacement} cast cannot erase established credits`,async()=>{
    const f=await fixture(),taskId=crypto.randomUUID();
    const cast=['English Lead','English Actor'].map((name,index)=>({name,englishAvailable:true,sources:[{provider:'avchecker',sourceId:index?'/actor/support/':'/actress/lead/'}]}));
    const current={...f.metadata,patch:{...f.metadata.patch,performers:cast.map(person=>person.name)},projectData:{...f.projectData,presentation:{language:'en',formatVersion:7},cast,castSummary:{count:2,englishNames:2,needsIdentityReview:false}}};
    await db.prepare('UPDATE jobs SET metadata=? WHERE id=?').bind(JSON.stringify(current),f.id).run();
    await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,created_at) VALUES(?,?,'queued',?)").bind(taskId,f.id,now()).run();
    const {task}=await expect(await call('/metadata/claim',{}),200);
    const nextCast=replacement==='missing'?cast.slice(0,1):[cast[0],{name:'Different Actor',englishAvailable:true,sources:[{provider:'avchecker',sourceId:'/actor/different/'}]}];
    const patch={referenceCode:'SYNC-001',title:'A fresh source title',semanticDescription:'Independent release synopsis',performers:nextCast.map(person=>person.name)};
    const next={provider:'multi-source',referenceCode:'SYNC-001',patch,provenance:Object.fromEntries(Object.keys(patch).map(field=>[field,f.metadata.provenance.title])),projectData:{presentation:{language:'en',formatVersion:7},cast:nextCast}};
    await expect(await call('/metadata/'+taskId+'/result',{claimToken:task.claimToken,candidates:[next]}),200);
    const metadata=JSON.parse((await read(f.id)).metadata);
    assert.deepEqual(metadata.patch.performers,['English Lead','English Actor']);assert.equal(metadata.projectData.castSummary.needsIdentityReview,true);
    assert.ok(metadata.projectData.presentation.notes.includes('Previous verified cast retained because this lookup omitted existing credits.'));
    assert.equal(metadata.patch.title,patch.title);
    assert.equal(metadata.patch.semanticDescription,patch.semanticDescription);
    assert.deepEqual(metadata.provenance.semanticDescription,next.provenance.semanticDescription);
    assert.deepEqual(metadata.projectData.cast,cast);
    assert.deepEqual(metadata.projectData.entities.filter((entry:{kind:string})=>entry.kind==='performer'),f.projectData.entities);
  });
  for(const [version,older] of [[4,3],[5,4],[6,5],[7,6]])await t.test(`an older automatic worker result cannot downgrade a verified v${version} cast record`,async()=>{
    const f=await fixture(),taskId=crypto.randomUUID();
    const source={provider:'javtrailers',sourceId:'current-actor',sourceUrl:'https://javtrailers.com/casts/current-actor'};
    const cast=[{name:'Current Performer',originalNames:['Current original'],aliases:[],englishAvailable:true,sources:[source]}];
    const current={...f.metadata,patch:{...f.metadata.patch,title:'Current v4 title',performers:['Current Performer']},
      projectData:{...f.projectData,presentation:{language:'en',formatVersion:version},cast,entities:[{kind:'performer',...source,name:'Current Performer'}]}};
    await db.prepare('UPDATE jobs SET metadata=? WHERE id=?').bind(JSON.stringify(current),f.id).run();
    await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,created_at) VALUES(?,?,'queued',?)").bind(taskId,f.id,now()).run();
    const {task}=await expect(await call('/metadata/claim',{}),200);
    const patch={referenceCode:'SYNC-001',title:'Outdated v3 title',performers:['Different old performer'],tags:['Old Tag']};
    const candidate={provider:'javtrailers',referenceCode:'SYNC-001',patch,provenance:Object.fromEntries(Object.keys(patch).map(key=>[key,f.metadata.provenance.tags])),
      projectData:{presentation:{language:'en',formatVersion:older,untranslatedFields:[]},entities:[{kind:'performer',provider:'javtrailers',sourceId:'old-actor',name:'Different old performer'}]}};
    const result=await expect(await call('/metadata/'+taskId+'/result',{claimToken:task.claimToken,candidates:[candidate]}),200);assert.equal(result.autoApproved,true);
    const job=await read(f.id),metadata=JSON.parse(job.metadata);
    assert.equal(metadata.projectData.presentation.formatVersion,version);assert.equal(metadata.patch.title,'Current v4 title');assert.deepEqual(metadata.patch.performers,['Current Performer']);
    assert.deepEqual(metadata.projectData.cast,cast);assert.deepEqual(metadata.projectData.entities.map((entry:{sourceId:string})=>entry.sourceId),['current-actor']);
    assert.equal(job.asset_id,f.claim.asset_id);assert.equal(job.upload_id,f.claim.upload_id);assert.equal(job.media_id,f.claim.media_id);
  });
  await t.test('an older same-format runner cannot restore technical tags after content filtering',async()=>{
    const f=await fixture(),taskId=crypto.randomUUID();
    const current={...f.metadata,patch:{...f.metadata.patch,tags:['Drama','POV']},projectData:{...f.projectData,tagPolicyVersion:1,presentation:{language:'en',formatVersion:7}}};
    await db.prepare('UPDATE jobs SET metadata=? WHERE id=?').bind(JSON.stringify(current),f.id).run();
    await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,created_at) VALUES(?,?,'queued',?)").bind(taskId,f.id,now()).run();
    const {task}=await expect(await call('/metadata/claim',{}),200);
    const incoming={provider:'javtrailers',referenceCode:'SYNC-001',patch:{...f.metadata.patch,tags:['4K','Drama']},provenance:f.metadata.provenance,projectData:{...f.projectData,presentation:{language:'en',formatVersion:7}}};
    const result=await expect(await call('/metadata/'+taskId+'/result',{claimToken:task.claimToken,candidates:[incoming]}),200);assert.equal(result.autoApproved,true);
    const metadata=JSON.parse((await read(f.id)).metadata);assert.equal(metadata.projectData.tagPolicyVersion,1);assert.deepEqual(metadata.patch.tags,['Drama','POV']);
  });
  for(const [version,file] of [[5,'0014_metadata_identity_and_titles.sql'],[6,'0015_metadata_source_texts.sql'],[7,'0016_metadata_all_cast.sql'],['tag-policy','0021_content_tag_policy.sql']] as const)await t.test(`${version} refresh migration preserves manual records and live metadata claims`,async()=>{
    const automatic=await fixture(),manual=await fixture(),active=await fixture();
    await db.prepare('UPDATE jobs SET metadata=? WHERE id=?').bind(JSON.stringify({...manual.metadata,automatic:false}),manual.id).run();
    await db.prepare("INSERT INTO metadata_tasks(id,job_id,status,claim_hash,lease_until,created_at) VALUES(?,?,'running','live-claim',?,?)")
      .bind(crypto.randomUUID(),active.id,now()+90,now()).run();
    const sql=await readFile(new URL('../migrations/'+file,import.meta.url),'utf8');
    await migration.unsafe(sql).simple();
    assert.equal(await db.prepare('SELECT status FROM metadata_tasks WHERE job_id=?').bind(automatic.id).first('status'),'queued');
    assert.equal(await db.prepare('SELECT status FROM metadata_tasks WHERE job_id=?').bind(manual.id).first('status'),null);
    assert.equal(await db.prepare('SELECT claim_hash FROM metadata_tasks WHERE job_id=?').bind(active.id).first('claim_hash'),'live-claim');
    await db.prepare("UPDATE metadata_tasks SET status='approved' WHERE job_id=?").bind(automatic.id).run();
    await db.prepare('UPDATE metadata_tasks SET next_retry_at=?,attempts=1 WHERE job_id=?').bind(now()-1,automatic.id).run();
    await db.prepare('UPDATE pool_lock SET maintained_at=0 WHERE id=1').run();
    await maintain(env);
    assert.equal(await db.prepare('SELECT status FROM metadata_tasks WHERE job_id=?').bind(automatic.id).first('status'),'approved');
    assert.equal(await db.prepare('SELECT next_retry_at FROM metadata_tasks WHERE job_id=?').bind(automatic.id).first('next_retry_at'),0);
  });
  await t.test('wrong asset, upload, media and revision acknowledgments leave the registration unchanged',async()=>{
    const f=await fixture(),original=globalThis.fetch;
    try{
      for(const override of [{assetId:crypto.randomUUID()},{uploadId:crypto.randomUUID()},{mediaId:'another-media'},{revision:0},{revision:3}]){
        globalThis.fetch=panelFetch(async(_url,init)=>init?.method==='PATCH'?Response.json({...f.receipt,...override}):Response.json(f.uploadReceipt(1)));
        await expect(await f.sync(),override.revision===0?400:409);
        const row=await read(f.id);assert.equal(row.metadata_synced_version,-1);assert.equal(row.metadata_receipt,null);assert.equal(row.metadata_revision,1);assert.equal(row.media_id,f.claim.media_id);
      }
    }finally{globalThis.fetch=original;}
  });
  await t.test('an acknowledgement racing a newer Flow edit cannot mark that newer metadata synchronized',async()=>{
    const f=await fixture(),original=globalThis.fetch;
    let applied=false;
    globalThis.fetch=panelFetch(async(url,init)=>{
      if(String(url)==='https://panel.example.test/api/v1/integrations/uploads/'+f.claim.upload_id)return Response.json(f.uploadReceipt(2));
      assert.equal(String(url),'https://panel.example.test/api/v1/integrations/uploads/'+f.claim.upload_id+'/metadata');
      const body=JSON.parse(String(init?.body));
      if(!applied){
        applied=true;
        await db.prepare('UPDATE jobs SET metadata=?,metadata_version=2 WHERE id=?').bind(JSON.stringify({...f.metadata,requestId:crypto.randomUUID(),patch:{...f.metadata.patch,title:'Later approved title'}}),f.id).run();
        return Response.json(f.receipt);
      }
      assert.equal(body.patch.title,'Later approved title');assert.equal(body.revision,2);
      return Response.json({...f.receipt,revision:3});
    });
    try{
      await expect(await f.sync(),503);
      let row=await read(f.id);assert.equal(row.metadata_version,2);assert.equal(row.metadata_synced_version,-1);assert.equal(row.metadata_revision,1);assert.equal(row.metadata_receipt,null);assert.equal(row.status,'running');
      assert.equal(JSON.parse(row.metadata).patch.title,'Later approved title');assert.equal(row.asset_id,f.claim.asset_id);assert.equal(row.media_id,f.claim.media_id);
      await expect(await call('/jobs/'+f.id+'/checkpoint',{claimToken:f.claim.claimToken,generation:f.claim.generation,eventId:crypto.randomUUID(),stage:'registered',mediaId:f.claim.media_id,objectKey:f.claim.object_key}),200);
      await expect(await f.sync(),200);
      row=await read(f.id);assert.equal(row.metadata_synced_version,2);assert.equal(row.metadata_revision,3);assert.equal(row.asset_id,f.claim.asset_id);assert.equal(row.upload_id,f.claim.upload_id);assert.equal(row.media_id,f.claim.media_id);
    }finally{globalThis.fetch=original;}
  });
});
