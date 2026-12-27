export const metadataRetryLimit=3;

// Provider failures retry only when temporary. Matching results do not retry
// even when optional fields are missing. Another fetch requires a user request.
export function metadataRetryAt(attempts:number,matched:boolean,review:boolean,errors:{error?:string}[],time:number,options:{savedText?:boolean}={}){
  if(matched||review||attempts>=metadataRetryLimit)return 0;
  const temporary=errors.some(value=>typeof value.error==='string'&&(
    /^(?:TranslationServiceUnavailable|TimeoutError|URLError|OSError|ConnectionError|ConnectionResetError|ConnectionAbortedError|RemoteDisconnected|TimeoutExpired)$/.test(value.error)||
    /\bHTTP (?:429|5\d{2})\b/.test(value.error)||
    /^source_(?:timeout|connection_failed|http_(?:429|500|502|503|504))$/.test(value.error)||
    options.savedText===true&&/^TranslationValidationFailed(?::(?:placeholder_mismatch|non_English|empty|field_limit))?$/.test(value.error)));
  return temporary?time+(attempts<=1?600:1800):0;
}
