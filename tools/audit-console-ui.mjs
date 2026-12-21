import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {createRequire} from 'node:module';

const origin=process.env.FLOW_TEST_URL;
assert.ok(origin&&/^http:\/\/127\.0\.0\.1:\d+$/.test(origin),'Requires an isolated loopback fixture.');
const {chromium}=createRequire(new URL('../.runtime/browser-tests/package.json',import.meta.url))('playwright-core');
const browser=await chromium.launch({channel:'chrome',headless:true});
await mkdir('.runtime/console-ui',{recursive:true});
const views=['overview','transfers','watchers','metadata','library','workers','connections','settings'];
const names={overview:'Overview',transfers:'Transfers',watchers:'Watchers',metadata:'Metadata',library:'Library',workers:'Workers',connections:'Connections',settings:'Settings'};
const job={id:'11111111-1111-4111-8111-111111111111',asset_id:'22222222-2222-4222-8222-222222222222',upload_id:'33333333-3333-4333-8333-333333333333',title:'Synthetic release 001',reference_code:'SAMPLE-001',source_url:'https://source.example.test/video/1',quality:'highest',panel_id:'fixture-panel',status:'queued',stage:'queued',bytes:0,total_bytes:1200,media_id:null,metadata_status:'review',error:null,updated_at:1};
const actor={id:'fixture-actor',kind:'performer',provider:'javdb',sourceId:'actor-1',name:'Synthetic performer',aliases:['Fixture Alias'],movieCount:1,englishAvailable:true};
const movie={referenceCode:'SAMPLE-001',title:'Synthetic release 001',assetCount:1,performers:[actor],studio:{id:'fixture-studio',kind:'studio',provider:'javdb',sourceId:'studio-1',name:'Synthetic studio',aliases:[],movieCount:1},projectData:{cast:[{name:'Synthetic performer',originalNames:['Fixture name'],aliases:[],englishAvailable:true,sources:[]}],castSummary:{count:1,englishNames:1,needsIdentityReview:false}}};
let fixture='populated',authState='authenticated';
const errors=[];

