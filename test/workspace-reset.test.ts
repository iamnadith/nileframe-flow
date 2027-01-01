import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {connect,database} from '../src/server/database';
import {app} from '../src/server/index';

test('workspace reset authenticates, refuses concurrent work and clears only its selected scope',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL);
  const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='reset_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
  const sql=connect(url.href),db=database(url.href,4);
  t.after(async()=>{await db.close();await sql.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await sql`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())await sql.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  const resetDefinition=(await sql`SELECT pg_get_functiondef('flow_reset_workspace(text,text,text)'::regprocedure) AS definition`)[0].definition as string;
  assert.match(resetDefinition,/IF reset_mode='factory' THEN[\s\S]*TRUNCATE flow_auth_challenges,flow_auth_accounts,browser_verification_views,browser_verification_inputs,browser_verifications/,
    'Factory reset must truncate Flow authentication rows together with their parent connections.');
  assert.match(resetDefinition,/LOCK TABLE[^;]+flow_auth_challenges/s,'Factory reset must lock the Flow authentication tables before clearing them.');
  const env={DB:db,SETUP_KEY:'safe-test-installation-key-for-reset',ENCRYPTION_KEY:'a'.repeat(64),PUBLIC_ORIGIN:'https://flow.example.test'};
  let cookie='';const password='harmless-reset-fixture-password';
  const call=(path:string,data:unknown,origin=env.PUBLIC_ORIGIN)=>app.request(env.PUBLIC_ORIGIN+'/api'+path,{method:'POST',headers:{origin,cookie,'Content-Type':'application/json'},body:JSON.stringify(data)},env);
  const request=(mode='workspace',extra={})=>({mode,password,confirmation:mode==='workspace'?'CLEAR FLOW DATA':'FACTORY RESET FLOW',...extra});
  assert.equal((await call('/settings/reset',request())).status,401);
  const setup=await call('/setup',{username:'operator',password,key:env.SETUP_KEY});assert.equal(setup.status,200);cookie=setup.headers.get('set-cookie')!.split(';')[0];
  await sql`INSERT INTO settings VALUES(1,'test-settings',0)`;
  await sql`INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('c','https://hub.example.test','subject','Fixture','token',0)`;
  await sql`INSERT INTO flow_auth_accounts(connection_id,email,created_at,updated_at) VALUES('c','fixture@example.test',0,0)`;
  await sql`INSERT INTO panels(id,connection_id,name,origin,installation_id,role) VALUES('p','c','Fixture','https://panel.example.test','installation','admin')`;
  await sql`INSERT INTO panel_group_mappings(panel_id,version,change_id,updated_at) VALUES('p',1,'fixture',0)`;
  await sql`INSERT INTO accounts(id,login,token,updated_at) VALUES('a','fixture-worker','token',0)`;
  await sql`INSERT INTO watchers(id,name,provider,category,panel_id,baseline,created_at) VALUES('w','Fixture','JableTV','latest','p',0,0)`;
  await sql`INSERT INTO jobs(id,asset_id,upload_id,source_key,source_url,quality,title,panel_id,watcher_id,status,available_at,created_at,updated_at)
    VALUES('j','asset','upload','source','https://source.example.test/video','highest','Fixture','p','w','queued',0,0,0)`;
  await sql`INSERT INTO events(job_id,kind,data,created_at) VALUES('j','fixture','{}',0)`;
  await sql`INSERT INTO metadata_tasks(id,job_id,created_at) VALUES('task','j',0)`;
  await sql`INSERT INTO library_movies(reference_code,title,updated_at) VALUES('SAMPLE-001','Fixture',0)`;
  await t.test('credentials, origin and typed phrase are mandatory',async()=>{
    assert.equal((await call('/settings/reset',request(),'https://other.example.test')).status,403);
    assert.equal((await call('/settings/reset',request('workspace',{confirmation:'clear'}))).status,400);
    assert.equal((await call('/settings/reset',request('workspace',{password:'wrong-fixture-password'}))).status,401);
    assert.equal(Number((await sql`SELECT count(*) AS n FROM jobs`)[0].n),1);
  });
  await t.test('active runners, manual uploads and pending operations reject without partial deletion',async()=>{
    for(const seed of [
      "INSERT INTO dispatches(id,account_id,state,created_at,updated_at) VALUES('d','a','dispatched',0,0)",
      "UPDATE jobs SET status='manual_upload' WHERE id='j'",
      "INSERT INTO metadata_tasks(id,job_id,status,provider_scope,lease_until,created_at) VALUES('scoped-task','j','scoped_running','jav321',extract(epoch FROM now())::bigint+100,0)",
      "INSERT INTO flow_operations VALUES('pending-callback',extract(epoch FROM now())::bigint+100)",
    ]){
      await sql.unsafe(seed);await sql`DELETE FROM flow_login_limit`;
      const response=await call('/settings/reset',request());assert.equal(response.status,409,await response.text());
      assert.equal(Number((await sql`SELECT count(*) AS n FROM jobs`)[0].n),1);
      assert.equal(Number((await sql`SELECT count(*) AS n FROM library_movies`)[0].n),1);
      await sql`DELETE FROM dispatches`;await sql`DELETE FROM flow_operations`;await sql`DELETE FROM metadata_tasks`;await sql`UPDATE jobs SET status='queued'`;
    }
  });
  await t.test('workspace clear preserves login, connections, accounts and mappings',async()=>{
    await sql`UPDATE browse_runtime SET manual_start_pending=1`;
    const original=env.SETUP_KEY;env.SETUP_KEY='';
    try{assert.equal((await call('/settings/reset',request('factory'))).status,409);}finally{env.SETUP_KEY=original;}
    assert.equal(Number((await sql`SELECT count(*) AS n FROM jobs`)[0].n),1);
    await sql`DELETE FROM flow_login_limit`;
    const response=await call('/settings/reset',request());assert.equal(response.status,200,await response.text());
    assert.equal(Number((await sql`SELECT manual_start_pending FROM browse_runtime`)[0].manual_start_pending),0);
    for(const table of ['jobs','events','watchers','metadata_tasks','library_movies','worker_credentials','dispatches'])assert.equal(Number((await sql.unsafe('SELECT count(*) AS n FROM '+table))[0].n),0,table);
    for(const table of ['flow_operator','sessions','connections','flow_auth_accounts','panels','accounts','settings','panel_group_mappings'])assert.equal(Number((await sql.unsafe('SELECT count(*) AS n FROM '+table))[0].n),1,table);
  });
  await t.test('factory reset removes local identity and connections and permits setup again',async()=>{
    const response=await call('/settings/reset',request('factory'));assert.equal(response.status,200,await response.text());
    for(const table of ['flow_operator','sessions','connections','flow_auth_accounts','panels','accounts','settings','panel_group_mappings'])assert.equal(Number((await sql.unsafe('SELECT count(*) AS n FROM '+table))[0].n),0,table);
    assert.equal((await call('/settings/reset',request())).status,401);
    assert.equal((await call('/setup',{username:'new-operator',password,key:env.SETUP_KEY})).status,200);
  });
});
