import assert from 'node:assert/strict';
import test from 'node:test';
import {generateKeyPair,SignJWT,createLocalJWKSet,exportJWK} from 'jose';
import {verifiedGoogleIdentity,flowGoogleCallback,flowGoogleEnabled} from '../src/server/flow-google';
import type {Env} from '../src/server/types';

const env={PUBLIC_ORIGIN:'https://flow.example.test',AUTH_GOOGLE_ID:'flow-client',AUTH_GOOGLE_SECRET:'fixture'} as Env;
test('Flow verifies signed Google identities and rejects cross-client, forged, expired and unverified claims',async()=>{
  const keys=await generateKeyPair('RS256'),other=await generateKeyPair('RS256');
  const jwk=await exportJWK(keys.publicKey);jwk.kid='flow-test';
  const resolver=createLocalJWKSet({keys:[jwk]});
  async function token(overrides:Record<string,unknown>={},foreign=false){
    return new SignJWT({sub:'google-subject',email:'Member@Example.test',email_verified:true,nonce:'request-nonce',...overrides})
      .setProtectedHeader({alg:'RS256',kid:'flow-test'}).setIssuer('https://accounts.google.com')
      .setAudience('flow-client').setIssuedAt().setExpirationTime('5m')
      .sign(foreign?other.privateKey:keys.privateKey);
  }
  assert.deepEqual(await verifiedGoogleIdentity(env,await token(),'request-nonce',resolver),{subject:'google-subject',email:'member@example.test'});
  for(const payload of [{email_verified:false},{email_verified:'true'},{nonce:'another-request'},{nonce:undefined},{azp:'dashboard-client'},{email:'invalid'}])
    await assert.rejects(verifiedGoogleIdentity(env,await token(payload),'request-nonce',resolver));
  await assert.rejects(verifiedGoogleIdentity({...env,AUTH_GOOGLE_ID:'dashboard-client'},await token(),'request-nonce',resolver));
  await assert.rejects(verifiedGoogleIdentity(env,await token({},true),'request-nonce',resolver));
  const expired=await new SignJWT({sub:'google-subject',email:'member@example.test',email_verified:true,nonce:'request-nonce'})
    .setProtectedHeader({alg:'RS256',kid:'flow-test'}).setIssuer('https://accounts.google.com').setAudience('flow-client')
    .setIssuedAt(Math.floor(Date.now()/1000)-1000).setExpirationTime(Math.floor(Date.now()/1000)-600).sign(keys.privateKey);
  await assert.rejects(verifiedGoogleIdentity(env,expired,'request-nonce',resolver));
  const wrongIssuer=await new SignJWT({sub:'subject',email:'member@example.test',email_verified:true,nonce:'request-nonce'})
    .setProtectedHeader({alg:'RS256',kid:'flow-test'}).setIssuer('https://dashboard.example.test').setAudience('flow-client')
    .setIssuedAt().setExpirationTime('5m').sign(keys.privateKey);
  await assert.rejects(verifiedGoogleIdentity(env,wrongIssuer,'request-nonce',resolver));
  assert.equal(flowGoogleCallback(env),'https://flow.example.test/api/auth/google/callback');
  assert.equal(flowGoogleEnabled({...env,AUTH_GOOGLE_SECRET:''}),false);
});
