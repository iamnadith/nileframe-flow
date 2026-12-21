export function normalizeReferenceCode(value:string){
  return value.trim().normalize('NFKC').toUpperCase().replace(/[\u2010\u2011\u2013\u2014_]/g,'-');
}
export function inferReferenceCode(...values:string[]){
  for(const value of values){
    let text=value;
    try{text=decodeURIComponent(text);}catch{}
    text=normalizeReferenceCode(text);
    const fc2=/(?:^|[^A-Z0-9])FC2[-\s]*(?:PPV[-\s]*)?(\d{5,10})(?![A-Z0-9])/i.exec(text);
    if(fc2)return 'FC2-PPV-'+fc2[1];
    const release=/(?:^|[^A-Z0-9])([A-Z]{2,12})[-\s]?(\d{2,8})(?![A-Z0-9])/i.exec(text);
    if(release)return release[1]+'-'+release[2];
  }
  return '';
}
export function referenceCode(explicit:string|undefined,...values:string[]){
  return explicit?.trim()||inferReferenceCode(...values);
}
