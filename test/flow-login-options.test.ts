import assert from 'node:assert/strict';
import test from 'node:test';
import {Hono} from 'hono';
import {loginOptions} from '../src/server/dashboard-login';
import {seal} from '../src/server/security';
import type {ContextEnv,Env} from '../src/server/types';

test('Flow-owned login options load locally without contacting Dashboard or exposing its credentials',async t=>{
  let saved:string|null=null,initialized=true;
  const env={ENCRYPTION_KEY:'a'.repeat(64),PUBLIC_ORIGIN:'https://flow.example.test',
    AUTH_RESEND_KEY:'fixture-resend-key',AUTH_EMAIL_FROM:'Flow <flow@example.test>',
    DB:{prepare(query:string){
      if(query==='SELECT value FROM settings WHERE id=1')return {first:async()=>saved?{value:saved}:null};
      if(query==='SELECT 1 FROM flow_operator WHERE id=1')return {first:async()=>initialized?{ready:1}:null};
      throw Error('Unexpected database request: '+query);
    }},
  } as Env;
  const app=new Hono<ContextEnv>();app.get('/options',loginOptions);
  let requests=0;
  t.mock.method(globalThis,'fetch',async()=>{requests++;throw Error('Dashboard is unavailable');});
  const read=async()=>{
    const response=await app.request('/options',{},env);assert.equal(response.status,200);return response.json();
  };
  assert.deepEqual(await read(),{enabled:false,flowEmailPassword:true,flowPasskeys:true});
  saved=await seal(env,{dashboard:'https://dashboard.example.test',clientId:'nf_client_'+'b'.repeat(32),
    clientSecret:'fixture-client-secret',instanceId:crypto.randomUUID()},'settings');
  const local={enabled:true,dashboard:'https://dashboard.example.test',flowEmailPassword:true,flowPasskeys:true};
  assert.deepEqual(await read(),local);
  env.AUTH_GOOGLE_ID='fixture-google-id';env.AUTH_GOOGLE_SECRET='fixture-google-secret';
  const google=await read();assert.deepEqual(google,{...local,flowGoogle:true});
  assert.doesNotMatch(JSON.stringify(google),/clientId|clientSecret|fixture-|methods|directSignIn/);
  initialized=false;
  assert.deepEqual(await read(),{enabled:false,flowEmailPassword:true,flowPasskeys:true,flowGoogle:true});
  assert.equal(requests,0,'No Dashboard request is needed to display Flow-owned methods');
});
