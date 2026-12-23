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
  // The audit uses generated fixture metadata and never loads a source site.
  await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
  const userPost=(path,data)=>page.request.post(origin+'/api'+path,{data,headers:{origin}});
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
  const sample=(title,suffix)=>({title,url:'https://jable.tv/videos/browser-'+suffix+'/',thumbnail:'',duration:'02:00',referenceCode:'ABC-001'});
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
  assert.deepEqual(catalog.sites.map(site=>site.id).sort(),['Hanime1','Huangguo','JableTV','MissAV','SupJav']);
  assert.equal(catalog.workerReady,true);
  await page.getByRole('combobox',{name:'Site',exact:true}).click();
  for(const site of catalog.sites)await page.getByRole('option',{name:site.name,exact:true}).waitFor();
  await page.keyboard.press('Escape');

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
  console.log('All sites are available and selections survive pagination.');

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
    {pageId:first.id,videoId:first.items.find(item=>item.url===alpha.url).id},
    {pageId:second.id,videoId:second.items.find(item=>item.url===gamma.url).id},
  ]};
  const repeated=await json(await userPost('/browse/transfers',selection),201);
  assert.deepEqual(repeated.jobs.map(job=>job.id).sort(),created.map(job=>job.id).sort());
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
  assert.deepEqual(errors,[]);
  console.log('Desktop and mobile browser layouts passed without runtime errors.');
}finally{await browser.close();}
