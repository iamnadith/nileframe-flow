import test from 'node:test';
import assert from 'node:assert/strict';
import {readWithRecovery} from '../src/server/read-recovery';

const failed=()=>Response.json({error:'Database connection interrupted'},{status:503,headers:{'X-Flow-Read-Retry':'1'}});
test('named safe page reads reconnect once after a fast database interruption',async()=>{
 for(const path of ['/api/overview','/api/jobs?before=123','/api/connections','/api/auth/status','/api/watchers']){
  let calls=0;const result=await readWithRecovery(new Request('https://flow.example.test'+path),async()=>++calls===1?failed():Response.json({recovered:true}));
  assert.equal(calls,2);assert.deepEqual(await result.json(),{recovered:true});
 }
});
test('writes, OAuth callbacks and nonlocal reads are never replayed',async()=>{
 for(const [method,path] of [['POST','/api/jobs'],['GET','/api/connect/callback'],['GET','/api/github/callback'],['GET','/api/settings'],['GET','/api/library']]){
  let calls=0;const response=await readWithRecovery(new Request('https://flow.example.test'+path,{method}),async()=>{calls++;return failed();});
  assert.equal(calls,1);assert.equal(response.status,503);
 }
});
test('browsing and video reads recover once after a bounded database timeout without replaying dispatch',async()=>{
 for(const path of ['/api/browse/runner','/api/browse/catalog','/api/browse/pages/11111111-1111-4111-8111-111111111111','/api/library/videos?tag=Drama','/api/metadata/preferences']){
  for(const method of ['GET','POST']){
   let calls=0,time=0;
   const result=await readWithRecovery(new Request('https://flow.example.test'+path,{method}),async()=>{
    calls++;time=8000;
    return calls===1?Response.json({error:'Database timeout'},{status:503,headers:{'X-Flow-Read-Retry':'timeout'}}):Response.json({ok:true});
   },()=>time);
   assert.equal(calls,method==='GET'?2:1);assert.equal(result.status,method==='GET'?200:503);
  }
 }
});
test('recovery is bounded and excludes slow, unrelated and canceled failures',async()=>{
 let calls=0;const request=new Request('https://flow.example.test/api/jobs');
 await readWithRecovery(request,async()=>{calls++;return failed();});assert.equal(calls,2);
 calls=0;let clock=0;await readWithRecovery(request,async()=>{calls++;clock=10000;return failed();},()=>clock);assert.equal(calls,1);
 calls=0;await readWithRecovery(request,async()=>{calls++;return Response.json({error:'Other failure'},{status:503});});assert.equal(calls,1);
 const stop=new AbortController();stop.abort();calls=0;
 await readWithRecovery(new Request(request,{signal:stop.signal}),async()=>{calls++;return failed();});assert.equal(calls,1);
});
