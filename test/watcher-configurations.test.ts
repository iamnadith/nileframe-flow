import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {ZodError} from 'zod';
import {connect,database} from '../src/server/database';
import {jobMetadataMapping} from '../src/server/metadata-job-mapping';
import {watcherConfigurationRoutes,watcherConfigurationInput} from '../src/server/watcher-configurations';
import {workerTasks} from '../src/server/tasks';
import {sourceCatalog} from '../src/lib/source-catalog';
import {now} from '../src/server/security';
import type {ContextEnv,Env} from '../src/server/types';

test('watcher configuration input requires explicit per-source categories and presets',()=>{
  const value={name:'Test',panelId:'p',intervalMinutes:15,sites:[{provider:'JableTV',categoryMode:'selected',categories:['latest'],metadataMappingId:crypto.randomUUID()}]};
  assert.equal(watcherConfigurationInput.parse(value).quality,'highest');
  assert.equal(watcherConfigurationInput.parse(value).undatedArrivals,false);
  assert.equal(watcherConfigurationInput.safeParse({...value,undatedArrivals:'true'}).success,false);
  for(const change of [{sites:[]},{sites:[value.sites[0],value.sites[0]]},{quality:'ask'},{sites:[{...value.sites[0],categories:[]}]},{sites:[{...value.sites[0],metadataMappingId:undefined}]}])assert.equal(watcherConfigurationInput.safeParse({...value,...change}).success,false);
});

