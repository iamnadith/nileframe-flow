import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {createRequire} from 'node:module';

const origin=process.env.FLOW_TEST_URL;
assert.ok(origin&&/^http:\/\/127\.0\.0\.1:\d+$/.test(origin),'Requires an isolated loopback fixture.');
const {chromium}=createRequire(new URL('../.runtime/browser-tests/package.json',import.meta.url))('playwright-core');
const browser=await chromium.launch({channel:'chrome',headless:true});
await mkdir('.runtime/console-ui',{recursive:true});
const views=['overview','transfers','watchers','metadata','library','workers','connections','settings'];
const names={overview:'Overview',transfers:'Transfers',watchers:'Watchers',metadata:'Metadata',library:'Library',workers:'Workers',connections:'Connections',settings:'Settings'};
const job={id:'11111111-1111-4111-8111-111111111111',asset_id:'22222222-2222-4222-8222-222222222222',upload_id:'33333333-3333-4333-8333-333333333333',title:'Synthetic release 001',reference_code:'SAMPLE-001',source_url:'https://source.example.test/video/1',quality:'highest',panel_id:'fixture-panel',status:'queued',stage:'queued',bytes:0,total_bytes:1200,media_id:null,metadata_status:'review',error:null,updated_at:1};
const actor={id:'fixture-actor',kind:'performer',provider:'javdb',sourceId:'actor-1',name:'Synthetic performer',aliases:['Fixture Alias'],movieCount:1,englishAvailable:true};
const cast=Array.from({length:130},(_,index)=>({name:index===0?'Synthetic performer':'Synthetic credited performer '+String(index+1).padStart(3,'0'),originalNames:['Provider original identity '+String(index+1).padStart(3,'0')],aliases:['Verified alias '+String(index+1).padStart(3,'0')],englishAvailable:index%4!==0,sources:[{provider:'javdb',sourceId:'provider-source-identity-'+String(index+1).padStart(3,'0')+'-long-fixture-id',sourceUrl:'https://javdb.com/people/provider-source-identity-'+String(index+1).padStart(3,'0'),referenceCode:'SYNTHETIC-REFERENCE-'+String(index+1).padStart(3,'0')}]}));
const studio={id:'fixture-studio',kind:'studio',provider:'javdb',sourceId:'studio-source-id-long-fixture-identity',name:'Synthetic studio',aliases:[],movieCount:20};
const movie={referenceCode:'SAMPLE-001',title:'Synthetic release 001',assetCount:3,performers:[actor],studio,projectData:{cast,castSummary:{count:130,englishNames:97,needsIdentityReview:true}}};
const jobs=Array.from({length:28},(_,index)=>({...job,id:'transfer-'+String(index+1).padStart(3,'0')+'-fixture-transfer-id',asset_id:'asset-'+String(index+1).padStart(3,'0')+'-fixture-asset-identity-very-long-id',upload_id:'upload-'+String(index+1).padStart(3,'0')+'-fixture-upload-identity-very-long-id',media_id:index%3===0?'media-'+String(index+1).padStart(3,'0')+'-fixture-media-identity-very-long-id':null,title:index===0?job.title:'Synthetic release with a longer display title '+String(index+1).padStart(3,'0'),reference_code:'SYNTHETIC-REFERENCE-'+String(index+1).padStart(3,'0'),status:index%6===0?'completed':index%3===0?'running':'queued',stage:index%3===0?'uploading':'queued',metadata_status:index%4===0?'synced':'review',updated_at:1766100000+index,total_bytes:1200+index*15360,uploaded_bytes:index%3===0?600+index*100:0,bytes:index*2048}));
const watchers=Array.from({length:20},(_,index)=>({id:'watcher-'+String(index+1).padStart(3,'0')+'-fixture-watcher-id',name:(index===0?'JableTV latest':'Synthetic source monitor with long name '+String(index+1).padStart(3,'0')),provider:index%2?'MissAV':'JableTV',category:'latest',enabled:index%4!==0?1:0,baseline:1766000000-index*86400,last_scan:1766100000-index*3600,next_scan:1766200000+index*600,panel_id:'fixture-panel',interval_minutes:1440}));
const panels=Array.from({length:12},(_,index)=>({id:index===0?'fixture-panel':'panel-'+String(index+1).padStart(3,'0')+'-fixture-destination-identity-long-id',connection_id:'fixture-connection',name:index===0?'Synthetic Media Panel':'Synthetic destination panel with a long name '+String(index+1).padStart(3,'0'),origin:'https://panel-'+String(index+1).padStart(3,'0')+'.fixture.example.test',role:index%2?'editor':'admin',enabled:index%5!==0?1:0}));
const accounts=Array.from({length:5},(_,index)=>({id:'fixture-account-'+String(index+1).padStart(3,'0')+'-long-github-account-id',login:'fixture-runner-'+String(index+1).padStart(2,'0'),repository:'synthetic-fixture/flow-runner-'+String(index+1).padStart(2,'0'),state:'ready',capacity_protocol:index===1?0:1,runner_slots:index===4?4:Math.min(5,index+1),capacityNote:index===4?'1 older or unresolved run reserved; 4 managed runner slots admitted.':undefined,capacityState:index===1?'draining':'ready',canDispatch:index!==0&&index!==1,enabled:index%5!==0?1:0,max_workers:Math.min(5,index+1),visibility:'public',runs:Array.from({length:4},(_,runIndex)=>({id:String(1000+index*10+runIndex),status:runIndex===0?'completed':runIndex===1?'in_progress':'queued',url:'https://github.com/synthetic-fixture/flow-runner-'+String(index+1).padStart(2,'0')+'/actions/runs/'+(1000+index*10+runIndex)})),last_error:null,checked_at:1766100000+index*60}));
for(const account of accounts){account.reservationCount=account.capacityState==='draining'||!!account.capacityNote?1:0;account.reservations=account.reservationCount?[{id:'legacy-reservation-'+account.id,state:'uncertain',run_id:null,repository_id:'synthetic-repository-id',slot:5,kind:'dispatch',purpose:'transfer',created_at:1766090000,updated_at:1766095000,absence_count:1,absence_first_at:1766095000,absence_last_at:1766095000}]:[];account.retiredReservationCount=account.capacityState==='draining'?1:0;account.retiredReservations=account.retiredReservationCount?[{id:'released-reservation-'+account.id,run_id:null,repository_id:'synthetic-repository-id',slot:5,purpose:'transfer',created_at:1766090000,retired_at:1766100000,retirement_reason:'confirmed_absent_after_two_complete_inventories',absence_count:2,absence_first_at:1766095000,absence_last_at:1766096800,retirement_evidence:{complete:true,workflowPath:'.github/workflows/flow-worker.yml',repositories:[{repositoryId:'synthetic-repository-id',checkedAt:1766096800,statusCounts:{queued:0,in_progress:0,completed:0}}]}}]:[];}
const entities=Array.from({length:16},(_,index)=>({id:'provider-identity-'+String(index+1).padStart(3,'0')+'-very-long-identity-id',kind:index%4===0?'studio':'performer',provider:index%2?'javbus':'javdb',sourceId:'source-identity-'+String(index+1).padStart(3,'0')+'-long-source-identifier',name:index===0?actor.name:'Synthetic identity with a longer display name '+String(index+1).padStart(3,'0'),aliases:['Original alias '+String(index+1).padStart(3,'0'),'Second verified provider alias'],movieCount:index+1,englishAvailable:index%4!==0}));
const movies=Array.from({length:20},(_,index)=>({...movie,referenceCode:index===0?movie.referenceCode:'SYNTHETIC-RELEASE-'+String(index+1).padStart(3,'0'),title:index===0?movie.title:'Synthetic release with long title for responsive layout '+String(index+1).padStart(3,'0'),assetCount:index%4+1,performers:entities.slice(0,Math.min(7,index%7+1)),studio}));
const assets=Array.from({length:8},(_,index)=>({jobId:jobs[index].id,assetId:jobs[index].asset_id,uploadId:jobs[index].upload_id,mediaId:jobs[index].media_id,panelId:'fixture-panel',status:index%2?'processing':'completed',metadataStatus:index%3?'synced':'review',title:jobs[index].title,createdAt:1766100000+index}));
let fixture='populated',authState='authenticated',watcherBatchFixture=null;
const errors=[];

