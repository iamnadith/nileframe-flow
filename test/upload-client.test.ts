import test from 'node:test';
import assert from 'node:assert/strict';
import {uploadFile} from '../src/lib/upload';

test('browser uploads report only acknowledged parts and retain completion ETags',async t=>{
  for(const failure of ['none','telemetry-503','telemetry-409','missing-etag','storage-503'])await t.test(failure,async()=>{
    const original=globalThis.fetch,puts:number[]=[],reports:number[]=[],parts:{generation:number}[]=[];
    let completed:{generation:number;data:{source:{partNumber:number;etag:string}[]}}|undefined;
    globalThis.fetch=async(input,init)=>{
      const url=String(input),body=init?.body&&typeof init.body==='string'?JSON.parse(init.body):undefined;
      if(url==='/api/uploads')return Response.json({id:'fixture',generation:2,status:'pending',assets:[{parts:3,partSize:4}]});
      if(url.endsWith('/parts')){parts.push(body);return Response.json({size:4,url:'https://storage.example.test/'+body.data.number,headers:{}});}
      if(url.startsWith('https://storage.example.test/')){
        const number=Number(url.split('/').pop());puts.push(number);
        if(failure==='storage-503'&&number===2)return new Response('',{status:503});
        return new Response('',{headers:failure==='missing-etag'&&number===2?{}:{etag:'"etag-'+number+'"'}});
      }
      if(url.endsWith('/progress')){
        assert.equal(body.generation,2);assert.equal(body.uploadedBytes,puts.at(-1)!*4);
        reports.push(body.uploadedBytes);
        return failure.startsWith('telemetry-')?Response.json({error:'Fixture progress failure'},{status:failure==='telemetry-409'?409:503}):Response.json({uploadedBytes:body.uploadedBytes});
      }
      if(url.endsWith('/completion')){completed=body;return Response.json({status:'uploaded'});}
      throw Error('Unexpected request '+url);
    };
    try{
      const form=new FormData();form.set('file',new File(['abcdefghijkl'],'fixture.mp4',{type:'video/mp4'}));form.set('title','Fixture');form.set('panelId','panel');
      if(['telemetry-409','missing-etag','storage-503'].includes(failure)){
        await assert.rejects(uploadFile(form,()=>{}));assert.equal(completed,undefined);
        assert.deepEqual(reports,[4]);assert.deepEqual(puts,failure==='telemetry-409'?[1]:[1,2]);
      }else{
        assert.deepEqual(await uploadFile(form,()=>{}),{status:'uploaded'});
        assert.deepEqual(puts,[1,2,3]);assert.equal(reports[0],4);assert.equal(reports.at(-1),12);
        assert.deepEqual(reports,[4,12]);
        assert.deepEqual(completed,{generation:2,data:{source:[1,2,3].map(partNumber=>({partNumber,etag:'etag-'+partNumber}))}});
      }
      assert.equal(parts[0].generation,2);
    }finally{globalThis.fetch=original;}
  });
});
