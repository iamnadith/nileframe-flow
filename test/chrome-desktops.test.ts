import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {connect,database} from '../src/server/database';
import {app} from '../src/server/index';
import {digest,now} from '../src/server/security';
import type {Env} from '../src/server/types';

test('isolated Chrome desktop lifecycle and ownership',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL);
  const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='verify_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
  const db=database(url.href),migrations=connect(url.href);
  t.after(async()=>{await db.close();await migrations.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await migrations`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())await migrations.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  const env={DB:db,ENCRYPTION_KEY:'a'.repeat(64),PUBLIC_ORIGIN:'https://flow.example.test'} as Env;
  const session='s'.repeat(43);
  await db.prepare('INSERT INTO sessions(hash,expires_at) VALUES(?,?)').bind(await digest(session),now()+1000).run();
  const call=(path:string,data?:unknown,token?:string,signed=false,origin=env.PUBLIC_ORIGIN)=>app.request('/api'+path,{method:data?'POST':'GET',headers:{...(signed?{cookie:'__Host-nileframe-flow='+session}:{}),...(token?{authorization:'Bearer '+token}:{}),...(data?{'content-type':'application/json',origin}:{})},body:data?JSON.stringify(data):undefined},env);
  const body=async(response:Response,status=200)=>{const value=await response.json();assert.equal(response.status,status,JSON.stringify(value));return value;};

  const config={FLOW_KASM_ORIGIN:'https://desktop.example.test',FLOW_KASM_KEY:'test-key',FLOW_KASM_SECRET:'test-secret',FLOW_KASM_CHROME_IMAGE:crypto.randomUUID()};
  const saved={...process.env},original=globalThis.fetch;
  Object.assign(process.env,config);
  t.after(()=>{globalThis.fetch=original;for(const name of Object.keys(config)){if(saved[name])process.env[name]=saved[name];else delete process.env[name];}});
  let starts=0,checks=0,stops=0;
  const user_id=crypto.randomUUID(),kasm_id=crypto.randomUUID();
  globalThis.fetch=async(url,init)=>{
    assert.ok(String(url).startsWith(config.FLOW_KASM_ORIGIN+'/api/public/'));
    const data=JSON.parse(String(init?.body));
    assert.equal(data.api_key_secret,'test-secret');
    if(String(url).endsWith('/request_kasm')){
      starts++;assert.equal(data.enable_sharing,false);
      return Response.json({user_id,kasm_id:starts===1?kasm_id:crypto.randomUUID(),status:'starting'});
    }
    assert.equal(data.kasm_id,kasm_id);assert.equal(data.user_id,user_id);
    if(String(url).endsWith('/destroy_kasm')){stops++;return Response.json({});}
    checks++;
    if(checks===1)return Response.json({operational_status:'starting'});
    return Response.json({kasm:{operational_status:'running'},kasm_url:checks===3?'//evil.example/':'/#/connect/kasm/'+kasm_id+'/'+user_id+'/fixture'});
  };
  const post=(path:string)=>call('/desktops/'+path,{},undefined,true);
  assert.equal((await call('/desktops/start/1',{})).status,401);
  const results=await Promise.all([post('start/1'),post('start/1')]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);assert.equal(starts,1);
  const {id}=await body(results.find(r=>r.ok)!);
  const otherUser='z'.repeat(43);
  await db.prepare('INSERT INTO sessions(hash,expires_at) VALUES(?,?)').bind(await digest(otherUser),now()+600).run();
  for(const op of ['stop','connect','forget']){
    const res=await app.request('/api/desktops/'+id+'/'+op,{method:'POST',headers:{origin:env.PUBLIC_ORIGIN,cookie:'__Host-nileframe-flow='+otherUser}},env);
    assert.equal(res.status,404);
  }
  assert.deepEqual(await body(await post(id+'/connect')),{starting:true});
  assert.equal((await body(await post(id+'/connect'))).url,config.FLOW_KASM_ORIGIN+'/#/connect/kasm/'+kasm_id+'/'+user_id+'/fixture');
  assert.equal((await post(id+'/connect')).status,409);
  assert.equal(starts,1);
  await body(await post('start/2'));assert.equal(starts,2);
  const list=await body(await call('/desktops',undefined,undefined,true));
  assert.equal(list.desktops.length,2);assert.ok(!JSON.stringify(list).includes(kasm_id));
  await body(await post(id+'/stop'));assert.equal(stops,1);
  assert.equal((await post(id+'/connect')).status,404);
});
