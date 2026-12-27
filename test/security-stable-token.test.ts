import test from 'node:test';
import assert from 'node:assert/strict';
import {stableToken} from '../src/server/security';
import type {Env} from '../src/server/types';

test('stable credentials are deterministic, scoped and URL-safe',async()=>{
  const env={ENCRYPTION_KEY:'a'.repeat(64)} as Env;
  const token=await stableToken(env,'worker-credential-v1','account/run/transfer');
  assert.equal(token,await stableToken(env,'worker-credential-v1','account/run/transfer'));
  assert.notEqual(token,await stableToken(env,'worker-credential-v1','account/other-run/transfer'));
  assert.notEqual(token,await stableToken(env,'worker-credential-v1','account/run/browse'));
  assert.match(token,/^[A-Za-z0-9_-]{43}$/);
});

test('stable credentials fail closed when the encryption key is malformed',async()=>{
  await assert.rejects(stableToken({ENCRYPTION_KEY:'not-a-key'} as Env,'worker-credential-v1','account/run'),/ENCRYPTION_KEY/);
});
