import assert from 'node:assert/strict';
import {createRequire} from 'node:module';

const origin=process.env.FLOW_TEST_URL;
assert.ok(origin&&/^http:\/\/127\.0\.0\.1:\d+$/.test(origin),'Requires an isolated loopback fixture.');
const {chromium}=createRequire(new URL('../.runtime/browser-tests/package.json',import.meta.url))('playwright-core');
const browser=await chromium.launch({channel:'chrome',headless:true});
const job={id:'11111111-1111-4111-8111-111111111111',asset_id:'22222222-2222-4222-8222-222222222222',upload_id:'33333333-3333-4333-8333-333333333333',title:'Sample transfer',reference_code:'ABC-001',source_url:'https://source.example.test/sample/',quality:'highest',panel_id:'fixture-panel',status:'blocked',stage:'queued',bytes:0,total_bytes:null,media_id:null,metadata_status:'approved',error:'panel_approval_required',updated_at:1};
const actor={id:'provider-actor-17',kind:'performer',provider:'avchecker',sourceId:'/actor/fixture-cast/',sourceUrl:'https://av-checker.com/actor/fixture-cast/',name:'Midori Aoi',originalName:'アオイミドリ',aliases:['アオイミドリ','Midori Aoi'],movieCount:1,nameProvenance:{provider:'releaseindex',sourceId:'/performer/fixture-cast',sourceUrl:'https://releaseindex.app/performer/fixture-cast',fetchedAt:'2026-12-20T00:00:00Z'}};
const studio={id:'provider-studio-20',kind:'studio',provider:'javdb',sourceId:'20',name:'Sample Studio',aliases:[],movieCount:1};
const original={title:'サンプル',performers:['アオイミドリ'],studio:'サンプルスタジオ'};
const presentation={language:'en',formatVersion:4,originalLanguage:'ja',original,translatedFields:['performers','studio'],untranslatedFields:['title','performers'],notes:[]};
const cast=[{name:actor.name,originalNames:[actor.originalName],aliases:actor.aliases,englishAvailable:true,sources:[{provider:actor.provider,sourceId:actor.sourceId,sourceUrl:actor.sourceUrl}],nameProvenance:actor.nameProvenance},
  {name:'\u4f50\u85e4\u592a\u90ce',originalNames:['\u4f50\u85e4\u592a\u90ce'],aliases:[],englishAvailable:false,sources:[{provider:'javdb',sourceId:'male-18',sourceUrl:'https://javdb.com/actors/male-18'}]},
  {name:'Example, Performer',originalNames:[],aliases:[],englishAvailable:true,sources:[{provider:'javtrailers',sourceId:'fixture-comma-name',sourceUrl:'https://javtrailers.com/casts/fixture-comma-name'}]}];
