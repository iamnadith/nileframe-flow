import assert from 'node:assert/strict';
import {createRequire} from 'node:module';

const origin=process.env.FLOW_TEST_URL;
assert.ok(origin&&/^http:\/\/127\.0\.0\.1:\d+$/.test(origin),'Requires an isolated loopback preview.');
const {chromium}=createRequire(new URL('../.runtime/browser-tests/package.json',import.meta.url))('playwright-core');
const browser=await chromium.launch({channel:'chrome',headless:true});
function deferred(){let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};}
const panel={id:'fixture-panel',connection_id:'fixture-connection',name:'Sample panel',origin:'https://panel.example.test',role:'admin',enabled:1};
const approval={authorized:false,approvalUrl:panel.origin+'/integrations/approve'};
let authorize=async()=>approval,jobCalls=[],browseCalls=[];

try{
  const page=await browser.newPage({viewport:{width:1366,height:940},reducedMotion:'reduce'});
  page.setDefaultTimeout(30000);page.setDefaultNavigationTimeout(120000);
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/*',async route=>{
    const request=route.request(),url=new URL(request.url());
    if(url.origin!==origin)return route.abort();
    if(!url.pathname.startsWith('/api/'))return route.continue();
    const path=url.pathname.slice(4);let json;
    if(path==='/auth/status')json={initialized:true,authenticated:true};
    else if(path==='/connections')json={connections:[],panels:[panel]};
    else if(path==='/overview')json={counts:[],recent:[],workers:[],watchers:{total:0,enabled:0}};
    else if(path==='/jobs'&&request.method()==='GET')json={jobs:[]};
    else if(path==='/jobs'){jobCalls.push(request.postDataJSON());json={id:'fixture-job'};}
    else if(path==='/panels/'+panel.id+'/authorize')json=await authorize();
    else if(path==='/browse/runner')json={state:'running',idleSeconds:3600,canStart:true};
    else if(path==='/browse/catalog')json={sites:[{id:'JableTV',name:'Sample site',groups:[{id:'main',name:'Browse',targets:[{id:'latest',name:'Latest'}]}]}],workerReady:true};
    else if(path==='/browse/pages')json={page:{provider:'JableTV',category:'latest',query:'',page:1,offset:0,id:'fixture-page',status:'ready',items:[{id:'fixture-video',url:'https://jable.tv/videos/abc-001/',title:'Safe fixture item',thumbnail:'',duration:'02:00',referenceCode:'ABC-001'}],hasNext:false,nextOffset:null,error:null,updatedAt:1}};
    else if(path==='/browse/transfers'){browseCalls.push(request.postDataJSON());json={jobs:[{id:'unexpected-job'}]};}
    else if(path==='/library')json={counts:{movies:0,assets:0,entities:0,performers:0},movies:[],entities:[],hasMore:false};
    else return route.fulfill({status:404,json:{error:'No synthetic fixture for '+path}});
    // Aborting an in-flight authorize request on unmount is expected.
    try{return await route.fulfill({json});}catch(error){if(!path.endsWith('/authorize'))throw error;}
  });

  await page.goto(origin+'/?view=overview');
  await page.getByRole('button',{name:'New transfer',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await dialog.getByLabel('Video URL',{exact:true}).fill('https://jable.tv/videos/abc-001/');
  await dialog.getByLabel('Title',{exact:true}).fill('Immutable sample title');
  await dialog.getByLabel(/Reference code/).fill('ABC-001');
  await dialog.getByRole('button',{name:'Add to queue',exact:true}).click();
  const challenge=dialog.getByRole('alert');
  await challenge.getByText('Approve upload access',{exact:true}).waitFor();
  assert.equal(await dialog.getByLabel('Title',{exact:true}).isDisabled(),true);
  assert.equal(await dialog.getByLabel('Video URL',{exact:true}).isDisabled(),true);
  assert.equal(await dialog.getByLabel(/Reference code/).isDisabled(),true);
  assert.equal(await dialog.getByRole('combobox').first().isDisabled(),true);
  assert.equal(await challenge.getByRole('button',{name:'Check access',exact:true}).isDisabled(),false);
  assert.equal(await challenge.getByRole('button',{name:'Cancel',exact:true}).isDisabled(),false);
  authorize=async()=>({...approval,approvalUrl:panel.origin+'/integrations/approve?request=renewed'});
  await challenge.getByRole('button',{name:'Check access',exact:true}).click();
  await page.waitForTimeout(100);
  assert.equal(await challenge.getByRole('link',{name:'Open Media Panel',exact:true}).getAttribute('href'),panel.origin+'/integrations/approve?request=renewed');
  await challenge.getByRole('button',{name:'Cancel',exact:true}).click();
  authorize=async()=>approval;
  assert.equal(await dialog.getByLabel('Title',{exact:true}).isDisabled(),false);
  assert.equal(await dialog.getByLabel('Title',{exact:true}).inputValue(),'Immutable sample title');
  assert.deepEqual(jobCalls,[]);
  console.log('Approval freezes the captured transfer inputs while preserving working Check access and Cancel controls.');

  await dialog.getByRole('button',{name:'Add to queue',exact:true}).click();
  await challenge.getByText('Approve upload access',{exact:true}).waitFor();
  const staleStarted=deferred(),staleRelease=deferred();let verificationCalls=0;
  authorize=async()=>{verificationCalls++;staleStarted.resolve();await staleRelease.promise;return {authorized:true,recoveredJobs:0};};
  await page.evaluate(()=>{window.dispatchEvent(new Event('focus'));window.dispatchEvent(new Event('focus'));});
  await staleStarted.promise;
  assert.equal(verificationCalls,1,'Simultaneous focus events must share one authorization check.');
  await challenge.getByRole('button',{name:'Cancel',exact:true}).click();
  authorize=async()=>approval;
  await dialog.getByRole('button',{name:'Add to queue',exact:true}).click();
  await challenge.getByText('Approve upload access',{exact:true}).waitFor();
  staleRelease.resolve();
  await page.waitForTimeout(250);
  assert.equal(await challenge.getByText('Approve upload access',{exact:true}).isVisible(),true);
  assert.deepEqual(jobCalls,[],'A canceled verification cannot resume another approval challenge.');
  authorize=async()=>({authorized:true,recoveredJobs:0});
  await dialog.waitFor({state:'hidden',timeout:12000});
  assert.equal(jobCalls.length,1);
  assert.equal(jobCalls[0].title,'Immutable sample title');
  assert.equal(jobCalls[0].sourceUrl,'https://jable.tv/videos/abc-001/');
  assert.equal(jobCalls[0].panelId,panel.id);
  console.log('Concurrent checks do not duplicate verification; saved approval automatically resumes the operation without another manual check.');

  await page.getByRole('link',{name:'Transfers',exact:true}).click();
  await page.getByRole('button',{name:'Load videos',exact:true}).click();
  await page.getByRole('checkbox',{name:'Select Safe fixture item',exact:true}).click();
  const initialStarted=deferred(),initialRelease=deferred();
  authorize=async()=>{initialStarted.resolve();await initialRelease.promise;return {authorized:true,recoveredJobs:0};};
  await page.getByRole('button',{name:'Transfer selected',exact:true}).click();
  await initialStarted.promise;
  await page.getByRole('link',{name:'Library',exact:true}).click();
  await page.getByText('Metadata library',{exact:true}).waitFor();
  initialRelease.resolve();
  await page.waitForTimeout(500);
  assert.deepEqual(browseCalls,[],'An authorize response after browser unmount must never queue a transfer.');
  assert.equal(await page.getByText('Approve upload access',{exact:true}).count(),0);
  assert.deepEqual(errors,[]);
  console.log('Leaving Browse during the initial authorization request aborts it and never queues files after unmount.');
}finally{await browser.close();}
