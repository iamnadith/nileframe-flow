import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {waitForSourcePage} from '../src/lib/source-page-poll';

test('source reads remain pending beyond five minutes and finish after human verification',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});let reads=0,pending=0;
  t.mock.method(globalThis,'fetch',async(_input:RequestInfo|URL,init?:RequestInit)=>{
    assert.equal(init?.method,'GET');reads++;
    return Response.json({page:{id:'fixture',status:reads===230?'ready':'running'}});
  });
  const stop=new AbortController();let completed=false;
  const result=waitForSourcePage({id:'fixture',status:'queued'},stop.signal,page=>assert.equal(page.id,'fixture'),()=>pending++).then(page=>{completed=true;return page;});
  for(let i=0;i<230;i++){t.mock.timers.tick(1500);await nextTurn();if(i===210)assert.equal(completed,false);}
  assert.equal((await result).status,'ready');assert.equal(reads,230);assert.equal(pending,230);
});

test('closing a source request cancels its pending timer without reading again',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});let reads=0;
  t.mock.method(globalThis,'fetch',async()=>{reads++;return Response.json({});});
  const stop=new AbortController();const result=waitForSourcePage({id:'fixture',status:'running'},stop.signal,()=>{});
  stop.abort();await assert.rejects(result,{name:'AbortError'});t.mock.timers.tick(1500);assert.equal(reads,0);
});

test('terminal failures and changed identities stop polling',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});let reads=0;
  t.mock.method(globalThis,'fetch',async()=>{reads++;return Response.json({page:{id:'different',status:'ready'}});});
  const stop=new AbortController();
  assert.equal((await waitForSourcePage({id:'fixture',status:'failed'},stop.signal,()=>{})).status,'failed');assert.equal(reads,0);
  const result=waitForSourcePage({id:'fixture',status:'running'},stop.signal,page=>assert.equal(page.id,'fixture'));
  const rejected=assert.rejects(result);t.mock.timers.tick(1500);await rejected;assert.equal(reads,1);
});