async function mock(page){
  page.on('pageerror',error=>errors.push(error.message));
  page.on('console',message=>{if(message.type()==='error')errors.push(message.text());});
  await page.route('**/*',async route=>{
    const request=route.request(),url=new URL(request.url());
    if(url.origin!==origin)return route.abort();
    if(!url.pathname.startsWith('/api/'))return route.continue();
    const path=url.pathname.slice(4),has=fixture==='populated';let json={};
    if(path==='/auth/status'&&authState==='error')return route.fulfill({status:503,json:{error:'Synthetic workspace unavailable'}});
    if(path==='/auth/status')json={initialized:authState!=='setup',authenticated:authState==='authenticated'};
    else if(path==='/settings')json={dashboard:'https://dashboard.fixture.test',callbackUrl:'https://flow.fixture.test/api/callback'};
    else if(path==='/connections')json=has?{connections:[{id:'fixture-connection',dashboard:'https://dashboard.fixture.test',name:'Synthetic dashboard connection with a long display name',status:'ready'}],panels}:{connections:[],panels:[]};
    else if(path==='/overview')json=has?{counts:[{status:'queued',total:14,bytes:0,uploaded_bytes:0},{status:'running',total:5,bytes:2048,uploaded_bytes:2048},{status:'completed',total:9,bytes:8192,uploaded_bytes:8192}],recent:jobs.slice(0,8),workers:accounts.slice(0,4).map(account=>({id:account.id,login:account.login,repository:account.repository,state:account.state,enabled:account.enabled})),watchers:{total:watchers.length,enabled:watchers.filter(watcher=>watcher.enabled).length}}:{counts:[],recent:[],workers:[],watchers:{total:0,enabled:0}};
    else if(path==='/metadata/preferences')json={autoFetchNew:false};
    else if(path==='/library/videos')json={videos:has?assets.map((asset,index)=>({...asset,panelName:'Synthetic Media Panel',referenceCode:'SAMPLE-001',performers:[actor.name],tags:['Drama'],studio:studio.name,releaseYear:2024,updatedAt:1})):[],total:has?assets.length:0,page:1,pageSize:30,facets:{tags:['Drama'],performers:[actor.name],studios:[studio.name],years:['2024'],panels:[{id:'fixture-panel',name:'Synthetic Media Panel'}],statuses:['completed']}};
    else if(path==='/jobs')json={jobs:has?(new URL(request.url()).searchParams.get('scope')==='metadata'?jobs.filter(job=>job.media_id).map(job=>({...job,stage:'registered'})):jobs):[]};
    else if(path==='/watchers'&&watcherBatchFixture){
      if(request.method()==='POST'){
        const payload=request.postDataJSON();watcherBatchFixture.posts.push(payload);
        const accepted={...payload,id:'batch-watcher-'+watcherBatchFixture.watchers.length,enabled:1,baseline:1766100000,last_scan:null,next_scan:null,
          panel_id:payload.panelId,interval_minutes:payload.intervalMinutes};
        // Simulate a write that succeeded even though the client received a
        // failed response. GET reconciliation must discover it before retry.
        if(watcherBatchFixture.failAfterCommitOnce&&watcherBatchFixture.posts.length===2){
          watcherBatchFixture.watchers.push(accepted);watcherBatchFixture.failAfterCommitOnce=false;
          return route.fulfill({status:503,json:{error:'Synthetic response lost after watcher was saved'}});
        }
        watcherBatchFixture.watchers.push(accepted);
        return route.fulfill({status:201,json:{ok:true}});
      }
      json={watchers:watcherBatchFixture.watchers};
    }
    else if(path==='/watchers')json={watchers:has?watchers:[]};
    else if(path==='/github/accounts')json=has?{configured:true,retiring:2,accounts}:{configured:true,retiring:0,accounts:[]};
    else if(path==='/browse/runner')json={state:'offline',idleSeconds:0,canStart:true};
    else if(path==='/browse/catalog')json={workerReady:true,sites:has?[{id:'JableTV',name:'JableTV',groups:[{id:'latest',name:'Browse',targets:[{id:'latest',name:'Latest videos'}]}]}]:[]};
    else if(path==='/browse/pages'&&request.method()==='POST'){
      const body=request.postDataJSON();json={page:{...body,id:'fixture-page',status:'ready',items:has?Array.from({length:28},(_,index)=>({id:'video-'+String(index+1).padStart(3,'0')+'-long-source-video-id',url:'https://source.example.test/video/'+String(index+1).padStart(3,'0'),title:index===0?'Synthetic release 001':'Synthetic source video with long title '+String(index+1).padStart(3,'0'),thumbnail:'',duration:'12:00',referenceCode:'SYNTHETIC-REFERENCE-'+String(index+1).padStart(3,'0')})):[],hasNext:false,nextOffset:null,error:null,updatedAt:1}};
    }else if(path==='/library')json={counts:has?{movies:movies.length,assets:38,performers:entities.filter(entity=>entity.kind==='performer').length,entities:entities.length}:{movies:0,assets:0,performers:0,entities:0},movies:has?movies:[],entities:has?entities:[],hasMore:false};
    else if(path.startsWith('/library/movies/'))json={movie,entities:[actor,studio],assets};
    else if(path.startsWith('/library/entities/'))json={entity:actor,movies,assets};
    else if(path==='/login'||path==='/setup')return route.fulfill({status:401,json:{error:'Synthetic credentials rejected'}});
    else if(path==='/logout'||path==='/github/refresh'||path==='/github/auto')json={ok:true};
    else if(path.startsWith('/panels/')&&path.endsWith('/metadata-groups'))json={supported:true,revision:1,groups:[{id:'group-a',label:'Fixture group',scope:'video',source:'custom'}],mappings:{},version:1,sources:[{id:'director',label:'Director'}]};
    else return route.fulfill({status:404,json:{error:'No synthetic fixture for '+path}});
    return route.fulfill({json});
  });
}

