import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {runInNewContext} from 'node:vm';
import {admissionBudget,capacityProtocol,slotOccupancy,type RunnerOwner} from '../src/server/github-capacity';
import {workerWorkflow,workerVersion} from '../src/server/github-provisioning';
import {workerSource} from '../src/server/worker-source';
import type {Account} from '../src/server/github-oauth';
import type {Env} from '../src/server/types';

const generated=(runner_slots=5)=>workerWorkflow({PUBLIC_ORIGIN:'https://flow.example.test'} as Env,{id:'fixture',runner_slots} as Account);
const workflow=generated();
// Evaluate the actual generated workflow's small expression subset. Allocation
// happens only after its job condition and workflow concurrency have passed.
function admission(event:string,slot?:string,purpose='transfer',dispatchId=crypto.randomUUID(),runnerSlots=5){
  const workflow=generated(runnerSlots);
  const github={event_name:event,run_id:'123'},inputs={slot,purpose,dispatch_id:dispatchId};
  const context={github,inputs,fromJSON:JSON.parse,contains:(values:unknown[],value:unknown)=>values.includes(value)};
  const expression=workflow.match(/^    if: \$\{\{ (.+) \}\}$/m)?.[1];
  const group=workflow.match(/^  group: (.+)$/m)?.[1];assert.ok(expression&&group);
  if(!runInNewContext(expression,context,{timeout:1000}))return null;
  return group.replace(/\$\{\{ (.+?) \}\}/g,(_,value)=>String(runInNewContext(value,context,{timeout:1000})));
}
function simulator(runnerSlots=5){
  const running=new Set<string>(),pending=new Set<string>();let peak=0;
  return {running,pending,get peak(){return peak;},
    trigger(event:string,slot?:string,purpose?:string){const group=admission(event,slot,purpose,crypto.randomUUID(),runnerSlots);if(!group)return;
      if(running.has(group))pending.add(group);else running.add(group);peak=Math.max(peak,running.size);},
    finish(slot:number){const group='flow-worker-slot-'+slot;running.delete(group);if(pending.delete(group))running.add(group);},
  };
}
function owner(extra:Partial<RunnerOwner>):RunnerOwner{
  return {id:crypto.randomUUID(),run_id:null,repository_id:'20',slot:1,capacity_protocol:1,kind:'dispatch',purpose:'transfer',state:'uncertain',admission_sha:'head',runner_slots:5,...extra};
}
test('only explicit Flow dispatches allocate runner slots',()=>{
  const github=simulator();for(let slot=1;slot<=5;slot++)github.trigger('workflow_dispatch',String(slot));
  github.trigger('workflow_dispatch','1');
  for(const event of ['schedule','push','repository_dispatch'])github.trigger(event,'1');
  assert.equal(github.running.size,5);assert.equal(github.pending.size,1);assert.equal(github.peak,5);
  github.finish(1);assert.equal(github.running.size,5);
});
test('browse and transfer dispatches share the same bounded runner slots',()=>{
  const github=simulator();
  for(let slot=1;slot<=5;slot++)github.trigger('workflow_dispatch',String(slot),slot===2?'browse':'transfer');
  assert.equal(github.peak,5);assert.equal(github.running.size,5);assert.equal(github.pending.size,0);
  github.finish(1);assert.equal(github.running.size,4);
});
test('four-slot workflow rejects slot five before allocation',()=>{
  const github=simulator(4);
  for(let slot=1;slot<=5;slot++)github.trigger('workflow_dispatch',String(slot));
  assert.equal(github.running.size,4);assert.equal(github.pending.size,0);assert.equal(github.peak,4);
  assert.equal(admission('workflow_dispatch','5','transfer',crypto.randomUUID(),4),null);
  assert.equal(admission('schedule','1','transfer',crypto.randomUUID(),4),null);
  assert.doesNotMatch(generated(4),/^          - '5'$/m);
});

test('zero-slot workflow denies all job allocation paths',()=>{
  const github=simulator(0);github.trigger('schedule','1');
  for(let slot=1;slot<=5;slot++)github.trigger('workflow_dispatch',String(slot));
  assert.equal(github.running.size,0);assert.equal(github.pending.size,0);assert.equal(github.peak,0);
  assert.doesNotMatch(generated(0),/^  schedule:/m);
  assert.doesNotMatch(generated(0),/github\.event_name == 'schedule'/);
  assert.equal(admission('workflow_dispatch','1','browse',crypto.randomUUID(),0),null);
});

