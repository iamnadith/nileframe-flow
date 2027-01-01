import assert from 'node:assert/strict';
import test from 'node:test';
import {getRuntimeEnv} from '../src/server/runtime-env';
import {flowEmailAuthEnabled} from '../src/server/flow-email-auth';

test('runtime forwards configured auth credentials while retaining one database pool',async()=>{
  const fixture={DATABASE_URL:'postgres://fixture:fixture@127.0.0.1:1/fixture',SETUP_KEY:'fixture',
    ENCRYPTION_KEY:'a'.repeat(64),PUBLIC_ORIGIN:'https://flow.example.test',
    AUTH_RESEND_KEY:'fixture-resend-key',AUTH_EMAIL_FROM:'Flow <flow@example.test>',
    AUTH_GOOGLE_ID:'fixture-google-client',AUTH_GOOGLE_SECRET:'fixture-google-secret'};
  const previous=Object.fromEntries(Object.keys(fixture).map(key=>[key,process.env[key]]));
  const runtime=globalThis as typeof globalThis&{__nileframeFlowDatabase?:{url:string;db:NonNullable<ReturnType<typeof getRuntimeEnv>>['DB']}};
  const originalDatabase=runtime.__nileframeFlowDatabase;
  delete runtime.__nileframeFlowDatabase;
  Object.assign(process.env,fixture);
  let fixtureDatabase:NonNullable<ReturnType<typeof getRuntimeEnv>>['DB']|undefined;
  try{
    const env=getRuntimeEnv();assert.ok(env);
    fixtureDatabase=env.DB;
    assert.equal(env.AUTH_RESEND_KEY,fixture.AUTH_RESEND_KEY);assert.equal(env.AUTH_EMAIL_FROM,fixture.AUTH_EMAIL_FROM);
    assert.equal(env.AUTH_GOOGLE_ID,fixture.AUTH_GOOGLE_ID);assert.equal(env.AUTH_GOOGLE_SECRET,fixture.AUTH_GOOGLE_SECRET);
    assert.equal(flowEmailAuthEnabled(env),true);
    assert.equal(getRuntimeEnv()?.DB,env.DB);
    delete process.env.AUTH_RESEND_KEY;
    assert.equal(flowEmailAuthEnabled(getRuntimeEnv()!),false);
  }finally{
    await fixtureDatabase?.close();
    runtime.__nileframeFlowDatabase=originalDatabase;
    for(const [key,value] of Object.entries(previous)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
  }
});
