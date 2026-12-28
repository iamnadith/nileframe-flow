import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
const origin=process.env.FLOW_TEST_URL;
assert.match(origin??'',/^http:\/\/127\.0\.0\.1:\d+$/);
const {chromium}=createRequire(new URL('../.runtime/browser-tests/package.json',import.meta.url))('playwright-core');
const browser=await chromium.launch({channel:'chrome',headless:true});
try{
  const page=await browser.newPage({viewport:{width:1366,height:940},reducedMotion:'reduce'}),errors=[];
  page.setDefaultTimeout(20000);page.on('pageerror',error=>errors.push(error.message));
  const screenshots=new URL('../.runtime/watcher-configurations-ui/',import.meta.url);await mkdir(screenshots,{recursive:true});
  await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
  await page.goto(origin);
  await page.getByLabel('Installation key').waitFor();
  {
    await page.getByLabel('Installation key').fill(process.env.FLOW_TEST_SETUP_KEY);
    await page.getByLabel('Username').fill('watcher-admin');await page.getByLabel('Password',{exact:true}).fill('fixture-watcher-password');
    await page.getByLabel('Confirm password').fill('fixture-watcher-password');
    await Promise.all([page.waitForResponse(response=>new URL(response.url()).pathname==='/api/setup'&&response.status()===200),page.getByRole('button',{name:'Create administrator',exact:true}).click()]);
  }
  const preset=await page.request.post(origin+'/api/metadata-mappings',{headers:{origin},data:{name:'Watcher JAV fixture',panelId:'fixture-panel',system:'jav',platforms:['jav'],providers:['javtrailers'],mappings:[{source:'title',target:'title',platform:'common'}],groupCatalogRevision:null}});
  assert.equal(preset.status(),201,await preset.text());
  await page.goto(origin+'/?view=watchers');
  await page.getByRole('button',{name:'New watcher',exact:true}).click();
  let dialog=page.getByRole('dialog',{name:'New watcher',exact:true});
  await dialog.getByLabel('Name',{exact:true}).fill('Two platform watcher');
  await dialog.getByLabel('Destination panel',{exact:true}).selectOption('fixture-panel');
  await dialog.getByRole('checkbox',{name:'JableTV',exact:true}).check();
  await dialog.getByRole('checkbox',{name:'MissAV',exact:true}).check();
  for(const provider of ['JableTV','MissAV']){
    await dialog.locator('#source-mapping-'+provider).click();await page.getByRole('option',{name:/Watcher JAV fixture/}).click();
    await dialog.locator('#category-mode-'+provider).selectOption('all');
  }
  await dialog.locator('#category-mode-JableTV').selectOption('selected');
  await dialog.getByLabel('Search JableTV categories').fill('BDSM');
  await dialog.getByRole('checkbox',{name:'BDSM',exact:true}).check();
  await dialog.getByLabel('Search JableTV categories').fill('No results fixture');
  await dialog.getByText(/No categories match/).waitFor();
  await dialog.getByLabel('Search JableTV categories').fill('BDSM');assert.ok(await dialog.getByRole('checkbox',{name:'BDSM',exact:true}).isChecked());
  await dialog.getByLabel('Quality',{exact:true}).selectOption('720');
  await page.setViewportSize({width:390,height:940});assert.ok(await dialog.evaluate(element=>element.scrollWidth<=element.clientWidth+1));
  await page.screenshot({path:fileURLToPath(new URL('editor-390.png',screenshots)),fullPage:false});
  await dialog.getByRole('button',{name:'Save watcher',exact:true}).click();await page.getByRole('dialog').waitFor({state:'hidden'});
  const read=async()=>{const response=await page.request.get(origin+'/api/watcher-configurations');assert.equal(response.status(),200);return response.json();};
  let saved=(await read()).configurations.find(row=>row.name==='Two platform watcher');assert.ok(saved);assert.equal(saved.settings.sites.length,2);assert.equal(saved.settings.quality,'720');
  const original=saved.targets.find(row=>row.provider==='JableTV');assert.ok(original);assert.equal(saved.enabled,0);
  let card=page.getByRole('article').filter({has:page.getByRole('heading',{name:'Two platform watcher',exact:true})});
  assert.ok(await card.getByRole('button',{name:'Scan now',exact:true}).isDisabled());
  await card.getByRole('button',{name:'Edit',exact:true}).click();dialog=page.getByRole('dialog',{name:'Edit watcher',exact:true});
  await dialog.getByLabel('Name',{exact:true}).fill('Edited watcher');await dialog.getByLabel('Scan interval (minutes)').fill('60');
  await dialog.getByRole('button',{name:'Save watcher',exact:true}).click();await page.getByRole('dialog').waitFor({state:'hidden'});
  saved=(await read()).configurations.find(row=>row.name==='Edited watcher');assert.equal(saved.settings.intervalMinutes,60);
  assert.equal(saved.targets.find(row=>row.provider==='JableTV').watcherId,original.watcherId);assert.equal(saved.targets.find(row=>row.provider==='JableTV').baseline,original.baseline);
  card=page.getByRole('article').filter({has:page.getByRole('heading',{name:'Edited watcher',exact:true})});
  await card.getByRole('button',{name:'Start',exact:true}).click();await card.getByRole('button',{name:'Stop',exact:true}).waitFor();
  await card.getByRole('button',{name:'Stop',exact:true}).click();await card.getByRole('button',{name:'Start',exact:true}).waitFor();
  for(const width of [390,768,1366]){await page.setViewportSize({width,height:940});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));await page.screenshot({path:fileURLToPath(new URL('list-'+width+'.png',screenshots)),fullPage:false});}
  assert.deepEqual(errors,[]);console.log('PASS watcher multi-platform create/edit, independent All/selected categories, search retains selections, preset choice, stable child identity/baseline, start/stop and responsive layout.');
}finally{await browser.close();}
