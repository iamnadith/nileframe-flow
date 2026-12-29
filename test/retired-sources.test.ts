import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {connect,database} from '../src/server/database';
import {sourceCatalog} from '../src/lib/source-catalog';
import {configurationSourceSite} from '../src/lib/transfer-configuration';

test('retired integrations disappear from new selections and saved configurations keep their history',async t=>{
  for(const [provider,host] of [['Hanime1','hanime1.me'],['Huangguo','huangguoai.com']]){
    assert.equal(sourceCatalog.some(site=>site.id===provider),false);
    assert.equal(configurationSourceSite('https://'+host+'/video'),undefined);
  }
  assert.ok(process.env.TEST_DATABASE_URL);
  const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href),schema='retired_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
  const sql=connect(url.href),db=database(url.href);
  t.after(async()=>{await db.close();await sql.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await sql`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')&&name<'0054').sort())
    await sql.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  await db.prepare(`INSERT INTO transfer_configurations(id,name,settings,created_at,updated_at) VALUES('mixed','Keep name',?::jsonb,1,1),('retired','Keep history',?::jsonb,1,1)`)
    .bind(JSON.stringify({siteMode:'selected',sites:['Hanime1','JableTV'],panelIds:['existing'],sourceTargets:{Hanime1:{},JableTV:{}},metadataMappingIdsBySite:{Hanime1:{},JableTV:{}}}),JSON.stringify({siteMode:'selected',sites:['Huangguo'],panelIds:['existing']})).run();
  await db.prepare("INSERT INTO watcher_configurations(id,name,settings,enabled,created_at,updated_at) VALUES('watch','Keep watcher',?::jsonb,1,1,1)")
    .bind(JSON.stringify({sites:[{provider:'Huangguo'}]})).run();
  await sql.unsafe(await readFile(new URL('../migrations/0054_remove_retired_sources.sql',import.meta.url),'utf8')).simple();
  type Row={id:string;name:string;settings:{sites:string[];siteMode:string;sourceTargets?:Record<string,unknown>};revision:number};
  const mixed=(await db.prepare("SELECT * FROM transfer_configurations WHERE id='mixed'").first<Row>())!;
  assert.equal(mixed.name,'Keep name');assert.deepEqual(mixed.settings.sites,['JableTV']);assert.deepEqual(Object.keys(mixed.settings.sourceTargets!),['JableTV']);assert.equal(mixed.revision,2);
  const retired=(await db.prepare("SELECT * FROM transfer_configurations WHERE id='retired'").first<Row>())!;
  assert.deepEqual(retired.settings.sites,[]);assert.equal(retired.settings.siteMode,'ask');assert.equal(retired.name,'Keep history');
  const watcher=(await db.prepare("SELECT enabled,settings FROM watcher_configurations WHERE id='watch'").first<{enabled:number;settings:{sites:unknown[]}}>())!;
  assert.equal(Number(watcher.enabled),0);assert.deepEqual(watcher.settings.sites,[]);
});
