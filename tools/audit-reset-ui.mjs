import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const origin=process.env.FLOW_TEST_URL;
assert.match(origin??'',/^http:\/\/127\.0\.0\.1:\d+$/);
const {chromium}=createRequire(new URL('../.runtime/browser-tests/package.json',import.meta.url))('playwright-core');
const browser=await chromium.launch({channel:'chrome',headless:true});
try{
  const page=await browser.newPage({viewport:{width:390,height:844},reducedMotion:'reduce'}),requests=[],errors=[];
  let initialized=true,refuse=true;
  page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/*',async route=>{
    const request=route.request(),url=new URL(request.url());if(url.origin!==origin)return route.abort();
    if(!url.pathname.startsWith('/api/'))return route.continue();
    if(url.pathname==='/api/settings/reset'){
      const body=request.postDataJSON();requests.push(body);
      if(refuse)return route.fulfill({status:409,json:{error:'Stop active workers before clearing Flow.'}});
      if(body.mode==='factory')initialized=false;
      return route.fulfill({json:{cleared:true,setupRequired:!initialized}});
    }
    const fixtures={
      '/api/auth/status':{initialized,authenticated:initialized},
      '/api/settings':{dashboard:'https://hub.example.test',callbackUrl:'https://flow.example.test/api/connect/callback'},
      '/api/connections':{connections:[],panels:[]},'/api/overview':{counts:[],recent:[],workers:[],watchers:{total:0,enabled:0}},'/api/jobs':{jobs:[]},
    };
    return route.fulfill({json:fixtures[url.pathname]??{}});
  });
  await page.goto(origin+'/?view=settings');
  await page.getByRole('button',{name:'Clear workspace data',exact:true}).click();
  let dialog=page.getByRole('dialog');
  await dialog.getByLabel('Administrator password').fill('harmless-ui-fixture-password');
  await dialog.getByLabel('Type CLEAR FLOW DATA').fill('wrong phrase');
  assert.equal(await dialog.getByRole('button',{name:'Confirm reset',exact:true}).isDisabled(),true);
  await dialog.getByRole('button',{name:'Cancel',exact:true}).click();assert.equal(requests.length,0);
  await page.getByRole('button',{name:'Factory reset',exact:true}).click();dialog=page.getByRole('dialog');
  await dialog.getByLabel('Administrator password').fill('harmless-ui-fixture-password');
  await dialog.getByLabel('Type FACTORY RESET FLOW').fill('FACTORY RESET FLOW');
  await dialog.getByRole('button',{name:'Confirm reset',exact:true}).click();
  await dialog.getByText('Stop active workers before clearing Flow.',{exact:true}).waitFor();
  assert.equal(requests.length,1);assert.equal(requests[0].mode,'factory');
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390);
  refuse=false;await dialog.getByRole('button',{name:'Confirm reset',exact:true}).click();
  await page.getByRole('heading',{name:'Set up your workspace',exact:true}).waitFor();
  assert.equal(requests.length,2);assert.equal(requests[1].confirmation,'FACTORY RESET FLOW');assert.deepEqual(errors,[]);
  console.log('Reset dialog requires typed confirmation, Cancel never posts, busy refusal preserves the dialog, and factory success returns to setup; mobile fits.');
}finally{await browser.close();}
