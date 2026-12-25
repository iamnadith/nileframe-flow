import test from 'node:test';
import assert from 'node:assert/strict';
import {getRuntimeEnv} from '../src/server/runtime-env';

test('API and background work reuse one pool while configuration is checked each time',async()=>{
  const names=['DATABASE_URL','SETUP_KEY','ENCRYPTION_KEY','PUBLIC_ORIGIN','GITHUB_CLIENT_ID'] as const;
  const previous=Object.fromEntries(names.map(key=>[key,process.env[key]]));
  const runtime=globalThis as typeof globalThis&{__nileframeFlowDatabase?:{url:string;db:NonNullable<ReturnType<typeof getRuntimeEnv>>['DB']}};
  const original=runtime.__nileframeFlowDatabase;delete runtime.__nileframeFlowDatabase;
  let current:ReturnType<typeof getRuntimeEnv>=null;
  try{
    delete process.env.DATABASE_URL;
    assert.equal(getRuntimeEnv(),null);assert.equal(runtime.__nileframeFlowDatabase,undefined);
    Object.assign(process.env,{DATABASE_URL:'postgres://fixture:fixture@127.0.0.1:1/fixture',SETUP_KEY:'fixture-setup',ENCRYPTION_KEY:'a'.repeat(64),PUBLIC_ORIGIN:'https://flow.example.test',GITHUB_CLIENT_ID:'first'});
    current=getRuntimeEnv();assert.ok(current);
    process.env.GITHUB_CLIENT_ID='updated';
    const next=getRuntimeEnv();assert.ok(next);assert.equal(next.DB,current.DB);assert.equal(next.GITHUB_CLIENT_ID,'updated');
    process.env.DATABASE_URL='postgres://fixture:fixture@127.0.0.1:2/fixture';
    assert.throws(()=>getRuntimeEnv(),/Restart Flow/);
    delete process.env.PUBLIC_ORIGIN;assert.equal(getRuntimeEnv(),null);
  }finally{
    if(current)await current.DB.close();
    runtime.__nileframeFlowDatabase=original;
    for(const key of names){if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key];}
  }
});