async function mock(page){
  page.on('pageerror',error=>errors.push(error.message));
  page.on('console',message=>{if(message.type()==='error')errors.push(message.text());});
  await page.route('**/*',async route=>{
    const request=route.request(),url=new URL(request.url());
    if(url.origin!==origin)return route.abort();
    if(!url.pathname.startsWith('/api/'))return route.continue();
    const path=url.pathname.slice(4),has=fixture==='populated';let json={};
    if(path==='/auth/status'&&authState==='error')return route.fulfill({status:503,json:{error:'Synthetic workspace unavailable'}});
    if(path==='/auth/status')json={initialized:authState!=='setup',authenticated:authState==='authenticated'};
    else if(path==='/settings')json={dashboard:'https://dashboard.fixture.test',callbackUrl:'https://flow.fixture.test/api/callback'};
    else if(path==='/connections')json=has?{connections:[{id:'fixture-connection',dashboard:'https://dashboard.fixture.test',name:'Synthetic dashboard',status:'ready'}],panels:[{id:'fixture-panel',connection_id:'fixture-connection',name:'Synthetic Media Panel',origin:'https://panel.fixture.test',role:'admin',enabled:1}]}:{connections:[],panels:[]};
    else if(path==='/overview')json=has?{counts:[{status:'queued',total:1,bytes:0,uploaded_bytes:0},{status:'completed',total:2,bytes:2048,uploaded_bytes:2048}],recent:[job],workers:[{id:'fixture-account',login:'fixture-runner',repository:'fixture/flow',state:'ready',enabled:1}],watchers:{total:1,enabled:1}}:{counts:[],recent:[],workers:[],watchers:{total:0,enabled:0}};
    else if(path==='/jobs')json={jobs:has?[job]:[]};
    else if(path==='/watchers')json={watchers:has?[{id:'fixture-watcher',name:'JableTV latest',provider:'JableTV',category:'latest',enabled:1,baseline:1766000000,last_scan:1766100000,next_scan:1766200000,panel_id:'fixture-panel',interval_minutes:1440}]:[]};
    else if(path==='/github/accounts')json=has?{configured:true,retiring:0,accounts:[{id:'fixture-account',login:'fixture-runner',repository:'fixture/flow',state:'ready',enabled:1,max_workers:2,visibility:'public',runs:[{id:'42',status:'completed',url:'https://github.com/fixture/flow/actions/runs/42'}],last_error:null,checked_at:1766100000}]}:{configured:true,retiring:0,accounts:[]};
    else if(path==='/browse/runner')json={state:'offline',idleSeconds:0,canStart:true};
    else if(path==='/browse/catalog')json={workerReady:true,sites:has?[{id:'JableTV',name:'JableTV',groups:[{id:'latest',name:'Browse',targets:[{id:'latest',name:'Latest videos'}]}]}]:[]};
    else if(path==='/browse/pages'&&request.method()==='POST'){
      const body=request.postDataJSON();json={page:{...body,id:'fixture-page',status:'ready',items:has?[{id:'video-1',url:'https://source.example.test/video/1',title:'Synthetic release 001',thumbnail:'',duration:'12:00',referenceCode:'SAMPLE-001'}]:[],hasNext:false,nextOffset:null,error:null,updatedAt:1}};
    }else if(path==='/library')json={counts:has?{movies:1,assets:1,performers:1,entities:2}:{movies:0,assets:0,performers:0,entities:0},movies:has?[movie]:[],entities:has?[actor,movie.studio]:[],hasMore:false};
    else if(path.startsWith('/library/movies/'))json={movie,entities:[actor,movie.studio],assets:[]};
    else if(path.startsWith('/library/entities/'))json={entity:actor,movies:[movie],assets:[]};
    else if(path==='/login'||path==='/setup')return route.fulfill({status:401,json:{error:'Synthetic credentials rejected'}});
    else if(path==='/logout'||path==='/github/refresh')json={ok:true};
    else if(path.startsWith('/panels/')&&path.endsWith('/metadata-groups'))json={supported:true,revision:1,groups:[{id:'group-a',label:'Fixture group',scope:'video',source:'custom'}],mappings:{},version:1,sources:[{id:'director',label:'Director'}]};
    else return route.fulfill({status:404,json:{error:'No synthetic fixture for '+path}});
    return route.fulfill({json});
  });
}

