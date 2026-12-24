import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {connect} from '../src/server/database';

test('runner-slot migration preserves corrupt histories, duplicate observations and unresolved ownership safely',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL,'Use an isolated PostgreSQL database.');
  const admin=connect(process.env.TEST_DATABASE_URL),schema='slots_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;
  const url=new URL(process.env.TEST_DATABASE_URL);url.searchParams.set('search_path',schema);const sql=connect(url.href);
  t.after(async()=>{await sql.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await sql`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  const names=(await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort();
  for(const name of names.filter(name=>name<'0029_'))await sql.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  for(const [id,runs] of [['corrupt','{'],['nonarray','{}'],['duplicate',JSON.stringify([{id:'101',status:'queued'},{id:'101',status:'queued'},{id:'102',status:'in_progress'},{id:'102',status:'in_progress'}])]]){
    await sql`INSERT INTO accounts(id,login,github_id,token,repository,repository_id,state,workflow_sha,runs,updated_at)
      VALUES(${id},${id},${id},'unused',${'fixture/'+id},${id},'ready','old',${runs},0)`;
  }
  for(const id of ['original','duplicate'])await sql`INSERT INTO dispatches(id,account_id,state,run_id,created_at,updated_at)
    VALUES(${id},'duplicate','observed','101',0,0)`;
  await sql`INSERT INTO dispatches(id,account_id,state,created_at,updated_at) VALUES('unknown','corrupt','uncertain',0,0)`;
  await sql.unsafe(await readFile(new URL('../migrations/0029_worker_runner_slots.sql',import.meta.url),'utf8')).simple();
  const accounts=await sql`SELECT id,capacity_protocol,capacity_checked_at,last_error FROM accounts ORDER BY id`;
  assert.ok(accounts.every(account=>account.capacity_protocol===0&&account.capacity_checked_at===null));
  for(const id of ['corrupt','nonarray'])assert.match(accounts.find(account=>account.id===id)!.last_error,/inventory is required/);
  const owners=await sql`SELECT * FROM dispatches ORDER BY id`;
  assert.equal(owners.filter(owner=>owner.run_id==='101').length,2,'Existing identities are retained without a new unique-index failure');
  assert.equal(owners.filter(owner=>owner.run_id==='102').length,1,'Duplicate cache observations create one durable run owner');
  assert.ok(owners.every(owner=>owner.repository_id!==null&&owner.capacity_protocol===0));
  assert.equal(owners.find(owner=>owner.id==='unknown')!.state,'uncertain');
  await sql`INSERT INTO dispatches(id,account_id,state,created_at,updated_at,slot,capacity_protocol,repository_id)
    VALUES('slot-owner','duplicate','dispatching',0,0,1,1,'duplicate')`;
  await assert.rejects(sql`INSERT INTO dispatches(id,account_id,state,created_at,updated_at,slot,capacity_protocol,repository_id)
    VALUES('slot-race','duplicate','dispatching',0,0,1,1,'duplicate')`,error=>(error as {code?:string}).code==='23505');
  await sql`UPDATE dispatches SET state='completed' WHERE id='slot-owner'`;
  await sql`INSERT INTO dispatches(id,account_id,state,created_at,updated_at,slot,capacity_protocol,repository_id)
    VALUES('slot-successor','duplicate','dispatching',0,0,1,1,'duplicate')`;
});
