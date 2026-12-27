import {conflict} from './github-oauth';

export type ForkComparison={
  status:string;
  base_commit?:{sha?:string};
  merge_base_commit?:{sha?:string};
};

export function forkIncludesUpstreamHead(comparison:ForkComparison){
  const base=comparison.base_commit?.sha,mergeBase=comparison.merge_base_commit?.sha;
  return !!base&&mergeBase===base&&(comparison.status==='ahead'||comparison.status==='identical');
}

export async function synchronizeForkToUpstream(
  compare:()=>Promise<ForkComparison>,
  merge:()=>Promise<unknown>,
){
  for(let attempt=0;attempt<3;attempt++){
    const comparison=await compare();
    if(forkIncludesUpstreamHead(comparison))return comparison.base_commit!.sha!;
    if(!['behind','diverged'].includes(comparison.status)||!comparison.base_commit?.sha)
      conflict('GitHub could not prove that this worker fork can sync cleanly with Flow. Dispatch is paused.');
    await merge();
  }
  const final=await compare();
  if(forkIncludesUpstreamHead(final))return final.base_commit!.sha!;
  conflict('The Flow source changed during fork synchronization. Retry Sync before dispatch.');
}

export function extraWorkflowPaths(entries:{path?:string;type?:string}[]){
  return entries.filter(entry=>(entry.type==='blob'||entry.type==='file')&&typeof entry.path==='string'&&
    /^\.github\/workflows\/[^/]+\.(?:yml|yaml)$/i.test(entry.path)&&
    entry.path!=='.github/workflows/flow-worker.yml');
}

export async function listWorkflowFiles(
  readPage:(page:number)=>Promise<{path?:string;type?:string}[]|null>,
  pageSize=100,
  maxPages=10,
){
  const entries:{path?:string;type?:string}[]=[];
  for(let page=1;page<=maxPages;page++){
    const current=await readPage(page);
    if(current===null){
      if(page===1)return entries;
      conflict('GitHub returned an incomplete worker workflow inventory. Dispatch is paused.');
    }
    if(!Array.isArray(current)||current.length>pageSize||current.some(entry=>
      typeof entry.path!=='string'||!['file','blob','dir'].includes(entry.type??'')))
      conflict('GitHub returned an invalid worker workflow inventory. Dispatch is paused.');
    entries.push(...current);
    if(current.length<pageSize)return entries;
  }
  conflict('GitHub workflow inventory exceeded its safe page limit. Dispatch is paused.');
}
