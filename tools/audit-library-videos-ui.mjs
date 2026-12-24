import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const origin=process.env.FLOW_TEST_URL;
assert.ok(origin&&/^http:\/\/127\.0\.0\.1:\d+$/.test(origin),'Requires isolated loopback fixture');
const {chromium}=createRequire(new URL('../.runtime/browser-tests/package.json',import.meta.url))('playwright-core');
const browser=await chromium.launch({channel:'chrome',headless:true});
try{
 for(const width of [1440,390]){
  const page=await browser.newPage({viewport:{width,height:1000}}),errors=[],requests=[];
  page.on('pageerror',e=>errors.push(e.message));
  const video={jobId:'job-exact',assetId:'asset-exact',uploadId:'upload-exact',mediaId:'media-exact',panelId:'panel-exact',panelName:'My Media Panel',referenceCode:'ABC-001',title:'A source published title for the video library',performers:Array.from({length:32},(_,i)=>'Person '+i),tags:['Drama','Couple','Story','Documentary','POV','Costume'],studio:'Example Studio',releaseYear:2024,status:'completed',stage:'completed',metadataStatus:'synced',updatedAt:1};
  await page.route('**/api/**',async route=>{
   const url=new URL(route.request().url()),path=url.pathname.replace(/^\/api/,'');requests.push(url);
   if(path==='/auth/status')return route.fulfill({json:{initialized:true,authenticated:true}});
   if(path==='/connections')return route.fulfill({json:{connections:[],panels:[]}});
   if(path==='/library/videos')return route.fulfill({json:{videos:url.searchParams.get('q')==='missing'?[]:[video],total:url.searchParams.get('q')==='missing'?0:1,page:1,pageSize:30,facets:{tags:video.tags,performers:video.performers,studios:[video.studio],years:['2024'],panels:[{id:video.panelId,name:video.panelName}],statuses:['completed']}}});
   if(path==='/jobs/job-exact')return route.fulfill({json:{job:{id:video.jobId,asset_id:video.assetId,upload_id:video.uploadId,media_id:video.mediaId,title:video.title,status:'completed',stage:'completed',bytes:1,uploaded_bytes:1,total_bytes:1,updated_at:1,sha256:'a'.repeat(64)},events:[]}});
   return route.fulfill({status:404,json:{error:'No fixture for '+path}});
  });
  await page.goto(origin+'/?view=library');
  await page.getByRole('heading',{name:'Video library',exact:true}).waitFor();
  await page.locator('[data-library-asset="asset-exact"]').waitFor();
  assert.equal(await page.getByText('People and collections',{exact:true}).count(),0);
  await page.getByRole('button',{name:'+30 more',exact:true}).click();
  await page.getByRole('dialog').getByText('Person 31',{exact:true}).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('button',{name:'+2 tags',exact:true}).click();
  await page.getByRole('dialog').getByText('Costume',{exact:true}).waitFor();await page.keyboard.press('Escape');
  await page.locator('[data-library-asset]').getByRole('button',{name:'Drama',exact:true}).click();
  await page.waitForURL('**tag=Drama');
  await page.getByRole('button',{name:'Clear filters',exact:true}).click();
  await page.waitForURL(url=>!url.searchParams.has('tag'));
  await page.getByLabel('Find videos',{exact:true}).fill('missing');
  await page.getByRole('button',{name:'Search',exact:true}).click();
  await page.getByText('No matching videos',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Clear filters',exact:true}).click();
  await page.locator('[data-library-asset="asset-exact"]').waitFor();
  assert.ok(requests.some(url=>url.pathname==='/api/library/videos'&&url.searchParams.get('tag')==='Drama'));
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'No horizontal overflow at '+width);
  await page.screenshot({path:'.runtime/library-videos-'+width+'.png',fullPage:true});
  const traced=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/jobs/job-exact');
  await page.locator('[data-library-asset]').getByRole('button',{name:'Trace',exact:true}).click();await traced;
  assert.deepEqual(errors,[]);
  await page.close();
 }
 console.log('Video-first Library: desktop/mobile, full32cast, fulltags, filters/URL/reset, empty search, exactassettrace and no overflow pass.');
}finally{await browser.close();}
