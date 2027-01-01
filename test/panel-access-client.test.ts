import test from 'node:test';
import assert from 'node:assert/strict';
import {ApiError} from '../src/lib/api';
import {checkPanelAccess,panelCheckInterrupted} from '../src/lib/panel-access';

test('approval status distinguishes a pending link from confirmed panel access',async t=>{
  const approvalUrl='https://panel.example.test/integrations/approve?request=fixture';
  const signal=new AbortController().signal;
  const calls:{path:string;method?:string}[]=[];
  t.mock.method(globalThis,'fetch',async(input:RequestInfo|URL,init?:RequestInit)=>{
    calls.push({path:String(input),method:init?.method});
    return Response.json(calls.length===1?{authorized:false,approvalUrl}:{authorized:true,recoveredJobs:1});
  });
  assert.deepEqual(await checkPanelAccess('account:panel',signal),{authorized:false,approvalUrl});
  assert.deepEqual(await checkPanelAccess('account:panel',signal),{authorized:true});
  assert.deepEqual(calls,Array(2).fill({path:'/api/panels/account%3Apanel/authorize',method:'POST'}));
});

test('invalid decisions never confirm access or leave an actionable link',async t=>{
  const signal=new AbortController().signal;
  const fixtures=[
    {authorized:'false'},{authorized:1},{},{authorized:false},
    ...['not a URL','javascript:alert(1)','https://user@panel.example.test/integrations/approve',
      'https://panel.example.test/another-page','http://panel.example.test/integrations/approve']
      .map(approvalUrl=>({authorized:false,approvalUrl})),
  ];
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>Response.json(fixtures[calls++]));
  for(let index=0;index<fixtures.length;index++)
    await assert.rejects(checkPanelAccess('panel',signal),/did not return a valid approval/);
  assert.equal(calls,fixtures.length);
});

test('only interrupted connections and temporary gateways keep a panel check pending',async t=>{
  for(const status of [0,502,503,504])assert.equal(panelCheckInterrupted(new ApiError('Temporary',status)),true);
  for(const status of [400,401,403,404,409,428,429])assert.equal(panelCheckInterrupted(new ApiError('Denied',status)),false);
  assert.equal(panelCheckInterrupted(new Error('Unexpected response')),false);
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>{calls++;return Response.json({error:'Revoked'},{status:409});});
  await assert.rejects(checkPanelAccess('panel',new AbortController().signal),
    (error:unknown)=>error instanceof ApiError&&error.status===409&&!panelCheckInterrupted(error));
  assert.equal(calls,1);
});
