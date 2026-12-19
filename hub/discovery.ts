import { Bonjour } from 'bonjour-service';

export type LocalHubAdvertisement = {
  port: number;
  secure: boolean;
  name?: string;
};

/** Advertise the local hub through DNS-SD/mDNS without publishing tenant identifiers. */
export function advertiseLocalHub(options: LocalHubAdvertisement): { close(): void } {
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new TypeError('mDNS port is invalid');
  }
  const bonjour = new Bonjour();
  const service = bonjour.publish({
    name: options.name?.trim().slice(0, 50) || 'Restaurant POS Hub',
    type: 'rposhub',
    protocol: 'tcp',
    port: options.port,
    txt: {
      version: '1',
      scheme: options.secure ? 'https' : 'http',
      pairing: '/v1/pair/exchange',
      health: '/health',
    },
  });
  return {
    close() {
      service.stop();
      bonjour.destroy();
    },
  };
}
