import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {connect,database} from '../src/server/database';
import {app} from '../src/server/index';
import {digest,now} from '../src/server/security';
import type {Env} from '../src/server/types';
import {browseRunnerState} from '../src/server/browse-runtime';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';

test('remote verification is authenticated, isolated, bounded and clears browser images',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL);
  const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='verify_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
  const db=database(url.href),migrations=connect(url.href);
  t.after(async()=>{await db.close();await migrations.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await migrations`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())await migrations.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  const env={DB:db,ENCRYPTION_KEY:'a'.repeat(64),PUBLIC_ORIGIN:'https://flow.example.test'} as Env;
  const session='s'.repeat(43),browser='b'.repeat(43),other='o'.repeat(43),transfer='t'.repeat(43);
  await db.prepare('INSERT INTO sessions(hash,expires_at) VALUES(?,?)').bind(await digest(session),now()+1000).run();
  await db.prepare("INSERT INTO accounts(id,login,token,enabled,state,updated_at) VALUES('flow:server','Server','',1,'ready',?)").bind(now()).run();
  for(const [token,run,purpose] of [[browser,'browser-run','browse'],[other,'other-run','browse'],[transfer,'transfer-run','transfer']])await db.prepare("INSERT INTO worker_credentials(hash,account_id,run_id,purpose,expires_at,last_seen) VALUES(?,'flow:server',?,?,?,?)").bind(await digest(token),run,purpose,now()+1000,now()).run();
  const call=(path:string,data?:unknown,token?:string,signed=false,origin=env.PUBLIC_ORIGIN)=>app.request('/api'+path,{method:data?'POST':'GET',headers:{...(signed?{cookie:'__Host-nileframe-flow='+session}:{}),...(token?{authorization:'Bearer '+token}:{}),...(data?{'content-type':'application/json',origin}:{})},body:data?JSON.stringify(data):undefined},env);
  const body=async(response:Response,status=200)=>{const value=await response.json();assert.equal(response.status,status,JSON.stringify(value));return value;};
  const pageId=crypto.randomUUID(),claim='c'.repeat(43);
  await db.prepare("INSERT INTO source_pages(id,cache_key,provider,category,page_number,status,account_id,run_id,claim_hash,lease_until,created_at,updated_at) VALUES(?,?,'HQPorner','feed:latest',1,'running','flow:server','browser-run',?,?,?,?)")
    .bind(pageId,crypto.randomUUID(),await digest(claim),now()+60,now(),now()).run();
  await t.test('browser heartbeats extend only the exact live claim and verification tables have RLS',async()=>{
    const stale=now()-120;
    await db.prepare('UPDATE worker_credentials SET last_seen=?').bind(stale).run();
    const secure=await db.prepare("SELECT bool_and(relrowsecurity) AS enabled FROM pg_class WHERE oid IN ('browser_verifications'::regclass,'browser_verification_inputs'::regclass)").first('enabled');assert.equal(secure,true);
    await body(await call('/worker/browse/'+pageId+'/heartbeat',{claimToken:claim},other),409);
    await body(await call('/worker/browse/'+pageId+'/heartbeat',{claimToken:'x'.repeat(43)},browser),409);
    assert.equal(Number(await db.prepare('SELECT last_seen FROM worker_credentials WHERE hash=?').bind(await digest(browser)).first('last_seen')),stale);
    await body(await call('/worker/browse/'+pageId+'/heartbeat',{claimToken:claim},browser));
    assert.ok(Number(await db.prepare('SELECT last_seen FROM worker_credentials WHERE hash=?').bind(await digest(browser)).first('last_seen'))>=now()-2);
    assert.equal(Number(await db.prepare('SELECT last_seen FROM worker_credentials WHERE hash=?').bind(await digest(other)).first('last_seen')),stale);
    assert.equal((await browseRunnerState(env)).state,'running');
    assert.ok(Number(await db.prepare('SELECT lease_until FROM source_pages WHERE id=?').bind(pageId).first('lease_until'))>=now()+175);
    await db.prepare('UPDATE source_pages SET lease_until=? WHERE id=?').bind(now()-1,pageId).run();
    await body(await call('/worker/browse/'+pageId+'/heartbeat',{claimToken:claim},browser),409);
    await db.prepare('UPDATE source_pages SET lease_until=? WHERE id=?').bind(now()+60,pageId).run();
  });
  await t.test('operator session and same-origin mutations are required',async()=>{
    await body(await call('/verification'),401);
    await body(await call('/verification',undefined,browser),401);
    await body(await call('/verification/'+crypto.randomUUID()+'/cancel',{},undefined,true,'https://untrusted.example'),403);
  });
  const opened=await body(await call('/worker/verification/open',{provider:'JoysPorn'},browser));
  await t.test('a waiting verification is visible in local browser status',async()=>{
    const status=await browseRunnerState(env);
    assert.equal(status.state,'verification');assert.equal(status.verificationId,opened.id);
    assert.match(status.message,/verify JoysPorn/);assert.equal(status.canStart,false);
  });
  const frame={image:'/9j/2Q==',width:1280,height:720,ack:0};
  await t.test('browse and transfer workers can open their own viewer; frames never appear in the list',async()=>{
    const second=await body(await call('/worker/verification/open',{provider:'RexPorn'},transfer));
    assert.notEqual(second.id,opened.id);
    await body(await call('/worker/verification/'+opened.id+'/frame',frame,other)).then(value=>assert.equal(value.active,false));
    const pushed=await body(await call('/worker/verification/'+opened.id+'/frame',frame,browser));assert.equal(pushed.active,true);
    const list=await body(await call('/verification',undefined,undefined,true));assert.equal(list.sessions.length,2);assert.equal(list.sessions[0].frame,undefined);
  });
  await t.test('only recent viewed frames accept bounded operator input and the owning worker receives it',async()=>{
    await body(await call('/verification/'+opened.id+'/input',{kind:'click',frameVersion:1,x:10,y:10},undefined,true),409);
    const view=await body(await call('/verification/'+opened.id,undefined,undefined,true));assert.equal(view.session.frame,frame.image);
    await body(await call('/verification/'+opened.id+'/input',{kind:'click',frameVersion:1,x:1280,y:10},undefined,true),409);
    await body(await call('/verification/'+opened.id+'/input',{kind:'key',frameVersion:1,key:'Control+L'},undefined,true),400);
    await body(await call('/verification/'+opened.id+'/input',{kind:'click',frameVersion:1,x:10,y:10},undefined,true));
    const pushed=await body(await call('/worker/verification/'+opened.id+'/frame',frame,browser));assert.equal(pushed.inputs.length,1);assert.equal(pushed.inputs[0].x,10);
    assert.ok(Number(pushed.inputs[0].created_at)>=now()-15,'Accepted input carries its original server timestamp across new frames');
    const ack=Number(pushed.inputs[0].id);
    const drained=await body(await call('/worker/verification/'+opened.id+'/frame',{...frame,ack},browser));assert.equal(drained.inputs.length,0);
    assert.equal(drained.frameVersion,1,'Identical pixels do not age the displayed frame');
    for(let n=0;n<3;n++)await body(await call('/worker/verification/'+opened.id+'/frame',{...frame,ack},browser));
    for(let n=0;n<4;n++)await body(await call('/worker/verification/'+opened.id+'/frame',{...frame,image:Buffer.from([255,216,255,n]).toString('base64'),ack},browser));
    await body(await call('/verification/'+opened.id+'/input',{kind:'click',frameVersion:2,x:10,y:10},undefined,true),409);
    await body(await call('/verification/'+opened.id+'/input',{kind:'click',frameVersion:1,x:10,y:10},undefined,true));
    const queued=await body(await call('/worker/verification/'+opened.id+'/events',{ack:0},browser));
    await body(await call('/worker/verification/'+opened.id+'/events',{ack:Number(queued.inputs.at(-1).id)},browser));
    await db.prepare('UPDATE browser_verification_views SET viewed_at=? WHERE verification_id=?').bind(now()-16,opened.id).run();
    await body(await call('/verification/'+opened.id+'/input',{kind:'click',frameVersion:1,x:10,y:10},undefined,true),409);
  });
  await t.test('pointer input polls are owner-fenced and leave room for clicks without uploading another image',async()=>{
    const view=await body(await call('/verification/'+opened.id,undefined,undefined,true));
    const version=view.session.frame_version;
    const unchanged=await body(await call('/verification/'+opened.id+'?since='+version,undefined,undefined,true));
    assert.equal(unchanged.session.frame,null);
    assert.equal(unchanged.session.frame_version,version);
    await body(await call('/verification/'+opened.id+'/input',{kind:'move',frameVersion:version,x:1280,y:10},undefined,true),409);
    for(let n=0;n<12;n++)await body(await call('/verification/'+opened.id+'/input',{kind:'move',frameVersion:version,x:20+n,y:30},undefined,true));
    await body(await call('/verification/'+opened.id+'/input',{kind:'move',frameVersion:version,x:100,y:30},undefined,true),409);
    await body(await call('/verification/'+opened.id+'/input',{kind:'click',frameVersion:version,x:40,y:50},undefined,true));
    assert.equal((await body(await call('/worker/verification/'+opened.id+'/events',{ack:100000},other))).active,false);
    const polled=await body(await call('/worker/verification/'+opened.id+'/events',{ack:0},browser));
    assert.equal(polled.inputs.length,13);assert.equal(polled.inputs[0].kind,'move');assert.equal(polled.inputs.at(-1).kind,'click');
    assert.equal(polled.frameVersion,version);assert.equal(polled.image,undefined);
    assert.ok(Number(polled.inputs[0].created_at)>=now()-15);
    const drained=await body(await call('/worker/verification/'+opened.id+'/events',{ack:Number(polled.inputs.at(-1).id)},browser));
    assert.equal(drained.inputs.length,0);assert.equal(drained.frameVersion,version);
  });
  await t.test('completion is owner-fenced and deletes the image',async()=>{
    await body(await call('/worker/verification/'+opened.id+'/close',{completed:true},other));
    assert.equal(await db.prepare('SELECT state FROM browser_verifications WHERE id=?').bind(opened.id).first('state'),'waiting');
    await body(await call('/worker/verification/'+opened.id+'/close',{completed:true},browser));
    const view=await body(await call('/verification/'+opened.id,undefined,undefined,true));assert.equal(view.session,null);assert.equal(view.state,'completed');
    assert.equal(await db.prepare('SELECT frame FROM browser_verifications WHERE id=?').bind(opened.id).first('frame'),null);
  });
  await t.test('cancelled and expired requests clear images and stop accepting frames',async()=>{
    const pending=await body(await call('/worker/verification/open',{provider:'FullPorn'},browser));
    await body(await call('/worker/verification/'+pending.id+'/frame',frame,browser));
    await body(await call('/verification/'+pending.id+'/cancel',{},undefined,true));
    assert.equal((await body(await call('/worker/verification/'+pending.id+'/frame',frame,browser))).active,false);
    assert.equal((await body(await call('/verification/'+pending.id,undefined,undefined,true))).state,'cancelled');
    await db.prepare("UPDATE browser_verifications SET state='waiting',expires_at=?,frame=? WHERE id=?").bind(now()-1,frame.image,pending.id).run();
    await body(await call('/verification',undefined,undefined,true));
    assert.equal(await db.prepare('SELECT frame FROM browser_verifications WHERE id=?').bind(pending.id).first('frame'),null);
    assert.equal((await body(await call('/verification/'+pending.id,undefined,undefined,true))).state,'expired');
  });
  await t.test('remote Chrome tab streams only to signed-in operators and ends on completion',async()=>{
    const {id}=await body(await call('/worker/verification/open',{provider:'LocalFixture'},browser));
    const path='/verification/'+id;
    assert.equal((await call(path+'/desktop')).status,401);
    await body(await call('/worker'+path+'/frame',frame,browser));
    const response=await call(path+'/desktop',undefined,undefined,true);
    assert.match(response.headers.get('content-type')??'',/text\/event-stream/);
    const reader=response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer='';
    async function next(){
      while(!buffer.includes('\n\n')){
        const {done,value}=await reader.read();assert.equal(done,false);buffer+=value;
      }
      const end=buffer.indexOf('\n\n'),message=buffer.slice(0,end);
      buffer=buffer.slice(end+2);return message;
    }
    try{
      const first=await next();
      assert.match(first,/event: display/);assert.ok(first.includes(frame.image));
      await body(await call(path+'/input',{kind:'click',x:10,y:15,frameVersion:1},undefined,true));
      const updated=await body(await call('/worker'+path+'/frame',{...frame,image:'/9j/AA=='},browser));
      assert.equal(updated.inputs[0].kind,'click');
      assert.ok((await next()).includes('/9j/AA=='));
      await body(await call('/worker'+path+'/close',{completed:true},browser));
      assert.match(await next(),/event: ended\ndata: completed/);
      assert.ok((await reader.read()).done);
    }finally{await reader.cancel();}
  });
  await t.test('manual desktop requests have one owner and do not require a listing',async()=>{
    await body(await call('/browse/runner',{desktop:true},undefined,true));
    const claim=async()=>body(await app.request('/api/worker/browse/claim',{method:'POST',headers:{authorization:'Bearer '+browser,'content-type':'application/json','X-Flow-Console':'1'},body:'{}'},env));
    const results=await Promise.all([claim(),claim()]);
    assert.equal(results.filter(r=>r.desktop).length,1);
    assert.equal((await claim()).desktop,undefined);
  });
  await t.test('a real worker browser resumes after operator input through the API', {skip:!process.env.FLOW_VERIFICATION_TEST_PYTHON},async()=>{
    const server=createServer(async(req,res)=>{
      if(req.url==='/fixture'){
        res.setHeader('Content-Type','text/html');
        res.end(`<title>Verification fixture</title><h1>Local verification</h1><form id="challenge-form" class="cf-chl-fixture"><script>window.fixtureMoves=[];addEventListener('message',e=>{if(e.data?.type==='move')window.fixtureMoves.push(e.data);if(e.data==='fixture-ready'){document.title='Fixture ready';document.body.innerHTML='<h1>Fixture ready</h1>';}})</script><iframe sandbox="allow-scripts" src="/fixture/control" style="position:absolute;left:0;top:0;width:640px;height:360px;border:0"></iframe></form>`);return;
      }
      if(req.url==='/fixture/control'){
        res.setHeader('Content-Type','text/html');
        res.end(`<input type="checkbox" aria-label="Finish local test" style="position:absolute;left:20px;top:20px;width:80px;height:60px;margin:0" onchange="attempt(this)"><script>let attempts=0;function attempt(box){if(++attempts<3){box.checked=false;document.body.style.background=attempts===1?'#eee':'#ddd';console.log('[Cloudflare Turnstile] Error: 600010.');return;}parent.postMessage('fixture-ready','*')}addEventListener('mousemove',e=>parent.postMessage({type:'move',x:e.clientX,y:e.clientY},'*'))</script>`);return;
      }
      const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(chunk);
      const response=await app.request(env.PUBLIC_ORIGIN+req.url,{method:req.method,headers:req.headers as Record<string,string>,body:chunks.length?Buffer.concat(chunks):undefined},env);
      res.writeHead(response.status,Object.fromEntries(response.headers));res.end(await response.text());
    });
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const port=(server.address() as {port:number}).port;
    const script=`import sys,json,importlib.util,time
from playwright.sync_api import sync_playwright
config=json.load(sys.stdin)
s=importlib.util.spec_from_file_location('w','workers/flow-worker.py');w=importlib.util.module_from_spec(s);s.loader.exec_module(w)
try:
 with w._source_browser('LocalFixture',15000) as browser:
  page=browser['page']
  page.set_viewport_size({'width':640,'height':360})
  page.goto(config['origin']+'/fixture',wait_until='domcontentloaded',timeout=10000)
  page.frame_locator('iframe').locator('input[type=checkbox]').wait_for(state='visible',timeout=10000)
  worker=w.Worker(config['origin'],config['token'],'.runtime',allow_loopback=True,max_seconds=90)
  w._VERIFICATION.worker=worker
  result=w._manual_source_verification(page,'LocalFixture','h1',deadline=time.monotonic()+60)
  print(json.dumps({'completed':result,'title':page.title(),'observedMove':page.evaluate('window.fixtureMoves.some(p=>p.x===25&&p.y===50)')}),flush=True)
finally:w._finish_source_session()
`;
    const child=spawn(process.env.FLOW_VERIFICATION_TEST_PYTHON!,['-c',script],{cwd:process.cwd(),env:process.env,windowsHide:true,stdio:['pipe','pipe','pipe']});
    let output='',errors='';child.stdout.on('data',data=>output+=data);child.stderr.on('data',data=>errors+=data);
    const finished=new Promise<number|null>((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
    child.stdin.end(JSON.stringify({origin:'http://127.0.0.1:'+port,token:browser}));
    try{
      let active:ActiveFixture|undefined;
      for(let attempt=0;attempt<300&&!active;attempt++){
        const list=await body(await call('/verification',undefined,undefined,true));
        const pending=list.sessions.find((item:{provider:string})=>item.provider==='LocalFixture');
        if(pending){const image=await body(await call('/verification/'+pending.id,undefined,undefined,true));if(image.session?.frame)active=image.session;}
        if(!active)await delay(150);
      }
      assert.ok(active,'The actual worker must publish a browser frame. '+errors+output);
      await body(await call('/verification/'+active.id+'/input',{kind:'move',frameVersion:active.frame_version,x:25,y:50},undefined,true));
      for(let attempt=1;attempt<=3;attempt++){
        const version=active.frame_version;
        await body(await call('/verification/'+active.id+'/input',{kind:'click',frameVersion:version,x:60,y:45},undefined,true));
        if(attempt===3)break;
        for(let wait=0;wait<50&&active.frame_version===version;wait++){
          await delay(150);
          const updated=await body(await call('/verification/'+active.id+'?since='+version,undefined,undefined,true));
          assert.ok(updated.session,'The worker must keep the same verification session after a retryable error');
          if(updated.session.frame){
            assert.equal(updated.session.id,active.id);
            active.frame_version=updated.session.frame_version;
          }
        }
        assert.ok(active.frame_version>version);
        const feedback=await body(await call('/verification/'+active.id+'?since='+active.frame_version,undefined,undefined,true));
        assert.equal(feedback.session.delivered_count,attempt);
        assert.equal(feedback.session.widget_error,'600010');
      }
      const code=await Promise.race([finished,delay(15000).then(()=>{throw Error('The worker did not resume. Fixture output: '+output+'; fixture errors: '+errors);})]);
      assert.equal(code,0,errors);assert.match(output,/"completed": true/);assert.match(output,/Fixture ready/);assert.match(output,/"observedMove": true/);
      assert.equal(await db.prepare('SELECT frame FROM browser_verifications WHERE id=?').bind(active.id).first('frame'),null);
    }finally{if(child.exitCode===null)child.kill();await new Promise<void>(resolve=>server.close(()=>resolve()));}
  });
});
type ActiveFixture={id:string;frame_version:number};
