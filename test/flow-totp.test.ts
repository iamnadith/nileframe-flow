import assert from 'node:assert/strict';
import test from 'node:test';
import {authenticatorCounter,flowAuthenticator,newAuthenticatorSecret} from '../src/server/flow-totp';

// RFC 6238 SHA-1 seed. Flow uses the interoperable six-digit profile.
const secret='GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
test('Flow authenticator matches standard vectors, skew and replay boundaries',()=>{
  assert.equal(authenticatorCounter(secret,'287082',null,59000),1);
  assert.equal(authenticatorCounter(secret,'287082',1,59000),null);
  assert.equal(authenticatorCounter(secret,'287082',null,89000),1);
  assert.equal(authenticatorCounter(secret,'287082',null,119000),null);
  for(const invalid of ['28708','0287082','287 082','abcdef',''])assert.equal(authenticatorCounter(secret,invalid,null,59000),null);
});
test('Flow enrollment uses a fresh private secret and its own issuer',()=>{
  const first=newAuthenticatorSecret(),second=newAuthenticatorSecret();
  assert.match(first,/^[A-Z2-7]{32}$/);assert.notEqual(first,second);
  const uri=new URL(flowAuthenticator(first,'user@example.test').toString());
  assert.equal(uri.protocol,'otpauth:');assert.equal(uri.searchParams.get('issuer'),'Nileframe Flow');
  assert.equal(uri.searchParams.get('period'),'30');assert.equal(uri.searchParams.get('digits'),'6');
});
