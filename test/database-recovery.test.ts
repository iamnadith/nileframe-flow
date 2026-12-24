import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {connect,database,DatabaseTimeoutError,DatabaseConnectionError} from '../src/server/database';
import {readWithRecovery} from '../src/server/read-recovery';

test('database deadlines and lost sockets recover without terminating unrelated backends',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL,'Set TEST_DATABASE_URL to an isolated PostgreSQL database.');
  const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href);
  const schema='recovery_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;
  url.searchParams.set('search_path',schema);
  const control=connect(url.href,2),connections:ReturnType<typeof database>[]=[];
  let locked=false;
  await control.unsafe('CREATE TABLE locked_fixture(id integer PRIMARY KEY)');
  await control.unsafe('INSERT INTO locked_fixture VALUES(1)');
  await control.unsafe('CREATE TABLE writes_fixture(id integer PRIMARY KEY)');
  const blocker=await control.reserve();
  async function lock(){
    assert.equal(locked,false);await blocker.unsafe('BEGIN');
    await blocker.unsafe('LOCK TABLE locked_fixture IN ACCESS EXCLUSIVE MODE');locked=true;
  }
  async function unlock(){if(locked){await blocker.unsafe('ROLLBACK');locked=false;}}
  async function stillLocked(){
    const [result]=await admin`SELECT EXISTS(SELECT 1 FROM pg_locks l JOIN pg_class c ON c.oid=l.relation
      JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=${schema} AND c.relname='locked_fixture'
      AND l.mode='AccessExclusiveLock' AND l.granted) AS locked`;
    assert.equal(result.locked,true,'The independent lock must remain held during pool recovery');
  }
  // Leave enough time for Windows cold socket setup; faults still expire far
  // below the production deadlines.
  function create(queryTimeoutMs=2000,transactionTimeoutMs=3000){
    const db=database(url.href,1,{queryTimeoutMs,transactionTimeoutMs});connections.push(db);return db;
  }
  const isTimeout=(error:unknown)=>{
    assert.ok(error instanceof DatabaseTimeoutError);
    assert.equal((error as DatabaseTimeoutError&{code:string}).code,'FLOW_DATABASE_TIMEOUT');return true;
  };
  t.after(async()=>{
    await unlock();await Promise.all(connections.map(db=>db.close()));
    blocker.release();await control.end();
    await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();
  });
  await t.test('a timed-out query rotates the pool and fresh requests succeed while the original lock remains',async()=>{
    const db=create();
    const originalPid=await db.prepare('SELECT pg_backend_pid() AS pid').first<number>('pid');
    const prepared=db.prepare('SELECT 1 AS value');
    await lock();
    try{
      const started=performance.now();
      await assert.rejects(db.prepare('SELECT id FROM locked_fixture').all(),isTimeout);
      assert.ok(performance.now()-started<6000,'The request must fail within a bounded deadline');
      await stillLocked();
      const replacementPid=await db.prepare('SELECT pg_backend_pid() AS pid').first<number>('pid');
      assert.notEqual(replacementPid,originalPid,'The poisoned connection must not be reused');
      assert.equal(await prepared.first('value'),1,'Statements created before rotation must use the current pool');
      assert.equal(await db.prepare('SELECT CAST(? AS integer) AS value').bind(42).first('value'),42);
      await stillLocked();
    }finally{await unlock();}
  });
  await t.test('a browsing read recovers from a real lock timeout using the replacement pool',async()=>{
    const db=create();await db.prepare('SELECT 1').run();await lock();let calls=0;
    try{
      const response=await readWithRecovery(new Request('https://flow.example.test/api/browse/runner'),async()=>{
        calls++;
        try{return Response.json({rows:(await db.prepare('SELECT id FROM locked_fixture').all()).results});}
        catch(error){
          assert.ok(error instanceof DatabaseTimeoutError);await unlock();
          return Response.json({error:'Database timeout'},{status:503,headers:{'X-Flow-Read-Retry':'timeout'}});
        }
      });
      assert.equal(calls,2);assert.equal(response.status,200);
      assert.deepEqual(await response.json(),{rows:[{id:1}]});
    }finally{await unlock();}
  });
  await t.test('requests queued behind a stuck maximum-one connection all settle within their own deadlines',async()=>{
    const db=create();await db.prepare('SELECT 1').run();await lock();
    try{
      const started=performance.now();
      const results=await Promise.allSettled(Array.from({length:8},()=>db.prepare('SELECT id FROM locked_fixture').all()));
      assert.ok(performance.now()-started<6000,'Queued requests cannot inherit an unbounded connection wait');
      assert.equal(results.length,8);
      for(const result of results){assert.equal(result.status,'rejected');if(result.status==='rejected')isTimeout(result.reason);}
      await stillLocked();
      assert.equal(await db.prepare('SELECT 1 AS value').first('value'),1,'The replacement pool must remain usable after competing timeouts');
      await stillLocked();
    }finally{await unlock();}
  });
  await t.test('a batch deadline closes its transaction and rolls back writes made before the blocked statement',async()=>{
    const db=create(2000,3000);await db.prepare('SELECT 1').run();await lock();
    const started=performance.now();
    try{
      await assert.rejects(db.batch([
        db.prepare('INSERT INTO writes_fixture VALUES(?)').bind(7),
        db.prepare('SELECT id FROM locked_fixture'),
        db.prepare('INSERT INTO writes_fixture VALUES(?)').bind(8),
      ]),isTimeout);
      assert.ok(performance.now()-started<6000,'The whole transaction has a bounded deadline');
      await stillLocked();
      assert.equal(await db.prepare('SELECT 1 AS value').first('value'),1,'A batch timeout must not poison future work');
      assert.equal((await control.unsafe('SELECT count(*)::integer AS n FROM writes_fixture'))[0].n,0);
    }finally{await unlock();}
    // Let the blocked backend observe its closed client socket after the
    // independent fixture lock is released. No backend termination is used.
    for(let attempt=0;attempt<40;attempt++){
      const [row]=await admin`SELECT count(*)::integer AS n FROM pg_locks l JOIN pg_class c ON c.oid=l.relation
        JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=${schema} AND c.relname='writes_fixture'
        AND l.mode='RowExclusiveLock' AND l.granted`;
      if(row.n===0)break;
      assert.ok(attempt<39,'The timed-out transaction must eventually release its write lock');
      await delay(25);
    }
    assert.equal((await control.unsafe('SELECT count(*)::integer AS n FROM writes_fixture'))[0].n,0,'Neither pre-timeout nor later batch writes may commit');
    assert.equal(await db.prepare('INSERT INTO writes_fixture VALUES(?) RETURNING id').bind(9).first('id'),9);
  });
  await t.test('a stalled socket does not retire an unrelated healthy pool connection',async()=>{
    const db=database(url.href,2,{queryTimeoutMs:2000});connections.push(db);
    await Promise.all([db.prepare('SELECT pg_sleep(0.02)').run(),db.prepare('SELECT pg_sleep(0.02)').run()]);
    const stalled=db.prepare('SELECT pg_sleep(5)').run();
    const healthy=await db.prepare('SELECT pg_backend_pid() AS pid').first<number>('pid');
    await assert.rejects(stalled,isTimeout);
    assert.equal(await db.prepare('SELECT pg_backend_pid() AS pid').first('pid'),healthy,'The healthy socket must survive the other socket deadline');
  });
  await t.test('concurrent deadlines settle and fresh reads recover without replay',async()=>{
    const db=database(url.href,2,{queryTimeoutMs:500,transactionTimeoutMs:1000});connections.push(db);
    await db.prepare('SELECT 1').run();
    const first=db.prepare('SELECT pg_sleep(5)').run().catch(error=>error);
    await delay(200);
    const second=db.prepare('SELECT pg_sleep(5)').run().catch(error=>error);
    const [expired,interrupted]=await Promise.all([first,second]);
    assert.ok(expired instanceof DatabaseTimeoutError);
    assert.ok(interrupted instanceof DatabaseConnectionError||interrupted instanceof DatabaseTimeoutError);
    if(interrupted instanceof DatabaseConnectionError)assert.match(interrupted.databaseCode??'',/^CONNECTION_/);
    assert.equal(await db.prepare('SELECT 42 AS value').first('value'),42);
  });
  await t.test('a terminated isolated backend is a typed connection error and a later read reconnects',async()=>{
    const db=create(1000,2000);
    await assert.rejects(db.batch([
      db.prepare('INSERT INTO writes_fixture VALUES(10001)'),
      db.prepare('SELECT pg_terminate_backend(pg_backend_pid())'),
    ]),error=>{
      assert.ok(error instanceof DatabaseConnectionError);assert.equal(error.code,'FLOW_DATABASE_CONNECTION');return true;
    });
    assert.equal(await db.prepare('SELECT count(*)::integer AS n FROM writes_fixture WHERE id=10001').first('n'),0);
    assert.equal(await db.prepare('SELECT 43 AS value').first('value'),43);
    await assert.rejects(db.prepare('SELECT 1/0').run(),{code:'22012'});
  });
  await t.test('an immediate batch after a statement error waits for an idle socket and commits atomically',async()=>{
    const db=create(1000,2000);
    for(let attempt=0;attempt<10;attempt++){
      await assert.rejects(db.prepare('SELECT 1/0').run(),{code:'22012'});
      const result=await db.batch([
        db.prepare('INSERT INTO writes_fixture VALUES(?) RETURNING id').bind(100+attempt),
        db.prepare('SELECT 42 AS value'),
      ]);
      assert.equal(result[0].results[0].id,100+attempt);assert.equal(result[1].results[0].value,42);
    }
    await assert.rejects(db.batch([db.prepare('INSERT INTO writes_fixture VALUES(999)'),db.prepare('SELECT 1/0')]),{code:'22012'});
    assert.equal(await db.prepare('SELECT count(*)::integer AS n FROM writes_fixture WHERE id=999').first('n'),0);
    assert.equal((await db.batch([db.prepare('SELECT 7 AS value')]))[0].results[0].value,7);
  });
});
