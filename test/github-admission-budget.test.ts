import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {workerWorkflow} from '../src/server/github-provisioning';
import {authorizeWorkflow} from '../src/server/github-workflow-trust';
import type {Account} from '../src/server/github-oauth';
import type {Env} from '../src/server/types';

function workflow(budget:number){return workerWorkflow({PUBLIC_ORIGIN:'https://flow.example.test'} as Env,{id:'fixture',runner_slots:budget} as Account);}
function admitted(source:string,event:string,slot?:string){
  const expression=source.match(/^    if: \$\{\{ (.+) \}\}$/m)?.[1];assert.ok(expression);
  return runInNewContext(expression,{github:{event_name:event},inputs:{slot},fromJSON:JSON.parse,
    contains:(values:unknown[],value:unknown)=>values.includes(value)},{timeout:1000});
}

test('every generated positive admission budget rejects higher slots before allocating a job',()=>{
  for(let budget=1;budget<=5;budget++){
    const source=workflow(budget);
    for(let slot=1;slot<=5;slot++)assert.equal(admitted(source,'workflow_dispatch',String(slot)),slot<=budget);
    for(const slot of [undefined,'','0','6','01','arbitrary'])assert.equal(admitted(source,'workflow_dispatch',slot),false);
    assert.equal(admitted(source,'schedule','1'),false);
    assert.equal(admitted(source,'push','1'),false);
    const options=source.slice(source.indexOf('      slot:'),source.indexOf('permissions:'));
    for(let slot=1;slot<=5;slot++)assert.equal(options.includes("          - '"+slot+"'"),slot<=budget);
    assert.match(source,/group: flow-worker-slot-\$\{\{ inputs.slot \|\| '1' \}\}/);
    assert.equal((source.match(/runs-on:/g)||[]).length,1);
  }
});

test('zero budget denies every trigger and its valid placeholder input cannot allocate a runner',()=>{
  const source=workflow(0);assert.doesNotMatch(source,/^  schedule:/m);
  assert.match(source,/options:\n          - '1'/);
  for(const event of ['schedule','push','workflow_dispatch'])for(const slot of [undefined,'1','5'])assert.equal(admitted(source,event,slot),false);
});

test('invalid budgets fail closed instead of rendering enlarged or malformed admission',()=>{
  for(const budget of [-1,6,1.5,NaN,Infinity])assert.throws(()=>workflow(budget),/Invalid worker admission budget/);
});

test('grace workflow trust rejects an old larger admission budget and preserves compatible budgets',async()=>{
  const account={repository:'fixture/worker',repository_id:'20',github_id:'10',visibility:'public',branch:'main',
    workflow_sha:'2'.repeat(40),capacity_protocol:1,runner_slots:4,id:'fixture'} as Account;
  const claims={runner_environment:'github-hosted',repository_visibility:'public',repository_owner_id:'10',repository_id:'20',
    repository:'fixture/worker',ref:'refs/heads/main',workflow_ref:'fixture/worker/.github/workflows/flow-worker.yml@refs/heads/main',
    event_name:'workflow_dispatch',sha:'1'.repeat(40),run_id:'100',run_attempt:'1'};
  let budget:unknown=5;
  const env={DB:{prepare:()=>({bind:()=>({first:async()=>({capacity_protocol:1,runner_slots:budget})})})}} as unknown as Env;
  await assert.rejects(authorizeWorkflow(env,account,claims),/exceeds the current runner admission budget/);
  for(const compatible of [4,3]){budget=compatible;await authorizeWorkflow(env,account,claims);}
  budget=undefined;await assert.rejects(authorizeWorkflow(env,account,claims),/exceeds the current runner admission budget/);
});
