import { mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { isIP } from 'node:net';
import { createLocalKitchenHttpServer } from './http-server';
import { HubPairingService } from './pairing';
import { SqliteLocalKitchenRepository } from './sqlite-repository';
import { LocalKitchenHubService } from '../src/local-kitchen-hub';
import { advertiseLocalHub } from './discovery';

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}
function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

const databasePath = resolve(process.env.HUB_DB_PATH ?? './data/local-kitchen.sqlite');
const host = process.env.HUB_HOST?.trim() || '127.0.0.1';
const port = Number(process.env.HUB_PORT ?? '4318');
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('HUB_PORT must be a valid TCP port');
if (!isLoopback(host) && !isIP(host) && !/^[a-z0-9.-]+$/i.test(host)) throw new Error('HUB_HOST is invalid');

await mkdir(dirname(databasePath), { recursive: true });
const repository = new SqliteLocalKitchenRepository(databasePath);
const cloudApiBaseUrl = process.env.POS_API_BASE_URL?.trim();
const businessSlug = process.env.POS_BUSINESS_SLUG?.trim().toLowerCase();
if (!!cloudApiBaseUrl !== !!businessSlug) {
  throw new Error('POS_API_BASE_URL and POS_BUSINESS_SLUG must be configured together');
}
const pairing = new HubPairingService(
  databasePath,
  Date.now,
  undefined,
  undefined,
  cloudApiBaseUrl && businessSlug ? { apiBaseUrl: cloudApiBaseUrl, businessSlug } : undefined,
);
const service = new LocalKitchenHubService(repository);
let tls: { key: Buffer; cert: Buffer } | undefined;

if (!isLoopback(host)) {
  const keyPath = process.env.HUB_TLS_KEY_FILE;
  const certPath = process.env.HUB_TLS_CERT_FILE;
  if (!keyPath || !certPath) {
    repository.close();
    pairing.close();
    throw new Error('LAN binding requires HUB_TLS_KEY_FILE and HUB_TLS_CERT_FILE; refusing plaintext LAN exposure');
  }
  tls = {
    key: await readFile(resolve(keyPath)),
    cert: await readFile(resolve(certPath)),
  };
}

const server = createLocalKitchenHttpServer(
  service,
  (token) => pairing.authenticate(token),
  {
    pairing,
    tls,
    allowOrigin: process.env.HUB_ALLOWED_ORIGIN?.trim() || undefined,
  },
);
server.on('error', (error) => {
  process.stderr.write(`local hub server error: ${error.message}\n`);
  process.exitCode = 1;
});
let advertisement: { close(): void } | undefined;
server.listen(port, host, () => {
  if (!isLoopback(host) && process.env.HUB_MDNS_ENABLED !== 'false') {
    try {
      advertisement = advertiseLocalHub({
        port,
        secure: !!tls,
        name: process.env.HUB_MDNS_NAME || 'Restaurant POS Hub',
      });
      process.stdout.write('mDNS service advertised as _rposhub._tcp.local\\n');
    } catch (error) {
      process.stderr.write(`mDNS advertisement unavailable: ${error instanceof Error ? error.message : 'unknown error'}\\n`);
    }
  }
  process.stdout.write(`local kitchen hub listening on ${tls ? 'https' : 'http'}://${host}:${port}\n`);
  process.stdout.write(`database: ${databasePath}\n`);
});

function shutdown() {
  advertisement?.close();
  server.close(() => {
    repository.close();
    pairing.close();
  });
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
