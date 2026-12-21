import {createRequire} from 'node:module';
import {randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
const {chromium}=createRequire(new URL('../.runtime/browser-tests/package.json',import.meta.url))('playwright-core');
const ffmpeg=createRequire(new URL('../../media-panel/package.json',import.meta.url))('ffmpeg-static');
const preview=JSON.parse(await readFile('.runtime/preview.json','utf8'));
if(!preview.sampleMode||preview.flow!=='http://127.0.0.1:8795')throw Error('Start the isolated sample audit with --keep.');
execFileSync(ffmpeg,['-loglevel','error','-y','-f','lavfi','-i','color=c=0x'+randomBytes(3).toString('hex')+':s=320x180:r=24','-t','1','-c:v','libx264','-pix_fmt','yuv420p','.runtime/browser.mp4'],{windowsHide:true});
import assert from 'node:assert/strict';
const browser=await chromium.launch({channel:'chrome',headless:true});
try{
const page=await browser.newPage({viewport:{width:1366,height:920}});
const errors=[];
page.on('pageerror',e=>errors.push(e.message));
page.setDefaultTimeout(30000);
await page.goto('http://127.0.0.1:8795/');
await page.getByLabel('Username').waitFor();
assert.equal(await page.getByText('Workers',{exact:true}).count(),0);
assert.equal((await page.request.get(preview.flow+'/api/github/accounts')).status(),401);
await page.screenshot({path:'.runtime/flow-login.png'});
await page.getByLabel('Username').fill('operator');
await page.getByLabel('Password',{exact:true}).fill('local-sample-password-only');
await page.getByRole('button',{name:'Sign in'}).click();
await page.getByRole('button',{name:'New transfer'}).first().waitFor();
console.log('Unlocked');
await page.getByText('Synthetic sample video',{exact:true}).first().waitFor();
await page.evaluate(()=>document.fonts.ready);
await page.waitForTimeout(1200);
console.log('Font',await page.locator('body').evaluate(el=>getComputedStyle(el).fontFamily));
assert.equal(await page.locator('main').count(),1);

await page.screenshot({path:'.runtime/overview.png'});
// A broken proxy can return HTML instead of JSON. Other sections must remain usable.
await page.route('**/api/overview',r=>r.fulfill({status:502,contentType:'text/html',body:'<html>upstream failed</html>'}));
await page.getByRole('button',{name:'Refresh workspace'}).click();
await page.getByText('Refresh interrupted',{exact:true}).waitFor();
await page.getByText('Synthetic sample video',{exact:true}).first().waitFor();
for(const view of ['Transfers','Watchers','Metadata','Workers','Connections','Settings']){
 await page.getByText(view,{exact:true}).first().click();
 await page.getByRole('heading',{name:view,exact:true}).first().waitFor();
 const content={Transfers:'All transfers',Watchers:'Add a watcher',Metadata:'Reference & provenance',Connections:'Nileframe Dashboard',Settings:'Universal connectivity'};
 if(content[view])await page.getByText(content[view],{exact:true}).first().waitFor();
 if(view==='Workers'){
   await page.getByRole('button',{name:'Connect GitHub'}).waitFor();
   await page.getByText('local-sample-runner',{exact:true}).first().waitFor();
   const limit=page.getByLabel('Maximum workers for local-sample-runner');
   await limit.click();
   await page.getByRole('option',{name:'5',exact:true}).click();
   await page.waitForFunction(()=>document.querySelector('[aria-label="Maximum workers for local-sample-runner"]')?.textContent==='5');
   assert.equal(await page.locator('#github-token').count(),0);
   await page.screenshot({path:'.runtime/workers.png'});
   console.log('OAuth controls and worker limit verified');
   await page.route('**/api/github/accounts/*/provision',r=>r.fulfill({status:409,json:{error:'Fixture sync failed'}}));
   await page.route('**/api/github/accounts',r=>r.abort('failed'));
   await page.getByRole('button',{name:'Sync',exact:true}).click();
   await page.getByText('Fixture sync failed',{exact:true}).waitFor();
   await page.getByText('Worker refresh interrupted',{exact:true}).waitFor();
   await page.getByText('local-sample-runner',{exact:true}).first().waitFor();
   await page.unroute('**/api/github/accounts');
   await page.getByRole('button',{name:'Retry',exact:true}).click();
   await page.getByText('Worker refresh interrupted',{exact:true}).waitFor({state:'hidden'});
   await page.unroute('**/api/github/accounts/*/provision');
   console.log('Worker list retained across a failed sync and a transport failure');
 }
}
await page.getByRole('button',{name:'New transfer'}).first().click();
await page.getByRole('button',{name:'Local file'}).click();
await page.locator('input[type=file]').waitFor();
await page.locator('input[type=file]').setInputFiles('.runtime/browser.mp4');
await page.locator('#video-title').fill('Browser sample');
const result=page.waitForResponse(r=>r.url().endsWith('/completion')&&r.request().method()==='POST');
await page.getByRole('button',{name:'Upload file'}).click();
const completed=await result;
assert.equal(completed.status(),200);
console.log('Browser upload',await completed.text());
await page.getByRole('dialog').waitFor({state:'hidden'});
await page.getByText('Metadata',{exact:true}).first().click();
await page.getByRole('listitem').filter({hasText:'SAMPLE-001'}).getByRole('button',{name:'Review'}).click();
await page.getByText(/Panel edit preserved/).waitFor();
console.log('Conflict visible');
await page.keyboard.press('Escape');

await page.setViewportSize({width:390,height:844});
await page.waitForTimeout(600);
await page.getByText('SAMPLE-001',{exact:true}).first().scrollIntoViewIfNeeded();await page.screenshot({path:'.runtime/mobile.png'});
assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390);
await page.getByRole('button',{name:'Sign out',exact:true}).click();
await page.getByRole('button',{name:'Sign in',exact:true}).waitFor();
assert.equal((await page.request.get(preview.flow+'/api/jobs')).status(),401);
assert.equal(await page.getByText('New transfer',{exact:true}).count(),0);
console.log('Sign out revoked protected API access');
assert.deepEqual(errors,[]);
}finally{await browser.close();}
