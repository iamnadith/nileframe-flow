import test from 'node:test';
import assert from 'node:assert/strict';
import {extraWorkflowPaths,forkIncludesUpstreamHead,listWorkflowFiles,synchronizeForkToUpstream} from '../src/server/github-source-sync';

test('fork sync accepts only an exact upstream merge base',()=>{
  assert.equal(forkIncludesUpstreamHead({status:'ahead',base_commit:{sha:'upstream'},merge_base_commit:{sha:'upstream'}}),true);
  assert.equal(forkIncludesUpstreamHead({status:'identical',base_commit:{sha:'upstream'},merge_base_commit:{sha:'upstream'}}),true);
  assert.equal(forkIncludesUpstreamHead({status:'ahead',base_commit:{sha:'upstream'},merge_base_commit:{sha:'older'}}),false);
  assert.equal(forkIncludesUpstreamHead({status:'behind',base_commit:{sha:'upstream'},merge_base_commit:{sha:'older'}}),false);
});

test('behind fork sync merges the whole upstream branch and verifies the new base',async()=>{
  const comparisons=[
    {status:'behind',base_commit:{sha:'upstream-2'},merge_base_commit:{sha:'upstream-1'}},
    {status:'ahead',base_commit:{sha:'upstream-2'},merge_base_commit:{sha:'upstream-2'}},
  ];let merges=0;
  const source=await synchronizeForkToUpstream(async()=>comparisons.shift()!,async()=>{merges++;});
  assert.equal(source,'upstream-2');assert.equal(merges,1);
});

test('fork sync retries when upstream advances while a merge is in flight',async()=>{
  const comparisons=[
    {status:'diverged',base_commit:{sha:'upstream-2'},merge_base_commit:{sha:'upstream-1'}},
    {status:'behind',base_commit:{sha:'upstream-3'},merge_base_commit:{sha:'upstream-2'}},
    {status:'ahead',base_commit:{sha:'upstream-3'},merge_base_commit:{sha:'upstream-3'}},
  ];let merges=0;
  const source=await synchronizeForkToUpstream(async()=>comparisons.shift()!,async()=>{merges++;});
  assert.equal(source,'upstream-3');assert.equal(merges,2);
});

test('fork sync refuses ambiguous comparisons and unresolved merge conflicts',async()=>{
  await assert.rejects(()=>synchronizeForkToUpstream(async()=>({status:'unknown'}),async()=>{}),/could not prove/);
  await assert.rejects(()=>synchronizeForkToUpstream(async()=>({status:'behind',base_commit:{sha:'upstream'},merge_base_commit:{sha:'old'}}),async()=>{throw Error('conflict');}),/conflict/);
});

test('workflow cleanup only selects extra top-level YAML workflows',()=>{
  const entries=[
    {path:'.github/workflows/flow-worker.yml',type:'blob'},
    {path:'.github/workflows/ci.yaml',type:'file'},
    {path:'.github/workflows/release.yml',type:'blob'},
    {path:'.github/workflows/nested/keep.yml',type:'blob'},
    {path:'.github/workflows/README.md',type:'blob'},
    {path:'workers/flow-worker.py',type:'blob'},
  ];
  assert.deepEqual(extraWorkflowPaths(entries).map(entry=>entry.path),[
    '.github/workflows/ci.yaml','.github/workflows/release.yml',
  ]);
});

test('workflow inventory paginates and fails closed on a missing or truncated page',async()=>{
  const pages=[
    [{path:'.github/workflows/first.yml',type:'file'},{path:'.github/workflows/second.yml',type:'file'}],
    [{path:'.github/workflows/flow-worker.yml',type:'file'}],
  ];const requested:number[]=[];
  const all=await listWorkflowFiles(async page=>{requested.push(page);return pages[page-1]??[];},2,3);
  assert.deepEqual(requested,[1,2]);assert.equal(all.length,3);
  await assert.rejects(()=>listWorkflowFiles(async page=>page===1?pages[0]:null,2,3),/incomplete worker workflow inventory/);
  await assert.rejects(()=>listWorkflowFiles(async()=>[{path:'.github/workflows/one.yml',type:'file'}],1,2),/safe page limit/);
});
