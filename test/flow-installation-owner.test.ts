import assert from 'node:assert/strict';
import test from 'node:test';
import {dashboardAccess,memberFrom} from '../src/server/dashboard-access';
import type {Env} from '../src/server/types';

test('only the explicit live application-owner claim reaches Flow; global Dashboard roles do not',async()=>{
  const env={PUBLIC_ORIGIN:'https://flow.example.test'} as Env;
  const issuer='https://dashboard.example.test',client='fixture-client';
  const identity={issuer,clientId:client,subject:'member',grantId:crypto.randomUUID(),name:'Member',email:'m@example.test',
    panels:[{id:crypto.randomUUID(),name:'Panel',origin:'https://panel.example.test',role:'admin'}]};
  const original=globalThis.fetch;
  let claims:Record<string,unknown>={owner:true,operator:true};
  globalThis.fetch=async()=>Response.json({...identity,...claims});
  try{
    const ordinary=await dashboardAccess(env,issuer,client,'fixture');assert.ok(ordinary);
    assert.equal(memberFrom(ordinary,'connection').installationOwner,false);
    claims={installationOwner:true,owner:false,operator:false};
    const owner=await dashboardAccess(env,issuer,client,'fixture');assert.ok(owner);
    assert.equal(memberFrom(owner,'connection').installationOwner,true);
    claims={installationOwner:'true'};
    await assert.rejects(dashboardAccess(env,issuer,client,'fixture'));
    claims={clientId:'unrelated-client',installationOwner:true};
    await assert.rejects(dashboardAccess(env,issuer,client,'fixture'));
  }finally{globalThis.fetch=original;}
});
