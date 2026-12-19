import QRCode from 'qrcode';
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { HubPairingService, type PairingRole } from './pairing';

function value(flag: string): string {
  const index = process.argv.indexOf(flag);
  const result = index >= 0 ? process.argv[index + 1] : undefined;
  if (!result || result.startsWith('--')) throw new Error(`${flag} is required`);
  return result;
}

async function main() {
  const command = process.argv[2];
  if (command !== 'pair-code') {
    throw new Error('usage: npm run hub:pair-code -- --role waiter|kitchen|cashier --label "Device name"');
  }
  const businessId = process.env.HUB_BUSINESS_ID?.trim();
  const outletId = process.env.HUB_OUTLET_ID?.trim();
  const databasePath = resolve(process.env.HUB_DB_PATH ?? './data/local-kitchen.sqlite');
  if (!businessId || !outletId) throw new Error('HUB_BUSINESS_ID and HUB_OUTLET_ID are required');
  const role = value('--role') as PairingRole;
  const label = value('--label');
  const ttlText = process.env.HUB_PAIR_CODE_TTL_SECONDS ?? '180';
  const ttl = Number(ttlText);
  if (!Number.isInteger(ttl) || ttl < 30 || ttl > 300) throw new Error('HUB_PAIR_CODE_TTL_SECONDS must be 30..300');

  await mkdir(dirname(databasePath), { recursive: true });
  const pairing = new HubPairingService(databasePath, Date.now, ttl * 1000);
  try {
    const code = pairing.createPairingCode({ businessId, outletId }, role, label);
    process.stdout.write('ONE-TIME LOCAL HUB PAIRING CODE (share only with the device being paired):\n');
    process.stdout.write(`${code.code}\n`);
    process.stdout.write(await QRCode.toString(code.code, { type: 'terminal', small: true, errorCorrectionLevel: 'M' }));
    process.stdout.write(`\nrole: ${code.role}; device: ${code.deviceLabel}; expires: ${code.expiresAt}\n`);
  } finally {
    pairing.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'pairing command failed'}\n`);
  process.exitCode = 1;
});
