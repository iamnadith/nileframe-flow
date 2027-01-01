import assert from 'node:assert/strict';
import test from 'node:test';
import {Hono} from 'hono';
import {flowEmailAuthRoutes} from '../src/server/flow-email-auth';
import type {ContextEnv,Env} from '../src/server/types';

test('an email without a connected Flow account does not send an OTP or establish a challenge',async t=>{
  let providerRequests=0;
  t.mock.method(globalThis,'fetch',async()=>{providerRequests++;throw Error('Unexpected email send');});
  const env={PUBLIC_ORIGIN:'https://flow.example.test',AUTH_RESEND_KEY:'fixture',AUTH_EMAIL_FROM:'Flow <flow@example.test>',
    DB:{prepare(sql:string){
      return {bind(){
        return {first:async()=>{
          if(sql.includes('INSERT INTO flow_login_limit'))return {id:1};
          assert.match(sql,/flow_auth_accounts a JOIN connections/);
          assert.match(sql,/c.status='connected'/);
          return null;
        }};
      }};
    }}} as Env;
  const app=new Hono<ContextEnv>();app.route('/',flowEmailAuthRoutes);
  const response=await app.request('/auth/password/start',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({email:'not-linked@example.test'})},env);
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{challengeRequired:true},'Keep account discovery private');
  assert.equal(response.headers.getSetCookie().length,0);
  assert.equal(providerRequests,0,'This path never reaches the mail provider');
});
