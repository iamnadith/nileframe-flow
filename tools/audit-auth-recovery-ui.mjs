import assert from 'node:assert/strict';
import {createRequire} from 'node:module';

const origin=process.env.FLOW_TEST_URL;
assert.ok(origin&&/^http:\/\/127\.0\.0\.1:\d+$/.test(origin),'Requires an isolated loopback preview.');
const {chromium}=createRequire(new URL('../.runtime/browser-tests/package.json',import.meta.url))('playwright-core');
const browser=await chromium.launch({channel:'chrome',headless:true});
try{
  const page=await browser.newPage({viewport:{width:900,height:800},reducedMotion:'reduce'});
  page.setDefaultTimeout(30000);page.setDefaultNavigationTimeout(120000);
  const errors=[];let reads=0,firstReadAt=0,documentReads=0,recovering=false;
  page.on('pageerror',error=>errors.push(error.message));
  page.on('request',request=>{const url=new URL(request.url());if(url.origin===origin&&url.pathname==='/'&&request.isNavigationRequest())documentReads++;});
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.origin!==origin)return route.abort();
    if(!url.pathname.startsWith('/api/'))return route.continue();
    assert.equal(route.request().method(),'GET','This audit must never write or attempt login.');
    if(url.pathname==='/api/auth/status'){
      reads++;
      // Keep the backend down until Retry so development Strict Mode can abort
      // and reissue its initial effect without accidentally consuming the fault.
      if(!recovering){firstReadAt=Date.now();await new Promise(resolve=>setTimeout(resolve,8000));return route.fulfill({status:503,json:{error:'Database temporarily unavailable. Please retry.'}});}
      return route.fulfill({json:{initialized:true,authenticated:false}});
    }
    return route.fulfill({status:404,json:{error:'No synthetic fixture for '+url.pathname}});
  });
  await page.goto(origin);
  const alert=page.getByRole('alert');
  await alert.getByText('Database temporarily unavailable. Please retry.',{exact:true}).waitFor();
  const failedAfter=Date.now()-firstReadAt;
  assert.ok(failedAfter>=7800&&failedAfter<15000,'A bounded backend failure must leave Checking access and show Retry.');
  assert.equal(await page.getByLabel('Username',{exact:true}).count(),0);
  const readsBeforeRetry=reads;recovering=true;
  await alert.getByRole('button',{name:'Retry',exact:true}).click();
  await page.getByText('Sign in to Flow',{exact:true}).waitFor();
  assert.equal(await page.getByLabel('Username',{exact:true}).isVisible(),true);
  assert.equal(await page.getByLabel('Password',{exact:true}).isVisible(),true);
  assert.equal(await page.getByText('Database temporarily unavailable. Please retry.',{exact:true}).count(),0);
  assert.equal(await page.getByText('Checking access',{exact:true}).count(),0);
  assert.ok(reads>readsBeforeRetry);
  assert.equal(documentReads,1,'Retry must recover in place without another document load.');
  assert.deepEqual(errors,[]);
  console.log('Authentication status failure after '+failedAfter+'ms leaves Checking access and shows Retry; successful retry renders sign-in without reload or login attempts.');
}finally{await browser.close();}
