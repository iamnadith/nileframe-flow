import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';

const origin=process.env.FLOW_TEST_URL;
assert.match(origin??'',/^http:\/\/127\.0\.0\.1:\d+$/);
const {chromium}=createRequire(new URL('../.runtime/browser-tests/package.json',import.meta.url))('playwright-core');
const browser=await chromium.launch({channel:'chrome',headless:true});
const screenshotDirectory=new URL('../.runtime/source-details-ui/',import.meta.url);
await mkdir(screenshotDirectory,{recursive:true});
async function json(response,status=200){const text=await response.text();assert.equal(response.status(),status,text.slice(0,600));return text?JSON.parse(text):null;}
try{
  const page=await browser.newPage({viewport:{width:1366,height:940},reducedMotion:'reduce'}),errors=[],posts=[];
  page.setDefaultTimeout(20000);page.on('pageerror',error=>errors.push(error.message));
  page.on('request',request=>{if(request.method()==='POST'&&new URL(request.url()).origin===origin)posts.push({path:new URL(request.url()).pathname,body:request.postDataJSON()});});
  await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
  const worker=(path,data)=>page.request.post(origin+'/api/worker'+path,{data,headers:{authorization:'Bearer '+process.env.FLOW_TEST_WORKER_TOKEN,'X-Flow-Source-Protocol':'2'}});
  async function claim(expected){
    for(let attempt=0;attempt<50;attempt++){
      const value=await json(await worker('/browse/claim',{}));
      if(value.task){for(const [key,item] of Object.entries(expected))assert.equal(value.task[key],item,'Task '+key);return value.task;}
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    throw Error('Expected a task on the existing browsing worker.');
  }
  await page.goto(origin);
  await page.getByLabel('Installation key').fill(process.env.FLOW_TEST_SETUP_KEY);
  await page.getByLabel('Username').fill('source-details-admin');
  await page.getByLabel('Password',{exact:true}).fill('source-details-fixture-password');
  await page.getByLabel('Confirm password').fill('source-details-fixture-password');
  await Promise.all([page.waitForResponse(response=>response.url()===origin+'/api/setup'&&response.status()===200),page.getByRole('button',{name:'Create administrator',exact:true}).click()]);
  const mapping=await json(await page.request.post(origin+'/api/metadata-mappings',{headers:{origin},data:{name:'Source preview mapping',panelId:'fixture-panel',system:'source',providers:[],mappings:[{source:'title',target:'title'}],groupCatalogRevision:0}}),201);
  await page.goto(origin+'/?view=browse');
  await page.getByRole('heading',{name:'Source catalog',exact:true}).waitFor();
  await page.getByRole('combobox',{name:'Site',exact:true}).click();
  await page.getByRole('option',{name:'HQPorner',exact:true}).click();
  const sourceVideo={url:'https://hqporner.com/hdporn/129158-source_fixture_4K.html',title:'Source fixture video',thumbnail:'',duration:'02:00',publishedAt:null};
  for(let index=0;index<2;index++){
    const task=await claim({provider:'HQPorner'});
    await json(await worker('/browse/'+task.id+'/result',task.category==='__categories__'
      ?{claimToken:task.claimToken,items:[],categories:[{id:'category:fixture',name:'Fixture category',url:'https://hqporner.com/category/fixture'}],hasNext:false}
      :{claimToken:task.claimToken,items:[sourceVideo],hasNext:false}));
  }
  const detailsButton=()=>page.getByRole('button',{name:'Details for '+sourceVideo.title,exact:true}).filter({visible:true}).first();
  await detailsButton().waitFor();
  const jobsBefore=(await json(await page.request.get(origin+'/api/jobs'))).jobs.length;
  await detailsButton().click();
  let dialog=page.getByRole('dialog',{name:'Source details',exact:true});
  await dialog.getByText('Waiting for browsing worker',{exact:true}).waitFor();
  await page.keyboard.press('Escape');await detailsButton().click();
  const task=await claim({provider:'HQPorner',category:'__details__',query:sourceVideo.url});
  assert.equal(posts.filter(value=>value.path==='/api/browse/details').length,1,'Reopening a pending detail task must not enqueue another request.');
  const proof={provider:'source-hqporner',referenceCode:'',sourceUrl:sourceVideo.url,fetchedAt:new Date().toISOString()};
  const patch={title:'Detailed source fixture title',semanticDescription:'A separate fixture synopsis from the source page.',performers:['First credited performer','Second credited performer'],tags:['Documentary','Interview'],studio:'Fixture studio'};
  const metadata={provider:'source-hqporner',referenceCode:'',patch,provenance:Object.fromEntries(Object.keys(patch).map(field=>[field,proof])),projectData:{sourceIdentity:{provider:'source-hqporner',sourceUrl:sourceVideo.url},duration:'02:00',durationMinutes:2,publishedAt:Math.floor(Date.now()/1000),sourcePublicationLabel:'today',publicationDatePrecision:'day',fieldProvenance:{duration:proof,publishedAt:proof},downloadUrl:'https://cdn.example.test/never-cache.mp4?secret=fixture'}};
  const video={...sourceVideo,publishedAt:Math.floor(Date.now()/1000),quality:{status:'available',options:['720','1440','4320']},metadata};
  await json(await worker('/browse/'+task.id+'/result',{claimToken:task.claimToken,items:[{...video,metadata:{...metadata,projectData:{...metadata.projectData,sourceIdentity:{provider:'source-hqporner',sourceUrl:sourceVideo.url.replace('129158-','129159-')}}}}],hasNext:false}),400);
  await json(await worker('/browse/'+task.id+'/result',{claimToken:task.claimToken,items:[video],hasNext:false}));
  dialog=page.getByRole('dialog',{name:'Source details',exact:true});
  await dialog.getByRole('heading',{name:patch.title,exact:true}).waitFor();
  await dialog.getByText(patch.semanticDescription,{exact:true}).waitFor();
  for(const name of patch.performers)await dialog.getByText(name,{exact:true}).waitFor();
  await dialog.getByText('Fixture studio',{exact:true}).waitFor();
  const snapshot=await json(await page.request.get(origin+'/api/browse/pages/'+task.id));
  assert.ok(!JSON.stringify(snapshot).includes('never-cache'),'Signed/direct media addresses must not leak through preview payloads.');
  assert.equal((await json(await page.request.get(origin+'/api/jobs'))).jobs.length,jobsBefore,'Opening details does not create a transfer.');
  for(const width of [390,768,1366]){
    await page.setViewportSize({width,height:940});
    assert.ok(await dialog.evaluate(element=>element.scrollWidth<=element.clientWidth+1),'Dialog content fits '+width+'px');
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'Page fits '+width+'px');
    await page.screenshot({path:fileURLToPath(new URL('source-details-'+width+'.png',screenshotDirectory)),fullPage:false});
  }
  await dialog.getByRole('combobox',{name:'Source detail quality',exact:true}).click();
  await page.getByRole('option',{name:'4320p',exact:true}).waitFor();
  await page.getByRole('option',{name:'1440p',exact:true}).click();
  await dialog.getByRole('button',{name:'Add to selection',exact:true}).click();
  await page.getByText('1 selected',{exact:true}).first().waitFor();
  await detailsButton().click();
  await page.getByRole('dialog',{name:'Source details',exact:true}).getByRole('heading',{name:patch.title,exact:true}).waitFor();
  assert.equal(posts.filter(value=>value.path==='/api/browse/details').length,1,'A current cached preview must not refetch.');
  await page.keyboard.press('Escape');
  assert.equal(posts.filter(value=>value.path==='/api/browse/runner').length,0,'Details use existing browsing demand, not a new runner per video.');
  await page.getByRole('combobox',{name:'Metadata mapping',exact:true}).click();
  await page.getByRole('option',{name:'Source preview mapping',exact:true}).click();
  await page.route('**/api/panels/*/authorize',route=>route.fulfill({status:200,json:{authorized:true}}));
  await Promise.all([page.waitForResponse(response=>response.url()===origin+'/api/browse/transfers'&&response.status()===201),page.getByRole('button',{name:'Transfer selected',exact:true}).click()]);
  const jobs=(await json(await page.request.get(origin+'/api/jobs'))).jobs;
  const queued=jobs.find(value=>value.source_url===sourceVideo.url);assert.ok(queued);assert.equal(queued.quality,'1440');
  const assigned=await json(await page.request.get(origin+'/api/jobs/'+queued.id+'/metadata-mapping'));
  assert.equal(assigned.snapshot.id,mapping.profile.id,'The explicit source mapping is retained by the transfer.');
  const saved=await json(await page.request.get(origin+'/api/jobs/'+queued.id+'/metadata'));
  assert.equal(saved.job.metadata_version,0,'Preview metadata must not bypass the transfer metadata lifecycle.');
  await page.getByRole('combobox',{name:'Category',exact:true}).click();
  await page.getByRole('option',{name:'Performer',exact:true}).click();
  const beforePerformer=posts.filter(value=>value.path==='/api/browse/pages').length;
  await page.getByPlaceholder('Performer name or profile URL').waitFor();
  await new Promise(resolve=>setTimeout(resolve,200));
  assert.equal(posts.filter(value=>value.path==='/api/browse/pages').length,beforePerformer,'Choosing performer navigation must not enqueue a blank lookup.');
  await page.getByPlaceholder('Performer name or profile URL').fill('https://hqporner.com/actress/Fixture_Actor');
  await page.getByRole('button',{name:'Search',exact:true}).click();
  const performer=await claim({provider:'HQPorner',category:'feed:performer',query:'https://hqporner.com/actress/Fixture_Actor'});
  await json(await worker('/browse/'+performer.id+'/result',{claimToken:performer.claimToken,items:[],hasNext:false}));
  assert.deepEqual(errors,[]);
  console.log('PASS source details: exact evidence, cached/pending reuse, no preview mutation or media URL leakage, 1440/4320 selection, responsive dialog, source navigation and performer input.');
}finally{await browser.close();}
