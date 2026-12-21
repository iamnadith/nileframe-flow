import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import test from 'node:test';
import { databaseTLS } from '../src/server/database-tls';
import { connect } from '../src/server/database';

test('Supabase transaction pooling retains hostname checks and adds the expected public root', async () => {
  const host = 'aws-0-eu-central-1.pooler.supabase.com';
  const options = databaseTLS(host);
  assert.ok(options && options.ca);
  assert.equal(options.servername, host);
  assert.equal(options.rejectUnauthorized, true);
  const root = new X509Certificate(options.ca.at(-1)!);
  assert.equal(root.fingerprint256, '80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA');
  assert.ok(root.ca && root.verify(root.publicKey));
  const client = connect('postgresql://postgres.sample:fixture@' + host + ':6543/postgres?sslmode=require');
  try {
    assert.equal(client.options.prepare, false);
    assert.deepEqual(client.options.ssl, options);
  } finally {
    await client.end();
  }
});

test('the extra root is scoped to Supabase database hosts', () => {
  const direct = databaseTLS('db.example.supabase.co');
  assert.ok(direct && direct.ca);
  for (const host of ['postgres.example.com', 'pooler.supabase.com.example.com', 'db.example.supabase.co.evil.test', 'other.supabase.co']) {
    assert.deepEqual(databaseTLS(host), {rejectUnauthorized:true});
  }
  assert.equal(databaseTLS('127.0.0.1'), false);
});
