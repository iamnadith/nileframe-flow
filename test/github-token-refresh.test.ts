import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {connect,database} from '../src/server/database';
import {github,githubCleanup,type Account} from '../src/server/github-oauth';
import {tokenEnvelope,GitHubAuthenticationError,GitHubTransientError} from '../src/server/github-token';
import {now,seal,unseal} from '../src/server/security';
import type {Env} from '../src/server/types';

test('GitHub refresh lifecycle uses isolated PostgreSQL and fake grants',async t=>{
  assert.ok(process.env.TEST_DATABASE_URL,'Set TEST_DATABASE_URL to an isolated PostgreSQL database.');
  const url=new URL(process.env.TEST_DATABASE_URL),admin=connect(url.href);
  const schema='auth_'+crypto.randomUUID().replaceAll('-','');
  await admin`CREATE SCHEMA ${admin(schema)}`;url.searchParams.set('search_path',schema);
  const db=database(url.href,12),migrate=connect(url.href),original=globalThis.fetch;
  t.after(async()=>{globalThis.fetch=original;await db.close();await migrate.end();await admin`DROP SCHEMA ${admin(schema)} CASCADE`;await admin.end();});
  await migrate`CREATE TABLE flow_migrations(name text PRIMARY KEY)`;
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(n=>n.endsWith('.sql')).sort())
    await migrate.unsafe(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).simple();
  const env={DB:db,ENCRYPTION_KEY:'c'.repeat(64),PUBLIC_ORIGIN:'https://flow.example.test',GITHUB_CLIENT_ID:'fake-client',GITHUB_CLIENT_SECRET:'fake-secret'} as Env;
  let refreshes=0,rejectOld=false,mode='ok';
  const fresh=()=>({access_token:'fixture-new',refresh_token:'fixture-refresh-new',expires_in:28800,refresh_token_expires_in:15897600,scope:'repo,workflow'});
  const install=async(value:unknown)=>{
    const token=await seal(env,value,'github:fixture');
    await db.prepare(`INSERT INTO accounts(id,login,github_id,token,state,updated_at) VALUES('fixture','sample','42',?,'ready',?)
      ON CONFLICT(id) DO UPDATE SET token=excluded.token,state='ready',token_refresh_key=NULL,token_refresh_until=NULL`).bind(token,now()).run();
    return (await db.prepare("SELECT * FROM accounts WHERE id='fixture'").first<Account>())!;
  };
  globalThis.fetch=async(input,init)=>{
    const url=new URL(String(input));
    if(url.origin==='https://github.com'){
      assert.equal(url.pathname,'/login/oauth/access_token');refreshes++;
      assert.equal(JSON.parse(String(init?.body)).grant_type,'refresh_token');
      if(mode==='transient')return new Response('{}',{status:503});
      if(mode==='revoked')return Response.json({error:'bad_refresh_token'},{status:401});
      if(mode==='reconnect')await install('fixture-reconnected');
      if(mode==='remove')await db.prepare("UPDATE accounts SET state='removed',token='' WHERE id='fixture'").run();
      await new Promise(r=>setTimeout(r,20));return Response.json(fresh());
    }
    assert.equal(url.origin,'https://api.github.com');
    if(mode==='verify503'&&url.pathname==='/user')return Response.json({},{status:503});
    const access=new Headers(init?.headers).get('authorization');
    if(rejectOld&&access==='Bearer fixture-old')return new Response('{}',{status:401});
    return Response.json(url.pathname==='/user'?{id:mode==='identity'?99:42,login:'sample'}:{ok:true},{headers:{'x-oauth-scopes':mode==='scope'?'repo':'repo,workflow'}});
  };
  const expired=()=>({...tokenEnvelope({...fresh(),access_token:'fixture-old'}),expiresAt:now()-1});
  await t.test('legacy encrypted strings still work',async()=>{const a=await install('fixture-legacy');await github(env,a,'/repos/sample/worker');assert.equal(refreshes,0);});
  await t.test('concurrent hosts rotate once and persist encrypted envelope',async()=>{
    const a=await install(expired());refreshes=0;
    await Promise.all(Array.from({length:10},()=>github(env,{...a},'/repos/sample/worker')));
    assert.equal(refreshes,1);
    const row=await db.prepare("SELECT token FROM accounts WHERE id='fixture'").first<{token:string}>();
    assert.equal((await unseal<{accessToken:string}>(env,row!.token,'github:fixture')).accessToken,'fixture-new');
  });
  await t.test('401 refreshes an otherwise unexpired grant once',async()=>{
    const a=await install(tokenEnvelope({...fresh(),access_token:'fixture-old'}));rejectOld=true;refreshes=0;
    await github(env,a,'/repos/sample/worker');assert.equal(refreshes,1);rejectOld=false;
  });
  await t.test('legacy 401 requires reconnect',async()=>{rejectOld=true;await assert.rejects(github(env,await install('fixture-old'),'/repos/sample/worker'),GitHubAuthenticationError);rejectOld=false;});
  for(const scenario of ['transient','revoked','identity','scope','remove'])await t.test(scenario+' never promotes a rejected grant',async()=>{
    mode=scenario;const a=await install(expired());
    await assert.rejects(github(env,a,'/repos/sample/worker'),scenario==='transient'?GitHubTransientError:Error);
    const row=await db.prepare("SELECT token FROM accounts WHERE id='fixture'").first<{token:string}>();
    assert.equal(row!.token,scenario==='remove'?'':a.token);
    if(['identity','scope'].includes(scenario)){
      const staged=await unseal<{pendingValidation:boolean}>(env,row!.token,'github:fixture');assert.equal(staged.pendingValidation,true);
    }
    mode='ok';
  });
  await t.test('transient identity lookup retains rotated refresh grant and retries verification without rotating',async()=>{
    mode='verify503';refreshes=0;const a=await install(expired());
    await assert.rejects(github(env,a,'/repos/sample/worker'));
    mode='ok';await github(env,a,'/repos/sample/worker');assert.equal(refreshes,1);
    const saved=await unseal<{refreshToken:string;pendingValidation:boolean}>(env,a.token,'github:fixture');
    assert.equal(saved.refreshToken,'fixture-refresh-new');assert.equal(saved.pendingValidation,false);
  });
  await t.test('OAuth client changes require reconnect before refresh',async()=>{
    refreshes=0;const a=await install({...expired(),clientId:'different-client'});
    await assert.rejects(github(env,a,'/repos/sample/worker'),GitHubAuthenticationError);assert.equal(refreshes,0);
  });
  await t.test('reconnect wins over an in-flight refresh',async()=>{
    mode='reconnect';const a=await install(expired());await github(env,a,'/repos/sample/worker');
    assert.equal(a.access,'fixture-reconnected');mode='ok';
  });
  await t.test('removed cleanup uses only a valid fenced captured snapshot and narrow operations',async()=>{
    const fixtureFetch=globalThis.fetch;
    let calls=0;
    globalThis.fetch=async(input,init)=>{
      calls++;assert.equal(new URL(String(input)).origin,'https://api.github.com');
      assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture-captured');
      if(String(input).endsWith('/repositories/77'))return Response.json({id:77,owner:{id:42},full_name:'sample/renamed'});
      return Response.json({ok:true});
    };
    try{
      for(const snapshot of ['fixture-captured',{...tokenEnvelope({...fresh(),access_token:'fixture-captured'},env.GITHUB_CLIENT_ID)}]){
        const a=await install(snapshot);a.repository_id='77';a.repository='sample/old-name';
        await db.prepare("UPDATE accounts SET state='removed',token='',sync_key='cleanup-key',sync_until=? WHERE id='fixture'").bind(now()+120).run();
        const cleanup=githubCleanup(env,a,'cleanup-key');
        await assert.rejects(cleanup('/repos/sample/renamed/actions/workflows/flow-worker.yml/disable','PUT'),GitHubAuthenticationError);
        await cleanup('/repositories/77');
        a.repository='sample/renamed';
        await cleanup('/repos/sample/renamed/contents/nileframe-flow-worker.json','GET',undefined,true);
        await cleanup('/repos/sample/renamed/actions/workflows/flow-worker.yml/runs?per_page=100');
        await cleanup('/repos/sample/renamed/actions/runs/1');
        await cleanup('/repos/sample/renamed/actions/workflows/flow-worker.yml/disable','PUT');
        await cleanup('/repos/sample/renamed/actions/runs/1/cancel','POST');
        const before=calls;
        for(const [path,method] of [['/repos/sample/renamed/actions/workflows/flow-worker.yml/dispatches','POST'],['/repos/sample/renamed/contents/other','PUT'],['/repos/sample/renamed/actions/runs/1/../2/cancel','POST'],['/repos/other/worker/actions/runs/1','GET']])
          await assert.rejects(cleanup(path,method),GitHubAuthenticationError);
        await assert.rejects(cleanup('/repos/sample/renamed/actions/runs/1/cancel','POST',{bad:true}),GitHubAuthenticationError);
        assert.equal(calls,before);
        await db.prepare("UPDATE accounts SET sync_until=? WHERE id='fixture'").bind(now()-1).run();
        await assert.rejects(cleanup('/repositories/77'),GitHubAuthenticationError);
        await db.prepare("UPDATE accounts SET sync_until=?,sync_key='new-key' WHERE id='fixture'").bind(now()+120).run();
        await assert.rejects(cleanup('/repositories/77'),GitHubAuthenticationError);
        await db.prepare("UPDATE accounts SET sync_key='cleanup-key',state='connected' WHERE id='fixture'").run();
        await assert.rejects(cleanup('/repositories/77'),GitHubAuthenticationError);assert.equal(calls,before);
      }
      for(const patch of [{pendingValidation:true},{expiresAt:now()-1}]){
        const a=await install({...tokenEnvelope({...fresh(),access_token:'fixture-captured'}),...patch});a.repository_id='77';
        await db.prepare("UPDATE accounts SET state='removed',token='',sync_key='cleanup-key',sync_until=? WHERE id='fixture'").bind(now()+120).run();
        const before=calls;await assert.rejects(githubCleanup(env,a,'cleanup-key')('/repositories/77'),GitHubAuthenticationError);assert.equal(calls,before);
      }
    }finally{globalThis.fetch=fixtureFetch;}
  });

});
