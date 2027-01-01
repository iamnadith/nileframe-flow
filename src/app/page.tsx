import {redirect} from 'next/navigation';
import {workspacePath} from '@/lib/workspace-routes';
export default async function Page({searchParams}:{searchParams:Promise<Record<string,string|string[]|undefined>>}){
  const query=await searchParams,params=new URLSearchParams();
  for(const [key,value] of Object.entries(query))if(key!=='view'&&typeof value==='string')params.set(key,value);
  const view=query.view==='metadata'&&query.tab==='mappings'?'mappings':typeof query.view==='string'?query.view:'transfers';
  const target=workspacePath(view);
  redirect(target+(params.size?'?'+params.toString():''));
}
