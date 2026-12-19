import { Bonjour } from 'bonjour-service';

const bonjour = new Bonjour();
const browser = bonjour.find({ type: 'rposhub', protocol: 'tcp' });
const seen = new Set<string>();

browser.on('up', (service) => {
  const addresses = (service.addresses ?? []).filter((address) => !address.includes(':'));
  const txt = service.txt ?? {};
  const scheme = txt.scheme === 'https' ? 'https' : 'http';
  for (const address of addresses) {
    const key = `${address}:${service.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    process.stdout.write(JSON.stringify({
      name: service.name,
      host: service.host,
      address,
      port: service.port,
      baseUrl: `${scheme}://${service.host.replace(/\.$/, '')}:${service.port}`,
      pairingPath: typeof txt.pairing === 'string' ? txt.pairing : '/v1/pair/exchange',
      version: typeof txt.version === 'string' ? txt.version : 'unknown',
    }) + '\n');
  }
});

browser.on('down', (service) => {
  process.stdout.write(`hub unavailable: ${service.name}\n`);
});

const timeout = setTimeout(() => {
  browser.stop();
  bonjour.destroy();
  if (seen.size === 0) {
    process.stdout.write('No local POS hub discovered. Enter the configured hub hostname or IP manually.\n');
  }
}, 5000);
timeout.unref();