test('invalid or missing dispatch slots cannot reach runner allocation',()=>{
  const github=simulator();for(const slot of [undefined,'','0','6','01','1.0','-1','arbitrary','1\n'])github.trigger('workflow_dispatch',slot);
  github.trigger('push','1');assert.equal(github.running.size,0);
});
test('Reusable workers install standard Chrome only after a probe confirms due work',()=>{
  const source=generated();
  assert.match(source,/if: steps\.probe\.outputs\.browser_required == 'true'/);
  assert.match(source,/playwright==1\.66\.1/);
  assert.match(source,/python -m playwright install --with-deps chrome/);
  assert.match(source,/FLOW_CUSTOM_PLAYWRIGHT_ENABLED=1/);
  assert.ok(source.indexOf('Install browser runtime for reusable workers')<source.indexOf('Run finite worker'));
  assert.equal((source.match(/Install browser runtime for reusable workers/g)||[]).length,1);
  assert.match(source,/python workers\/flow-worker\.py --probe/);
  assert.match(source,/python workers\/flow-worker\.py > \/dev\/null/);
  assert.doesNotMatch(source,/python flow-worker\.py/);
});
test('dispatch IDs and purpose changes cannot create another group for an occupied slot',()=>{
  assert.equal(admission('workflow_dispatch','2','transfer'),admission('workflow_dispatch','2','browse'));
  assert.equal(admission('schedule','1'),null);
  assert.equal((workflow.match(/runs-on:/g)||[]).length,1);
});
test('unknown outcomes reserve their slot without using an execution-age timeout',()=>{
  const occupied=slotOccupancy([owner({slot:1}),owner({slot:2,run_id:'123'})],'20',5);
  assert.deepEqual(occupied.availableSlots,[3,4,5]);assert.equal(occupied.used,2);
  const shared=slotOccupancy([owner({kind:'probe',slot:1}),owner({slot:1})],'20',5);
  assert.equal(shared.used,1);assert.deepEqual(shared.availableSlots,[2,3,4,5]);
});
test('one unresolved historical owner leaves four admitted groups and five leave none',()=>{
  const legacy=owner({admission_sha:null,runner_slots:null,capacity_protocol:0,slot:null});
  assert.equal(admissionBudget([legacy],'20',5).budget,4);
  const reduced=slotOccupancy([legacy],'20',5,4);
  assert.equal(reduced.quarantine,1);assert.deepEqual(reduced.availableSlots,[1,2,3,4]);assert.equal(reduced.used,1);
  assert.equal(admissionBudget(Array.from({length:5},()=>owner({admission_sha:null,runner_slots:null,slot:null})),'20',5).budget,0);
  assert.deepEqual(slotOccupancy(Array.from({length:5},()=>legacy),'20',5,0).availableSlots,[]);
});

test('larger-budget and previous-repository owners are charged separately from newly admitted groups',()=>{
  const legacy=owner({admission_sha:null,runner_slots:null,slot:null});
  const old=owner({admission_sha:'five-slot-source',runner_slots:5,slot:5});
  assert.equal(admissionBudget([legacy,old],'20',5).budget,3);
  assert.deepEqual(slotOccupancy([legacy,old],'20',5,3).availableSlots,[1,2,3]);
  assert.equal(slotOccupancy([legacy,old],'20',5,3).used,2);
  assert.equal(admissionBudget([owner({repository_id:'previous'})],'20',5).budget,4);
  const probe=owner({kind:'probe',slot:1,runner_slots:4}),dispatch=owner({slot:1,runner_slots:4});
  assert.equal(slotOccupancy([legacy,probe,dispatch],'20',5,4).used,2);
  assert.deepEqual(slotOccupancy([legacy,probe],'20',5,4).availableSlots,[1,2,3,4]);
  assert.deepEqual(slotOccupancy([legacy,probe,dispatch],'20',5,4).availableSlots,[2,3,4]);
});

test('worker synchronization hash includes the entire generated scheduling protocol',()=>{
  const protocol=workerWorkflow({PUBLIC_ORIGIN:'https://protocol.invalid'} as Env,{id:'protocol'} as Account);
  assert.equal(workerVersion,createHash('sha256').update(String(capacityProtocol)).update(workerSource).update(protocol).digest('hex'));
  assert.notEqual(workerVersion,createHash('sha256').update('purpose-aware-worker-v1\n').update(workerSource).digest('hex'));
});
