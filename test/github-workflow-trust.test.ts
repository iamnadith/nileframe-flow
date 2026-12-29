import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {generateKeyPair,exportJWK,SignJWT} from 'jose';
import {connect,database} from '../src/server/database';
import {exchangeRunner} from '../src/server/github';
import {authorizeWorkflow} from '../src/server/github-workflow-trust';
import {now,seal} from '../src/server/security';
import type {Env} from '../src/server/types';
import type {Account} from '../src/server/github-oauth';

test('queued original runners retain bounded verified-commit trust after a sync',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL);
  const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='trust_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
  const sql=connect(url.href),db=database(url.href,4),original=globalThis.fetch;
  t.after(async()=>{globalThis.fetch=original;await db.close();await sql.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await sql`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())await sql.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  const env={DB:db,ENCRYPTION_KEY:'a'.repeat(64),PUBLIC_ORIGIN:'https://flow.example.test'} as Env;
  const id=crypto.randomUUID(),old='1'.repeat(40),current='2'.repeat(40),unknown='3'.repeat(40);
  const {publicKey,privateKey}=await generateKeyPair('RS256'),jwk={...await exportJWK(publicKey),kid:'fixture',alg:'RS256',use:'sig'};
  await db.prepare(`INSERT INTO accounts(id,login,token,repository,repository_id,github_id,visibility,state,workflow_sha,updated_at)
    VALUES(?,'fixture',?,'fixture/worker','20','10','public','ready',?,?)`).bind(id,await seal(env,'fixture-access','github:'+id),current,now()).run();
  let run:Record<string,unknown>,dispatch:string;
  let claims:Record<string,unknown>;let beforeRun:(()=>Promise<void>)|undefined;
  globalThis.fetch=async(input)=>{
    const url=new URL(String(input));
    if(url.href==='https://token.actions.githubusercontent.com/.well-known/jwks')return Response.json({keys:[jwk]});
    assert.equal(url.href,'https://api.github.com/repos/fixture/worker/actions/runs/100');
    if(beforeRun){const action=beforeRun;beforeRun=undefined;await action();}
    return Response.json(run);
  };
  async function reset(){
    beforeRun=undefined;
    await db.prepare('DELETE FROM worker_credentials').run();await db.prepare('DELETE FROM dispatches').run();await db.prepare('DELETE FROM worker_workflows').run();
    await db.prepare("UPDATE accounts SET enabled=1,state='ready',max_workers=2,capacity_protocol=1,runner_slots=5 WHERE id=?").bind(id).run();
    await db.prepare('INSERT INTO worker_workflows(account_id,repository_id,branch,sha,verified_at,expires_at,capacity_protocol) VALUES(?,?,\'main\',?,?,?,1)')
      .bind(id,'20',old,now()-60,now()+21600).run();
    dispatch=crypto.randomUUID();
    await db.prepare("INSERT INTO dispatches(id,account_id,state,created_at,updated_at,repository_id,slot,capacity_protocol,admission_sha,runner_slots) VALUES(?,?,'dispatched',?,?,'20',1,1,?,5)").bind(dispatch,id,now()-60,now()-60,old).run();
    run={id:100,status:'in_progress',display_title:'Flow '+dispatch+' slot 1',run_attempt:1,path:'.github/workflows/flow-worker.yml',head_sha:old,head_branch:'main',event:'workflow_dispatch',html_url:'https://github.com/fixture/worker/actions/runs/100'};
    claims={runner_environment:'github-hosted',repository_visibility:'public',sha:old,workflow_sha:old,repository_owner_id:'10',repository_id:'20',repository:'fixture/worker',ref:'refs/heads/main',workflow_ref:'fixture/worker/.github/workflows/flow-worker.yml@refs/heads/main',event_name:'workflow_dispatch',run_id:'100',run_attempt:'1'};
  }
  async function exchange(){
    const assertion=await new SignJWT(claims).setProtectedHeader({alg:'RS256',kid:'fixture'}).setIssuer('https://token.actions.githubusercontent.com').setAudience(env.PUBLIC_ORIGIN).setSubject('repo:fixture/worker:ref:refs/heads/main').setIssuedAt().setExpirationTime('5m').sign(privateKey);
    return exchangeRunner(env,{accountId:id,assertion});
  }
  async function denied(){await assert.rejects(exchange());assert.equal(await db.prepare('SELECT count(*)::int n FROM worker_credentials').first<number>('n'),0);}
  await t.test('signed queued prior commit succeeds after source sync without changing current pin',async()=>{
    await reset();const result=await exchange();assert.ok('token' in result&&result.token);assert.equal(await db.prepare('SELECT workflow_sha FROM accounts WHERE id=?').bind(id).first('workflow_sha'),current);
    assert.equal(await db.prepare('SELECT run_id FROM dispatches WHERE id=?').bind(dispatch).first('run_id'),'100');
  });
  await t.test('a retried exchange returns the same credential without creating a second row',async()=>{
    await reset();const first=await exchange(),second=await exchange();assert.ok('token' in first&&'token' in second);
    assert.equal(second.token,first.token);
    assert.equal(await db.prepare('SELECT count(*)::int n FROM worker_credentials').first<number>('n'),1);
  });
  await t.test('a verified exchange retires only duplicate observations of its exact account repository and run',async()=>{
    await reset();
    await db.prepare(`INSERT INTO dispatches(id,account_id,state,run_id,created_at,updated_at,repository_id,kind)
      VALUES('alias',?,'observed','100',?,?,'20','external'),('different-run',?,'observed','101',?,?,'20','external')`)
      .bind(id,now(),now(),id,now(),now()).run();
    await exchange();
    assert.equal(await db.prepare("SELECT state FROM dispatches WHERE id='alias'").first('state'),'completed');
    assert.equal(await db.prepare("SELECT state FROM dispatches WHERE id='different-run'").first('state'),'observed');
    assert.equal(await db.prepare('SELECT state FROM dispatches WHERE id=?').bind(dispatch).first('state'),'observed');
    assert.equal(await db.prepare('SELECT count(*)::int n FROM worker_credentials').first('n'),1);
  });
  await t.test('current verified pin works without historical allowance',async()=>{await reset();claims.sha=current;claims.workflow_sha=current;run.head_sha=current;await db.prepare('UPDATE dispatches SET admission_sha=?').bind(current).run();await db.prepare('DELETE FROM worker_workflows').run();assert.ok('token' in await exchange());});
  await t.test('a protocol fence raised during GitHub verification cannot issue credentials',async()=>{await reset();beforeRun=async()=>{await db.prepare('UPDATE accounts SET capacity_protocol=0 WHERE id=?').bind(id).run();};await denied();});
  await t.test('a reduced admission budget during verification cannot borrow the earlier budget',async()=>{await reset();beforeRun=async()=>{await db.prepare('UPDATE accounts SET runner_slots=4 WHERE id=?').bind(id).run();};await denied();});
  await t.test('expired history cannot issue credentials',async()=>{await reset();await db.prepare('UPDATE worker_workflows SET expires_at=?').bind(now()-1).run();await denied();});
  await t.test('unknown commits and another repository cannot borrow trust',async()=>{
    await reset();claims.sha=unknown;claims.workflow_sha=unknown;run.head_sha=unknown;await denied();
    await reset();await db.prepare("UPDATE worker_workflows SET repository_id='21'").run();await denied();
  });
  await t.test('OIDC workflow owner branch visibility and attempt remain mandatory',async()=>{
    for(const [field,value] of Object.entries({repository_owner_id:'11',repository_id:'21',repository:'other/worker',ref:'refs/heads/other',workflow_ref:'fixture/worker/.github/workflows/other.yml@refs/heads/main',repository_visibility:'private',runner_environment:'self-hosted',run_attempt:'2',workflow_sha:unknown,event_name:'pull_request'})){
      await reset();claims[field]=value;await denied();
    }
  });
  await t.test('REST run must match signed run id commit branch event path and original attempt',async()=>{
    for(const [field,value] of Object.entries({id:101,head_sha:unknown,head_branch:'other',event:'push',path:'.github/workflows/other.yml',run_attempt:2,status:'completed'})){
      await reset();run[field]=value;await denied();assert.equal(await db.prepare('SELECT state FROM dispatches WHERE id=?').bind(dispatch).first('state'),'dispatched');
    }
  });
  await t.test('a matching workflow without a current Flow dispatch cannot claim',async()=>{await reset();run.display_title='Unmanaged run';await denied();});
  await t.test('disabled and removed accounts remain revoked',async()=>{
    await reset();await db.prepare('UPDATE accounts SET enabled=0').run();await denied();
    await reset();await db.prepare("UPDATE accounts SET state='removed'").run();await denied();
  });
  await t.test('scheduled Actions runs cannot exchange an identity or create a credential',async()=>{
    await reset();claims.event_name='schedule';const account=await db.prepare('SELECT * FROM accounts WHERE id=?').bind(id).first<Account>();
    await assert.rejects(authorizeWorkflow(env,account!,claims),/not authorized/);
    assert.equal(await db.prepare('SELECT count(*)::int n FROM worker_credentials').first<number>('n'),0);
  });
  await t.test('verified legacy grace cannot issue credentials after slot activation',async()=>{
    await reset();await db.prepare('UPDATE worker_workflows SET capacity_protocol=0').run();await denied();
  });
  await t.test('drain pauses new exchanges without deleting an already-issued credential',async()=>{
    await reset();const issued=await exchange();assert.ok('token' in issued);
    await db.prepare('UPDATE accounts SET capacity_protocol=0 WHERE id=?').bind(id).run();
    const count=await db.prepare('SELECT count(*)::int n FROM worker_credentials').first('n');
    await assert.rejects(exchange(),/draining/);
    assert.equal(await db.prepare('SELECT count(*)::int n FROM worker_credentials').first('n'),count);
  });
});
