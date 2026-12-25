import { pbkdf2Sync, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const required = [
  'CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_ACCOUNT_ID',
  'STAGING_D1_DATABASE_ID',
  'STAGING_BUSINESS_NAME',
  'STAGING_BUSINESS_SLUG',
  'STAGING_OWNER_NAME',
  'STAGING_OWNER_PIN',
  'STAGING_OUTLET_NAME',
  'STAGING_OUTLET_CODE',
];

function sqlString(value) {
  return "'" + String(value).replaceAll("'", "''") + "'";
}

export function hashOwnerPin(pin, saltHex = randomBytes(16).toString('hex')) {
  if (!/^\d{6,12}$/.test(pin)) throw new Error('STAGING_OWNER_PIN must contain 6 to 12 digits');
  if (!/^[0-9a-f]{32}$/i.test(saltHex)) throw new Error('salt must be 16 bytes encoded as hex');
  const derived = pbkdf2Sync(pin, Buffer.from(saltHex, 'hex'), 600_000, 32, 'sha256').toString('hex');
  return `pbkdf2-sha256$600000$${saltHex}$${derived}`;
}

export function buildBootstrapSql(env, saltHex) {
  const slug = String(env.STAGING_BUSINESS_SLUG || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,78}[a-z0-9]$/.test(slug)) {
    throw new Error('STAGING_BUSINESS_SLUG must be 2–80 lowercase letters, numbers or hyphens');
  }
  const businessId = `biz_${slug}`;
  const pinHash = hashOwnerPin(env.STAGING_OWNER_PIN, saltHex);
  const email = String(env.STAGING_OWNER_EMAIL || '').trim();
  const statements = [
    `INSERT OR IGNORE INTO businesses (id,name,slug,default_currency,timezone,status) VALUES (${sqlString(businessId)},${sqlString(env.STAGING_BUSINESS_NAME)},${sqlString(slug)},'GMD','Africa/Banjul','active');`,
    `INSERT OR IGNORE INTO outlets (id,business_id,name,code,timezone,currency,status) VALUES ('outlet_main',${sqlString(businessId)},${sqlString(env.STAGING_OUTLET_NAME)},${sqlString(env.STAGING_OUTLET_CODE)},'Africa/Banjul','GMD','active');`,
    `INSERT INTO staff_users (id,business_id,display_name,email,role,pin_hash,status) VALUES ('staff_owner',${sqlString(businessId)},${sqlString(env.STAGING_OWNER_NAME)},${email ? sqlString(email) : 'NULL'},'owner',${sqlString(pinHash)},'active') ON CONFLICT(business_id,id) DO UPDATE SET pin_hash=COALESCE(staff_users.pin_hash,excluded.pin_hash) WHERE staff_users.role='owner';`,
    `INSERT OR IGNORE INTO staff_outlet_access (business_id,staff_user_id,outlet_id) VALUES (${sqlString(businessId)},'staff_owner','outlet_main');`,
  ];
  return statements.join('\n') + '\n';
}

export function buildWranglerConfig(databaseId, accountId) {
  if (!/^[0-9a-f-]{36}$/i.test(databaseId)) throw new Error('STAGING_D1_DATABASE_ID must be a D1 database UUID');
  if (!/^[0-9a-f]{32}$/i.test(accountId)) throw new Error('CLOUDFLARE_ACCOUNT_ID must be a 32-character hex account ID');
  return `name = "restaurant-pos-api-staging"
main = "src/index.ts"
compatibility_date = "2025-03-21"
workers_dev = true

[[d1_databases]]
binding = "DB"
database_name = "restaurant-pos-staging"
database_id = "${databaseId}"
migrations_dir = "migrations"
`;
}

export function prepare(env, directory = '.staging-tmp') {
  for (const key of required) {
    if (!String(env[key] || '').trim()) throw new Error(`Missing required staging setting: ${key}`);
  }
  if (!/^\d{6,12}$/.test(env.STAGING_OWNER_PIN)) throw new Error('STAGING_OWNER_PIN must contain 6 to 12 digits');
  const saltHex = randomBytes(16).toString('hex');
  const sql = buildBootstrapSql(env, saltHex);
  const config = buildWranglerConfig(env.STAGING_D1_DATABASE_ID, env.CLOUDFLARE_ACCOUNT_ID);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(`${directory}/bootstrap.sql`, sql, { mode: 0o600 });
  writeFileSync(`${directory}/wrangler.toml`, config, { mode: 0o600 });
  return { businessSlug: env.STAGING_BUSINESS_SLUG.trim().toLowerCase(), businessId: `biz_${env.STAGING_BUSINESS_SLUG.trim().toLowerCase()}` };
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] || '')).href) {
  try {
    const result = prepare(process.env);
    process.stdout.write(`Prepared staging bootstrap for business ${result.businessSlug}; owner PIN material is protected and not printed.\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Staging bootstrap validation failed'}\n`);
    process.exitCode = 1;
  }
}
