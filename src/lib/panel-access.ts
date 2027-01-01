import {api,ApiError} from './api';

type Approval = {authorized:true} | {authorized:false;approvalUrl:string};

// Poll only an existing request after a transport or gateway failure.
// An explicit refusal must discard the old URL and end the waiting operation.
export function panelCheckInterrupted(error:unknown){
  return error instanceof ApiError && [0,502,503,504].includes(error.status);
}

export async function checkPanelAccess(panelId:string,signal:AbortSignal):Promise<Approval>{
  const result=await api<{authorized?:unknown;approvalUrl?:unknown}>(
    '/panels/'+encodeURIComponent(panelId)+'/authorize',{},'POST',signal,
  );
  if(result.authorized===true)return {authorized:true};
  if(result.authorized===false&&typeof result.approvalUrl==='string'&&URL.canParse(result.approvalUrl)){
    // Flow's server also checks the exact origin against the selected installation.
    const url=new URL(result.approvalUrl);
    const local=url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname);
    if((url.protocol==='https:'||local)&&!url.username&&!url.password&&url.pathname==='/integrations/approve')
      return {authorized:false,approvalUrl:url.href};
  }
  throw new Error('Media Panel did not return a valid approval. Check the panel connection and try again.');
}
