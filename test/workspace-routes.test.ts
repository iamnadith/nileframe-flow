import assert from 'node:assert/strict';
import test from 'node:test';
import {access} from 'node:fs/promises';
import Page from '../src/app/page';
import {workspacePaths,workspacePath,workspaceView} from '../src/lib/workspace-routes';

test('workspace destinations have real root page files and round-trip without a view parameter',async()=>{
  for(const [view,path] of Object.entries(workspacePaths)){
    assert.equal(workspaceView(path),view);assert.equal(workspacePath(view),path);
    await access(new URL('../src/app/(workspace)'+path+'/page.tsx',import.meta.url));
    assert.ok(!path.includes('?'));
  }
});
test('legacy root links redirect to local pages while preserving mapping and callback state',async()=>{
  for(const [query,target] of [
    [{view:'account'},'/profile'],[{view:'workers',github:'connected'},'/workers?github=connected'],
    [{view:'metadata',tab:'mappings',panel:'panel-a'},'/mappings?tab=mappings&panel=panel-a'],
    [{flowGoogle:'verify'},'/transfers?flowGoogle=verify'],[{view:'https://untrusted.test'},'/transfers'],
  ] as const){
    await assert.rejects(Page({searchParams:Promise.resolve({...query})}),
      (error:unknown)=>typeof (error as {digest?:string}).digest==='string'&&(error as {digest:string}).digest.includes(';'+target+';'));
  }
});
