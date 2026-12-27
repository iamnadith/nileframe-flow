export function normalizeReferenceCode(value:string){
  return value.trim().normalize('NFKC').toUpperCase().replace(/[\u2010\u2011\u2013\u2014_]/g,'-');
}
export const catalogCode=/^(?:FC2-PPV-\d{5,10}|C-\d{4}|(?:MUSUME-\d{6}-\d{2}|PACOPACOMAMA-\d{6}-\d{3})|(?!(?:MUSUME|PACOPACOMAMA)-)[A-Z]{2,12}-\d{2,8})$/;
export function sourceReferenceCode(value:string):string{
  try{
    const url=new URL(value);
    if(!/^(?:www\.)?missav\.(?:ai|ws|live)$|^(?:www\.)?missav123\.com$/.test(url.hostname))return '';
    const match=/^\/(?:dm\d+\/)?(?:(?:en|ja|zh|cn|tw)\/)?([^/]+)\/?$/.exec(url.pathname);
    if(!match)return '';
    const leaf=normalizeReferenceCode(decodeURIComponent(match[1])).replace(/-UNCENSORED-LEAK$/,'');
    if(!catalogCode.test(leaf)&&!/^(?:FC2-\d{5,10}|[A-Z]{2,12}\d{2,8})$/.test(leaf))return '';
    return inferReferenceCode(leaf);
  }catch{return '';}
}
export function inferReferenceCode(...values:string[]):string{
  const routed=new Set(values.filter(value=>/^https?:\/\//i.test(value)).map(sourceReferenceCode).filter(Boolean));
  if(routed.size)return routed.size===1?[...routed][0]:'';

  const ordered=[...values.filter(value=>!/^https?:\/\//i.test(value)),...values.filter(value=>/^https?:\/\//i.test(value))];
  for(const value of ordered){
    let text=value;
    try{if(/^https?:\/\//i.test(text))text=new URL(text).pathname;text=decodeURIComponent(text);}catch{}
    text=normalizeReferenceCode(text);
    const codes=new Set<string>();
    const special=/(?:^|[^A-Z0-9])((?:MUSUME-\d{6}-\d{2}|PACOPACOMAMA-\d{6}-\d{3})|C-\d{4})(?![A-Z0-9]|-\d)/g;
    for(const match of text.matchAll(special))codes.add(match[1]);
    text=text.replace(special,' ');
    const fc2=/(?:^|[^A-Z0-9])FC2[-\s]*(?:PPV[-\s]*)?(\d{5,10})(?![A-Z0-9])/gi;
    for(const match of text.matchAll(fc2))codes.add('FC2-PPV-'+match[1]);
    for(const match of text.replace(fc2,' ').matchAll(/(?:^|[^A-Z0-9])([A-Z]{2,12})[-\s]?(\d{2,8})(?![A-Z0-9])/gi)){
      if(!['MUSUME','PACOPACOMAMA','HD','UHD','FHD','EP','VOL','PART','VIDEO','HEVC','AVC','MP'].includes(match[1]))codes.add(match[1]+'-'+match[2]);
    }
    if(codes.size)return codes.size===1?[...codes][0]:'';
  }
  return '';
}
export function referenceCode(explicit:string|undefined,...values:string[]){
  return explicit?.trim()||inferReferenceCode(...values);
}