try{
  const context=await browser.newContext({viewport:{width:1440,height:960},reducedMotion:'reduce'});
  const page=await context.newPage();await mock(page);page.setDefaultTimeout(12000);
  async function openView(view){await page.goto(origin+'/?view='+view);await page.getByRole('heading',{level:1,name:names[view],exact:true}).waitFor();}
  async function settled(view,mode){
    if(view==='overview'){await page.getByRole('region',{name:'Workspace totals'}).waitFor();await page.getByText(mode==='populated'?'Synthetic release 001':'No transfers to show',{exact:mode!=='populated'}).filter({visible:true}).first().waitFor();}
    if(view==='transfers'){await page.getByRole('heading',{name:'Source catalog',exact:true}).waitFor();if(mode==='populated'){await page.getByRole('button',{name:'Load videos',exact:true}).click();await page.getByText('Synthetic release 001',{exact:true}).filter({visible:true}).first().waitFor();}else await page.getByText('No source page loaded',{exact:true}).waitFor();}
    if(view==='watchers')await page.getByText(mode==='populated'?'JableTV latest':'No watchers yet.',{exact:true}).filter({visible:true}).waitFor();
    if(view==='metadata')await page.getByText(mode==='populated'?'Synthetic release 001':'Registered videos from connected panels will appear here.',{exact:true}).filter({visible:true}).waitFor();
    if(view==='library')await page.getByText(mode==='populated'?'Synthetic release 001':'No matching videos',{exact:true}).filter({visible:true}).waitFor();
    if(view==='workers')await page.getByText(mode==='populated'?'fixture-runner-01':'No GitHub accounts connected.',{exact:true}).filter({visible:true}).first().waitFor();
    if(view==='workers'&&mode==='populated'){
      await page.getByText('Reconciling older workers',{exact:true}).waitFor();
      await page.getByText('1 older or unresolved run reserved; 4 managed runner slots admitted.',{exact:true}).filter({visible:true}).first().waitFor();
      const rows=page.viewportSize().width>=1280?page.getByRole('row'):page.locator('article');
      const start=name=>rows.filter({has:page.getByText(name,{exact:true})}).filter({visible:true}).getByRole('button',{name:/^Start(?: worker)?$/});
      assert.equal(await start('fixture-runner-02').isDisabled(),true,'A draining account cannot start another runner');
      assert.equal(await start('fixture-runner-03').isEnabled(),true,'An independently ready account retains Start');
      const drainingRow=rows.filter({has:page.getByText('fixture-runner-02',{exact:true})}).filter({visible:true}).first();
      const reservation=drainingRow.locator('summary').filter({hasText:/^Runner reservations/});await reservation.waitFor();await reservation.click();
      await drainingRow.getByText('legacy-reservation-fixture-account-002-long-github-account-id',{exact:true}).waitFor();
      await drainingRow.getByText('released-reservation-fixture-account-002-long-github-account-id',{exact:true}).waitFor();
      await drainingRow.getByText(/repo synthetic-repository-id at/).waitFor();
      await reservation.click();
      await page.getByText(/14 configured slots \(up to 5 per account\)/).waitFor();
    }
    if(view==='connections')await page.getByText(mode==='populated'?'Synthetic Media Panel':'No connected dashboard',{exact:true}).filter({visible:true}).waitFor();
    if(view==='settings')await page.getByText('Connectivity',{exact:true}).waitFor();
  }
  async function assertResponsive(view,width){
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width,`${view} must fit ${width}px without page overflow.`);
    const overflows=await page.locator('[data-slot="table-container"]').evaluateAll(nodes=>nodes.filter(node=>node.getBoundingClientRect().width>0&&node.scrollWidth>node.clientWidth+1).map(node=>({width:node.clientWidth,scrollWidth:node.scrollWidth})));
    assert.deepEqual(overflows,[],`${view} has horizontally scrolling table containers at ${width}px.`);
  }
  async function auditLibraryDetails(width){
    await page.getByRole('button',{name:'Synthetic release 001',exact:true}).first().click();
    let detail=page.getByRole('dialog');await detail.getByRole('heading',{name:'Release and media assets'}).waitFor();
    await detail.locator('summary').filter({hasText:/^Cast\s*\(/}).click();await assertResponsive('library release and full cast',width);
    await page.keyboard.press('Escape');
    await page.getByRole('button',{name:'Synthetic release 001',exact:true}).first().click();
    await page.getByRole('dialog').getByRole('button',{name:'Synthetic performer',exact:true}).first().click();
    detail=page.getByRole('dialog');await detail.getByRole('heading',{name:'Library identity'}).waitFor();
    await assertResponsive('library identity and linked releases',width);
    await page.keyboard.press('Escape');
  }
  if(process.env.FLOW_CONSOLE_INTERACTIONS_ONLY!=='1'){
  for(const mode of ['populated','empty']){
    fixture=mode;
    for(const viewport of [{name:'desktop',width:1440,height:960},{name:'mobile',width:390,height:844}]){
      await page.setViewportSize({width:viewport.width,height:viewport.height});
      for(const view of views){
        await openView(view);
        await settled(view,mode);
          await assertResponsive(view,viewport.width);
        await page.screenshot({path:`.runtime/console-ui/${view}-${mode}-${viewport.name}.png`,fullPage:true});
          if(mode==='populated'&&view==='workers'&&viewport.width<1280){await page.getByRole('button',{name:/Start worker/}).last().waitFor();await page.getByRole('button',{name:/Remove fixture-runner-01/}).last().waitFor();}
          if(mode==='populated'&&view==='library')await auditLibraryDetails(viewport.width);
      }
    }
  }
  for(const width of [768,1024,1920]){fixture='populated';await page.setViewportSize({width,height:960});for(const view of views){await openView(view);await settled(view,'populated');await assertResponsive(view,width);if(view==='workers'&&width<1280){await page.getByRole('button',{name:/Start worker/}).last().waitFor();await page.getByRole('button',{name:/Remove fixture-runner-01/}).last().waitFor();}if(view==='library')await auditLibraryDetails(width);}}
  fixture='populated';await page.setViewportSize({width:1440,height:960});
  for(const view of views){await openView(view);await settled(view,'populated');const toggle=page.getByRole('button',{name:'Use dark theme',exact:true});if(await toggle.count())await toggle.click();await page.waitForFunction(()=>document.documentElement.classList.contains('dark'));await page.screenshot({path:`.runtime/console-ui/${view}-dark-desktop.png`,fullPage:true});}
  }
  await page.goto(origin+'/?view=overview');await page.getByRole('heading',{level:1,name:'Overview'}).waitFor();await page.keyboard.press('Control+k');const command=page.getByRole('dialog',{name:'Quick navigation'});await command.waitFor({state:'visible'});const commandInput=page.locator('[data-slot="command-input"]');await commandInput.fill('Connections');await page.getByRole('option',{name:/Connections/}).click();assert.equal(new URL(page.url()).searchParams.get('view'),'connections');await page.goBack();await page.getByRole('heading',{level:1,name:'Overview'}).waitFor();await page.keyboard.press('Control+k');await command.waitFor({state:'visible'});await page.keyboard.press('Escape');
  await page.setViewportSize({width:390,height:844});await page.goto(origin+'/?view=overview');await page.locator('[data-sidebar="trigger"]').click();await page.getByRole('link',{name:'Workers',exact:true}).click();await page.getByRole('heading',{level:1,name:'Workers'}).waitFor();assert.equal(new URL(page.url()).searchParams.get('view'),'workers');await page.locator('[data-sidebar="sidebar"]').waitFor({state:'detached'});
  await page.getByRole('button',{name:'New transfer',exact:true}).click();const transfer=page.getByRole('dialog');await transfer.getByLabel('Video URL',{exact:true}).waitFor();await transfer.getByRole('button',{name:'Local file',exact:true}).click();await transfer.getByLabel('Video file',{exact:true}).waitFor();await transfer.getByRole('button',{name:'Video URL',exact:true}).click();await transfer.getByLabel('Video URL',{exact:true}).waitFor();await page.keyboard.press('Escape');
  await openView('transfers');
  await page.getByRole('tab',{name:/^Transfers/}).click();
  assert.equal(await page.locator(`[data-job-id="${jobs[0].id}"]`).count(),0,'Completed media must be absent from the default transfer queue.');
  await page.getByRole('combobox',{name:'Filter transfer status'}).click();
  await page.getByRole('option',{name:'Transferred',exact:true}).click();
  await page.locator(`[data-job-id="${jobs[0].id}"]:visible`).waitFor();

  watcherBatchFixture={watchers:[],posts:[],failAfterCommitOnce:true};fixture='populated';
  await page.goto(origin+'/?view=watchers');await page.getByRole('heading',{level:1,name:'Watchers'}).waitFor();
  await page.getByRole('button',{name:'Add watcher',exact:true}).click();
  const watcherDialog=page.getByRole('dialog');await watcherDialog.getByRole('button',{name:/Create watchers/}).click();
  await watcherDialog.getByText('Watcher batch progress',{exact:true}).waitFor();
  await watcherDialog.getByText(/2 of \d+ watchers confirmed\./).waitFor();
  assert.equal(watcherBatchFixture.posts.length,2,'The first failed response must stop the original batch after reconciliation.');
  assert.equal(watcherBatchFixture.watchers.length,2,'The synthetic 503 occurs after the second watcher was persisted.');
  await watcherDialog.getByRole('button',{name:'Retry missing watchers'}).click();
  await watcherDialog.waitFor({state:'hidden'});
  const payloadKey=value=>JSON.stringify([value.name,value.provider,value.category,value.panelId,value.intervalMinutes]);
  assert.equal(watcherBatchFixture.posts.length,watcherBatchFixture.watchers.length,'Retry must not re-POST confirmed watchers.');
  assert.equal(new Set(watcherBatchFixture.posts.map(payloadKey)).size,watcherBatchFixture.posts.length,'Each exact watcher payload must be submitted at most once.');
  assert.equal(new Set(watcherBatchFixture.watchers.map(value=>value.provider)).size,watcherBatchFixture.watchers.length,'The completed batch must have one watcher per source.');
  assert.ok(watcherBatchFixture.posts.length>2,'Retry must continue the remaining sources.');
  watcherBatchFixture=null;
  console.log('Watcher bulk-create failure/reconciliation/retry passed: committed POST #2 was found by GET, no confirmed payload was repeated, and retry completed only missing sources.');

  const expected503='Failed to load resource: the server responded with a status of 503 (Service Unavailable)';
  assert.equal(errors.filter(error=>error===expected503).length,1,'The fixture must produce exactly one expected lost-response 503.');
  errors.splice(errors.indexOf(expected503),1);
  assert.deepEqual(errors,[],'Authenticated console fixtures must not produce browser errors.');
  console.log('Captured all eight populated/empty views at desktop and mobile, plus dark desktop views. Ctrl+K, URL navigation/back, mobile sidebar close, and transfer source switching passed.');

  const states=[['setup','setup'],['error','workspace-error'],['login','signin-error']];
  for(const [state,label] of states){authState=state;fixture='empty';const auth=await context.newPage();await mock(auth);auth.setDefaultTimeout(12000);await auth.goto(origin+'/');
    if(state==='setup'){await auth.getByRole('heading',{name:'Set up your workspace'}).waitFor();await auth.screenshot({path:`.runtime/console-ui/${label}.png`,fullPage:true});}
    else if(state==='error'){await auth.getByText('Workspace unavailable',{exact:true}).waitFor();await auth.screenshot({path:`.runtime/console-ui/${label}.png`,fullPage:true});}
    else {await auth.getByRole('heading',{name:'Sign in to Flow'}).waitFor();await auth.getByLabel('Username').fill('fixture-admin');await auth.getByRole('textbox',{name:'Password',exact:true}).fill('Harmless-fixture-password-123!');await auth.getByRole('button',{name:'Sign in'}).click();await auth.getByText('Synthetic credentials rejected',{exact:true}).waitFor();await auth.screenshot({path:`.runtime/console-ui/${label}.png`,fullPage:true});}
    await auth.close();
  }
  console.log('Setup, sign-in rejection, and workspace error states rendered with harmless fixtures.');
}finally{await browser.close();}
