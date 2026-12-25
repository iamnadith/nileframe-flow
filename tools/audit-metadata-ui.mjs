import assert from 'node:assert/strict';
import {createRequire} from 'node:module';

const origin=process.env.FLOW_TEST_URL;
assert.ok(origin&&/^http:\/\/127\.0\.0\.1:\d+$/.test(origin),'Requires an isolated loopback fixture.');
const {chromium}=createRequire(new URL('../.runtime/browser-tests/package.json',import.meta.url))('playwright-core');
const browser=await chromium.launch({channel:'chrome',headless:true});
const job={id:'11111111-1111-4111-8111-111111111111',asset_id:'22222222-2222-4222-8222-222222222222',upload_id:'33333333-3333-4333-8333-333333333333',title:'Sample transfer',reference_code:'ABC-001',source_url:'https://source.example.test/sample/',quality:'highest',panel_id:'fixture-panel',status:'completed',stage:'completed',bytes:0,total_bytes:null,media_id:'registered-media',metadata_status:'approved',error:null,updated_at:1};
const actor={id:'provider-actor-17',kind:'performer',provider:'avchecker',sourceId:'/actor/fixture-cast/',sourceUrl:'https://av-checker.com/actor/fixture-cast/',name:'Midori Aoi',originalName:'アオイミドリ',aliases:['アオイミドリ','Midori Aoi'],movieCount:1,nameProvenance:{provider:'releaseindex',sourceId:'/performer/fixture-cast',sourceUrl:'https://releaseindex.app/performer/fixture-cast',fetchedAt:'2026-12-20T00:00:00Z'}};
const studio={id:'provider-studio-20',kind:'studio',provider:'javdb',sourceId:'20',name:'Sample Studio',aliases:[],movieCount:1};
const original={title:'サンプル',performers:['アオイミドリ'],studio:'サンプルスタジオ'};
const presentation={language:'en',formatVersion:4,originalLanguage:'ja',original,translatedFields:['performers','studio'],untranslatedFields:['title','performers'],notes:[]};
const cast=[{name:actor.name,originalNames:[actor.originalName],aliases:actor.aliases,englishAvailable:true,sources:[{provider:actor.provider,sourceId:actor.sourceId,sourceUrl:actor.sourceUrl}],nameProvenance:actor.nameProvenance},
  {name:'\u4f50\u85e4\u592a\u90ce',originalNames:['\u4f50\u85e4\u592a\u90ce'],aliases:[],englishAvailable:false,sources:[{provider:'javdb',sourceId:'male-18',sourceUrl:'https://javdb.com/actors/male-18'}]},
  {name:'Example, Performer',originalNames:[],aliases:[],englishAvailable:true,sources:[{provider:'javtrailers',sourceId:'fixture-comma-name',sourceUrl:'https://javtrailers.com/casts/fixture-comma-name'}]}];
const projectData={originals:{javdb:{title:'Provider original title',performers:['Provider credited name'],tags:['Drama']},libredmm:{title:'Another source title'}},presentation,cast,castSummary:{count:3,englishNames:2,needsIdentityReview:false},titleCleanup:{originalTitle:'Sample film - '+actor.name,removedNames:[actor.name],method:'verified-cast-names'},director:'Sample Director',label:'Sample Label',series:'Sample Series',releaseDate:'2024-01-01',durationMinutes:120,textSources:[{field:'title',language:'en',value:'The complete source title',provider:'javdatabase',sourceField:'title',translationStatus:'not-declared'},{field:'semanticDescription',language:'en',value:'An English machine-translated synopsis.',provider:'libredmm',sourceField:'semanticDescription',translationStatus:'machine-translated'}]};
let traceDeleted=false;
let allProvidersFailed=false,autoFetchNew=false,freshReview=false,lookupQueued=false;const enrichIds=[];
let version=1,approvedBody,libraryFailure=false,delaySearch=false,releaseSearch,searchStarted;
const searchStartedPromise=new Promise(resolve=>{searchStarted=resolve;});
const requests=[];
const movie=()=>({referenceCode:'ABC-001',title:'Approved sample title',assetCount:1,performers:[actor],studio,patch:{title:'Approved sample title',caption:'A source caption.',semanticDescription:'A source description.'},projectData:{...projectData,releaseDate:'2024-01-01',duration:120}});
const asset={jobId:job.id,assetId:job.asset_id,uploadId:job.upload_id,mediaId:null,panelId:job.panel_id,status:'blocked',metadataStatus:'approved',title:job.title,createdAt:1};