try{
  const context=await browser.newContext({viewport:{width:1440,height:960},reducedMotion:'reduce'});
  const page=await context.newPage();await mock(page);page.setDefaultTimeout(12000);
  async function openView(view){await page.goto(origin+'/?view='+view);await page.getByRole('heading',{level:1,name:names[view],exact:true}).waitFor();}
  async function settled(view,mode){
    if(view==='overview'){await page.getByRole('region',{name:'Workspace totals'}).waitFor();await page.getByText(mode==='populated'?'Synthetic release 001':'No transfers to show',{exact:mode!=='populated'}).first().waitFor();}
    if(view==='transfers'){await page.getByRole('heading',{name:'Source catalog',exact:true}).waitFor();if(mode==='populated'){await page.getByRole('button',{name:'Load videos',exact:true}).click();await page.getByText('Synthetic release 001',{exact:true}).first().waitFor();}else await page.getByText('No source page loaded',{exact:true}).waitFor();}
    if(view==='watchers')await page.getByText(mode==='populated'?'JableTV latest':'No watchers yet.',{exact:true}).waitFor();
    if(view==='metadata')await page.getByText(mode==='populated'?'Synthetic release 001':'No transfers yet. Add a reference code to begin metadata review.',{exact:true}).waitFor();
    if(view==='library')await page.getByText(mode==='populated'?'Synthetic release 001':'No matching library records',{exact:true}).waitFor();
    if(view==='workers')await page.getByText(mode==='populated'?'fixture-runner':'No GitHub accounts connected.',{exact:true}).first().waitFor({state:'attached'});
    if(view==='connections')await page.getByText(mode==='populated'?'Synthetic Media Panel':'No connected dashboard',{exact:true}).waitFor();
    if(view==='settings')await page.getByText('Connectivity',{exact:true}).waitFor();
  }
  if(process.env.FLOW_CONSOLE_INTERACTIONS_ONLY!=='1'){
  for(const mode of ['populated','empty']){
    fixture=mode;
    for(const viewport of [{name:'desktop',width:1440,height:960},{name:'mobile',width:390,height:844}]){
      await page.setViewportSize({width:viewport.width,height:viewport.height});
      for(const view of views){
        await openView(view);
        await settled(view,mode);
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),viewport.width,`${view} ${mode} ${viewport.name} must not overflow.`);
        await page.screenshot({path:`.runtime/console-ui/${view}-${mode}-${viewport.name}.png`,fullPage:true});
      }
    }
  }
  fixture='populated';await page.setViewportSize({width:1440,height:960});
  for(const view of views){await openView(view);await settled(view,'populated');const toggle=page.getByRole('button',{name:'Use dark theme',exact:true});if(await toggle.count())await toggle.click();await page.waitForFunction(()=>document.documentElement.classList.contains('dark'));await page.screenshot({path:`.runtime/console-ui/${view}-dark-desktop.png`,fullPage:true});}
  }
  await page.goto(origin+'/?view=overview');await page.getByRole('heading',{level:1,name:'Overview'}).waitFor();await page.keyboard.press('Control+k');const command=page.getByRole('dialog',{name:'Quick navigation'});await command.waitFor({state:'visible'});const commandInput=page.locator('[data-slot="command-input"]');await commandInput.fill('Connections');await page.getByRole('option',{name:/Connections/}).click();assert.equal(new URL(page.url()).searchParams.get('view'),'connections');await page.goBack();await page.getByRole('heading',{level:1,name:'Overview'}).waitFor();await page.keyboard.press('Control+k');await command.waitFor({state:'visible'});await page.keyboard.press('Escape');
  await page.setViewportSize({width:390,height:844});await page.goto(origin+'/?view=overview');await page.locator('[data-sidebar="trigger"]').click();await page.getByRole('link',{name:'Workers',exact:true}).click();await page.getByRole('heading',{level:1,name:'Workers'}).waitFor();assert.equal(new URL(page.url()).searchParams.get('view'),'workers');await page.locator('[data-sidebar="sidebar"]').waitFor({state:'detached'});
  await page.getByRole('button',{name:'New transfer',exact:true}).click();const transfer=page.getByRole('dialog');await transfer.getByLabel('Video URL',{exact:true}).waitFor();await transfer.getByRole('button',{name:'Local file',exact:true}).click();await transfer.getByLabel('Video file',{exact:true}).waitFor();await transfer.getByRole('button',{name:'Video URL',exact:true}).click();await transfer.getByLabel('Video URL',{exact:true}).waitFor();await page.keyboard.press('Escape');
  assert.deepEqual(errors,[],'Authenticated console fixtures must not produce browser errors.');
  console.log('Captured all eight populated/empty views at desktop and mobile, plus dark desktop views. Ctrl+K, URL navigation/back, mobile sidebar close, and transfer source switching passed.');

  const states=[['setup','setup'],['error','workspace-error'],['login','signin-error']];
  for(const [state,label] of states){authState=state;fixture='empty';const auth=await context.newPage();await mock(auth);auth.setDefaultTimeout(12000);await auth.goto(origin+'/');
    if(state==='setup'){await auth.getByRole('heading',{name:'Set up your workspace'}).waitFor();await auth.screenshot({path:`.runtime/console-ui/${label}.png`,fullPage:true});}
    else if(state==='error'){await auth.getByText('Workspace unavailable',{exact:true}).waitFor();await auth.screenshot({path:`.runtime/console-ui/${label}.png`,fullPage:true});}
    else {await auth.getByRole('heading',{name:'Sign in to Flow'}).waitFor();await auth.getByLabel('Username').fill('fixture-admin');await auth.getByRole('textbox',{name:'Password',exact:true}).fill('Harmless-fixture-password-123!');await auth.getByRole('button',{name:'Sign in'}).click();await auth.getByText('Synthetic credentials rejected',{exact:true}).waitFor();await auth.screenshot({path:`.runtime/console-ui/${label}.png`,fullPage:true});}
    await auth.close();
  }
  console.log('Setup, sign-in rejection, and workspace error states rendered with harmless fixtures.');
}finally{await browser.close();}
