import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {createServer as httpServer} from 'node:http';
import {createServer as tcpServer} from 'node:net';
import {once} from 'node:events';
import {mkdir,readdir,readFile,writeFile,copyFile,cp,access,unlink,realpath,symlink,rm} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..'),folder=join(root,'.runtime');
const dashboardRoot=resolve(process.env.FLOW_AUDIT_DASHBOARD_SOURCE||resolve(root,'../nileframe-dashboard')),panelRoot=join(folder,'media-panel');
const panelSource=resolve(process.env.FLOW_AUDIT_PANEL_SOURCE||resolve(root,'../media-panel'));
const panelBuild=process.env.FLOW_AUDIT_PANEL_BUILD?resolve(process.env.FLOW_AUDIT_PANEL_BUILD):null;
const dashboardRequire=createRequire(join(dashboardRoot,'package.json')),apiRequire=createRequire(join(root,'package.json'));
const {encode}=await import(pathToFileURL(dashboardRequire.resolve('next-auth/jwt')));
const secret=()=>randomBytes(32).toString('base64url'),hash=value=>createHash('sha256').update(value).digest('hex');
const results=[],children=[],databases=[],sockets=[];let storage;
const keep=process.argv.includes('--keep');
const migrationCount=(await readdir(join(root,'migrations'))).filter(name=>name.endsWith('.sql')).length;
await mkdir(folder,{recursive:true});
async function port(preferred=0){const probe=tcpServer().listen(preferred,'127.0.0.1');await once(probe,'listening');const value=probe.address().port;await new Promise(resolve=>probe.close(resolve));return value;}
// The storage gateway reads runtime settings during upload transactions.
// Use a real multi-connection PostgreSQL cluster for the HTTP audit.
const pgBin=process.env.FLOW_PG_BIN||join(folder,'pg-tools/node_modules/@embedded-postgres/windows-x64/native/bin');
const cluster=join(process.env.FLOW_AUDIT_CACHE||folder,'pg-'+randomUUID());
const clusterOwner=randomUUID();
let pgPort,pgPassword,started=false;
async function pgTool(name,args){
  if(name==='pg_ctl'){
    const proc=spawn(join(pgBin,process.platform==='win32'?'pg_ctl.exe':'pg_ctl'),args,{stdio:'ignore',windowsHide:true});
    const [code]=await once(proc,'exit');if(code!==0)throw Error('PostgreSQL control failed. Check the isolated cluster log.');
    return;
  }
  const command=processRun(name,join(pgBin,name+(process.platform==='win32'?'.exe':'')),args);
  if(await command.done!==0)throw Error(command.auditLog);
}
async function database(){
  const {Pool}=dashboardRequire('pg');
  if(!started){
    pgPort=await port();pgPassword=secret();
    const passwordFile=cluster+'.pw';
    await writeFile(passwordFile,pgPassword+'\n',{mode:0o600,flag:'wx'});
    try{await pgTool('initdb',['-D',cluster,'-U','sample','--auth=scram-sha-256','--pwfile='+passwordFile,'-E','UTF8','--locale=C','--no-sync']);}
    finally{await unlink(passwordFile);}
    await writeFile(join(cluster,'.flow-audit-owner'),clusterOwner,{flag:'wx'});
    await pgTool('pg_ctl',['-D',cluster,'-o','-h 127.0.0.1 -p '+pgPort+' -c shared_buffers=16MB -c max_connections=40','-l',join(cluster,'audit.log'),'-w','start']);
    started=true;
  }
  const base='postgres://sample:'+pgPassword+'@127.0.0.1:'+pgPort+'/';
  const name=['sample_hub','sample_panel','sample_flow'][databases.length];
  const admin=new Pool({connectionString:base+'postgres'});
  try{await admin.query('CREATE DATABASE '+name);}finally{await admin.end();}
  const url=base+name+'?sslmode=disable',pool=new Pool({connectionString:url,max:3});
  const db={query:(...args)=>pool.query(...args),exec:async sql=>[await pool.query(sql)].flat(),close:()=>pool.end()};
  databases.push(db);return {db,url};
}
function processRun(name,entry,args,options={}){
  const child=spawn(entry,args,{windowsHide:true,stdio:['ignore','pipe','pipe'],...options});children.push(child);child.auditLog='';
  const capture=chunk=>{child.auditLog=(child.auditLog+chunk).slice(-24000);if(process.env.FLOW_AUDIT_VERBOSE==='1')process.stdout.write('['+name+'] '+chunk);};child.stdout.on('data',capture);child.stderr.on('data',capture);
  child.done=once(child,'close').then(([code])=>code);return child;
}
function stopAuditTree(pid){
  const script=join(root,'tools/stop_audit_tree.py'),venvPython=resolve(root,'../UAV-Downloader/.venv/Scripts/python.exe');
  return spawn(existsSync(venvPython)?venvPython:'py',existsSync(venvPython)?[script,String(pid)]:['-3.12',script,String(pid)],{stdio:'ignore',windowsHide:true});
}
async function waitHttp(url,child){const end=Date.now()+300000;while(Date.now()<end){if(child?.exitCode!==null&&child?.exitCode!==undefined)throw Error(child.auditLog);try{const response=await fetch(url,{redirect:'manual',signal:AbortSignal.timeout(20000)});if(response.status<500)return response;}catch{}await new Promise(resolve=>setTimeout(resolve,500));}throw Error('Server did not become ready: '+url+'\n'+(child?.auditLog??''));}
async function expect(response,status){const text=await response.text();assert.equal(response.status,status,'Expected HTTP '+status+'; received '+response.status+' from '+new URL(response.url).pathname+'. '+text.slice(0,1000));return text?JSON.parse(text):null;}
async function scenario(name,run){const start=Date.now();await run();results.push({name,status:'passed',milliseconds:Date.now()-start});console.log('PASS '+name);}
async function cleanup(){
  for(const child of children)if(child.exitCode===null&&child.pid){
    // Only terminate descendants of a process launched by this audit. On
    // Windows, killing the shell alone leaves Next and its stdout open.
    if(process.platform==='win32'){
      const stop=stopAuditTree(child.pid);
      await once(stop,'exit');
    }else child.kill();
  }
  await Promise.all(children.map(child=>new Promise(resolve=>{
    const deadline=setTimeout(()=>{child.stdout?.destroy();child.stderr?.destroy();console.error('Audit child output did not close after shutdown.');resolve();},3000);
    child.done.then(()=>{clearTimeout(deadline);resolve();});
  })));
  if(storage)await new Promise(resolve=>storage.close(resolve));
  for(const socket of sockets)await socket.stop();
  for(const db of databases)await db.close();
  if(started){
    await pgTool('pg_ctl',['-D',cluster,'-m','fast','-w','stop']);
    if(!keep){
      const parent=await realpath(dirname(cluster)),target=await realpath(cluster);
      assert.ok(target.startsWith(parent+(process.platform==='win32'?'\\':'/')),'Disposable cluster must remain inside its configured audit cache.');
      assert.equal(await readFile(join(target,'.flow-audit-owner'),'utf8'),clusterOwner);
      let live=false;try{await access(join(target,'postmaster.pid'));live=true;}catch{}
      assert.equal(live,false,'An active database must never be removed.');
      const logs=join(folder,'retired-test-clusters');await mkdir(logs,{recursive:true});
      await copyFile(join(target,'audit.log'),join(logs,clusterOwner+'.log'));
      await rm(target,{recursive:true,maxRetries:10,retryDelay:250});
    }
  }
}
function formAction(html,values){const action=html.match(/name="(\$ACTION_ID_[^"]+)"/);assert.ok(action,'Expected a rendered native consent form');const form=new FormData();for(const [key,value] of Object.entries({...values,[action[1]]:''}))form.set(key,value);return form;}
if(process.argv.includes('--test-build')){
  try{
    const pg=await database();
    for(let i=0;i<(process.argv.includes('--once')?1:2);i++){
      const build=processRun('build',process.platform==='win32'?'cmd.exe':'pnpm',process.platform==='win32'?['/d','/c','pnpm build']:['build'],{cwd:root,env:{...process.env,DATABASE_URL:pg.url}});
      const code=await build.done;
      console.log(build.auditLog);
      assert.equal(code,0);
      assert.equal((await pg.db.query('SELECT * FROM flow_migrations')).rowCount,migrationCount);
    }
  }finally{await cleanup();}
}else if(process.argv.includes('--test-background-wake')){
  try{
    const pg=await database(),flowPort=await port(),origin='http://127.0.0.1:'+flowPort;
    const migrated=processRun('migrate',process.execPath,['--import','tsx','scripts/migrate.ts'],{cwd:root,env:{...process.env,DATABASE_URL:pg.url}});
    assert.equal(await migrated.done,0,migrated.auditLog);
    const job=randomUUID(),task=randomUUID(),proof={provider:'javtrailers',referenceCode:'WAKE-001',sourceUrl:'https://javtrailers.com/video/startup00001',fetchedAt:new Date().toISOString()};
    await pg.db.query("INSERT INTO flow_operator VALUES(1,'fixture','fixture-hash','fixture-salt')");
    await pg.db.query("INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('connection','https://hub.test','sample','Sample','unused',0)");
    await pg.db.query("INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('panel','connection','Panel','https://panel.test',$1,'admin')",[randomUUID()]);
    await pg.db.query("INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,reference_code,panel_id,status,stage,available_at,created_at,updated_at) VALUES($1,$2,$3,$1,'https://jable.tv/videos/startup-fixture/','highest','Source','WAKE-001','panel','queued','queued',0,0,0)",[job,randomUUID(),randomUUID()]);
    await pg.db.query("INSERT INTO metadata_tasks(id,job_id,status,require_review,created_at) VALUES($1,$2,'review',1,0)",[task,job]);
    await pg.db.query("INSERT INTO metadata_candidates(id,job_id,provider,reference_code,data,provenance,created_at) VALUES($1,$2,'javtrailers','WAKE-001',$3,$4,1)",[randomUUID(),job,JSON.stringify({patch:{referenceCode:'WAKE-001',title:'Verified startup title'},projectData:{presentation:{language:'en',formatVersion:7}}}),JSON.stringify({referenceCode:proof,title:proof})]);
    const server=processRun('flow-startup',process.execPath,[apiRequire.resolve('next/dist/bin/next'),'start','--hostname','127.0.0.1','--port',String(flowPort)],{cwd:root,env:{...process.env,NODE_ENV:'production',DATABASE_URL:pg.url,PUBLIC_ORIGIN:origin,SETUP_KEY:secret(),ENCRYPTION_KEY:randomBytes(32).toString('hex'),ALLOW_LOOPBACK:'true',GITHUB_CLIENT_ID:'',GITHUB_CLIENT_SECRET:'',NILEFRAME_DASHBOARD_URL:''}});
    const deadline=Date.now()+90000;let version=0;
    while(Date.now()<deadline){
      if(server.exitCode!==null&&server.exitCode!==undefined)throw Error(server.auditLog);
      version=Number((await pg.db.query('SELECT metadata_version FROM jobs WHERE id=$1',[job])).rows[0].metadata_version);
      if(version===1)break;
      await new Promise(resolve=>setTimeout(resolve,500));
    }
    assert.equal(version,1,server.auditLog);
    assert.equal((await pg.db.query('SELECT status FROM metadata_tasks WHERE id=$1',[task])).rows[0].status,'approved');
    assert.equal((await pg.db.query('SELECT count(*)::int n FROM dispatches')).rows[0].n,0,'No configured accounts means no runner dispatch.');
    console.log('PASS Compiled startup promoted exact saved metadata without any HTTP request, browser, or operator session.');
    assert.equal((await fetch(origin+'/api/jobs')).status,401,'Background work must not weaken API login protection.');
    assert.equal((await fetch(origin+'/api/health')).status,200);
    console.log('PASS Runtime API remains protected and healthy after the startup wake.');
  }finally{await cleanup();}
}else if(['--test-watcher-configurations-ui','--test-source-details-ui','--test-transfer-config-ui','--test-library-videos-ui','--test-reset-ui','--test-site-browser','--test-metadata-ui','--test-console-ui','--test-group-mappings-ui','--test-panel-access-ui','--test-browse-runner-ui','--test-auth-recovery-ui'].some(flag=>process.argv.includes(flag))){
  try{
    const pg=await database(),flowPort=await port(),flowOrigin='http://127.0.0.1:'+flowPort;
    const migrate=processRun('migrate',process.execPath,['--import','tsx','scripts/migrate.ts'],{cwd:root,env:{...process.env,DATABASE_URL:pg.url}});
    assert.equal(await migrate.done,0,migrate.auditLog);
    const accountId=randomUUID(),connectionId=randomUUID(),token=secret(),key=secret(),encryptionSecret=randomBytes(32).toString('hex');
    const time=Math.floor(Date.now()/1000);
    const mappingUi=process.argv.includes('--test-watcher-configurations-ui')||process.argv.includes('--test-transfer-config-ui')||process.argv.includes('--test-source-details-ui');
    let panelOrigin='https://panel.example.test',connectionTokens='fixture-token';
    if(mappingUi){
      const fixturePort=await port();panelOrigin='http://127.0.0.1:'+fixturePort;
      storage=httpServer((request,response)=>{
        const path=new URL(request.url,panelOrigin).pathname;
        if(path!=='/api/v1/integrations/capabilities'&&request.headers.authorization!=='Bearer fixture-mapping-access'){response.writeHead(401);return response.end();}
        response.setHeader('Content-Type','application/json');
        if(path==='/api/v1/integrations/capabilities'){response.end(JSON.stringify({metadataFields:['title','semanticDescription','performers','tags','categories','studio','referenceCode']}));return;}
        if(path==='/api/v1/integrations/groups'){response.end(JSON.stringify({revision:0,groups:[]}));return;}
        response.writeHead(404);response.end(JSON.stringify({error:'Not supported by this fixture.'}));
      }).listen(fixturePort,'127.0.0.1');await once(storage,'listening');
      const fixtureKey=await crypto.subtle.importKey('raw',Buffer.from(encryptionSecret,'hex'),{name:'AES-GCM'},false,['encrypt']);
      const sealFixture=async(value,purpose)=>{const iv=randomBytes(12),data=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:new TextEncoder().encode(purpose)},fixtureKey,new TextEncoder().encode(JSON.stringify(value)));return iv.toString('base64')+'.'+Buffer.from(data).toString('base64');};
      connectionTokens=await sealFixture({access_token:'fixture-mapping-access',expires_in:3600},'connection:'+connectionId);
      await pg.db.query('INSERT INTO settings(id,value,updated_at) VALUES(1,$1,$2)',[await sealFixture({dashboard:'https://hub.example.test',instanceId:randomUUID()},'settings'),time]);
    }
    await pg.db.query("INSERT INTO accounts(id,login,token,repository_id,state,updated_at) VALUES($1,'browse-fixture','fixture-token','fixture-repo','ready',$2)",[accountId,time]);
    await pg.db.query("INSERT INTO worker_credentials(hash,account_id,expires_at,purpose,run_id) VALUES($1,$2,$3,'browse','101')",[hash(token),accountId,time+21600]);
    await pg.db.query("INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES($1,'https://hub.example.test','fixture-operator','Fixture connection',$2,$3)",[connectionId,connectionTokens,time+3600]);
    await pg.db.query("INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('fixture-panel',$1,'Fixture Media Panel',$2,$3,'admin')",[connectionId,panelOrigin,randomUUID()]);
    const server=processRun('flow',process.execPath,[apiRequire.resolve('next/dist/bin/next'),'start','--hostname','127.0.0.1','--port',String(flowPort)],{cwd:root,env:{...process.env,NODE_ENV:'production',DATABASE_URL:pg.url,PUBLIC_ORIGIN:flowOrigin,SETUP_KEY:key,ENCRYPTION_KEY:encryptionSecret,ALLOW_LOOPBACK:'true',GITHUB_CLIENT_ID:'',GITHUB_CLIENT_SECRET:'',NILEFRAME_DASHBOARD_URL:''}});
    await waitHttp(flowOrigin+'/api/health',server);
    const {workerVersion}=await (await fetch(flowOrigin+'/api/health')).json();
    assert.match(workerVersion,/^[a-f0-9]{64}$/);
    await pg.db.query("UPDATE accounts SET workflow_sha='head',worker_version=$1,capacity_protocol=1,runner_slots=5 WHERE id=$2",[workerVersion,accountId]);
    await pg.db.query("INSERT INTO dispatches(id,account_id,state,run_id,purpose,created_at,updated_at,repository_id,slot,capacity_protocol,admission_sha,runner_slots) VALUES($1,$2,'observed','101','browse',$3,$3,'fixture-repo',1,1,'head',5)",[randomUUID(),accountId,time]);
    const metadataUi=process.argv.includes('--test-metadata-ui'),consoleUi=process.argv.includes('--test-console-ui'),groupMappingsUi=process.argv.includes('--test-group-mappings-ui'),panelAccessUi=process.argv.includes('--test-panel-access-ui');
    const script=process.argv.includes('--test-watcher-configurations-ui')?'watcher-configurations-ui':process.argv.includes('--test-source-details-ui')?'source-details-ui':process.argv.includes('--test-transfer-config-ui')?'transfer-config-ui':process.argv.includes('--test-library-videos-ui')?'library-videos-ui':process.argv.includes('--test-reset-ui')?'reset-ui':metadataUi?'metadata-ui':consoleUi?'console-ui':groupMappingsUi?'group-mappings-ui':panelAccessUi?'panel-access-ui':process.argv.includes('--test-browse-runner-ui')?'browse-runner-ui':process.argv.includes('--test-auth-recovery-ui')?'auth-recovery-ui':'site-browser';
    const check=processRun(script,process.execPath,['tools/audit-'+script+'.mjs'],{cwd:root,env:{...process.env,FLOW_TEST_URL:flowOrigin,FLOW_TEST_SETUP_KEY:key,FLOW_TEST_WORKER_TOKEN:token}});
    const code=await check.done;
    console.log(check.auditLog);
    if(code!==0&&server.auditLog)console.log(server.auditLog.slice(-4000));
    assert.equal(code,0,check.auditLog);
    if(script==='site-browser'){
      assert.equal((await pg.db.query('SELECT count(*)::int AS n FROM jobs')).rows[0].n,4);
      assert.equal((await pg.db.query('SELECT count(DISTINCT asset_id)::int AS n FROM jobs')).rows[0].n,4);
    }
  }finally{await cleanup();}
}else if(process.argv.includes('--test-worker-removal')){
  try{
    const pg=await database(),flowPort=await port(),flowOrigin='http://127.0.0.1:'+flowPort;
    const migrate=processRun('migrate',process.execPath,['--import','tsx','scripts/migrate.ts'],{cwd:root,env:{...process.env,DATABASE_URL:pg.url}});
    assert.equal(await migrate.done,0,migrate.auditLog);
    const fixtureId=randomUUID(),otherId=randomUUID(),token=secret();
    await pg.db.query("INSERT INTO accounts(id,login,token,updated_at) VALUES($1,'removal-fixture','fixture-token',0),($2,'keep-fixture','fixture-token',0)",[fixtureId,otherId]);
    await pg.db.query('INSERT INTO worker_credentials(hash,account_id,expires_at) VALUES($1,$2,$3)',[hash(token),fixtureId,Math.floor(Date.now()/1000)+3600]);
    const key=secret();
    const server=processRun('flow',process.execPath,[apiRequire.resolve('next/dist/bin/next'),'start','--hostname','127.0.0.1','--port',String(flowPort)],{cwd:root,env:{...process.env,NODE_ENV:'production',DATABASE_URL:pg.url,PUBLIC_ORIGIN:flowOrigin,SETUP_KEY:key,ENCRYPTION_KEY:randomBytes(32).toString('hex'),ALLOW_LOOPBACK:'true',GITHUB_CLIENT_ID:'',GITHUB_CLIENT_SECRET:'',NILEFRAME_DASHBOARD_URL:''}});
    await waitHttp(flowOrigin+'/api/health',server);
    const check=processRun('worker-removal-browser',process.execPath,['tools/audit-worker-removal.mjs'],{cwd:root,env:{...process.env,FLOW_TEST_URL:flowOrigin,FLOW_TEST_SETUP_KEY:key,FLOW_TEST_WORKER_TOKEN:token}});
    const code=await check.done;
    console.log(check.auditLog);
    assert.equal(code,0,check.auditLog);
    const row=(await pg.db.query('SELECT state,token,enabled FROM accounts WHERE id=$1',[fixtureId])).rows[0];
    assert.deepEqual(row,{state:'removed',token:'',enabled:'0'});
    assert.equal((await pg.db.query('SELECT * FROM worker_credentials WHERE account_id=$1',[fixtureId])).rowCount,0);
  }finally{await cleanup();}
}else if(['--test-transfer-source-settings','--test-transfer-deletions','--test-watcher-configurations','--test-metadata-mappings','--test-metadata-auto','--test-workflow-trust','--test-github-origin','--test-reset','--test-flow-email-auth','--test-api','--test-migrations','--test-library','--test-videos','--test-pool','--test-database','--test-progress','--test-metadata-sync','--test-panel-groups','--test-panel-access-recovery','--test-github-auth','--test-dashboard-refresh','--test-connection-recovery','--test-metadata-preferences'].some(flag=>process.argv.includes(flag))){
  try{
    const pg=await database();
    const entry=process.argv.includes('--test-flow-email-auth')?'test/flow-email-auth.test.ts':process.argv.includes('--test-transfer-source-settings')?'test/transfer-source-settings.test.ts':process.argv.includes('--test-transfer-deletions')?'test/transfer-deletions.test.ts':process.argv.includes('--test-watcher-configurations')?'test/watcher-configurations.test.ts':process.argv.includes('--test-metadata-mappings')?'test/metadata-mappings.test.ts':process.argv.includes('--test-metadata-auto')?'test/metadata-auto.test.ts':process.argv.includes('--test-workflow-trust')?'test/github-workflow-trust.test.ts':process.argv.includes('--test-github-origin')?'test/github-origin.test.ts':process.argv.includes('--test-metadata-preferences')?'test/metadata-preferences.test.ts':process.argv.includes('--test-videos')?'test/metadata-videos.test.ts':process.argv.includes('--test-connection-recovery')?'test/connection-recovery.test.ts':process.argv.includes('--test-dashboard-refresh')?'test/dashboard-refresh.test.ts':process.argv.includes('--test-github-auth')?'test/github-token-refresh.test.ts':process.argv.includes('--test-panel-access-recovery')?'test/panel-access-recovery.test.ts':process.argv.includes('--test-reset')?'test/workspace-reset.test.ts':process.argv.includes('--test-panel-groups')?'test/panel-groups.test.ts':process.argv.includes('--test-metadata-sync')?'test/metadata-sync.test.ts':process.argv.includes('--test-progress')?'test/transfer-progress.test.ts':process.argv.includes('--test-database')?'test/database-recovery.test.ts':process.argv.includes('--test-pool')?'test/github-pool.test.ts':process.argv.includes('--test-library')?'test/metadata-library.test.ts':process.argv.includes('--test-migrations')?'test/migrations.test.ts':'test/jobs.test.ts';
    const tests=processRun('tests',process.execPath,['--import','tsx','--test',entry],{cwd:root,env:{...process.env,TEST_DATABASE_URL:pg.url}});
    process.exitCode=await tests.done;
    console.log(tests.auditLog);
  }finally{await cleanup();}
}else try{
  await access(join(panelRoot,'.git'));
  // The detached worktree has no .env file. Only integration files are copied;
  // the other session's current playback changes remain in its own checkout.
  for(const path of ['src/integrations','src/processing','app/api/v1/integrations','app/integrations'])await cp(join(panelSource,path),join(panelRoot,path),{recursive:true,force:true});
  await copyFile(join(panelSource,'src/access/uploads/jobs.ts'),join(panelRoot,'src/access/uploads/jobs.ts'));
  await copyFile(join(panelSource,'src/access/config.ts'),join(panelRoot,'src/access/config.ts'));
  // Include the published identity allocator and its native registration paths,
  // rather than testing new receipts against pre-allocator upload helpers.
  for(const path of ['src/platforms/postgres.ts','src/db/migration.ts','src/media/query.ts','src/media/actions.ts',
    'src/admin/processing/server.ts','src/media/deletion.ts','workers/backend-orchestrator/src/integration-deletions.mjs',
    'workers/backend-orchestrator/src/media-identity.mjs','workers/backend-orchestrator/src/index.ts']){
    await mkdir(dirname(join(panelRoot,path)),{recursive:true});
    await copyFile(join(panelSource,path),join(panelRoot,path));
  }
  // Webpack also compiles instrumentation for edge. Keep the same Node-only
  // runtime check in a shape Webpack can eliminate before bundling sharp.
  const instrumentation=await readFile(join(panelSource,'instrumentation.ts'),'utf8');
  await writeFile(join(panelRoot,'instrumentation.ts'), instrumentation.replace("if (process.env.NEXT_RUNTIME !== 'nodejs') return;", "if (process.env.NEXT_RUNTIME === 'nodejs') {").trimEnd()+'\n}\n');
  const panelRequire=createRequire(join(panelRoot,'package.json'));
  const ffmpeg=process.env.FLOW_TEST_FFMPEG||panelRequire('ffmpeg-static');
  const ffprobe=process.env.FLOW_TEST_FFPROBE||panelRequire('ffprobe-static').path;
  const sampleFile=join(folder,'sample.mp4');
  const generator=processRun('sample-generator',ffmpeg,['-y','-f','lavfi','-i','color=c=0x377d69:s=320x180:r=24','-t','2','-c:v','libx264','-pix_fmt','yuv420p','-an','-movflags','+faststart',sampleFile]);
  assert.equal(await generator.done,0,generator.auditLog);
  const sample=await readFile(sampleFile),objects=new Map(),multipart=new Map();let puts=0;
  const storagePort=await port(panelBuild?3001:0),storageOrigin=`http://127.0.0.1:${storagePort}`;
  storage=httpServer(async(req,res)=>{try{
    const url=new URL(req.url,storageOrigin),send=(status,value,headers={})=>{res.writeHead(status,{'Content-Type':'application/json',...headers});res.end(JSON.stringify(value));};
    res.setHeader('Access-Control-Allow-Origin','http://127.0.0.1:8795');
    res.setHeader('Access-Control-Allow-Methods','GET, PUT, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers','Content-Type, Content-MD5');
    res.setHeader('Access-Control-Expose-Headers','ETag');
    if(req.method==='OPTIONS'){res.writeHead(204);return res.end();}
    const read=async()=>{const chunks=[];for await(const chunk of req)chunks.push(chunk);return Buffer.concat(chunks);};
    if(url.pathname==='/api/v1/files/download'){
      const key=url.searchParams.get('key');
      return objects.has(key)?send(200,{url:storageOrigin+'/files/sample/'+encodeURIComponent(key)}):send(404,{error:'Missing source'});
    }
    if(url.pathname.startsWith('/api/v1/storage/object/')){
      const key=decodeURIComponent(url.pathname.slice('/api/v1/storage/object/'.length));
      if(req.method==='HEAD'){res.writeHead(405);return res.end();}
      if(req.method==='PUT'){objects.set(key,await read());puts++;return send(200,{ok:true});}
      if(req.method==='DELETE'){objects.delete(key);return send(200,{ok:true});}
    }
    if(url.pathname==='/api/v1/storage/multipart'){
      const {action,key,uploadId,partNumber,parts}=JSON.parse((await read()).toString());
      if(action==='start'){const id=randomUUID();multipart.set(id,{key,parts:new Map()});return send(200,{uploadId:id});}
      const state=multipart.get(uploadId);
      if(!state||state.key!==key)return send(409,{error:'Upload mismatch'});
      if(action==='part')return send(200,{url:storageOrigin+'/part/'+uploadId+'/'+partNumber});
      if(action==='complete'){
        const chunks=parts.map(p=>state.parts.get(p.partNumber));
        if(chunks.some((chunk,i)=>!chunk||chunk.etag!==parts[i].etag))return send(409,{error:'Invalid part'});
        objects.set(key,Buffer.concat(chunks.map(chunk=>chunk.data)));
      }
      multipart.delete(uploadId);return send(200,{ok:true});
    }
    if(url.pathname.startsWith('/part/')&&req.method==='PUT'){
      const [,,id,part]=url.pathname.split('/'),data=await read(),etag='"'+createHash('md5').update(data).digest('hex')+'"';
      multipart.get(id).parts.set(Number(part),{data,etag});puts++;res.writeHead(200,{ETag:etag});return res.end();
    }
    if(url.pathname==='/sample.mp4'){res.writeHead(200,{'Content-Type':'video/mp4','Content-Length':sample.length});return res.end(sample);}
    if(url.pathname.startsWith('/put/')&&req.method==='PUT'){const chunks=[];for await(const chunk of req)chunks.push(chunk);const data=Buffer.concat(chunks),key=decodeURIComponent(url.pathname.slice(5));objects.set(key,data);puts++;res.writeHead(200,{ETag:'"'+createHash('md5').update(data).digest('hex')+'"'});return res.end();}
    if(url.pathname.startsWith('/api/v1/storage/presigned-url/'))return send(200,{url:storageOrigin+'/put/'+encodeURIComponent(decodeURIComponent(url.pathname.slice('/api/v1/storage/presigned-url/'.length)))});
    if(url.pathname==='/api/v1/storage/list')return send(200,{objects:[...objects].filter(([key])=>key.startsWith(url.searchParams.get('prefix')??'')).map(([fileName,data])=>({fileName,size:data.length,url:storageOrigin+'/files/sample/'+fileName,uploadedAt:new Date().toISOString()}))});
    if(url.pathname==='/api/v1/storage/finalize')return send(200,{ok:true});
    if(url.pathname.startsWith('/files/sample/')){const key=decodeURIComponent(url.pathname.slice('/files/sample/'.length)),data=objects.get(key);if(!data)return send(404,{error:'Not found'});res.writeHead(200,{'Content-Type':key.endsWith('.jpg')?'image/jpeg':'video/mp4','Content-Length':data.length});return res.end(data);}
    return send(404,{error:'Storage fixture endpoint not implemented',path:url.pathname});
  }catch{res.writeHead(500);res.end();}}).listen(storagePort,'127.0.0.1');await once(storage,'listening');
  const hub=await database(),panel=await database(),flow=await database();
  await scenario('Repeat PostgreSQL migrations and verify a single persisted version',async()=>{
    for(let i=0;i<2;i++){
      const migrate=processRun('migrate',process.execPath,['--import','tsx','scripts/migrate.ts'],{cwd:root,env:{...process.env,DATABASE_URL:flow.url}});
      assert.equal(await migrate.done,0,migrate.auditLog);
    }
    assert.equal((await flow.db.query('SELECT * FROM flow_migrations')).rowCount,migrationCount);
  });
  const hubPort=await port(),panelPort=await port(panelBuild?3000:0),flowPort=keep?8795:await port();
  const hubOrigin=`http://127.0.0.1:${hubPort}`,panelOrigin=`http://${panelBuild?'localhost':'127.0.0.1'}:${panelPort}`,flowOrigin=`http://127.0.0.1:${flowPort}`;
  const hubSecret=secret(),panelSecret=secret(),connector=secret(),processorSecret=secret(),installationId=randomUUID(),localId=randomUUID();
  const hubProcess=processRun('dashboard',process.execPath,[join(dashboardRoot,'.next/standalone/server.js')],{cwd:dashboardRoot,env:{...process.env,NODE_ENV:'production',HOSTNAME:'127.0.0.1',PORT:String(hubPort),DATABASE_URL:hub.url,AUTH_URL:hubOrigin,AUTH_SECRET:hubSecret,AUTH_GOOGLE_ID:'',AUTH_GOOGLE_SECRET:'',AUTH_RESEND_KEY:''}});
  await waitHttp(hubOrigin+'/setup',hubProcess);
  const subject='email:flow-system-sample',email='flow-sample@example.test';
  await hub.db.query(`INSERT INTO nileframe_access.directory_users(id,subject,email,name,email_verified) VALUES('flow-system-sample',$1,$2,'Sample administrator',now())`,[subject,email]);
  await hub.db.query('INSERT INTO nileframe_access.operators(subject) VALUES($1)',[subject]);
  await hub.db.query('INSERT INTO nileframe_access.installations(id,name,origin,credential_hash,last_sync) VALUES($1,$2,$3,$4,now())',[installationId,'Local sample Media Panel',panelOrigin,hash(connector)]);
  await hub.db.query(`INSERT INTO nileframe_access.members(installation_id,local_id,name,email,role,status,methods,mfa_required,email_verified) VALUES($1,$2,'Sample administrator',$3,'superadmin','active','{}',false,true)`,[installationId,localId,email]);
  const hubCookie='nileframe-dashboard.session-token='+await encode({secret:hubSecret,salt:'nileframe-dashboard.session-token',maxAge:3600,token:{sub:subject,email,sessionVersion:0}});
  const env={DATABASE_URL:flow.url,SETUP_KEY:'sample-local-installation-key-2026',ENCRYPTION_KEY:randomBytes(32).toString('hex'),PUBLIC_ORIGIN:flowOrigin,NILEFRAME_DASHBOARD_URL:hubOrigin,ALLOW_LOOPBACK:'true'};
  const flowProcess=processRun('flow',process.execPath,[apiRequire.resolve('next/dist/bin/next'),'start','--hostname','127.0.0.1','--port',String(flowPort)],{cwd:root,env:{...process.env,...env,NODE_ENV:'production'}});
  await waitHttp(flowOrigin+'/api/health',flowProcess);
  let flowCookie='';
  const flowCall=(path,data,method=data?'POST':'GET')=>fetch(flowOrigin+'/api'+path,{method,redirect:'manual',headers:{origin:flowOrigin,...(flowCookie?{cookie:flowCookie}:{}),...(data?{'Content-Type':'application/json'}:{})},body:data?JSON.stringify(data):undefined,signal:AbortSignal.timeout(60000)});
  await scenario('Flow unlock and environment-only Dashboard discovery',async()=>{const response=await flowCall('/setup',{key:env.SETUP_KEY,username:'operator',password:'local-sample-password-only'});await expect(response,200);flowCookie=response.headers.get('set-cookie').split(';')[0];assert.equal((await expect(await flowCall('/settings'),200)).dashboard,hubOrigin);});
  await scenario('Automatic project registration, real consent, and selected account connection',async()=>{
    const start=await flowCall('/connect/start');assert.equal(start.status,302);const target=new URL(start.headers.get('location'));assert.equal(target.pathname,'/applications/connect');
    const page=await fetch(target,{headers:{cookie:hubCookie}}),html=await page.text();assert.equal(page.status,200);
    const approved=await fetch(target,{method:'POST',redirect:'manual',headers:{cookie:hubCookie,origin:hubOrigin},body:formAction(html,{...Object.fromEntries(target.searchParams),decision:'approve',panelMode:'all'})});
    assert.equal(approved.status,303,(await approved.text()).slice(-1200));
    const callback=await fetch(approved.headers.get('location'),{redirect:'manual',headers:{cookie:flowCookie}});assert.equal(callback.status,302,await callback.text());
    const connections=await expect(await flowCall('/connections'),200);assert.equal(connections.panels.length,1);assert.equal(connections.panels[0].installation_id,installationId);
  });
  const connection=(await flow.db.query('SELECT * FROM connections')).rows[0],settingsRow=(await flow.db.query('SELECT value FROM settings WHERE id=1')).rows[0];
  const encryptionKey=await crypto.subtle.importKey('raw',Buffer.from(env.ENCRYPTION_KEY,'hex'),{name:'AES-GCM'},false,['decrypt']);
  async function decrypt(value,purpose){const [iv,data]=value.split('.');return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:Buffer.from(iv,'base64'),additionalData:new TextEncoder().encode(purpose)},encryptionKey,Buffer.from(data,'base64'))));}
  const tokens=await decrypt(connection.tokens,'connection:'+connection.id),clientSettings=await decrypt(settingsRow.value,'settings');
  const panelEnvironment={...process.env,NODE_PATH:join(panelRoot,'node_modules'),NODE_ENV:'development',NEXT_TELEMETRY_DISABLED:'1',DATABASE_URL:panel.url,POSTGRES_URL:panel.url,DISABLE_POSTGRES_SSL:'1',AUTH_URL:panelOrigin,AUTH_SECRET:panelSecret,NEXT_PUBLIC_DOMAIN:panelOrigin,
    AUTH_GOOGLE_ID:'',AUTH_GOOGLE_SECRET:'',RESEND_API_KEY:'',TEXTLK_API_TOKEN:'',AUTOMATION_API_SECRET:'',NILEFRAME_DASHBOARD_URL:hubOrigin,NILEFRAME_ACCESS_INSTALLATION_ID:installationId,NILEFRAME_ACCESS_CONNECTOR_KEY:connector,
    DRIVE_STORAGE_BASE_URL:storageOrigin+'/files',NEXT_PUBLIC_DRIVE_STORAGE_PROJECT_ID:'sample-project',NEXT_PUBLIC_DRIVE_STORAGE_BUCKET:'sample',DRIVE_STORAGE_API_KEY:'sample-storage-fixture-key',NEXT_PUBLIC_DRIVE_ENABLED:'1',NEXT_PUBLIC_R2_ENABLED:'0',
    BACKEND_PROCESSOR_SHARED_SECRET:processorSecret,MEDIA_PANEL_LOCAL_AUTH_BYPASS:'0',
    ...(panelBuild?{NILEFRAME_AUDIT_ALLOW_LOOPBACK:'1'}:{})};
  const {createStore}=panelRequire('./configuration/store.cjs');
  const store=createStore(async(sql,values)=>{const result=values?await panel.db.query(sql,values):(await panel.db.exec(sql)).at(-1);return {rows:result.rows??[],rowCount:result.affectedRows??result.rows?.length??0};},panelEnvironment);
  await store.read();await panel.db.query('UPDATE panel_configuration SET completed_at=now() WHERE id');
  await panel.db.exec(`CREATE TABLE processing_configuration(key text PRIMARY KEY,value text NOT NULL,updated_at timestamptz DEFAULT now());`);
  for(const [key,value] of Object.entries({separateWorkerEnabled:'false',registrationEnabled:'false',processorSharedSecret:processorSecret,processorPollIntervalMs:'1000',processorIdleIntervalMs:'1000'}))await panel.db.query('INSERT INTO processing_configuration(key,value) VALUES($1,$2)',[key,value]);
  // Isolate the approval page from the unrelated gallery, analytics and
  // Google Fonts. Keep real authentication, page, server actions and API.
  const layout=join(panelRoot,'app/layout.tsx');
  if(process.argv.includes('--full-layout'))await copyFile(resolve(root,'../media-panel/app/layout.tsx'),layout);
  else await writeFile(layout,'export default function Layout({children}:{children:React.ReactNode}){return <html><body>{children}</body></html>}');
  const fixtureRoute=join(panelRoot,'app/api/fixture-ready');
  await mkdir(fixtureRoute,{recursive:true});
  await writeFile(join(fixtureRoute,'route.ts'), `import {ensureAuthTables} from '@/auth/users';
    import {syncAccessMembership} from '@/access/sync';
    import {getGroupCatalog} from '@/groups/server';
    export async function POST(){return Response.json({status:await syncAccessMembership()});}
    import {ensureWebSessionTables} from '@/auth/web-sessions';
    export async function GET(){await ensureAuthTables();await ensureWebSessionTables();return Response.json({ready:true,groupCatalog:await getGroupCatalog()});}`);
  if(panelBuild){
    const buildId=await readFile(join(panelBuild,'BUILD_ID'),'utf8');
    const buildDirectory=await realpath(join(panelRoot,'.next'));
    const importMarker=join(buildDirectory,'.audit-artifact.json');
    let imported;try{imported=JSON.parse(await readFile(importMarker,'utf8'));}catch{}
    // The Windows scratch build directory is a junction onto the audit drive.
    // Resolve it before cp rather than replacing the junction itself.
    if(imported?.source!==panelBuild||imported?.buildId!==buildId)
      await cp(panelBuild,buildDirectory,{recursive:true,force:true});
    // Artifact ZIPs lose the traced package symlinks. Recreate package-local
    // dependency links from the exact installed pnpm version, not a global
    // NODE_PATH that could silently select a different major/peer version.
    const store=join(panelRoot,'node_modules/.pnpm'),installed=await readdir(store);
    const traced=join(panelRoot,'.next/node_modules'),packages=[];
    for(const name of await readdir(traced)){
      if(name.startsWith('@'))for(const nested of await readdir(join(traced,name)))packages.push(join(traced,name,nested));
      else packages.push(join(traced,name));
    }
    let restored=0;
    for(const folder of packages){
      let descriptor;try{descriptor=JSON.parse(await readFile(join(folder,'package.json'),'utf8'));}catch{continue;}
      const key=descriptor.name.replaceAll('/','+')+'@'+descriptor.version;
      const matches=installed.filter(name=>name===key||name.startsWith(key+'_'));
      if(matches.length!==1)continue; // Never guess a peer context.
      const source=join(store,matches[0],'node_modules');
      let exact;
      try{exact=JSON.parse(await readFile(join(source,descriptor.name,'package.json'),'utf8'));}
      catch(error){if(error.code==='ENOENT')continue;throw error;}
      assert.equal(exact.version,descriptor.version);
      const destination=join(folder,'node_modules');await mkdir(destination,{recursive:true});
      for(const dependency of await readdir(source)){
        if(dependency.startsWith('.'))continue;
        try{await symlink(await realpath(join(source,dependency)),join(destination,dependency),'junction');restored++;}
        catch(error){if(error.code!=='EEXIST')throw error;}
      }
    }
    console.log('Restored exact traced dependency links: '+restored);
    if(process.platform==='win32'){
      const modules=join(panelRoot,'.next/node_modules');
      for(const name of await readdir(modules).catch(()=>[])){
        if(name.startsWith('ffmpeg-static-'))await copyFile(ffmpeg,join(modules,name,'ffmpeg.exe'));
        if(name.startsWith('ffprobe-static-')){
          const target=join(modules,name,'bin/win32/x64');await mkdir(target,{recursive:true});
          await copyFile(ffprobe,join(target,'ffprobe.exe'));
        }
      }
    }
    await writeFile(importMarker,JSON.stringify({source:panelBuild,buildId}));
  }
  const startSamplePanel=()=>processRun('panel',process.execPath,[panelRequire.resolve('next/dist/bin/next'),
    ...(panelBuild?['start']:['dev','--webpack']),'--hostname','127.0.0.1','--port',String(panelPort)],{cwd:panelRoot,env:{...panelEnvironment,...(panelBuild?{NODE_ENV:'production'}:{})}});
  let panelProcess=startSamplePanel();
  console.log('Waiting for sample Media Panel');const panelFixture=await expect(await waitHttp(panelOrigin+'/api/fixture-ready',panelProcess),200);console.log('Panel schema ready');
  // The isolated fixture initializes the normal local account schema. The fixture account
  // is an active verified local superadmin; no production account is touched.
  await panel.db.query(`INSERT INTO auth_users(id,name,email,role,status,email_verified) VALUES($1,'Sample administrator',$2,'superadmin','active',true)`,[localId,email]);
  await scenario('Panel synchronizes verified local membership to Dashboard',async()=>{
    const enrollment=await expect(await fetch(hubOrigin+'/api/v1/connector/sync',{headers:{Authorization:'Bearer '+connector}}),200);
    assert.deepEqual({installationId:enrollment.installationId,origin:enrollment.origin,enabled:enrollment.enabled},
      {installationId,origin:panelOrigin,enabled:true},'The running Dashboard must expose the current connector enrollment contract');
    // Startup can own the short snapshot transaction. Busy is not completion:
    // retry boundedly and require the exact member to exist on the Dashboard.
    const deadline=Date.now()+45000;let member;
    do{
      const synced=await expect(await fetch(panelOrigin+'/api/fixture-ready',{method:'POST',signal:AbortSignal.timeout(Math.max(1,Math.min(15000,deadline-Date.now())))}),200);
      assert.ok(['busy','synced'].includes(synced.status),'Unexpected membership sync state: '+synced.status);
      member=await hub.db.query('SELECT role,email_verified FROM nileframe_access.members WHERE installation_id=$1 AND local_id=$2',[installationId,localId]);
      if(member.rows[0]?.email_verified===true&&member.rows[0]?.role==='superadmin')break;
      await new Promise(resolve=>setTimeout(resolve,1000));
    }while(Date.now()<deadline);
    assert.equal(member.rows[0]?.email_verified,true);assert.equal(member.rows[0]?.role,'superadmin');
  });
  const webSessionId=randomUUID();
  await panel.db.query("INSERT INTO auth_web_sessions(id,user_id,idle_expires_at,expires_at) VALUES($1,$2,now()+interval '1 hour',now()+interval '1 hour')",[webSessionId,localId]);
  const panelCookie='authjs.session-token='+await encode({secret:panelSecret,salt:'authjs.session-token',maxAge:3600,token:{sub:localId,id:localId,email,role:'superadmin',status:'active',sessionKind:'web',webSessionId}});
  const panelHeaders={authorization:'Bearer '+tokens.access_token,'X-Nileframe-Installation':installationId,'X-Nileframe-Generation':'1'};
  // Schema/membership fixture compilation is no longer needed. Release that
  // compiler graph before compiling the real consent UI on constrained hosts.
  // Keep the database, session, origin and storage unchanged.
  console.log('Restarting isolated Media Panel after schema preparation');
  if(process.platform==='win32'){
    const stop=stopAuditTree(panelProcess.pid);await once(stop,'exit');
  }else panelProcess.kill();
  await panelProcess.done;
  panelProcess=startSamplePanel();
  await waitHttp(panelOrigin+'/favicon.ico',panelProcess);
  let metadataMappingId;
  await scenario('Media Panel requires verified local project approval',async()=>{
    // Compile the fixture's integration route before Flow's bounded HTTP call.
    // Production runs a compiled server; a cold Next development compilation
    // must not be mistaken for an integration request timing out.
    await waitHttp(panelOrigin+'/api/v1/integrations/session');
    const target=(await expect(await flowCall('/connections'),200)).panels[0];
    await waitHttp(panelOrigin+'/api/v1/integrations/capabilities');
    const definition={panelId:target.id,name:'Synthetic HTTP test',system:'jav',providers:['javtrailers'],groupCatalogRevision:null,
      mappings:['title','referenceCode','caption','performers','tags','studio','categories','description'].map(source=>({source,target:source==='description'?'semanticDescription':source}))};
    metadataMappingId=(await expect(await flowCall('/metadata-mappings',definition),201)).profile.id;
    const blocked=(await expect(await flowCall('/jobs',{sourceUrl:storageOrigin+'/sample.mp4',title:'Synthetic sample video',referenceCode:'SAMPLE-001',panelId:target.id,metadataMappingId}),201)).job;
    await flow.db.query("UPDATE jobs SET status='failed',error='panel_approval_required' WHERE id=$1",[blocked.id]);
    const waiting=await expect(await flowCall('/panels/'+encodeURIComponent(target.id)+'/authorize',{}),200);
    assert.equal(waiting.authorized,false);assert.ok(waiting.approvalUrl);
    const response=await fetch(panelOrigin+'/api/v1/integrations/session',{headers:panelHeaders});const value=await expect(response,428);assert.ok(value.approvalUrl);
    const page=await fetch(value.approvalUrl,{redirect:'manual',headers:{cookie:panelCookie}}),html=await page.text();assert.equal(page.status,200,(page.headers.get("location")??"")+html.slice(-1000));
    const approved=await fetch(value.approvalUrl,{method:'POST',redirect:'manual',headers:{cookie:panelCookie,origin:panelOrigin},body:formAction(html,{request:new URL(value.approvalUrl).searchParams.get('request')})});
    assert.equal(approved.status,303,(await approved.text()).slice(-1000));
    await expect(await fetch(panelOrigin+'/api/v1/integrations/session',{headers:panelHeaders}),200);
    const access=await expect(await flowCall('/panels/'+encodeURIComponent(target.id)+'/authorize',{}),200);
    assert.equal(access.authorized,true);assert.equal(access.recoveredJobs,1);
    const recovered=(await expect(await flowCall('/jobs/'+blocked.id),200)).job;
    assert.equal(recovered.status,'queued');assert.equal(recovered.bytes,0);
    assert.equal(recovered.asset_id,blocked.asset_id);assert.equal(recovered.upload_id,blocked.upload_id);
  });
  await scenario('Panel consent survives a later sign-in challenge and expired approval request',async()=>{
    const destination=(await expect(await flowCall('/connections'),200)).panels[0];
    assert.equal((await panel.db.query('UPDATE auth_users SET login_verification_nonce=$1 WHERE email=$2',['a-later-sign-in-challenge',email])).rowCount,1);
    try{
      await expect(await fetch(panelOrigin+'/api/v1/integrations/session',{headers:panelHeaders}),200);
      assert.equal((await expect(await flowCall('/panels/'+encodeURIComponent(destination.id)+'/authorize',{}),200)).authorized,true);
      await panel.db.query("UPDATE nileframe_project_approvals SET expires_at=now()-interval '1 day'");
      await expect(await fetch(panelOrigin+'/api/v1/integrations/session',{headers:panelHeaders}),200);
    }finally{await panel.db.query('UPDATE auth_users SET login_verification_nonce=NULL WHERE email=$1',[email]);}
  });
  const accountId=randomUUID(),workerToken=secret();
  await flow.db.query('INSERT INTO accounts(id,login,token,updated_at) VALUES($1,$2,$3,$4)',[accountId,'local-sample-runner','not-a-real-github-token',Math.floor(Date.now()/1000)]);
  await flow.db.query('INSERT INTO worker_credentials(hash,account_id,expires_at) VALUES($1,$2,$3)',[hash(workerToken),accountId,Math.floor(Date.now()/1000)+3600]);
  const selected=(await expect(await flowCall('/connections'),200)).panels[0];let job;
  await scenario('Create an exact-asset sample download job',async()=>{job=(await expect(await flowCall('/jobs',{sourceUrl:storageOrigin+'/sample.mp4',title:'Synthetic sample video',referenceCode:'SAMPLE-001',panelId:selected.id,metadataMappingId}),201)).job;});
  // Metadata providers are not contacted for a synthetic reference code.
  await flow.db.query("UPDATE metadata_tasks SET status='no_match' WHERE job_id=$1",[job.id]);
  const venvPython=resolve(root,'../UAV-Downloader/.venv/Scripts/python.exe'),useVenv=existsSync(venvPython);
  const python=useVenv?venvPython:process.platform==='win32'?'py':'python3';
  async function runWorker(){
    const file=join(root,'workers/flow-worker.py');
    const downloadDirectory=join(process.env.FLOW_AUDIT_CACHE||folder,'sample-downloads');
    await mkdir(downloadDirectory,{recursive:true});
    const disk=await (await import('node:fs/promises')).statfs(downloadDirectory);
    assert.ok(disk.bavail*disk.bsize>=1024**3,'The isolated worker requires 1 GiB free scratch space.');
    // This host's WMI can stall Python platform.uname during dependency import.
    // Supply OS fixture metadata only inside the isolated Windows sample run.
    const args=process.platform==='win32'?[...(useVenv?[]:['-3.12']),'-X','utf8','-c',
      "import os,platform,runpy,sys; platform._uname_cache=platform.uname_result('Windows','offline-test','','',os.environ.get('PROCESSOR_ARCHITECTURE','AMD64')); runpy.run_path(sys.argv.pop(1),run_name='__main__')",file,'--once']:['-X','utf8',file,'--once'];
    const worker=processRun('download-worker',python,args,{cwd:root,env:{...process.env,FLOW_URL:flowOrigin,FLOW_WORKER_TOKEN:workerToken,FLOW_SAMPLE_MODE:'1',FLOW_DOWNLOAD_DIR:downloadDirectory,FLOW_MAX_SECONDS:'120'}});
    const code=await worker.done;await writeFile(join(folder,'latest-http-worker.log'),worker.auditLog);assert.equal(code,0,worker.auditLog);return worker.auditLog;
  }
  await scenario('Actual worker file transfer and authoritative registration',async()=>{
    await runWorker();const trace=await expect(await flowCall('/jobs/'+job.id),200);assert.ok(trace.job.media_id,JSON.stringify(trace));
    const rows=await panel.db.query('SELECT * FROM media WHERE id=$1',[trace.job.media_id]);assert.equal(rows.rows.length,1);assert.equal(rows.rows[0].transcode_status,'pending');
    const saved=objects.get(trace.job.object_key);assert.ok(saved);assert.equal(hash(saved),hash(sample));assert.equal(trace.job.sha256,hash(sample));job={...job,...trace.job};
    assert.equal(trace.job.uploaded_bytes,sample.length);
  });
  await scenario('Lost registration response reconciles without another media row or upload',async()=>{
    const before=puts;await flow.db.query("UPDATE jobs SET available_at=0 WHERE id=$1",[job.id]);await runWorker();assert.equal(puts,before);
    assert.equal((await panel.db.query('SELECT count(*)::int AS total FROM media')).rows[0].total,1);
    const receipt=await expect(await fetch(panelOrigin+'/api/v1/integrations/uploads/'+job.upload_id,{headers:panelHeaders}),200);assert.equal(receipt.mediaId,job.media_id);
  });
  await scenario('Opt-out review and automatic exact-code metadata sync preserve registered media',async()=>{
    await expect(await flowCall('/metadata/preferences',{autoFetchNew:false},'PUT'),200);
    await expect(await flowCall('/jobs/'+job.id+'/metadata/enrich',{}),200);
    const workerCall=(path,data)=>fetch(flowOrigin+'/api/worker'+path,{method:'POST',headers:{authorization:'Bearer '+workerToken,'Content-Type':'application/json','X-Flow-Metadata-Scopes':'jav321,saved-text'},body:JSON.stringify(data)});
    const {task}=await expect(await workerCall('/metadata/claim',{}),200);
    assert.equal(task.jobId,job.id);
    const credits=Array.from({length:128},(_,index)=>index===0?'Verified sample performer':index===127?'例示出演者':'Verified sample performer '+(index+1));
    const patch={referenceCode:'SAMPLE-001',title:'Verified sample title',studio:'Verified sample studio',performers:credits,tags:['Drama'],caption:'Verified source caption.',semanticDescription:'Verified source description.'};
    const provenance=Object.fromEntries(Object.keys(patch).map(field=>[field,{provider:'javtrailers',referenceCode:'SAMPLE-001',sourceUrl:'https://javtrailers.com/video/fixture00001',fetchedAt:new Date().toISOString()}]));
    const result=await expect(await workerCall('/metadata/'+task.id+'/result',{claimToken:task.claimToken,candidates:[{provider:'javtrailers',referenceCode:'SAMPLE-001',patch,provenance,projectData:{presentation:{language:'en',formatVersion:4,original:{title:'Original fixture title'},untranslatedFields:['performers']},releaseDate:'2026-12-20',director:'Verified sample director',englishTitleSource:'source-published',titleTranslationStatus:'not-declared',
      performerLookups:[{provider:'javtrailers',sourceId:'fixture-actor',name:'Verified sample performer',originalName:'Original performer',sourceUrl:'https://javtrailers.com/casts/fixture-actor',status:'verified',fetchedAt:new Date().toISOString()}],
      cast:credits.map(name=>({name,originalNames:[],aliases:[],sources:[provenance.performers]})),castSummary:{count:credits.length,englishNames:127,needsIdentityReview:false},
      entities:credits.map((name,index)=>({kind:'performer',provider:'javtrailers',sourceId:index===0?'fixture-actor':'fixture-actor-'+(index+1),name,sourceUrl:'https://javtrailers.com/casts/'+(index===0?'fixture-actor':'fixture-actor-'+(index+1))}))}}]}),200);
    assert.equal(result.autoApproved,undefined,'Manual Fetch must not apply metadata.');
    const review=await expect(await flowCall('/jobs/'+job.id+'/metadata'),200);
    assert.equal(review.task.require_review,1);
    const chosen=review.candidates.find(candidate=>candidate.status==='review');assert.ok(chosen);
    const decode=value=>typeof value==='string'?JSON.parse(value):value;
    const authored=decode(chosen.data);
    await expect(await flowCall('/jobs/'+job.id+'/metadata/approve',{candidateId:chosen.id,expectedVersion:Number(review.job.metadata_version),patch:authored.patch,provenance:decode(chosen.provenance),projectData:authored.projectData}),200);
    const before=puts;
    await panel.db.query('UPDATE media SET categories=$2 WHERE id=$1',[job.media_id,['Panel category']]);
    await flow.db.query('UPDATE jobs SET available_at=0 WHERE id=$1',[job.id]);
    await runWorker();
    const trace=await expect(await flowCall('/jobs/'+job.id),200);
    assert.equal(trace.job.media_id,job.media_id);assert.equal(trace.job.asset_id,job.asset_id);assert.equal(puts,before);
    assert.equal(trace.job.metadata_status,'synced');
    const media=(await panel.db.query('SELECT title,studio,reference_code FROM media WHERE id=$1',[job.media_id])).rows[0];
    assert.deepEqual(media,{title:'Verified sample title',studio:'Verified sample studio',reference_code:'SAMPLE-001'});
    const cast=(await panel.db.query('SELECT performers,tags,categories,caption,semantic_description FROM media WHERE id=$1',[job.media_id])).rows[0];
    assert.deepEqual(cast.performers,credits);assert.deepEqual(cast.tags,['Drama']);assert.deepEqual(cast.categories,['Panel category']);
    assert.equal(cast.caption,patch.caption);assert.equal(cast.semantic_description,patch.semanticDescription);
    const linked=await expect(await flowCall('/library/movies/SAMPLE-001'),200);
    assert.equal(linked.assets.length,1);assert.equal(linked.assets[0].assetId,job.asset_id);
    assert.equal(linked.assets[0].uploadId,job.upload_id);assert.equal(linked.assets[0].mediaId,job.media_id);
    assert.equal(linked.entities.find(entity=>entity.kind==='performer').sourceId,'fixture-actor');
    const panelProject=(await panel.db.query('SELECT project_data FROM nileframe_project_assets WHERE asset_id=$1',[job.asset_id])).rows[0];
    assert.equal(panelProject.project_data.presentation.language,'en');
    assert.equal(panelProject.project_data.entities[0].sourceId,'fixture-actor');
    assert.equal(panelProject.project_data.performerLookups[0].status,'verified');
    assert.equal(panelProject.project_data.titleTranslationStatus,'not-declared');
    assert.equal(panelProject.project_data.cast.length,128);assert.equal(panelProject.project_data.cast[127].name,credits[127]);
    assert.equal(linked.movie.projectData.performerLookups[0].name,'Verified sample performer');

    // Re-enable the default policy: a fresh verified result must synchronize
    // without a separate user Apply action or a second file upload.
    await expect(await flowCall('/metadata/preferences',{autoFetchNew:true},'PUT'),200);
    await expect(await flowCall('/jobs/'+job.id+'/metadata/enrich',{}),200);
    const automaticTask=(await expect(await workerCall('/metadata/claim',{}),200)).task;
    assert.equal(automaticTask.jobId,job.id);
    const automatic=await expect(await workerCall('/metadata/'+automaticTask.id+'/result',{claimToken:automaticTask.claimToken,candidates:[{provider:'javtrailers',referenceCode:'SAMPLE-001',patch:{...patch,title:'Automatically synchronized sample title'},provenance,projectData:authored.projectData}]}),200);
    assert.equal(automatic.autoApproved,true);
    await flow.db.query('UPDATE jobs SET available_at=0 WHERE id=$1',[job.id]);
    await runWorker();
    const automaticallySynced=await expect(await flowCall('/jobs/'+job.id),200);
    assert.equal(automaticallySynced.job.metadata_status,'synced');
    assert.equal(automaticallySynced.job.media_id,job.media_id);
    assert.equal(puts,before);
    assert.equal((await panel.db.query('SELECT title FROM media WHERE id=$1',[job.media_id])).rows[0].title,'Automatically synchronized sample title');
    // Simulate an older saved source record, then let normal maintenance and
    // the real worker repair its taxonomy without another lookup or upload.
    await flow.db.query(`UPDATE jobs SET metadata=jsonb_set(metadata::jsonb,'{patch,tags}','["Drama","4K","LTX Crack"]'::jsonb)::text WHERE id=$1`,[job.id]);
    await flow.db.query('UPDATE pool_lock SET maintained_at=0 WHERE id=1');
    await expect(await fetch(flowOrigin+'/api/worker/work-state',{headers:{authorization:'Bearer '+workerToken}}),200);
    await runWorker();
    const cleaned=await expect(await flowCall('/jobs/'+job.id),200);
    assert.equal(cleaned.job.metadata_status,'synced');
    assert.equal(Number(cleaned.job.metadata_version),Number(automaticallySynced.job.metadata_version)+1);
    assert.deepEqual((await panel.db.query('SELECT tags FROM media WHERE id=$1',[job.media_id])).rows[0].tags,['Drama']);
    assert.equal(puts,before);
    await flow.db.query("UPDATE metadata_tasks SET provider_scope='jav321',status='scoped_queued',attempts=0,claim_hash=NULL,lease_until=NULL,created_at=extract(epoch FROM now())::bigint WHERE job_id=$1",[job.id]);
    const scoped=(await expect(await workerCall('/metadata/claim',{}),200)).task;
    assert.equal(scoped.jobId,job.id);assert.deepEqual(scoped.lookupProviders,['jav321']);
    const supplementalPatch={referenceCode:'SAMPLE-001',title:'Other provider title',tags:['Drama']};
    const supplementalProof={provider:'jav321',referenceCode:'SAMPLE-001',sourceUrl:'https://www.jav321.com/video/fixture00001',fetchedAt:new Date().toISOString()};
    const supplemented=await expect(await workerCall('/metadata/'+scoped.id+'/result',{claimToken:scoped.claimToken,candidates:[{provider:'jav321',referenceCode:'SAMPLE-001',patch:supplementalPatch,provenance:Object.fromEntries(Object.keys(supplementalPatch).map(field=>[field,supplementalProof])),projectData:{presentation:{language:'en',formatVersion:7},series:'Provider-scoped sample series',fieldProvenance:{series:supplementalProof}}}]}),200);
    assert.equal(supplemented.autoApproved,true);
    await runWorker();
    const supplementalMedia=(await panel.db.query('SELECT m.title,m.performers,p.project_data FROM media m JOIN nileframe_project_assets p ON p.media_id=m.id WHERE p.asset_id=$1',[job.asset_id])).rows[0];
    assert.equal(supplementalMedia.title,'Automatically synchronized sample title');assert.deepEqual(supplementalMedia.performers,credits);
    assert.equal(supplementalMedia.project_data.series,'Provider-scoped sample series');assert.equal(puts,before);
    const savedText=(await flow.db.query('SELECT metadata FROM jobs WHERE id=$1',[job.id])).rows[0].metadata;
    const savedTextMetadata=typeof savedText==='string'?JSON.parse(savedText):savedText;
    delete savedTextMetadata.patch.semanticDescription;
    savedTextMetadata.projectData.textSources=[{field:'semanticDescription',sourceField:'semanticDescription',language:'ja',value:'\u3053\u308c\u306f\u8aac\u660e\u3067\u3059',provider:'libredmm',referenceCode:'SAMPLE-001',sourceUrl:'https://www.libredmm.com/api/v1/movies/SAMPLE-001',fetchedAt:new Date().toISOString()}];
    await flow.db.query('UPDATE jobs SET metadata=$2 WHERE id=$1',[job.id,JSON.stringify(savedTextMetadata)]);
    await flow.db.query('UPDATE pool_lock SET maintained_at=0 WHERE id=1');
    await expect(await fetch(flowOrigin+'/api/worker/work-state',{headers:{authorization:'Bearer '+workerToken}}),200);
    const textTask=(await expect(await workerCall('/metadata/claim',{}),200)).task;
    assert.equal(textTask.jobId,job.id);assert.deepEqual(textTask.lookupProviders,['saved-text']);assert.equal(textTask.textHints.length,1);
    const textPatch={referenceCode:'SAMPLE-001',semanticDescription:'Recovered source synopsis.'};
    const textProof={provider:'libredmm',referenceCode:'SAMPLE-001',sourceUrl:textTask.textHints[0].sourceUrl,fetchedAt:textTask.textHints[0].fetchedAt};
    assert.equal((await expect(await workerCall('/metadata/'+textTask.id+'/result',{claimToken:textTask.claimToken,candidates:[{provider:'libredmm',referenceCode:'SAMPLE-001',patch:textPatch,provenance:{referenceCode:textProof,semanticDescription:textProof},projectData:{presentation:{language:'en',formatVersion:7}}}]}),200)).autoApproved,true);
    await runWorker();
    const textMedia=(await panel.db.query('SELECT title,semantic_description,performers FROM media WHERE id=$1',[job.media_id])).rows[0];
    assert.equal(textMedia.semantic_description,'Recovered source synopsis.');assert.equal(textMedia.title,'Automatically synchronized sample title');assert.deepEqual(textMedia.performers,credits);assert.equal(puts,before);

  });
  const directorGroup='custom-fixture-director',manualGroup='custom-fixture-manual';
  // Drop the development compiler graph after the consent + full-cast phase.
  // Preserve the same database, storage, identities and HTTP origin.
  console.log('Restarting isolated Media Panel to release compiler memory');
  if(process.platform==='win32'){
    const stop=stopAuditTree(panelProcess.pid);await once(stop,'exit');
  }else panelProcess.kill();
  await panelProcess.done;
  panelProcess=startSamplePanel();
  await expect(await waitHttp(panelOrigin+'/api/fixture-ready',panelProcess),200);
  await scenario('Existing panel groups map metadata to the exact media and preserve manual assignments',async()=>{
    const fixtures=[
      {id:directorGroup,slug:'fixture-director',label:'Fixture directors',scope:'video',enabled:true,removed:false},
      {id:manualGroup,slug:'fixture-manual',label:'Fixture manual selection',scope:'both',enabled:true,removed:false},
      {id:'custom-fixture-photo',slug:'fixture-photo',label:'Fixture photo only',scope:'photo',enabled:true,removed:false},
      {id:'custom-fixture-disabled',slug:'fixture-disabled',label:'Fixture disabled',scope:'video',enabled:false,removed:false},
      {id:'custom-fixture-removed',slug:'fixture-removed',label:'Fixture removed',scope:'video',enabled:false,removed:true},
    ].map(group=>({...group,source:'custom'}));
    await panel.db.query('UPDATE media_group_configuration SET groups=$1::jsonb,revision=revision+1 WHERE id=TRUE',[JSON.stringify([...panelFixture.groupCatalog.groups,...fixtures])]);
    await panel.db.query('UPDATE media SET custom_groups=$2::jsonb WHERE id=$1',[job.media_id,JSON.stringify({[manualGroup]:['Manual selection']})]);
    await waitHttp(panelOrigin+'/api/v1/integrations/groups');
    const path='/panels/'+encodeURIComponent(selected.id)+'/metadata-groups';
    const catalog=await expect(await flowCall(path),200);
    assert.equal(catalog.supported,true);assert.equal(catalog.revision,panelFixture.groupCatalog.revision+1);
    assert.deepEqual(catalog.groups.map(group=>group.id).sort(),[directorGroup,manualGroup].sort());
    assert.deepEqual(catalog.mappings,{});assert.equal(catalog.version,0);
    assert.ok(catalog.sources.some(source=>source.id==='director'));
    const before=(await flow.db.query('SELECT asset_id,upload_id,media_id,generation,stage,metadata_version FROM jobs WHERE id=$1',[job.id])).rows[0],beforePuts=puts;
    const saved=await expect(await flowCall(path,{revision:catalog.revision,expectedVersion:catalog.version,mappings:{director:directorGroup}},'PUT'),200);
    assert.equal(saved.version,1);assert.equal(saved.affectedJobs,1);
    const configured=await expect(await flowCall(path),200);
    assert.deepEqual(configured.mappings,{director:directorGroup});assert.equal(configured.version,saved.version);
    await flow.db.query('UPDATE jobs SET available_at=0 WHERE id=$1',[job.id]);await runWorker();
    const after=(await flow.db.query('SELECT asset_id,upload_id,media_id,generation,stage,metadata_version,metadata_status FROM jobs WHERE id=$1',[job.id])).rows[0];
    for(const key of ['asset_id','upload_id','media_id','stage'])assert.equal(after[key],before[key]);
    assert.ok(Number(after.generation)>=Number(before.generation));assert.equal(Number(after.metadata_version),Number(before.metadata_version)+1);
    assert.equal(after.metadata_status,'synced');assert.equal(puts,beforePuts);
    const media=(await panel.db.query('SELECT custom_groups,categories FROM media WHERE id=$1',[job.media_id])).rows[0];
    assert.deepEqual(media.custom_groups,{[directorGroup]:['Verified sample director'],[manualGroup]:['Manual selection']});
    assert.deepEqual(media.categories,['Panel category']);
    const receipt=await expect(await fetch(panelOrigin+'/api/v1/integrations/uploads/'+job.upload_id,{headers:panelHeaders}),200);
    assert.equal(receipt.assetId,job.asset_id);assert.equal(receipt.mediaId,job.media_id);
    const unchanged=(await panel.db.query('SELECT revision,groups FROM media_group_configuration WHERE id=TRUE')).rows[0];
    assert.equal(unchanged.revision,catalog.revision);assert.equal(unchanged.groups.filter(group=>group.source==='custom').length,fixtures.length);
  });
  await scenario('Flow metadata targets its media ID and preserves manual panel edits',async()=>{
    await expect(await flowCall('/jobs/'+job.id+'/metadata/approve',{patch:{title:'Approved sample title',referenceCode:'SAMPLE-001',studio:'Sample studio',performers:['Sample performer'],tags:['sample'],categories:['Documentary']},provenance:{},projectData:{releaseDate:'2026-12-20',original:{categories:['Original source category']}}}),200);
    await flow.db.query('UPDATE jobs SET available_at=0 WHERE id=$1',[job.id]);await runWorker();
    assert.deepEqual((await panel.db.query('SELECT categories FROM media WHERE id=$1',[job.media_id])).rows[0].categories,['Panel category']);
    assert.deepEqual((await panel.db.query('SELECT project_data FROM nileframe_project_assets WHERE asset_id=$1',[job.asset_id])).rows[0].project_data.original.categories,['Original source category']);
    await panel.db.query("UPDATE media SET title='Manual panel title' WHERE id=$1",[job.media_id]);
    await expect(await flowCall('/jobs/'+job.id+'/metadata/approve',{patch:{title:'Another provider title',studio:'Updated sample studio'},provenance:{},projectData:{}}),200);
    await flow.db.query('UPDATE jobs SET available_at=0 WHERE id=$1',[job.id]);await runWorker();
    const row=(await panel.db.query('SELECT title,studio,reference_code,transcode_status,categories FROM media WHERE id=$1',[job.media_id])).rows[0];assert.equal(row.title,'Manual panel title');assert.equal(row.studio,'Updated sample studio');assert.equal(row.reference_code,'SAMPLE-001');assert.deepEqual(row.categories,['Panel category']);
    const trace=await expect(await flowCall('/jobs/'+job.id),200);assert.equal(trace.job.metadata_status,'conflict');
  });
  await scenario('Dedicated Media Panel processor handles the registered video and Flow mirrors readiness',async()=>{
    const processor=processRun('processor',process.execPath,[resolve(root,'../media-panel/workers/backend-processor/dist/index.js')],{
      cwd:folder,env:{...process.env,MEDIA_PANEL_BASE_URL:panelOrigin,BACKEND_PROCESSOR_SHARED_SECRET:processorSecret,
        RUN_ONCE:'1',FFMPEG_PATH:ffmpeg,FFPROBE_PATH:ffprobe,BACKEND_PROCESSOR_ID:'sample-processor'}});
    assert.equal(await processor.done,0,processor.auditLog.slice(-1600));
    const media=(await panel.db.query('SELECT transcode_status FROM media WHERE id=$1',[job.media_id])).rows[0];
    assert.equal(media.transcode_status,'ready',processor.auditLog.slice(-1800));
    await flow.db.query('UPDATE jobs SET available_at=0 WHERE id=$1',[job.id]);await runWorker();
    // Processing-only jobs are observed by the dashboard, not reclaimed by a runner.
    // Exercise its real queue polling path and wait through the observer's 30s lease.
    let trace;
    const readyDeadline=Date.now()+60000;
    do{
      await expect(await flowCall('/jobs'),200);
      trace=await expect(await flowCall('/jobs/'+job.id),200);
      if(trace.job.status==='completed')break;
      await new Promise(resolve=>setTimeout(resolve,1000));
    }while(Date.now()<readyDeadline);
    assert.equal(trace.job.status,'completed',JSON.stringify(trace.job));assert.equal(trace.job.media_id,job.media_id);
  });
  await scenario('Manual file upload resumes under the same ID and registers separately',async()=>{
    const file={panelId:selected.id,metadataMappingId,title:'Local file',name:'sample.mp4',mime:'video/mp4',size:sample.length,sha256:hash(sample)};
    const first=await expect(await flowCall('/uploads',file),200),second=await expect(await flowCall('/uploads',file),200);
    assert.equal(first.id,second.id);assert.notEqual(first.id,job.id);
    const path='/uploads/'+first.id;
    const part={asset:'source',number:1};
    await expect(await flowCall(path+'/parts',{generation:first.generation,data:part}),409);
    const grant=await expect(await flowCall(path+'/parts',{generation:second.generation,data:part}),200);
    assert.equal(grant.size,sample.length);assert.equal(new URL(grant.url).origin,storageOrigin);
    const put=await fetch(grant.url,{method:'PUT',headers:grant.headers,body:sample});assert.equal(put.status,200);
    await expect(await flowCall(path+'/completion',{generation:second.generation,data:{source:[]}}),200);
    await runWorker();
    const trace=await expect(await flowCall('/jobs/'+first.id),200);
    assert.ok(trace.job.media_id);assert.notEqual(trace.job.media_id,job.media_id);assert.notEqual(trace.job.object_key,job.object_key);
    assert.equal(hash(objects.get(trace.job.object_key)),hash(sample));
    const rows=await panel.db.query('SELECT title,reference_code FROM media WHERE id=$1',[trace.job.media_id]);
    assert.equal(rows.rows[0].title,file.title);assert.ok(!rows.rows[0].reference_code);
    const assignments=await panel.db.query('SELECT id,custom_groups FROM media WHERE id=ANY($1)',[[job.media_id,trace.job.media_id]]);
    assert.deepEqual(assignments.rows.find(row=>row.id===trace.job.media_id).custom_groups,{});
    assert.deepEqual(assignments.rows.find(row=>row.id===job.media_id).custom_groups,{[directorGroup]:['Verified sample director'],[manualGroup]:['Manual selection']});
  });
  await scenario('An exact deleted Panel media receipt removes active Flow records and preserves historical Trace',async()=>{
    const url=panelOrigin+'/api/v1/integrations/uploads/'+job.upload_id;
    const before=await expect(await fetch(url,{headers:panelHeaders}),200);
    assert.equal(before.mediaId,job.media_id);assert.equal(before.mediaState,'present');
    const identity={assetId:before.assetId,workId:before.workId,uploadId:before.uploadId,mediaId:before.mediaId,objectKey:before.objectKey,declaredSha256:before.declaredSha256,generation:before.generation};
    assert.equal((await panel.db.query('DELETE FROM media WHERE id=$1 RETURNING id',[job.media_id])).rowCount,1);
    const removed=await expect(await fetch(url,{headers:panelHeaders}),200);assert.equal(removed.mediaState,'deleted');
    for(const [key,value] of Object.entries(identity))assert.equal(removed[key],value);
    await flow.db.query('UPDATE jobs SET processing_checked_at=0 WHERE id=$1',[job.id]);
    let trace;const deadline=Date.now()+45000;
    do{
      await expect(await flowCall('/jobs?scope=metadata'),200);
      trace=await expect(await flowCall('/jobs/'+job.id),200);
      if(trace.archived)break;
      await new Promise(resolve=>setTimeout(resolve,1000));
    }while(Date.now()<deadline);
    assert.equal(trace.archived,true);assert.equal(trace.job.status,'deleted');assert.equal(trace.job.asset_id,job.asset_id);assert.equal(trace.job.media_id,job.media_id);assert.ok(trace.events.length);
    assert.equal((await flow.db.query('SELECT id FROM jobs WHERE id=$1',[job.id])).rowCount,0);
    assert.equal((await flow.db.query('SELECT job_id FROM retired_media_audits WHERE job_id=$1',[job.id])).rowCount,1);
    assert.ok(!(await expect(await flowCall('/jobs?scope=metadata'),200)).jobs.some(row=>row.id===job.id));
  });
  await scenario('Connected applications exposes consent and revocation overrides a spoofed approved URL',async()=>{
    const inventory=await fetch(panelOrigin+'/integrations',{headers:{cookie:panelCookie}});
    assert.equal(inventory.status,200);const html=await inventory.text();
    assert.ok(html.includes('Connected applications'));assert.ok(html.includes(clientSettings.clientId));
    const approval=(await panel.db.query('SELECT id FROM nileframe_project_approvals ORDER BY last_seen_at DESC LIMIT 1')).rows[0];
    const revoked=await fetch(panelOrigin+'/integrations',{method:'POST',redirect:'manual',headers:{cookie:panelCookie,origin:panelOrigin},body:formAction(html,{request:approval.id})});
    assert.equal(revoked.status,303);
    const detail=await fetch(panelOrigin+'/integrations/approve?request='+approval.id+'&approved=1',{headers:{cookie:panelCookie}});
    assert.equal(detail.status,200);const detailHtml=await detail.text();assert.ok(detailHtml.includes('Revoked'));
    const denied=await expect(await fetch(panelOrigin+'/api/v1/integrations/session',{headers:panelHeaders}),428);
    const requestPage=await fetch(denied.approvalUrl,{headers:{cookie:panelCookie}});
    const reapproved=await fetch(denied.approvalUrl,{method:'POST',redirect:'manual',headers:{cookie:panelCookie,origin:panelOrigin},body:formAction(await requestPage.text(),{request:approval.id})});
    assert.equal(reapproved.status,303);
    await expect(await fetch(panelOrigin+'/api/v1/integrations/session',{headers:panelHeaders}),200);
  });
  await writeFile(join(folder,'audit-results.json'),JSON.stringify({at:new Date().toISOString(),results,sample:{bytes:sample.length,sha256:hash(sample)},urls:{flow:flowOrigin,dashboard:hubOrigin,mediaPanel:panelOrigin},registration:{assetId:job.asset_id,uploadId:job.upload_id,mediaId:job.media_id},limits:['Storage is an isolated Drive API fixture. GitHub runners and external metadata websites are not contacted. The default approval test omits the gallery layout.']},null,2));
  console.log('Audit results: .runtime/audit-results.json');
  if(keep){
    await writeFile(join(folder,'preview.json'),JSON.stringify({flow:flowOrigin,dashboard:hubOrigin,mediaPanel:panelOrigin,sampleMode:true,pid:process.pid},null,2));
    console.log('Local sample preview: '+flowOrigin);console.log('Dashboard: '+hubOrigin);console.log('Media Panel: '+panelOrigin);
    process.on('SIGINT',async()=>{await cleanup();process.exit(0);});process.on('SIGTERM',async()=>{await cleanup();process.exit(0);});
  }else await cleanup();
}catch(error){
  for(const [index,child]of children.entries())if(child.auditLog)await writeFile(join(folder,`audit-child-${index}.log`),child.auditLog);
  await writeFile(join(folder,'audit-failure.txt'),String(error?.stack??error));
  console.error(String(error?.message??error).slice(0,2500));await cleanup();process.exitCode=1;
}
