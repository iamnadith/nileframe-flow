import test from 'node:test';
import assert from 'node:assert/strict';
import {api,ApiError} from '../src/lib/api';

test('a fast interrupted browse status read retries once without replaying its submission',async t=>{
  let calls=0;
  t.mock.method(globalThis,'fetch',async(input:RequestInfo|URL,init?:RequestInit)=>{
    assert.equal(input,'/api/browse/pages/fixture');assert.equal(init?.method,'GET');
    if(++calls===1)throw new TypeError('Failed to fetch');
    return Response.json({page:{status:'ready'}});
  });
  assert.deepEqual(await api('/browse/pages/fixture'),{page:{status:'ready'}});assert.equal(calls,2);
});

test('read recovery is bounded and never retries writes or unrelated endpoints',async t=>{
  let calls=0;t.mock.method(globalThis,'fetch',async()=>{calls++;throw new TypeError('Failed to fetch');});
  for(const [path,method,count] of [['/browse/pages/fixture','GET',2],['/browse/pages','POST',1],['/browse/transfers','POST',1],['/worker/dispatch','POST',1],['/settings','GET',1]] as const){
    calls=0;await assert.rejects(api(path,undefined,method),ApiError);assert.equal(calls,count,path);
  }
});

test('changing the selected page cancels the retry before any second request',async t=>{
  const stop=new AbortController();let calls=0;
  t.mock.method(globalThis,'fetch',async()=>{calls++;setTimeout(()=>stop.abort(),20);throw new TypeError('Failed to fetch');});
  await assert.rejects(api('/browse/pages/fixture',undefined,'GET',stop.signal),{name:'AbortError'});assert.equal(calls,1);
});

test('HTTP failures are returned without replaying the request',async t=>{
  let calls=0;t.mock.method(globalThis,'fetch',async()=>{calls++;return Response.json({error:'Source not found'},{status:404});});
  await assert.rejects(api('/browse/pages/fixture'),(error:unknown)=>error instanceof ApiError&&error.status===404);assert.equal(calls,1);
});
