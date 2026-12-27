// A source navigation target, never a cross-media person identity or alias.
export function sourcePerformerSlug(value:string):string|null{
  const input=value.trim();
  if(!input)return null;
  if(/^https?:\/\//i.test(input)){
    try{
      const url=new URL(input);
      if(url.protocol!=='https:'||!['hqporner.com','www.hqporner.com','m.hqporner.com'].includes(url.hostname)||
        url.username||url.password||url.port||url.search||url.hash)return null;
      return /^\/actress\/([A-Za-z0-9_-]{1,120})\/?$/.exec(url.pathname)?.[1]??null;
    }catch{return null;}
  }
  const slug=input.toLowerCase().replace(/\s+/g,'-');
  return /^[a-z0-9_-]{1,120}$/.test(slug)?slug:null;
}
