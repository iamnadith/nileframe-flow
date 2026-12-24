export const metadataRetryLimit=3;

// Matching records and review decisions are terminal until an explicit refresh.
// Only identified temporary provider failures justify bounded automatic work.
export function metadataRetryAt(attempts:number,matched:boolean,review:boolean,errors:{error?:string}[],time:number){
  if(matched||review||attempts>=metadataRetryLimit)return 0;
  const temporary=errors.some(value=>typeof value.error==='string'&&(
    /^(?:TimeoutError|URLError|OSError|ConnectionError|ConnectionResetError|ConnectionAbortedError|RemoteDisconnected|TimeoutExpired)$/.test(value.error)||
    /\bHTTP (?:429|5\d{2})\b/.test(value.error)));
  return temporary?time+(attempts<=1?600:1800):0;
}