const projectData={presentation,cast,castSummary:{count:3,englishNames:2,needsIdentityReview:false},titleCleanup:{originalTitle:'Sample film - '+actor.name,removedNames:[actor.name],method:'verified-cast-names'},director:'Sample Director',label:'Sample Label',series:'Sample Series',releaseDate:'2024-01-01',durationMinutes:120,textSources:[{field:'title',language:'en',value:'The complete source title',provider:'javdatabase',sourceField:'title',translationStatus:'not-declared'},{field:'semanticDescription',language:'en',value:'An English machine-translated synopsis.',provider:'libredmm',sourceField:'semanticDescription',translationStatus:'machine-translated'}]};
let allProvidersFailed=false;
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
    else if(path==='/jobs')json={jobs:[job]};
    else if(path==='/jobs/'+job.id+'/metadata')json={
      job:{reference_code:job.reference_code,metadata:JSON.stringify({automatic:true,patch:{title:version===1?'Approved sample title':'Updated provider title',referenceCode:job.reference_code,performers:cast.map(person=>person.name),studio:studio.name,tags:['Drama','Mystery, comedy'],caption:'A source caption.',semanticDescription:'A source description.'},projectData}),metadata_status:'approved',metadata_receipt:JSON.stringify({ignored:['customGroups.custom-series'],warnings:[{field:'customGroups.custom-series',source:'series',reason:'invalid_group_value'}]}),metadata_version:version,metadata_synced_version:-1},
      candidates:[{id:'candidate-new',provider:'javdb',reference_code:'ABC-001',status:'review',data:JSON.stringify({patch:{title:'Newer suggested title'},projectData:{presentation}}),provenance:'{}',created_at:2}],
      task:{status:'review',error:JSON.stringify([{provider:'javbus',error:'Provider temporarily unavailable'}])},
    };
    else if(path==='/jobs/'+job.id+'/metadata/enrich'){version++;json={queued:true};}
    else if(path==='/jobs/'+job.id+'/metadata/approve'){approvedBody=request.postDataJSON();json={ok:true};}
    else if(path==='/library'&&libraryFailure)return route.fulfill({status:503,json:{error:'Synthetic library refresh outage'}});
    else if(path==='/library'&&delaySearch){searchStarted();await new Promise(resolve=>{releaseSearch=resolve;});json={counts:{movies:1,assets:1,performers:1,entities:2},movies:[movie()],entities:[actor,studio],hasMore:false};}
    else if(path==='/library')json={counts:{movies:1,assets:1,performers:1,entities:2},movies:[movie()],entities:[actor,studio],hasMore:false};
    else if(path==='/library/entities/'+actor.id)json={entity:actor,movies:[movie()],assets:[asset]};
    else if(path==='/library/entities/'+studio.id)json={entity:studio,movies:[movie()],assets:[asset]};
    else if(path==='/library/movies/ABC-001')json={movie:movie(),entities:[actor,studio],assets:[asset]};
    else if(path==='/jobs/'+job.id)json={job:{...job,sha256:null,object_key:null,metadata_revision:null},events:[]};
    else return route.fulfill({status:404,json:{error:'No synthetic fixture for '+path}});
    if(path==='/jobs/'+job.id+'/metadata'&&allProvidersFailed)json={...json,job:{...json.job,metadata:'{}',metadata_status:'lookup_failed'},candidates:[],task:{status:'lookup_failed',error:JSON.stringify([{provider:'javbus',error:'Provider HTTP 403'}])}};
    return route.fulfill({json});
  });

  await page.goto(origin+'/?view=metadata');
  await page.getByRole('button',{name:'Review',exact:true}).click();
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
  await review.getByText(/Transfer is waiting for panel upload access/).waitFor();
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

  await review.getByLabel('Title',{exact:true}).fill('My unsaved title');
  await review.getByRole('button',{name:'Fetch metadata',exact:true}).click();
  await review.getByText('New metadata is available',{exact:true}).waitFor();
  assert.equal(await review.getByLabel('Title',{exact:true}).inputValue(),'My unsaved title');
  assert.equal(await review.getByRole('button',{name:'Approve for sync',exact:true}).isDisabled(),true);
  await review.getByRole('button',{name:'Reload metadata',exact:true}).click();
  assert.equal(await review.getByLabel('Title',{exact:true}).inputValue(),'Updated provider title');
  await review.getByLabel('Title',{exact:true}).fill('Reviewed English title');
  await review.getByRole('button',{name:'Approve for sync',exact:true}).click();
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

  await page.getByRole('link',{name:'Library',exact:true}).click();
  await page.getByText('Metadata library',{exact:true}).waitFor();
  assert.equal(await page.locator('[data-slot="metadata-library"]').evaluate(element=>getComputedStyle(element).display),'flex','Requires the application stylesheet to be processed.');
  await page.getByRole('button',{name:actor.name,exact:true}).first().click();
  const details=page.getByRole('dialog');
  await details.getByRole('heading',{name:actor.name,exact:true}).waitFor();
  assert.equal(await details.getByRole('link',{name:'English name source',exact:true}).getAttribute('href'),actor.nameProvenance.sourceUrl);
  await details.getByText(actor.provider+' / '+actor.sourceId,{exact:true}).waitFor();
  assert.equal(await details.getByText(actor.aliases.join(', '),{exact:true}).isVisible(),false);
  await details.getByText('Original names and aliases',{exact:true}).click();
  assert.equal(await details.getByText(actor.aliases.join(', '),{exact:true}).isVisible(),true);
  await details.getByRole('button',{name:'Approved sample title',exact:true}).click();
  await details.getByText('Sample Director',{exact:true}).waitFor();
  await details.getByText('A source description.',{exact:true}).waitFor();
  const sourceEvidence=details.getByRole('region',{name:'Title and description sources'});
  await sourceEvidence.locator('summary').filter({hasText:/^Description /}).click();
  await sourceEvidence.getByText('An English machine-translated synopsis.',{exact:true}).waitFor();
  await sourceEvidence.getByText('Machine-translated from the source text; review against the original',{exact:true}).waitFor();
  await details.locator('summary').filter({hasText:/^Full cast \(/}).click();
  await details.getByText('English name pending',{exact:true}).filter({visible:true}).waitFor();
  await details.getByText(job.asset_id,{exact:true}).filter({visible:true}).waitFor();
  await details.getByText('Upload '+job.upload_id,{exact:true}).waitFor();
  await details.getByRole('button',{name:actor.name,exact:true}).waitFor();
  await details.getByRole('button',{name:'Trace',exact:true}).click();
  const trace=page.getByRole('dialog');
  await trace.getByRole('tab',{name:'Identity & receipts',exact:true}).click();
  await trace.getByText(job.asset_id,{exact:true}).waitFor();
  await trace.getByText(job.upload_id,{exact:true}).waitFor();
  assert.ok(requests.includes('/jobs/'+job.id));
  await trace.getByRole('button',{name:'Close',exact:true}).click();
  console.log('Actor to release to exact asset trace follows stable provider and job identities.');

  libraryFailure=true;
  await page.evaluate(()=>window.dispatchEvent(new Event('flow-refresh')));
  await page.getByRole('alert').filter({hasText:'Synthetic library refresh outage'}).waitFor();
  assert.equal(await page.getByRole('region',{name:'Matching releases',exact:true}).isVisible(),true,'Same-path refresh failures preserve known data.');
  libraryFailure=false;delaySearch=true;
  await page.getByLabel('Search your library',{exact:true}).fill(original.performers[0]);
  const searchResponse=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/library'&&new URL(response.url()).searchParams.get('q')===original.performers[0]);
  await page.getByRole('button',{name:'Search',exact:true}).click();
  await searchStartedPromise;
  await page.getByRole('region',{name:'Matching releases',exact:true}).waitFor({state:'hidden'});
  assert.equal(await page.getByRole('alert').filter({hasText:'Synthetic library refresh outage'}).count(),0,'New resource identity must not inherit the prior error.');
  assert.equal(typeof releaseSearch,'function');releaseSearch();delaySearch=false;
  await searchResponse;
  console.log('Same-path refresh keeps cached data; a new search hides prior data/error until its own response arrives.');
  await page.getByText('People and collections',{exact:true}).waitFor();
  await page.screenshot({path:'.runtime/metadata-library.png',fullPage:true});
  await page.setViewportSize({width:390,height:844});
  await page.waitForTimeout(250);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390);
  await page.screenshot({path:'.runtime/metadata-library-mobile.png',fullPage:true});
  allProvidersFailed=true;
  await page.goto(origin+'/?view=metadata');
  await page.getByRole('button',{name:'Review',exact:true}).click();
  const failedReview=page.getByRole('dialog');
  await failedReview.getByRole('alert').filter({hasText:'Metadata lookup needs attention'}).waitFor();
  await failedReview.getByText('javbus / Provider HTTP 403',{exact:true}).waitFor();
  assert.equal(await failedReview.locator('summary').filter({hasText:'Sources checked'}).count(),0);
  console.log('Partial-source diagnostics start collapsed; all-source failure stays prominent and actionable.');
  assert.deepEqual(errors,[]);
  console.log('Original aliases search the library, desktop and mobile render without overflow or browser errors.');
}finally{await browser.close();}
