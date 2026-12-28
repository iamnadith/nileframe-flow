import {api,ApiError} from './api';
import {referenceCode} from './reference-code';

type Start={id:string;generation:number;status:string;assets:{partSize:number;parts:number}[];partChecksum?:string};
type Grant={size:number;url:string;headers:Record<string,string>};

export async function uploadFile(form:FormData,progress:(label:string)=>void){
  const file=form.get('file');
  if(!(file instanceof File)||!file.size||file.size>8*1024**3)throw Error('Choose a nonempty video up to 8 GiB.');
  const {createSHA256,createMD5}=await import('hash-wasm');
  const hash=await createSHA256();
  const chunk=4*1024**2;
  for(let offset=0;offset<file.size;offset+=chunk){
    hash.update(new Uint8Array(await file.slice(offset,offset+chunk).arrayBuffer()));
    progress('Checking file '+Math.round(Math.min(offset+chunk,file.size)*100/file.size)+'%');
  }
  const mime=({mkv:'video/x-matroska',mov:'video/quicktime',m4v:'video/x-m4v',avi:'video/x-msvideo',mp4:'video/mp4',webm:'video/webm'} as Record<string,string>)[file.name.split('.').pop()!.toLowerCase()]||file.type;
  const start=await api<Start>('/uploads',{configurationId:form.get('configurationId')||undefined,configurationRevision:form.get('configurationRevision')?Number(form.get('configurationRevision')):undefined,metadataMappingId:form.get('metadataMappingId')||undefined,title:form.get('title'),referenceCode:referenceCode(String(form.get('referenceCode')||''),file.name,String(form.get('title')||'')),panelId:form.get('panelId'),sha256:hash.digest('hex'),name:file.name,size:file.size,mime});
  if(start.status!=='pending')return start;
  const path='/uploads/'+start.id;
  const {parts,partSize}=start.assets[0];
  if(!Number.isSafeInteger(partSize)||partSize<=0||Math.ceil(file.size/partSize)!==parts)throw Error('Invalid part size from Media Panel.');
  const source=[];
  let lastReport=0;
  for(let number=1;number<=parts;number++){
    progress('Uploading part '+number+' of '+parts);
    const blob=file.slice((number-1)*partSize,number*partSize);
    let checksum;
    if(start.partChecksum==='md5'){
      const md5=await createMD5();
      for(let offset=0;offset<blob.size;offset+=chunk)md5.update(new Uint8Array(await blob.slice(offset,offset+chunk).arrayBuffer()));
      checksum=btoa(String.fromCharCode(...md5.digest('binary')));
    }
    const grant=await api<Grant>(path+'/parts',{generation:start.generation,data:{number,asset:'source',checksum}});
    if(grant.size!==blob.size)throw Error('The panel requested a different file size.');
    const url=new URL(grant.url);
    if(url.protocol!=='https:'&&!(url.protocol==='http:'&&location.hostname==='127.0.0.1'&&url.hostname===location.hostname))throw Error('Storage must use HTTPS.');
    const response=await fetch(url,{method:'PUT',headers:grant.headers,body:blob,credentials:'omit',referrerPolicy:'no-referrer',redirect:'error'});
    if(!response.ok)throw Error('Storage refused the upload. Check the bucket’s CORS configuration.');
    if(parts>1){
      const etag=response.headers.get('etag')?.replaceAll('"','');
      if(!etag)throw Error('Expose ETag in storage CORS settings to finish multipart uploads.');
      source.push({partNumber:number,etag});
    }
    const acknowledged=Math.min(number*partSize,file.size);
    progress('Uploaded '+Math.round(acknowledged*100/file.size)+'% · part '+number+' of '+parts);
    if(number===parts||Date.now()-lastReport>=2000){
      lastReport=Date.now();
      try{
        await api(path+'/progress',{generation:start.generation,uploadedBytes:acknowledged});
      }catch(error){
        // Progress is telemetry. The final receipt still confirms the upload;
        // stale generations and expired browser sessions must stop immediately.
        if(error instanceof ApiError&&error.status>=400&&error.status<500)throw error;
      }
    }
  }
  progress('Confirming upload…');
  return api(path+'/completion',{generation:start.generation,data:{source}});
}
