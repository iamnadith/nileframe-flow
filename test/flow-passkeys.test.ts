import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile,readdir} from 'node:fs/promises';
import {beginFlowRegistration,beginFlowAuthentication,finishFlowRegistration,flowPasskeyParty,passkeyUserHandle} from '../src/server/flow-passkeys';
import {connect,database} from '../src/server/database';
import type {Env} from '../src/server/types';

test('passkeys use Flow origin, secure transport and a stable account handle',async()=>{
  const env={PUBLIC_ORIGIN:'https://flow.example.test:8443'} as Env;
  assert.deepEqual(flowPasskeyParty(env),{origin:'https://flow.example.test:8443',rpID:'flow.example.test',rpName:'Nileframe Flow'});
  assert.throws(()=>flowPasskeyParty({...env,PUBLIC_ORIGIN:'http://public.example.test'}));
  assert.equal(flowPasskeyParty({...env,PUBLIC_ORIGIN:'http://localhost:3000'}).rpID,'localhost');
  assert.deepEqual(await passkeyUserHandle('account-a'),await passkeyUserHandle('account-a'));
  assert.notDeepEqual(await passkeyUserHandle('account-a'),await passkeyUserHandle('account-b'));
});

test('Flow passkey options require verification and preserve browser-bound one-use challenges',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL);
  const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='passkeys_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
  const sql=connect(url.href),db=database(url.href,4),env={DB:db,PUBLIC_ORIGIN:'https://flow.example.test'} as Env;
  t.after(async()=>{await db.close();await sql.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await sql`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())
    await sql.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  await sql`INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES('member','https://dashboard.example.test','subject','Member','unused',0)`;
  await sql`INSERT INTO flow_auth_accounts(connection_id,email,created_at,updated_at) VALUES('member','m@example.test',0,0)`;
  const started=await beginFlowRegistration(env,'member','m@example.test','browser-a');
  assert.equal(started.options.rp.id,'flow.example.test');
  assert.equal(started.options.authenticatorSelection?.userVerification,'required');
  assert.equal(started.options.authenticatorSelection?.residentKey,'required');
  const response={response:{clientDataJSON:Buffer.from(JSON.stringify({crossOrigin:true})).toString('base64url')}} as Parameters<typeof finishFlowRegistration>[3]['response'];
  const input={challengeId:started.challengeId,name:'Test',response};
  await assert.rejects(finishFlowRegistration(env,'member','browser-b',input),/expired or was already used/);
  assert.equal(await db.prepare('SELECT count(*)::int AS n FROM flow_passkey_challenges').first('n'),1);
  await assert.rejects(finishFlowRegistration(env,'member','browser-a',input),/Open Flow directly/);
  await assert.rejects(finishFlowRegistration(env,'member','browser-a',input),/expired or was already used/);
  const auth=await beginFlowAuthentication(env,'browser-a');
  assert.equal(auth.options.userVerification,'required');assert.equal(auth.options.rpId,'flow.example.test');
  for(let slot=1;slot<=3;slot++)await sql`INSERT INTO flow_passkeys(id,connection_id,slot,name,rp_id,credential_id,public_key,counter,created_at)
    VALUES(${String(slot)},'member',${slot},'Fixture','flow.example.test',${'credential-'+slot},'unused',0,0)`;
  await assert.rejects(beginFlowRegistration(env,'member','m@example.test','browser-a'),/Remove a passkey/);
});
