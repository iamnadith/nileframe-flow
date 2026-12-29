import assert from 'node:assert/strict';
import {createRequire} from 'node:module';

const origin=process.env.FLOW_TEST_URL;
assert.ok(origin&&/^http:\/\/127\.0\.0\.1:\d+$/.test(origin),'Requires an isolated loopback fixture.');
assert.ok(process.env.FLOW_TEST_SETUP_KEY&&process.env.FLOW_TEST_WORKER_TOKEN,'Requires fixture setup and worker credentials.');
const {chromium}=createRequire(new URL('../.runtime/browser-tests/package.json',import.meta.url))('playwright-core');
const browser=await chromium.launch({channel:'chrome',headless:true});

async function json(response,status=200){
  const text=await response.text();
  assert.equal(response.status(),status,text.slice(0,600));
  return text?JSON.parse(text):null;
}

try{
  const page=await browser.newPage({viewport:{width:1366,height:940},reducedMotion:'reduce'});
  page.setDefaultTimeout(30000);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  const browserPosts=[];
  page.on('request',request=>{
    const url=new URL(request.url());
    if(url.origin===origin&&request.method()==='POST'&&url.pathname.startsWith('/api/browse/'))
      browserPosts.push({path:url.pathname,body:request.postDataJSON()});
  });
  // The audit uses generated fixture metadata and never loads a source site.
  await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
  const userPost=(path,data)=>page.evaluate(async ({path,data})=>{
    const response=await fetch('/api'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});
    return {status:response.status,text:await response.text()};
  },{path,data}).then(result=>({status:()=>result.status,text:async()=>result.text}));
  const workerPost=(path,data)=>page.request.post(origin+'/api/worker'+path,{data,headers:{authorization:'Bearer '+process.env.FLOW_TEST_WORKER_TOKEN}});
  async function claim(expected){
    const end=Date.now()+15000;
    while(Date.now()<end){
      const {task}=await json(await workerPost('/browse/claim',{}));
      if(task){
        for(const [key,value] of Object.entries(expected))assert.equal(task[key],value,'Claim '+key);
        return task;
      }
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    throw Error('The browser request did not produce a worker listing task.');
  }
  const sample=(title,suffix)=>({title:title+' ABC-001',url:'https://jable.tv/videos/browser-'+suffix+'/',thumbnail:'',duration:'02:00',referenceCode:'ABC-001'});
  async function listing(action,expected,items,{hasNext=true,nextOffset=null}={}){
    const responsePromise=page.waitForResponse(response=>{
      if(response.url()!==origin+'/api/browse/pages'||response.request().method()!=='POST')return false;
      const body=response.request().postDataJSON();
      return Object.entries(expected).every(([key,value])=>body[key]===value);
    });
    await action();
    const response=await responsePromise;
    assert.ok(response.ok(),await response.text());
    const {page:requested}=await response.json();
    assert.ok(['queued','running'].includes(requested.status),'Fresh request should wait for a worker.');
    const task=await claim(expected);
    assert.equal(task.id,requested.id);
    await json(await workerPost('/browse/'+task.id+'/result',{claimToken:task.claimToken,items,hasNext,nextOffset}));
    const {page:ready}=await json(await page.request.get(origin+'/api/browse/pages/'+task.id));
    assert.equal(ready.status,'ready');
    for(const item of items)await page.getByText(item.title,{exact:true}).first().waitFor();
    return ready;
  }
  async function choose(label,name){
    await page.getByRole('combobox',{name:label,exact:true}).click();
    await page.getByRole('option',{name,exact:true}).click();
  }
  async function checkSelected(title){
    const checkbox=page.getByRole('checkbox',{name:'Select '+title,exact:true});
    assert.equal(await checkbox.getAttribute('aria-checked'),'true');
  }
  async function dynamicSite(provider,items,categories){
    const pendingListing=page.waitForResponse(response=>response.url()===origin+'/api/browse/pages'&&response.request().method()==='POST'&&response.request().postDataJSON().provider===provider);
    const pendingCategories=page.waitForResponse(response=>response.url()===origin+'/api/browse/categories'&&response.request().method()==='POST'&&response.request().postDataJSON().provider===provider);
    await choose('Site',provider);
    const listingPage=(await json(await pendingListing)).page;
    const categoryPage=(await json(await pendingCategories)).page;
    assert.equal(listingPage.category,'feed:latest');
    assert.equal(categoryPage.category,'__categories__');
    const completed=new Set();
    for(let index=0;index<2;index++){
      const task=await claim({provider});
      assert.ok(!completed.has(task.id),'A source task must not be claimed twice');completed.add(task.id);
      if(task.id===categoryPage.id){
        assert.equal(task.category,'__categories__');
        await json(await workerPost('/browse/'+task.id+'/result',{claimToken:task.claimToken,items:[],categories,hasNext:false}));
      }else{
        assert.equal(task.id,listingPage.id);assert.equal(task.category,'feed:latest');
        await json(await workerPost('/browse/'+task.id+'/result',{claimToken:task.claimToken,items,hasNext:false}));
      }
    }
    const {page:ready}=await json(await page.request.get(origin+'/api/browse/pages/'+listingPage.id));
    assert.equal(ready.status,'ready');
    for(const item of items)await page.getByText(item.title,{exact:true}).filter({visible:true}).first().waitFor();
    await page.getByRole('combobox',{name:'Category',exact:true}).click();
    for(const category of categories)await page.getByRole('option',{name:category.name,exact:true}).waitFor();
    await page.keyboard.press('Escape');
    return ready;
  }

  await page.goto(origin);
  assert.equal((await page.request.get(origin+'/api/browse/catalog')).status(),401);
  await page.getByLabel('Installation key').fill(process.env.FLOW_TEST_SETUP_KEY);
  await page.getByLabel('Username').fill('browse-admin');
  await page.getByLabel('Password',{exact:true}).fill('fixture-browse-password');
  await page.getByLabel('Confirm password').fill('fixture-browse-password');
  await page.getByRole('button',{name:'Create administrator',exact:true}).click();
  await page.getByText('Transfers',{exact:true}).first().click();
  const browseTab=page.getByRole('tab',{name:'Browse sites',exact:true});
  await browseTab.waitFor();
  assert.equal(await browseTab.getAttribute('aria-selected'),'true');
  const catalog=await json(await page.request.get(origin+'/api/browse/catalog'));
  assert.deepEqual(catalog.sites.map(site=>site.id).sort(),['Porn00','PornHD8K','FullPorner','CzechVideo','JAVGuru','FullPorn','HQPorner','JOSPorn','JableTV','JoysPorn','MissAV','RexPorn','SupJav'].sort());
  assert.deepEqual(catalog.sites.filter(site=>site.type==='jav'&&site.available).map(site=>site.id).sort(),['JableTV','MissAV','SupJav']);
  assert.deepEqual(catalog.sites.filter(site=>site.type==='other'&&site.available).map(site=>site.id).sort(),['FullPorn','JoysPorn','RexPorn']);
  assert.deepEqual(catalog.sites.filter(site=>!site.available).map(site=>site.id).sort(),['HQPorner','JOSPorn']);
  assert.equal(catalog.workerReady,true);
  await page.getByRole('combobox',{name:'Site',exact:true}).click();
  for(const site of catalog.sites){
    const option=page.getByRole('option',{name:new RegExp('^'+site.name),exact:false});
    await option.waitFor();
    assert.equal(await option.getAttribute('aria-disabled'),site.available?null:'true');
    if(!site.available){assert.ok(site.availabilityReason);assert.ok(((await option.getAttribute('aria-label'))??(await option.innerText())).includes(site.availabilityReason));}
  }
  await page.keyboard.press('Escape');
  assert.equal(browserPosts.length,0,'Opening the catalog must not queue source work or transfers');

  const alpha=sample('Alpha sample','alpha'),beta=sample('Beta sample','beta');
  const first=await listing(()=>page.getByRole('button',{name:'Load videos',exact:true}).click(),{provider:'JableTV',page:1,offset:0},[alpha,beta]);
  await page.getByRole('checkbox',{name:'Select '+alpha.title,exact:true}).click();
  await page.getByText('1 selected',{exact:true}).first().waitFor();
  const gamma=sample('Gamma sample','gamma'),delta=sample('Delta sample','delta');
  const second=await listing(()=>page.getByRole('button',{name:'Next page',exact:true}).click(),{provider:'JableTV',page:2,offset:0},[gamma,delta]);
  await page.getByRole('checkbox',{name:'Select '+gamma.title,exact:true}).click();
  await page.getByText('2 selected',{exact:true}).first().waitFor();
  await page.getByRole('button',{name:'Previous page',exact:true}).click();
  await page.getByText(alpha.title,{exact:true}).first().waitFor();
  await checkSelected(alpha.title);
  await page.getByText('2 selected',{exact:true}).first().waitFor();
  console.log('All ten source entries are classified, unavailable options stay disabled, and selections survive pagination.');

  await page.route('**/api/browse/pages',route=>route.fulfill({status:503,json:{error:'Fixture listing unavailable'}}));
  await page.getByRole('button',{name:'Refresh videos',exact:true}).click();
  await page.getByText(/Fixture listing unavailable/).first().waitFor();
  await page.getByText(alpha.title,{exact:true}).first().waitFor();
  await checkSelected(alpha.title);
  await page.getByText('2 selected',{exact:true}).first().waitFor();
  await page.unroute('**/api/browse/pages');
  const {panels}=await json(await page.request.get(origin+'/api/connections'));
  const panel=panels.find(entry=>entry.id==='fixture-panel');
  assert.ok(panel,'Requires an enabled fixture-panel destination.');
  await choose('Destination panel',panel.name);
  await choose('Quality','720p');
  let approved=false;
  await page.route('**/api/panels/*/authorize',route=>route.fulfill({status:200,json:approved?{authorized:true,recoveredJobs:0}:{authorized:false,approvalUrl:'https://panel.example.test/integrations/approve?request=fixture'}}));
  await page.route('**/api/browse/transfers',route=>route.fulfill({status:503,json:{error:'Fixture transfer unavailable'}}));
  await page.getByRole('button',{name:/^Transfer selected/}).click();
  await page.getByText('Approve upload access',{exact:true}).waitFor();
  await page.getByText('2 selected',{exact:true}).first().waitFor();
  approved=true;
  await page.getByRole('button',{name:'Check access',exact:true}).click();
  await page.getByText(/Fixture transfer unavailable/).first().waitFor();
  await page.getByText('2 selected',{exact:true}).first().waitFor();
  await page.unroute('**/api/browse/transfers');
  console.log('Failed page refresh and failed transfer submission preserve selections.');

  const transferResponse=page.waitForResponse(response=>response.url()===origin+'/api/browse/transfers'&&response.request().method()==='POST');
  await page.getByRole('button',{name:/^Transfer selected/}).click();
  const {jobs:created}=await json(await transferResponse,201);
  assert.equal(created.length,2);
  const urls=[alpha.url,gamma.url].sort();
  assert.deepEqual(created.map(job=>job.source_url).sort(),urls);
  assert.equal(new Set(created.map(job=>job.asset_id)).size,2);
  assert.equal(new Set(created.map(job=>job.upload_id)).size,2);
  for(const job of created){assert.equal(job.reference_code,'ABC-001');assert.equal(job.panel_id,panel.id);assert.equal(job.quality,'720');}
  await page.getByRole('tab',{name:/^Transfers/}).waitFor();
  assert.equal(await page.getByRole('tab',{name:/^Transfers/}).getAttribute('aria-selected'),'true');
  const queuePanel=page.getByRole('tabpanel',{name:/^Transfers/});
  await queuePanel.getByRole('heading',{name:'Transfer queue',exact:true}).waitFor();
  for(const item of [alpha,gamma])await queuePanel.getByText(item.title,{exact:true}).filter({visible:true}).waitFor();
  const selection={panelId:panel.id,quality:'720',items:[
    {pageId:first.id,videoId:first.items.find(item=>item.url===alpha.url).id,quality:'720'},
    {pageId:second.id,videoId:second.items.find(item=>item.url===gamma.url).id,quality:'720'},
  ]};
  const repeatedResponse=await userPost('/browse/transfers',selection);
  assert.equal(browserPosts.filter(request=>request.path==='/api/browse/transfers').at(-1)?.body.quality,'720','The idempotency retry must send the same quality as the original transfer.');
  const repeated=await json(repeatedResponse,201);
  assert.deepEqual(repeated.jobs.map(job=>job.id).sort(),created.map(job=>job.id).sort(),JSON.stringify({created:created.map(job=>({id:job.id,url:job.source_url,quality:job.quality})),repeated:repeated.jobs.map(job=>({id:job.id,url:job.source_url,quality:job.quality}))}));
  const invalid=await userPost('/browse/transfers',{...selection,items:[{pageId:first.id,videoId:'not-a-listed-video'}]});
  assert.ok([400,404,409].includes(invalid.status()));
  const denied=await userPost('/browse/transfers',{...selection,panelId:'not-a-selected-panel'});
  assert.ok([400,404,409].includes(denied.status()));
  const stored=await json(await page.request.get(origin+'/api/jobs'));
  assert.equal(stored.jobs.filter(job=>urls.includes(job.source_url)).length,2);
  assert.ok(!stored.jobs.some(job=>job.source_url===beta.url));
  console.log('Bulk transfer preserves exact source identity and repeated submission creates no duplicates.');

  await browseTab.click();
  await page.getByText(alpha.title,{exact:true}).first().waitFor();
  await page.screenshot({path:'.runtime/site-browser.png',fullPage:true});
  await page.setViewportSize({width:390,height:844});
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390);
  await page.screenshot({path:'.runtime/site-browser-mobile.png',fullPage:true});

  await page.setViewportSize({width:1366,height:940});
  await page.getByRole('button',{name:'Next page',exact:true}).click();
  await page.getByText(gamma.title,{exact:true}).first().waitFor();
  const continuationA=sample('Continuation A','continuation-a');
  await listing(()=>page.getByRole('button',{name:'Next page',exact:true}).click(),{provider:'JableTV',page:3,offset:0},[continuationA],{hasNext:true,nextOffset:1});
  await page.getByRole('checkbox',{name:'Select '+continuationA.title,exact:true}).click();
  const continuationB=sample('Continuation B','continuation-b');
  await listing(()=>page.getByRole('button',{name:'Next page',exact:true}).click(),{provider:'JableTV',page:3,offset:1},[continuationB],{hasNext:false});
  await page.getByRole('checkbox',{name:'Select '+continuationB.title,exact:true}).click();
  await page.getByText('2 selected',{exact:true}).first().waitFor();
  assert.equal(await page.getByRole('button',{name:'Next page',exact:true}).isDisabled(),true);
  await page.getByRole('button',{name:'Previous page',exact:true}).click();
  await page.getByText(continuationA.title,{exact:true}).first().waitFor();
  await checkSelected(continuationA.title);
  console.log('A split source page continues at its cursor and keeps selections across portions.');

  const crossSite={...sample('Cross-site sample','cross-site'),url:'https://missav.ai/en/browser-cross-site/'};
  await listing(()=>choose('Site','MissAV'),{provider:'MissAV',page:1,offset:0},[crossSite],{hasNext:false});
  await page.getByText(crossSite.title,{exact:true}).first().waitFor();
  assert.equal(await page.getByRole('checkbox',{name:'Select '+crossSite.title,exact:true}).getAttribute('aria-checked'),'false');
  await page.getByText('2 selected',{exact:true}).first().waitFor();
  await page.getByRole('checkbox',{name:'Select '+crossSite.title,exact:true}).click();
  await page.getByText('3 selected',{exact:true}).first().waitFor();
  await page.getByRole('button',{name:'Clear selection',exact:true}).click();
  await page.getByText('0 selected',{exact:true}).first().waitFor();
  assert.equal(await page.getByRole('checkbox',{name:'Select '+crossSite.title,exact:true}).getAttribute('aria-checked'),'false');
  console.log('Selections survive a site change and Clear selection clears the complete set.');
  await page.getByLabel('Search videos',{exact:true}).fill('ABC-001');
  const searchResult={...crossSite,title:'Search sample',url:'https://missav.ai/en/browser-search/'};
  await listing(()=>page.getByRole('button',{name:'Search',exact:true}).click(),{provider:'MissAV',page:1,offset:0,query:'ABC-001'},[searchResult],{hasNext:false});
  console.log('Search sends the query to a fresh worker listing request.');

  const joyFeed={title:'Joys feed sample',url:'https://joysporn.com/view/100001',thumbnail:'',duration:'01:15',referenceCode:''};
  const joyCategory={id:'category:1001',name:'Fixture library',url:'https://joysporn.com/cat/1001'};
  await dynamicSite('JoysPorn',[joyFeed],[joyCategory]);
  const joyVideo={...joyFeed,title:'Joys category sample',url:'https://joysporn.com/view/100002'};
  const joyPage=await listing(()=>choose('Category',joyCategory.name),{provider:'JoysPorn',category:joyCategory.id,page:1,offset:0},[joyVideo],{hasNext:false});
  await page.getByRole('checkbox',{name:'Select '+joyVideo.title,exact:true}).click();
  assert.equal(browserPosts.filter(request=>request.path==='/api/browse/quality').length,0,'Selecting a source must not resolve qualities automatically');

  const fullVideo={title:'Full source sample',url:'https://www.fullporn.to/videos/browser-full/',thumbnail:'',duration:'03:20',referenceCode:''};
  const fullOther={...fullVideo,title:'Full unselected sample',url:'https://www.fullporn.to/videos/browser-other/'};
  const fullPage=await dynamicSite('FullPorn',[fullVideo,fullOther],[{id:'category:fixture-films',name:'Fixture films',url:'https://www.fullporn.to/categories/fixture-films/'}]);
  await page.getByRole('checkbox',{name:'Select '+fullVideo.title,exact:true}).click();
  await page.getByRole('button',{name:/^Review selected videos/}).click();
  const selectedRegion=page.getByRole('region',{name:'Selected videos',exact:true});
  const fullItem=fullPage.items.find(item=>item.url===fullVideo.url);
  const joyItem=joyPage.items.find(item=>item.url===joyVideo.url);
  assert.ok(fullItem&&joyItem);
  const fullRow=selectedRegion.locator('[data-selected-video-id="'+fullItem.id+'"]');
  const joyRow=selectedRegion.locator('[data-selected-video-id="'+joyItem.id+'"]');
  await joyRow.getByText('Site default',{exact:true}).last().waitFor();
  assert.equal(await joyRow.getByRole('combobox').count(),0,'Provider-default sources must not advertise invented numeric qualities');
  assert.equal(await fullRow.getByRole('combobox').count(),0,'Unchecked sources must not advertise numeric qualities');
  assert.equal(browserPosts.filter(request=>request.path==='/api/browse/quality').length,0,'Opening selection review must not resolve qualities automatically');

  await choose('Quality','720p');
  const beforeRejected=browserPosts.filter(request=>request.path==='/api/browse/transfers').length;
  await page.getByRole('button',{name:/^Transfer selected/}).click();
  await page.getByText(/Check the current qualities/).first().waitFor();
  assert.equal(browserPosts.filter(request=>request.path==='/api/browse/transfers').length,beforeRejected,'Unchecked fixed quality must stop before transfer submission');
  const pendingQuality=page.waitForResponse(response=>response.url()===origin+'/api/browse/quality'&&response.request().method()==='POST');
  await fullRow.getByRole('button',{name:'Check qualities for '+fullVideo.title,exact:true}).click();
  const qualityResponse=await pendingQuality;
  assert.deepEqual(qualityResponse.request().postDataJSON(),{pageId:fullPage.id,videoId:fullItem.id});
  const qualityTaskPage=(await json(qualityResponse)).page;
  assert.equal(qualityTaskPage.category,'__quality__');assert.notEqual(qualityTaskPage.id,fullPage.id);
  const qualityTask=await claim({provider:'FullPorn',category:'__quality__',query:fullVideo.url});
  assert.equal(qualityTask.id,qualityTaskPage.id);
  await json(await workerPost('/browse/'+qualityTask.id+'/result',{claimToken:qualityTask.claimToken,items:[{...fullVideo,quality:{status:'available',options:['2160','1080','720']}}],hasNext:false}));
  await fullRow.getByRole('status',{name:'Quality status for '+fullVideo.title,exact:true}).filter({hasText:'3 qualities verified'}).waitFor();
  await choose('Quality for '+fullVideo.title,'1080p');
  await fullRow.getByRole('combobox',{name:'Quality for '+fullVideo.title,exact:true}).click();
  for(const name of ['Best available','2160p','1080p','720p','Smallest available'])await page.getByRole('option',{name,exact:true}).waitFor();
  assert.equal(await page.getByRole('option',{name:'480p',exact:true}).count(),0);
  await page.keyboard.press('Escape');
  await choose('Quality','2160p');
  assert.equal(await fullRow.getByRole('combobox').innerText(),'1080p','Changing the default must preserve explicit per-item overrides');
  await page.getByRole('checkbox',{name:'Select all on page',exact:true}).click();
  await page.getByRole('checkbox',{name:'Select '+fullOther.title,exact:true}).click();
  assert.equal(await fullRow.getByRole('combobox').innerText(),'1080p','Select all must preserve a previously selected item override');
  await page.getByText('2 selected',{exact:true}).first().waitFor();
  await page.getByRole('region',{name:'Source videos',exact:true}).getByText(fullVideo.title,{exact:true}).filter({visible:true}).waitFor();
  assert.equal(browserPosts.filter(request=>request.path==='/api/browse/quality').length,1,'Only the explicit quality-check action may create a resolution request');

  await page.setViewportSize({width:390,height:844});
  await fullRow.getByRole('combobox').waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390,'Expanded mixed-source selection must fit a 390px viewport');
  await page.screenshot({path:'.runtime/site-browser-non-jav-mobile.png',fullPage:true});
  await page.setViewportSize({width:1366,height:940});
  const unsupported=await userPost('/browse/transfers',{panelId:panel.id,quality:'highest',items:[{pageId:fullPage.id,videoId:fullItem.id,quality:'480'}]});
  assert.equal(unsupported.status(),409,'The API must reject a numeric rendition absent from the resolved source options');

  const mixedResponse=page.waitForResponse(response=>response.url()===origin+'/api/browse/transfers'&&response.request().method()==='POST');
  await page.getByRole('button',{name:/^Transfer selected/}).click();
  const mixedTransfer=await mixedResponse;
  const mixedPayload=mixedTransfer.request().postDataJSON();
  assert.equal(mixedPayload.panelId,panel.id);assert.equal(mixedPayload.quality,'2160');
  assert.deepEqual(mixedPayload.items.map(item=>[item.pageId,item.videoId,item.quality]).sort((a,b)=>a[1].localeCompare(b[1])),[
    [joyPage.id,joyItem.id,'provider-default'],[fullPage.id,fullItem.id,'1080'],
  ].sort((a,b)=>a[1].localeCompare(b[1])));
  assert.ok(mixedPayload.items.every(item=>item.pageId!==qualityTaskPage.id),'Quality task identity must never replace the original listing identity');
  const mixedCreated=(await json(mixedTransfer,201)).jobs;
  assert.equal(mixedCreated.length,2);assert.equal(new Set(mixedCreated.map(job=>job.asset_id)).size,2);
  assert.equal(new Set(mixedCreated.map(job=>job.upload_id)).size,2);
  const mapped=new Map(mixedCreated.map(job=>[job.source_url,job]));
  assert.equal(mapped.get(joyVideo.url)?.quality,'provider-default');
  assert.equal(mapped.get(fullVideo.url)?.quality,'1080');
  assert.ok(!mapped.has(fullOther.url));
  const mixedRepeat=await json(await userPost('/browse/transfers',mixedPayload),201);
  assert.deepEqual(mixedRepeat.jobs.map(job=>job.id).sort(),mixedCreated.map(job=>job.id).sort());
  const finalJobs=(await json(await page.request.get(origin+'/api/jobs'))).jobs;
  assert.equal(finalJobs.length,4);assert.equal(new Set(finalJobs.map(job=>job.asset_id)).size,4);
  await browseTab.click();
  await page.getByText('0 selected',{exact:true}).first().waitFor();
  await page.screenshot({path:'.runtime/site-browser-non-jav.png',fullPage:true});
  console.log('JoysPorn dynamic categories and Site default, FullPorn explicit qualities, mixed per-item transfers, original listing identities and 390px selection layout passed.');
  assert.deepEqual(errors,[]);
  console.log('Desktop and mobile browser layouts passed without runtime errors.');
}finally{await browser.close();}
