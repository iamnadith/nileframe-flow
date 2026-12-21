import assert from 'node:assert/strict';
import {createRequire} from 'node:module';

const origin=process.env.FLOW_TEST_URL;
assert.ok(origin&&/^http:\/\/127\.0\.0\.1:\d+$/.test(origin),'Requires an isolated loopback fixture.');
const {chromium}=createRequire(new URL('../.runtime/browser-tests/package.json',import.meta.url))('playwright-core');
const browser=await chromium.launch({channel:'chrome',headless:true});
let snapshot={supported:true,revision:1,groups:[{id:'group-a',label:'Fixture Group A',scope:'video',source:'custom',enabled:true},{id:'group-b',label:'Fixture Group B',scope:'video',source:'custom',enabled:true}],mappings:{director:'group-a',studio:'group-b'},version:1,sources:[{id:'director',label:'Director'},{id:'studio',label:'Studio'}]};
const putBodies=[];let conflictOnce=false,delayNext=false,mode='supported',pollBump=false;
try{
  const page=await browser.newPage({viewport:{width:1280,height:900},reducedMotion:'reduce'}),errors=[];
  page.setDefaultTimeout(15000);page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/*',async route=>{
    const request=route.request(),url=new URL(request.url());
    if(url.origin!==origin)return route.abort();
    if(!url.pathname.startsWith('/api/'))return route.continue();
    const path=url.pathname.slice(4);
    if(path==='/auth/status')return route.fulfill({json:{initialized:true,authenticated:true}});
    if(path==='/settings')return route.fulfill({json:{dashboard:'https://dashboard.example.test',callbackUrl:'https://flow.example.test/callback'}});
    if(path==='/connections')return route.fulfill({json:{connections:[{id:'fixture-connection',dashboard:'https://dashboard.example.test',name:'Synthetic connection',status:'ready'}],panels:[{id:'fixture-panel',connection_id:'fixture-connection',name:'Synthetic panel',origin:'https://panel.example.test',role:'admin',enabled:1}]}});
    if(path==='/overview')return route.fulfill({json:{counts:[],recent:[],workers:[],watchers:{total:0,enabled:0}}});
    if(path==='/panels/fixture-panel/metadata-groups'){
      if(request.method()==='GET'){
        if(pollBump){pollBump=false;snapshot={...snapshot,version:snapshot.version+1};}
        return route.fulfill({json:{...snapshot,supported:mode==='supported'}});
      }
      const body=request.postDataJSON();putBodies.push(body);
      if(delayNext){delayNext=false;await new Promise(resolve=>setTimeout(resolve,900));}
      if(conflictOnce){conflictOnce=false;snapshot={...snapshot,mappings:{...snapshot.mappings,studio:'group-a'},version:snapshot.version+1,revision:(snapshot.revision??0)+1};return route.fulfill({status:409,json:{error:'Stale fixture'}});}
      if(body.expectedVersion!==snapshot.version)return route.fulfill({status:409,json:{error:'Stale fixture'}});
      assert.equal(body.expectedVersion,snapshot.version,'PUT must use the captured settings version.');
      snapshot={...snapshot,mappings:{...body.mappings},version:snapshot.version+1};
      return route.fulfill({json:snapshot});
    }
    return route.fulfill({status:404,json:{error:'No synthetic fixture for '+path}});
  });
  await page.goto(origin+'/?view=connections');
  await page.getByRole('button',{name:'Metadata groups',exact:true}).click();
  let dialog=page.getByRole('dialog');
  await dialog.getByLabel('Studio',{exact:true}).waitFor();

  await dialog.getByLabel('Studio',{exact:true}).click();await page.getByRole('option',{name:'None',exact:true}).click();
  await dialog.getByRole('button',{name:'Save mappings',exact:true}).click();
  await page.waitForFunction(()=>true);
  assert.equal(Object.hasOwn(putBodies.at(-1).mappings,'studio'),false,'None must remove the source key.');
  console.log('None removes a mapping key from the saved payload.');

  await dialog.getByLabel('Director',{exact:true}).click();await page.getByRole('option',{name:'Fixture Group B',exact:true}).click();
  const capturedVersion=snapshot.version;
  pollBump=true;
  await page.waitForTimeout(10500);
  assert.ok(snapshot.version>capturedVersion,'The fixture version should change during polling.');
  await dialog.getByRole('button',{name:'Save mappings',exact:true}).click();
  await page.waitForTimeout(100);
  assert.equal(putBodies.at(-1).expectedVersion,capturedVersion,'Polling must not move the CAS version forward.');
  await dialog.getByRole('button',{name:'Review latest mappings',exact:true}).click();
  await dialog.getByRole('button',{name:'Save mappings',exact:true}).click();
  await page.waitForTimeout(100);
  console.log('Polling cannot advance the captured CAS baseline.');

  await dialog.getByLabel('Director',{exact:true}).click();await page.getByRole('option',{name:'Fixture Group A',exact:true}).click();
  conflictOnce=true;await dialog.getByRole('button',{name:'Save mappings',exact:true}).click();
  await dialog.getByRole('button',{name:'Review latest mappings',exact:true}).waitFor();
  await page.waitForTimeout(250);
  await dialog.getByRole('button',{name:'Review latest mappings',exact:true}).click();
  await dialog.getByRole('button',{name:'Save mappings',exact:true}).click();
  assert.equal(putBodies.at(-1).expectedVersion,snapshot.version-1,'Rebase must use the refreshed version as its new baseline.');
  assert.deepEqual(putBodies.at(-1).mappings,{director:'group-a',studio:'group-a'},'Rebase must preserve the user edit and latest untouched mapping.');
  console.log('409 keeps the draft and explicit rebase merges the refreshed untouched mapping.');

  await dialog.getByLabel('Studio',{exact:true}).click();await page.getByRole('option',{name:'Fixture Group B',exact:true}).click();
  delayNext=true;const delayed=dialog.getByRole('button',{name:'Save mappings',exact:true}).click();
  await page.waitForTimeout(100);await page.keyboard.press('Escape');
  await page.getByRole('button',{name:'Metadata groups',exact:true}).click();dialog=page.getByRole('dialog');
  await dialog.getByLabel('Director',{exact:true}).waitFor();
  await dialog.getByLabel('Director',{exact:true}).click();await page.getByRole('option',{name:'Fixture Group B',exact:true}).click();
  assert.equal(await dialog.getByRole('button',{name:'Save mappings',exact:true}).isDisabled(),false,'A reopened dialog must clear pending state from a late request.');
  await delayed;await page.waitForTimeout(100);
  assert.equal(await dialog.getByLabel('Director',{exact:true}).innerText(),'Fixture Group B','Late save response must not clear the reopened draft.');
  console.log('Closing and reopening makes late save responses inert.');

  mode='unsupported';await page.keyboard.press('Escape');
  await page.getByRole('button',{name:'Metadata groups',exact:true}).click();dialog=page.getByRole('dialog');
  await dialog.getByText('This Panel does not support metadata group mapping. You can disable existing mappings.').waitFor();
  await dialog.getByRole('button',{name:'Disable existing mappings',exact:true}).click();
  assert.deepEqual(putBodies.at(-1).mappings,{});
  console.log('Unsupported panel can disable existing mappings with an empty map.');

  mode='supported';await page.keyboard.press('Escape');await page.setViewportSize({width:390,height:844});
  await page.getByRole('button',{name:'Metadata groups',exact:true}).click();dialog=page.getByRole('dialog');
  await dialog.getByLabel('Director',{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390,'Mobile dialog/card must not overflow the viewport.');
  assert.deepEqual(errors,[]);
  await page.screenshot({path:'.runtime/group-mappings-mobile.png',fullPage:true});
  console.log('Mobile dialog/card fits without horizontal overflow or browser errors.');
}finally{await browser.close();}