try{
  const page=await browser.newPage({viewport:{width:1366,height:940},reducedMotion:'reduce'});
  page.setDefaultTimeout(30000);
  page.setDefaultNavigationTimeout(120000);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/*',async route=>{
    const request=route.request(),url=new URL(request.url());
    if(url.origin!==origin)return route.abort();
    if(!url.pathname.startsWith('/api/'))return route.continue();
    const path=url.pathname.slice(4);requests.push(path+url.search);
    let json;
    if(path==='/auth/status')json={initialized:true,authenticated:true};
    else if(path==='/connections')json={connections:[],panels:[]};
    else if(path==='/overview')json={counts:[],recent:[],workers:[],watchers:{total:0,enabled:0}};
    else if(path==='/metadata/preferences'){if(request.method()==='PUT')autoFetchNew=request.postDataJSON().autoFetchNew;json={autoFetchNew};}
    else if(path==='/jobs'){
      const rows=[{...job,lookup_status:lookupQueued?'queued':null},{...job,id:'second-job',media_id:'second-media',reference_code:'DEF-002',title:'Second media'},{...job,id:'unregistered-job',media_id:null,status:'queued',stage:'queued',title:'Unregistered fixture'}];
      json={jobs:url.searchParams.get('scope')==='metadata'?rows.filter(row=>row.media_id):rows};
    }
    else if(path==='/jobs/'+job.id+'/metadata')json={
      job:{reference_code:job.reference_code,metadata:JSON.stringify({automatic:true,patch:{title:version===1?'Approved sample title':'Updated provider title',referenceCode:job.reference_code,performers:cast.map(person=>person.name),studio:studio.name,tags:['Drama','Mystery, comedy'],caption:'A source caption.',semanticDescription:'A source description.'},projectData}),metadata_status:'approved',metadata_receipt:JSON.stringify({ignored:['customGroups.custom-series'],warnings:[{field:'customGroups.custom-series',source:'series',reason:'invalid_group_value'}]}),metadata_version:version,metadata_synced_version:-1},
      candidates:[{id:'candidate-new',provider:'javdb',reference_code:'ABC-001',status:'review',data:JSON.stringify({patch:{title:'Newer suggested title'},projectData:{presentation}}),provenance:'{}',created_at:2}],
      task:{status:freshReview?'review':'approved',error:JSON.stringify([{provider:'javbus',error:'Provider temporarily unavailable'}])},
    };
    else if(path==='/jobs/'+job.id+'/metadata/enrich'){enrichIds.push(job.id);lookupQueued=true;version++;json={queued:true};}
    else if(path==='/jobs/'+job.id+'/metadata/approve'){approvedBody=request.postDataJSON();json={ok:true};}
    else if(path==='/library'&&libraryFailure)return route.fulfill({status:503,json:{error:'Synthetic library refresh outage'}});
    else if(path==='/library'&&delaySearch){searchStarted();await new Promise(resolve=>{releaseSearch=resolve;});json={counts:{movies:1,assets:1,performers:1,entities:2},movies:[movie()],entities:[actor,studio],hasMore:false};}
    else if(path==='/library')json={counts:{movies:1,assets:1,performers:1,entities:2},movies:[movie()],entities:[actor,studio],hasMore:false};
    else if(path==='/library/entities/'+actor.id)json={entity:actor,movies:[movie()],assets:[asset]};
    else if(path==='/library/entities/'+studio.id)json={entity:studio,movies:[movie()],assets:[asset]};
    else if(path==='/library/movies/ABC-001')json={movie:movie(),entities:[actor,studio],assets:[asset]};
    else if(path==='/jobs/'+job.id)json={archived:traceDeleted,job:{...job,status:traceDeleted?'deleted':job.status,sha256:null,object_key:null,metadata_revision:null},events:[]};
    else return route.fulfill({status:404,json:{error:'No synthetic fixture for '+path}});
    if(path==='/jobs/'+job.id+'/metadata'&&allProvidersFailed)json={...json,job:{...json.job,metadata:'{}',metadata_status:'lookup_failed'},candidates:[],task:{status:'lookup_failed',error:JSON.stringify([{provider:'javbus',error:'Provider HTTP 403'}])}};
    return route.fulfill({json});
  });

  await page.goto(origin+'/?view=metadata');
  await page.getByRole('heading',{name:'Media metadata',exact:true}).waitFor();
  await page.getByText('Second media',{exact:true}).filter({visible:true}).waitFor();
  assert.equal(await page.getByText('Unregistered fixture',{exact:true}).count(),0);
  assert.equal(await page.getByRole('checkbox',{name:'Fetch and sync metadata automatically',exact:true}).isChecked(),false);
  const beforePreference=enrichIds.length;
  const preferenceSaved=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/metadata/preferences'&&response.request().method()==='PUT');
  await page.getByRole('checkbox',{name:'Fetch and sync metadata automatically',exact:true}).click();await preferenceSaved;
  await page.locator('#metadata-auto-new[aria-checked="true"]').waitFor();
  assert.equal(autoFetchNew,true);assert.equal(enrichIds.length,beforePreference,'Preference changes do not issue duplicate per-row fetch requests from the browser.');
  await page.getByRole('checkbox',{name:'Select ABC-001',exact:true}).check();
  await page.getByRole('button',{name:'Fetch selected (1)',exact:true}).click();
  await page.getByText('Fetch queued',{exact:true}).filter({visible:true}).waitFor();
  assert.deepEqual(enrichIds,[job.id]);
  assert.equal(await page.getByRole('button',{name:'Fetch selected',exact:true}).isDisabled(),true,'Queued selection is cleared; another click cannot duplicate this batch.');
  version=1;lookupQueued=false;
  await page.getByRole('button',{name:'Review',exact:true}).first().click();
  const review=page.getByRole('dialog');
  const sourceDiagnostics=review.locator('details').filter({has:page.locator('summary').filter({hasText:'Sources checked'})});
  await sourceDiagnostics.locator('summary').waitFor();
  assert.equal(await sourceDiagnostics.getAttribute('open'),null);
  assert.equal(await sourceDiagnostics.getByText('javbus / Provider temporarily unavailable',{exact:true}).isVisible(),false);
  await sourceDiagnostics.locator('summary').click();
  await sourceDiagnostics.getByText('javbus / Provider temporarily unavailable',{exact:true}).waitFor();
  await sourceDiagnostics.locator('summary').click();
  assert.equal(await review.getByText('Metadata lookup needs attention',{exact:true}).count(),0);
  await review.getByText('Metadata approved',{exact:true}).waitFor();
  await review.getByText(/Flow will synchronize the approved fields to this exact media record/).waitFor();
  assert.equal(await review.getByText(/Transfer is waiting for panel upload access/).count(),0);
  assert.equal(await review.getByLabel('Title',{exact:true}).inputValue(),'Approved sample title');
  assert.equal(await review.getByRole('combobox',{name:'Source',exact:true}).innerText(),'Current Flow metadata');
  await review.getByText('Some English fields are unavailable',{exact:true}).waitFor();
  const facts=review.getByRole('region',{name:'Source release facts',exact:true});
  for(const value of ['Sample Director','Sample Series','Sample Label','2024-01-01','120 minutes',studio.name])await facts.getByText(value,{exact:true}).waitFor();
  await review.getByText('Series could not fit its mapped group. Other eligible metadata synchronized. Edit the source value or remove that group mapping.',{exact:true}).waitFor();
  assert.equal(await review.getByLabel('Categories',{exact:true}).count(),0);
  assert.equal(await review.getByLabel('Performers',{exact:true}).inputValue(),cast.map(person=>person.name).join(', '));
  assert.equal(await review.getByLabel('Caption',{exact:true}).inputValue(),'A source caption.');
  assert.equal(await review.getByLabel('Description',{exact:true}).inputValue(),'A source description.');
  await review.locator('summary').filter({hasText:/^Full cast \(/}).click();
  await review.getByText('English name pending',{exact:true}).filter({visible:true}).waitFor();
  assert.equal(await review.getByRole('link',{name:'Name source',exact:true}).getAttribute('href'),actor.nameProvenance.sourceUrl);
  assert.equal(await review.getByRole('link',{name:'avchecker',exact:true}).getAttribute('href'),actor.sourceUrl);
  await review.locator('summary').filter({hasText:/^Full cast \(/}).click();
  assert.equal(await review.getByText(original.title,{exact:true}).isVisible(),false);
  await review.getByText('Original provider metadata / ja',{exact:true}).click();
  assert.equal(await review.getByText(original.title,{exact:true}).isVisible(),true);
  console.log('Approved fallback metadata is selected, provider warnings stay nonblocking, and originals are collapsed.');

  const comparison=review.locator('details').filter({has:page.locator('summary').filter({hasText:'Compare source values'})});
  assert.equal(await comparison.getAttribute('open'),null);
  await comparison.locator('summary').click();
  await comparison.getByText('Provider original title',{exact:true}).waitFor();
  await comparison.getByText('Another source title',{exact:true}).waitFor();
  await comparison.locator('summary').click();
  await review.getByLabel('Title',{exact:true}).fill('My unsaved title');
  await review.getByRole('button',{name:'Fetch metadata',exact:true}).click();
  await review.getByText('New metadata is available',{exact:true}).waitFor();
  assert.equal(await review.getByLabel('Title',{exact:true}).inputValue(),'My unsaved title');
  assert.equal(await review.getByRole('button',{name:'Apply and sync',exact:true}).isDisabled(),true);
  await review.getByRole('button',{name:'Reload metadata',exact:true}).click();
  assert.equal(await review.getByLabel('Title',{exact:true}).inputValue(),'Updated provider title');
  await review.getByLabel('Title',{exact:true}).fill('Reviewed English title');
  await review.getByRole('button',{name:'Apply and sync',exact:true}).click();
  await review.waitFor({state:'hidden'});
  assert.equal(approvedBody.expectedVersion,2);
  assert.equal(approvedBody.patch.title,'Reviewed English title');
  assert.equal(approvedBody.patch.referenceCode,'ABC-001');
  assert.equal(approvedBody.patch.categories,undefined);
  assert.deepEqual(approvedBody.patch.performers,cast.map(person=>person.name));
  assert.deepEqual(approvedBody.patch.tags,['Drama','Mystery, comedy'],'Unchanged source list items containing commas must retain their exact boundaries.');
  assert.deepEqual(approvedBody.projectData.presentation.original,original);
  assert.equal(approvedBody.candidateId,undefined);
  console.log('Polling preserves unsaved edits, prevents stale approval, and retains originals after an English edit.');

  freshReview=true;
  await page.getByRole('button',{name:'Review',exact:true}).first().click();
  const fresh=page.getByRole('dialog');
  assert.equal(await fresh.getByLabel('Title',{exact:true}).inputValue(),'Newer suggested title');
  assert.equal(await fresh.getByRole('combobox',{name:'Source',exact:true}).innerText(),'javdb / ABC-001');
  await page.keyboard.press('Escape');freshReview=false;
  await page.setViewportSize({width:390,height:844});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  allProvidersFailed=true;
  await page.goto(origin+'/?view=metadata');
  await page.getByRole('button',{name:'Review',exact:true}).first().click();
  const failedReview=page.getByRole('dialog');
  await failedReview.getByRole('alert').filter({hasText:'Metadata lookup needs attention'}).waitFor();
  await failedReview.getByText('javbus / Provider HTTP 403',{exact:true}).waitFor();
  assert.equal(await failedReview.locator('summary').filter({hasText:'Sources checked'}).count(),0);
  console.log('Partial-source diagnostics start collapsed; all-source failure stays prominent and actionable.');
  await page.keyboard.press('Escape');
  traceDeleted=true;
  await page.getByRole('button',{name:job.title,exact:true}).filter({visible:true}).click();
  await page.getByRole('dialog').getByText('Deleted in Media Panel. This is retained audit history, not an active media record.',{exact:true}).waitFor();
  assert.deepEqual(errors,[]);
  console.log('Reference-code-first workspace, selected-onlyfetch, automation preference, freshnessguards and desktop/mobile review pass.');
}finally{await browser.close();}
