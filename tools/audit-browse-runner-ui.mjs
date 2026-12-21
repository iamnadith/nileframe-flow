import assert from 'node:assert/strict';
import {createRequire} from 'node:module';

const origin=process.env.FLOW_TEST_URL;
assert.ok(origin&&/^http:\/\/127\.0\.0\.1:\d+$/.test(origin),'Requires an isolated loopback preview.');
const {chromium}=createRequire(new URL('../.runtime/browser-tests/package.json',import.meta.url))('playwright-core');
const browser=await chromium.launch({channel:'chrome',headless:true});
let state='offline',unavailable=false,canStart=true,message='',starts=0,releaseStart;
const startGate=new Promise(resolve=>{releaseStart=resolve;});
const status=()=>({state,idleSeconds:3600,canStart:canStart&&state==='offline',message,...(state==='running'?{runUrl:'https://github.com/fixture/flow-worker/actions/runs/123'}:{})});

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
    else if(path==='/connections')json={connections:[],panels:[]};
    else if(path==='/overview')json={counts:[],recent:[],workers:[],watchers:{total:0,enabled:0}};
    else if(path==='/jobs')json={jobs:[]};
    else if(path==='/browse/runner'&&request.method()==='POST'){
      starts++;state='starting';await startGate;json={...status(),message:'Browsing worker requested.'};
    }else if(path==='/browse/runner'){
      if(unavailable)return route.fulfill({status:503,json:{error:'Fixture runner status unavailable'}});
      json=status();
    }else if(path==='/browse/catalog')json={sites:[{id:'JableTV',name:'Sample site',groups:[{id:'main',name:'Browse',targets:[{id:'latest',name:'Latest'}]}]}],workerReady:true};
    else if(path==='/browse/pages')json={page:{provider:'JableTV',category:'latest',query:'',page:1,offset:0,id:'fixture-page',status:'ready',items:[{id:'fixture-video',url:'https://jable.tv/videos/abc-001/',title:'Safe fixture item',thumbnail:'',duration:'02:00',referenceCode:'ABC-001'}],hasNext:false,nextOffset:null,error:null,updatedAt:1}};
    else return route.fulfill({status:404,json:{error:'No synthetic fixture for '+path}});
    return route.fulfill({json});
  });

  await page.goto(origin+'/?view=transfers');
  const runner=page.getByRole('region',{name:'Browsing worker',exact:true});
  await runner.getByText('Offline',{exact:true}).waitFor();
  await runner.getByText(/stops after 1 hour without browsing/).waitFor();
  const start=runner.getByRole('button',{name:'Start browsing worker',exact:true});
  assert.equal(await start.isDisabled(),false);
  await start.click();
  const starting=runner.getByRole('button',{name:'Starting browsing worker',exact:true});
  assert.equal(await starting.isDisabled(),true);
  await starting.evaluate(element=>{element.click();element.click();});
  assert.equal(starts,1,'A pending start must never submit twice.');
  releaseStart();
  await runner.getByText('Starting',{exact:true}).waitFor();
  console.log('Offline runner has manual Start; starting state disables duplicate dispatch requests and explains the inactivity timeout.');

  await page.getByRole('button',{name:'Load videos',exact:true}).click();
  const selected=page.getByRole('checkbox',{name:'Select Safe fixture item',exact:true});
  await selected.click();
  state='running';
  await runner.getByText('Running',{exact:true}).waitFor();
  assert.equal(await runner.getByRole('button',{name:'Browsing worker active',exact:true}).isDisabled(),true);
  assert.equal(await runner.getByRole('link',{name:'View runner',exact:true}).getAttribute('href'),'https://github.com/fixture/flow-worker/actions/runs/123');
  assert.equal(starts,1);
  console.log('Polling shows the running session and its exact GitHub run; browsing keeps the selected cached video.');

  unavailable=true;
  await runner.getByText('Browsing worker unavailable',{exact:true}).waitFor();
  await runner.getByText(/Cached videos and your current selection are preserved/).waitFor();
  assert.equal(await selected.getAttribute('aria-checked'),'true');
  await page.getByText('Safe fixture item',{exact:true}).first().waitFor();
  unavailable=false;state='offline';
  await runner.getByRole('button',{name:'Retry runner status',exact:true}).click();
  await runner.getByText('Offline',{exact:true}).waitFor();
  assert.equal(await runner.getByRole('button',{name:'Start browsing worker',exact:true}).isDisabled(),false);
  assert.equal(await selected.getAttribute('aria-checked'),'true');
  assert.equal(starts,1);
  canStart=false;message='All available worker slots are busy. Browsing will start when capacity frees.';
  await runner.getByText(message,{exact:true}).waitFor();
  assert.equal(await runner.getByRole('button',{name:'Start browsing worker',exact:true}).isDisabled(),true);
  assert.equal(await runner.getByText(/Connect and sync a GitHub account/).count(),0,'Server capacity messages must not be replaced with an unrelated account setup warning.');
  assert.equal(await selected.getAttribute('aria-checked'),'true');
  canStart=true;message='';
  await runner.getByText('Start a runner, or browse a page to start one automatically.',{exact:true}).waitFor();
  assert.equal(await runner.getByRole('button',{name:'Start browsing worker',exact:true}).isDisabled(),false);
  assert.equal(starts,1);
  console.log('Server capacity messages are shown accurately, with no extra start request or lost selection.');
  await page.screenshot({path:'.runtime/browse-runner.png',fullPage:true});
  await page.setViewportSize({width:390,height:844});
  await page.waitForTimeout(250);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390);
  await page.screenshot({path:'.runtime/browse-runner-mobile.png',fullPage:true});
  assert.deepEqual(errors,[]);
  console.log('Status failure preserves cached videos and selections; Retry restores controls with no extra dispatch or mobile overflow.');
}finally{await browser.close();}