test('watcher configuration CRUD, adoption, fences and control preserve child identities and immutable jobs',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL,'Use a disposable database.');
  const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='watchercfg_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
  const sql=connect(url.href),db=database(url.href,5),previous=globalThis.fetch;
  t.after(async()=>{globalThis.fetch=previous;await db.close();await sql.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await sql`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())await sql.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  await sql`INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('c','https://hub.example.test','s','Fixture','token',0)`;
  await sql`INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('p','c','Panel','https://panel.example.test','installation','admin')`;
  const jav=crypto.randomUUID(),source=crypto.randomUUID(),other=crypto.randomUUID();
  for(const [id,system,platforms] of [[jav,'jav',['jav']],[source,'source',['JoysPorn']],[other,'jav',['jav']]] as const){
    await db.prepare("INSERT INTO metadata_mapping_profiles(id,panel_id,name,definition,created_at,updated_at) VALUES(?,'p',?,?::jsonb,0,0)")
      .bind(id,id,JSON.stringify({system,platforms,providers:system==='jav'?['javtrailers']:[],mappings:[{source:'title',target:'title',platform:'common'}],groupCatalogRevision:null})).run();
  }
  globalThis.fetch=async()=>Response.json({metadataFields:['title']});
  const env={DB:db,ENCRYPTION_KEY:'a'.repeat(64),PUBLIC_ORIGIN:'https://flow.example.test'} as Env;
  const app=new Hono<ContextEnv>();app.onError((error,c)=>c.json({error:error.message},error instanceof HTTPException?error.status:error instanceof ZodError?400:500));app.route('/',watcherConfigurationRoutes);
  const call=async(path:string,body?:unknown,method=body?'POST':'GET')=>{const response=await app.request('https://flow.example.test'+path,{method,headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined},env);return {status:response.status,data:await response.json()};};
  const staticSite=sourceCatalog.find(site=>site.id==='JableTV')!;
  const staticCategories=staticSite.groups.flatMap(group=>group.targets).filter(row=>row.id.startsWith('category:')).slice(0,3).map(row=>row.id);
  assert.equal(staticCategories.length,3);
  const value={name:'Multiple sources',panelId:'p',intervalMinutes:30,quality:'720',sites:[{provider:'JableTV',categoryMode:'selected',categories:staticCategories.slice(0,2),metadataMappingId:jav}]};
  const created=await call('/watcher-configurations',value);assert.equal(created.status,201,JSON.stringify(created.data));const id=created.data.id;
  let revision=created.data.revision;
  const children=()=>db.prepare('SELECT w.*,t.active FROM watchers w JOIN watcher_configuration_targets t ON t.watcher_id=w.id WHERE t.configuration_id=? ORDER BY w.category').bind(id).all<{id:string;category:string;baseline:number;active:number;quality:string;enabled:number;metadata_mapping_id:string}>();
  const original=(await children()).results;assert.equal(original.length,2);assert.ok(original.every(row=>row.quality==='720'&&row.enabled===0&&row.baseline===now()-now()%86400));
  const retained=original.find(row=>row.category===staticCategories[0])!,removed=original.find(row=>row.category===staticCategories[1])!;
  await t.test('future watcher files use the panel default for the exact site',async()=>{
    const input={panelId:'p',sourceUrl:'https://jable.tv/videos/test-001/'};
    assert.equal((await jobMetadataMapping(env,input,retained.id)).id,jav);
    await db.prepare("INSERT INTO metadata_site_defaults(panel_id,site,profile_id) VALUES('p','JableTV',?)").bind(other).run();
    assert.equal((await jobMetadataMapping(env,input,retained.id)).id,other);
    await db.prepare("DELETE FROM metadata_site_defaults WHERE panel_id='p'").run();
  });
  await sql`UPDATE watchers SET baseline=100,last_scan=200 WHERE id=${retained.id}`;
  await sql`INSERT INTO discoveries(watcher_id,source_url,data,state,first_seen) VALUES(${retained.id},'https://jable.tv/videos/old/','{}','history',100)`;
  await sql`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,panel_id,watcher_id,metadata_mapping_snapshot,available_at,created_at,updated_at)
    VALUES('j','a','u','key','https://jable.tv/videos/new/','720','Existing','p',${retained.id},' {"original":true}'::jsonb,0,0,0)`;

  await t.test('stopped scan rejects, start/control CAS and stop preserve jobs',async()=>{
    assert.equal((await call('/watcher-configurations/'+id+'/control',{revision,operation:'scan'})).status,409);
    const started=await call('/watcher-configurations/'+id+'/control',{revision,operation:'start'});assert.equal(started.status,200);revision=started.data.revision;
    assert.ok((await children()).results.every(row=>row.enabled===1));
    assert.equal((await call('/watcher-configurations/'+id+'/control',{revision:revision-1,operation:'stop'})).status,409);
    const stopped=await call('/watcher-configurations/'+id+'/control',{revision,operation:'stop'});assert.equal(stopped.status,200);revision=stopped.data.revision;
    assert.equal((await sql`SELECT status FROM jobs WHERE id='j'`)[0].status,'paused');
  });
  await t.test('edit fences active scans and stale revisions with atomic rollback',async()=>{
    await sql`UPDATE watchers SET scan_until=${now()+300},scan_token='claim' WHERE id=${retained.id}`;
    assert.equal((await call('/watcher-configurations/'+id,{...value,revision},'PUT')).status,409);
    assert.equal((await sql`SELECT scan_token FROM watchers WHERE id=${retained.id}`)[0].scan_token,'claim');
    await sql`UPDATE watchers SET scan_until=NULL,scan_token=NULL WHERE id=${retained.id}`;
    assert.equal((await call('/watcher-configurations/'+id,{...value,revision:revision-1},'PUT')).status,409);
  });
  await t.test('an edit waiting behind a concurrent scan claim observes its committed lease',async()=>{
    let pending:ReturnType<typeof call>|undefined;
    let blocked=false;
    await sql.begin(async transaction=>{
      await transaction`SELECT id FROM watchers WHERE id=${retained.id} FOR UPDATE`;
      pending=call('/watcher-configurations/'+id,{...value,revision},'PUT');
      for(let attempt=0;attempt<100;attempt++){
        await transaction`SELECT pg_stat_clear_snapshot()`;
        const [row]=await transaction`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid<>pg_backend_pid()
          AND query LIKE '%SELECT flow_save_watcher_configuration(%' AND wait_event_type='Lock') AS blocked`;
        if(row.blocked){blocked=true;break;}
        await new Promise(resolve=>setTimeout(resolve,10));
      }
      await transaction`UPDATE watchers SET scan_until=${now()+300},scan_token='concurrent-claim' WHERE id=${retained.id}`;
    });
    assert.equal((await pending!).status,409);
    assert.ok(blocked,'The actual configuration SQL waited for the scan row lock.');
    assert.equal((await sql`SELECT scan_token FROM watchers WHERE id=${retained.id}`)[0].scan_token,'concurrent-claim');
    await sql`UPDATE watchers SET scan_until=NULL,scan_token=NULL WHERE id=${retained.id}`;
  });
  await t.test('edits retain baseline/discoveries/old job snapshots and retire removed targets',async()=>{
    const edit={...value,name:'Edited',quality:'1080',sites:[{...value.sites[0],categories:[staticCategories[0],staticCategories[2]],metadataMappingId:other}]};
    const saved=await call('/watcher-configurations/'+id,{...edit,revision},'PUT');assert.equal(saved.status,200,JSON.stringify(saved.data));revision=saved.data.revision;
    const rows=(await children()).results;assert.equal(rows.length,3);
    assert.equal(rows.find(row=>row.id===retained.id)!.baseline,100);assert.equal(rows.find(row=>row.id===retained.id)!.quality,'1080');
    assert.equal(rows.find(row=>row.id===retained.id)!.metadata_mapping_id,other);
    assert.equal(rows.find(row=>row.id===removed.id)!.active,0);assert.equal(rows.find(row=>row.id===removed.id)!.enabled,0);
    assert.equal(Number((await sql`SELECT count(*) AS n FROM discoveries WHERE watcher_id=${retained.id}`)[0].n),1);
    assert.deepEqual((await sql`SELECT metadata_mapping_snapshot FROM jobs WHERE id='j'`)[0].metadata_mapping_snapshot,{original:true});
    const readded=await call('/watcher-configurations/'+id,{...value,revision},'PUT');assert.equal(readded.status,200);revision=readded.data.revision;
    assert.equal((await children()).results.find(row=>row.category===staticCategories[1])!.id,removed.id);
  });
  await t.test('concurrent config revisions admit one writer and ownership conflicts do not partially create configs',async()=>{
    const results=await Promise.all([call('/watcher-configurations/'+id,{...value,revision},'PUT'),call('/watcher-configurations/'+id,{...value,revision},'PUT')]);
    assert.deepEqual(results.map(row=>row.status).sort(),[200,409]);revision=results.find(row=>row.status===200)!.data.revision;
    const before=Number((await sql`SELECT count(*) AS n FROM watcher_configurations`)[0].n);
    assert.equal((await call('/watcher-configurations',value)).status,409);
    assert.equal(Number((await sql`SELECT count(*) AS n FROM watcher_configurations`)[0].n),before);
  });
  await t.test('dynamic All requires verified fresh cache, expands exact returned IDs and validates per-site presets',async()=>{
    const secondaryCategory=sourceCatalog.find(site=>site.id==='MissAV')!.groups.flatMap(group=>group.targets)[0].id;
    const dynamic={...value,sites:[{provider:'JoysPorn',categoryMode:'all',categories:[],metadataMappingId:source},{provider:'MissAV',categoryMode:'selected',categories:[secondaryCategory],metadataMappingId:jav}]};
    assert.equal((await call('/watcher-configurations',dynamic)).status,409);
    await sql`INSERT INTO source_pages(id,cache_key,provider,category,page_number,status,items,fetched_at,created_at,updated_at)
      VALUES('categories','categories','JoysPorn','__categories__',1,'ready','[{"id":"category:test-one","name":"One"},{"id":"category:test-two","name":"Two"}]',${now()},0,0)`;
    assert.equal((await call('/watcher-configurations',{...dynamic,sites:[{...dynamic.sites[0],metadataMappingId:jav}]})).status,409);
    assert.equal((await call('/watcher-configurations',{...dynamic,sites:[{...dynamic.sites[0],categoryMode:'selected',categories:['category:invented']}]})).status,400);
    const saved=await call('/watcher-configurations',dynamic);assert.equal(saved.status,201,JSON.stringify(saved.data));
    const rows=await sql`SELECT w.category FROM watchers w JOIN watcher_configuration_targets t ON t.watcher_id=w.id WHERE t.configuration_id=${saved.data.id} AND w.provider='JoysPorn' ORDER BY w.category`;
    assert.deepEqual(rows.map(row=>row.category),['category:test-one','category:test-two']);
    assert.equal(Number((await sql`SELECT count(*) AS n FROM watcher_configuration_targets WHERE configuration_id=${saved.data.id}`)[0].n),3);
    await sql`UPDATE source_pages SET fetched_at=0 WHERE id='categories'`;
    assert.equal((await call('/watcher-configurations',{...dynamic,revision:1},'POST')).status,400);
    assert.equal((await call('/watcher-configurations/'+saved.data.id,{...dynamic,revision:1},'PUT')).status,409);
  });
  await t.test('legacy adoption must be explicit and preserves identity and baseline',async()=>{
    const legacyCategory=staticCategories[2];
    // The third target remains retained history of this config, so it cannot be stolen.
    assert.equal((await call('/watcher-configurations',{...value,sites:[{...value.sites[0],categories:[legacyCategory]}]})).status,409);
    await sql`INSERT INTO watchers(id,name,provider,category,panel_id,baseline,interval_minutes,created_at) VALUES('legacy','Legacy','JableTV','feed:latest','p',123,60,0)`;
    const adopted={...value,sites:[{...value.sites[0],categories:['feed:latest']}]};
    assert.equal((await call('/watcher-configurations',adopted)).status,409);
    const saved=await call('/watcher-configurations',{...adopted,adoptWatcherId:'legacy'});assert.equal(saved.status,201,JSON.stringify(saved.data));
    const row=await db.prepare('SELECT w.id,w.baseline,t.configuration_id FROM watchers w JOIN watcher_configuration_targets t ON t.watcher_id=w.id WHERE w.id=\'legacy\'').first();
    assert.deepEqual(row,{id:'legacy',baseline:123,configuration_id:saved.data.id});
    assert.equal((await call('/watcher-configurations')).data.legacy.length,0);
  });
  await t.test('stop revokes scan leases and affects only active member jobs',async()=>{
    const started=await call('/watcher-configurations/'+id+'/control',{revision,operation:'start'});assert.equal(started.status,200);revision=started.data.revision;
    assert.equal((await sql`SELECT status FROM jobs WHERE id='j'`)[0].status,'queued');
    await sql`UPDATE watchers SET scan_until=${now()+100},scan_token='token',scan_account='account',scan_run_id='run' WHERE id=${retained.id}`;
    const stopped=await call('/watcher-configurations/'+id+'/control',{revision,operation:'stop'});assert.equal(stopped.status,200);revision=stopped.data.revision;
    assert.deepEqual((await sql`SELECT scan_token,scan_until,scan_account,scan_run_id FROM watchers WHERE id=${retained.id}`)[0],{scan_token:null,scan_until:null,scan_account:null,scan_run_id:null});
  });
  await t.test('legacy controls cannot mutate configuration-owned targets or scan stopped standalone watchers',async()=>{
    const children=await sql`SELECT watcher_id FROM watcher_configuration_targets WHERE configuration_id=${id}`;
    for(const child of children)for(const operation of ['start','stop','scan','mapping']){
      await assert.rejects(()=>sql`SELECT flow_mutate_legacy_watcher(${child.watcher_id},${operation},${now()},${jav})`,/watcher_configuration_owned/);
    }
    await sql`INSERT INTO watchers(id,name,provider,category,panel_id,metadata_mapping_id,baseline,interval_minutes,created_at)
      VALUES('legacy-guard','Legacy guard','guard-platform','latest','p',${jav},123,60,0)`;
    await assert.rejects(()=>sql`SELECT flow_mutate_legacy_watcher('legacy-guard','scan',${now()})`,/watcher_stopped/);
    await sql`SELECT flow_mutate_legacy_watcher('legacy-guard','start',${now()})`;
    assert.equal(Number((await sql`SELECT enabled FROM watchers WHERE id='legacy-guard'`)[0].enabled),1);
    await sql`UPDATE watchers SET scan_until=${now()+100},scan_token='active' WHERE id='legacy-guard'`;
    await assert.rejects(()=>sql`SELECT flow_mutate_legacy_watcher('legacy-guard','mapping',${now()},${other})`,/watcher_scan_active/);
    await sql`SELECT flow_mutate_legacy_watcher('legacy-guard','stop',${now()})`;
    assert.deepEqual((await sql`SELECT enabled,scan_token,scan_until FROM watchers WHERE id='legacy-guard'`)[0],{enabled:0,scan_token:null,scan_until:null});
  });
  await t.test('optional undated arrivals use exact successful first pages and protect repeated evidence',async()=>{
    const scanner=new Hono<ContextEnv>();
    scanner.onError((error,c)=>c.json({error:error.message},error instanceof HTTPException?error.status:500));
    scanner.use('*',async(c,next)=>{c.set('account','test-worker');c.set('workerRun','run');await next();});
    scanner.route('/',workerTasks);
    const post=async(path:string,body:unknown,expected=200)=>{
      const result=await scanner.request('https://flow.example.test/scans/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)},env);
      const data=await result.json();assert.equal(result.status,expected,JSON.stringify(data));return data;
    };
    const draft={...value,sites:[{provider:'JoysPorn',categoryMode:'selected',categories:['feed:latest','feed:popular'],metadataMappingId:source}]};
    const config=await call('/watcher-configurations',draft);assert.equal(config.status,201);
    const path='/watcher-configurations/'+config.data.id;
    const started=await call(path+'/control',{operation:'start',revision:config.data.revision});assert.equal(started.status,200);
    const link=(n:number)=>'https://joysporn.com/view/'+n;
    const item=(n:number,publishedAt:number|null=null)=>({url:link(n),title:'Item '+n,publishedAt});
    const claim=async(category='feed:latest')=>{
      await sql`UPDATE watchers SET next_scan=CASE WHEN provider='JoysPorn' AND category=${category} THEN 0 ELSE ${now()+999} END`;
      const {scan}=await post('claim',{});assert.equal(scan.category,category);return scan;
    };
    const finish=async(page:number[],category='feed:latest')=>{
      const scan=await claim(category);
      return post(scan.id+'/result',{claimToken:scan.claimToken,items:page.map(n=>item(n)),firstPageUrls:page.map(link)});
    };
    assert.equal((await finish([3,2,1])).queued,0);
    assert.equal((await finish([4,3,2])).queued,0,'default is review only');
    const saved=await call(path,{...draft,revision:started.data.revision,undatedArrivals:true},'PUT');
    assert.equal(saved.status,200);
    assert.equal((await finish([5,4,3])).queued,0,'first opted-in page establishes baseline');
    const scan=await claim();
    assert.deepEqual(new Set(scan.knownUrls),new Set([1,2,3,4,5].map(link)));
    const route=scan.id+'/result';
    await post(route,{claimToken:scan.claimToken,items:[item(7),item(6),item(8),item(9,1),item(9)],complete:false});
    assert.equal((await post(route,{claimToken:scan.claimToken,items:[],firstPageUrls:[7,6,9,1,5,8].map(link)})).queued,2);
    await post(route,{claimToken:scan.claimToken,items:[]},409);
    assert.equal((await finish([9,7,6,5])).queued,0);
    const discoveries=await sql`SELECT source_url,state,data FROM discoveries WHERE watcher_id=${scan.id} ORDER BY source_url`;
    assert.equal(discoveries.find(row=>row.source_url===link(7))!.state,'queued');
    const history=discoveries.find(row=>row.source_url===link(9))!;
    assert.equal(history.state,'history');assert.equal(JSON.parse(history.data).publishedAt,1);
    assert.equal(discoveries.find(row=>row.source_url===link(8))!.state,'date_review');
    assert.equal((await finish([14,13,12])).queued,0,'no overlap resets the baseline without queuing');
    const failed=await claim();
    await post(route,{claimToken:failed.claimToken,items:[item(20)],firstPageUrls:[link(20)],error:'source unavailable'});
    assert.equal((await finish([15,14])).queued,1,'failed scan did not replace the previous baseline');
    assert.equal((await finish([1,2],'feed:popular')).queued,0);
    assert.equal((await finish([3,1],'feed:popular')).queued,0,'popularity is not chronological');
    const wrong=await claim();
    await post(route,{claimToken:wrong.claimToken,items:[],firstPageUrls:['https://fullporn.to/a']},400);
    await post(route,{claimToken:wrong.claimToken,items:[],firstPageUrls:[link(15),link(15)]},400);
    await post(route,{claimToken:wrong.claimToken,items:[],firstPageUrls:[link(900)]},400);
    await post(route,{claimToken:wrong.claimToken,items:[],error:'invalid page'});
    const jobs=await sql`SELECT source_url,quality,reference_code FROM jobs WHERE watcher_id=${scan.id}`;
    assert.deepEqual(new Set(jobs.map(row=>row.source_url)),new Set([7,6,15].map(link)));
    assert.ok(jobs.every(row=>row.reference_code===''&&row.quality===value.quality));
    const off=await call(path,{...draft,revision:saved.data.revision,undatedArrivals:false},'PUT');assert.equal(off.status,200);
    const on=await call(path,{...draft,revision:off.data.revision,undatedArrivals:true},'PUT');assert.equal(on.status,200);
    assert.equal((await finish([16,15])).queued,0,'a new opt-in starts fresh');
    await sql`INSERT INTO discoveries(watcher_id,source_url,data,state,first_seen)
      SELECT ${scan.id},'https://joysporn.com/view/'||n,'{}','history',${now()}+n FROM generate_series(101,400) n`;
    const bounded=await claim();
    assert.equal(bounded.knownUrls.length,200);
    assert.equal(bounded.knownUrls[0],link(400));assert.equal(bounded.knownUrls.at(-1),link(201));
    await post(route,{claimToken:bounded.claimToken,items:[]});
  });
  await t.test('reset function closes new foreign-key tables in both modes',async()=>{
    const definition=(await sql`SELECT pg_get_functiondef('flow_reset_workspace(text,text,text)'::regprocedure) AS definition`)[0].definition as string;
    assert.match(definition,/LOCK TABLE[^;]*watcher_configurations,watcher_configuration_targets/);
    const truncates=definition.match(/TRUNCATE[^;]+;/g)!;assert.equal(truncates.length,2);
    for(const statement of truncates){assert.match(statement,/watcher_configuration_targets/);assert.match(statement,/watcher_configurations/);}
    // Execute the actual reset statements to exercise PostgreSQL FK closure.
    for(const statement of truncates)await sql.unsafe(statement).simple();
  });
});
