import {generateKeyPairSync,randomBytes,createHash,sign} from 'node:crypto';
import {isoCBOR} from '@simplewebauthn/server/helpers';
import type {RegistrationResponseJSON,AuthenticationResponseJSON} from '@simplewebauthn/server';

// A disposable EC authenticator; verification still runs through the actual
// SimpleWebAuthn implementation. No private account or device is involved.
export function virtualPasskey(origin:string,userHandle:string){
  const {privateKey,publicKey}=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
  const jwk=publicKey.export({format:'jwk'}),id=randomBytes(32),rawId=id.toString('base64url');
  const cbor=(entries:[string|number,Parameters<typeof isoCBOR.encode>[0]][])=>Buffer.from(isoCBOR.encode(new Map(entries)));
  const cose=cbor([[1,2],[3,-7],[-1,1],[-2,new Uint8Array(Buffer.from(jwk.x!,'base64url'))],[-3,new Uint8Array(Buffer.from(jwk.y!,'base64url'))]]);
  const rpHash=createHash('sha256').update(new URL(origin).hostname).digest();
  function data(challenge:string,register:boolean,counter:number,assertionOrigin=origin){
    const client=Buffer.from(JSON.stringify({type:register?'webauthn.create':'webauthn.get',challenge,origin:assertionOrigin,crossOrigin:false}));
    const count=Buffer.alloc(4);count.writeUInt32BE(counter);
    return {client,header:Buffer.concat([rpHash,Buffer.from([register?0x45:0x05]),count])};
  }
  return {
    credentialId:rawId,
    registration(challenge:string):RegistrationResponseJSON{
      const {client,header}=data(challenge,true,0),length=Buffer.alloc(2);length.writeUInt16BE(id.length);
      const authData=Buffer.concat([header,Buffer.alloc(16),length,id,cose]);
      return {id:rawId,rawId,type:'public-key',clientExtensionResults:{},response:{
        clientDataJSON:client.toString('base64url'),transports:['internal'],
        attestationObject:cbor([['fmt','none'],['attStmt',new Map()],['authData',new Uint8Array(authData)]]).toString('base64url'),
      }};
    },
    assertion(challenge:string,counter:number,assertionOrigin=origin):AuthenticationResponseJSON{
      const {client,header}=data(challenge,false,counter,assertionOrigin);
      return {id:rawId,rawId,type:'public-key',clientExtensionResults:{},response:{clientDataJSON:client.toString('base64url'),
        authenticatorData:header.toString('base64url'),userHandle,
        signature:sign('sha256',Buffer.concat([header,createHash('sha256').update(client).digest()]),privateKey).toString('base64url')}};
    },
  };
}
