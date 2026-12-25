import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBootstrapSql, buildWranglerConfig, hashOwnerPin } from '../scripts/prepare-staging-bootstrap.mjs';

const env = {
  STAGING_BUSINESS_NAME: "Emmy's Test Kitchen",
  STAGING_BUSINESS_SLUG: 'emmy-test-kitchen',
  STAGING_OWNER_NAME: 'Emmy Owner',
  STAGING_OWNER_EMAIL: 'owner@example.invalid',
  STAGING_OWNER_PIN: '123456',
  STAGING_OUTLET_NAME: 'Main Outlet',
  STAGING_OUTLET_CODE: 'MAIN',
};

test('owner PIN hash matches the Worker PBKDF2 storage format', () => {
  const hash = hashOwnerPin('123456', '00112233445566778899aabbccddeeff');
  assert.match(hash, /^pbkdf2-sha256\$600000\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  assert.ok(!hash.includes('123456'));
});

test('bootstrap SQL creates GMD business, outlet, owner and outlet access idempotently', () => {
  const sql = buildBootstrapSql(env, '00112233445566778899aabbccddeeff');
  assert.match(sql, /'GMD','Africa\/Banjul'/);
  assert.match(sql, /'outlet_main'/);
  assert.match(sql, /'staff_owner'/);
  assert.match(sql, /ON CONFLICT\(business_id,id\) DO UPDATE SET pin_hash=COALESCE/);
  assert.match(sql, /INSERT OR IGNORE INTO staff_outlet_access/);
  assert.ok(!sql.includes('123456'));
  assert.ok(sql.includes("Emmy''s Test Kitchen"));
  assert.equal(sql.trim().split('\n').length, 4);
});

test('Wrangler config is staging-only and binds the configured D1 database', () => {
  const config = buildWranglerConfig('12345678-1234-1234-1234-123456789abc', 'a'.repeat(32));
  assert.match(config, /name = "restaurant-pos-api-staging"/);
  assert.match(config, /database_name = "restaurant-pos-staging"/);
  assert.match(config, /database_id = "12345678-1234-1234-1234-123456789abc"/);
  assert.ok(!config.includes('database_name = "restaurant-pos"'));
});

test('rejects malformed PINs and Cloudflare identifiers', () => {
  assert.throws(() => hashOwnerPin('12345', '00112233445566778899aabbccddeeff'));
  assert.throws(() => buildWranglerConfig('not-a-database-id', 'a'.repeat(32)));
  assert.throws(() => buildWranglerConfig('12345678-1234-1234-1234-123456789abc', 'bad'));
});
