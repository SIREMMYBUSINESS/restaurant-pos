import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import type { HubIdentity, KitchenStatus, KitchenStatusEvent, LocalKitchenOrder, LocalKitchenHubService } from '../src/local-kitchen-hub';

export type HubAuthenticator = (bearerToken: string) => Promise<HubIdentity | null> | HubIdentity | null;
export type HubPairingRoutes = {
  exchange(code: string, deviceLabel?: string): {
    token: string; tokenType: 'Bearer'; expiresAt: string;
    device: { deviceId: string; businessId: string; outletId: string; role: string; deviceLabel: string };
  };
  rotate(token: string): {
    token: string; tokenType: 'Bearer'; expiresAt: string;
    device: { deviceId: string; businessId: string; outletId: string; role: string; deviceLabel: string };
  };
  revokeDevice(actor: HubIdentity, deviceId: string): void;
};
export type LocalHubServerOptions = {
  maxBodyBytes?: number;
  allowOrigin?: string;
  pairing?: HubPairingRoutes;
  tls?: { key: Buffer; cert: Buffer };
};

function send(response: ServerResponse, status: number, body: unknown, allowOrigin?: string): void {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(allowOrigin ? { 'access-control-allow-origin': allowOrigin, 'vary': 'Origin' } : {}),
  });
  response.end(JSON.stringify(body));
}

async function readJson(request: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += value.length;
    if (size > maxBytes) throw new Error('request_too_large');
    chunks.push(value);
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new TypeError('request body must be an object');
  return parsed as Record<string, unknown>;
}

function errorStatus(error: unknown): number {
  const message = error instanceof Error ? error.message : '';
  if (message === 'role_forbidden') return 403;
  if (message === 'ticket_not_found' || message === 'device_not_found') return 404;
  if (message === 'unauthorized' || message === 'invalid_pairing_code') return 401;
  if (message === 'token_rotation_failed') return 409;
  if (message.includes('conflict') || message.includes('stale_or_invalid_transition')) return 409;
  if (message === 'request_too_large') return 413;
  if (error instanceof TypeError || error instanceof SyntaxError) return 400;
  return 500;
}

/**
 * HTTP adapter for a restaurant-local hub. Authentication is mandatory on
 * every kitchen route; scope and device identity come only from the authenticator.
 * Bind to loopback by default. LAN callers must provide TLS credentials in
 * options and an explicit non-loopback host in the daemon configuration.
 */
export function createLocalKitchenHttpServer(
  service: LocalKitchenHubService,
  authenticate: HubAuthenticator,
  options: LocalHubServerOptions = {},
): HttpServer | HttpsServer {
  const maxBodyBytes = options.maxBodyBytes ?? 256 * 1024;
  const handler = async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const origin = request.headers.origin;
    if (request.method === 'OPTIONS') {
      if (!options.allowOrigin || origin !== options.allowOrigin) {
        send(response, 403, { error: 'origin_forbidden' });
        return;
      }
      response.writeHead(204, {
        'access-control-allow-origin': options.allowOrigin,
        'access-control-allow-methods': 'GET,POST,OPTIONS',
        'access-control-allow-headers': 'authorization,content-type',
        'access-control-max-age': '600',
        vary: 'Origin',
      });
      response.end();
      return;
    }
    if (origin && (!options.allowOrigin || origin !== options.allowOrigin)) {
      send(response, 403, { error: 'origin_forbidden' });
      return;
    }
    if (request.method === 'GET' && url.pathname === '/health') {
      send(response, 200, { status: 'ok', service: 'restaurant-pos-local-kitchen-hub' }, options.allowOrigin);
      return;
    }

    if (request.method === 'POST' && url.pathname === '/v1/pair/exchange') {
      if (!options.pairing) {
        send(response, 503, { error: 'pairing_unavailable' }, options.allowOrigin);
        return;
      }
      try {
        const body = await readJson(request, maxBodyBytes);
        const result = options.pairing.exchange(
          String(body.pairingCode ?? ''),
          typeof body.deviceLabel === 'string' ? body.deviceLabel : undefined,
        );
        send(response, 201, result, options.allowOrigin);
      } catch (error) {
        const status = errorStatus(error);
        send(response, status, {
          error: status === 500 ? 'pairing_unavailable' : (error instanceof Error ? error.message : 'invalid_request'),
        }, options.allowOrigin);
      }
      return;
    }

    const match = /^Bearer ([A-Za-z0-9._~-]{32,256})$/.exec(request.headers.authorization ?? '');
    if (!match) {
      send(response, 401, { error: 'unauthorized' }, options.allowOrigin);
      return;
    }

    try {
      const identity = await authenticate(match[1]);
      if (!identity) {
        send(response, 401, { error: 'unauthorized' }, options.allowOrigin);
        return;
      }
      if (request.method === 'POST' && url.pathname === '/v1/devices/me/rotate') {
        if (!options.pairing) {
          send(response, 503, { error: 'pairing_unavailable' }, options.allowOrigin);
          return;
        }
        send(response, 200, options.pairing.rotate(match[1]), options.allowOrigin);
        return;
      }
      const revokeMatch = /^\/v1\/devices\/([^/]+)\/revoke$/.exec(url.pathname);
      if (request.method === 'POST' && revokeMatch) {
        if (!options.pairing) {
          send(response, 503, { error: 'pairing_unavailable' }, options.allowOrigin);
          return;
        }
        options.pairing.revokeDevice(identity, decodeURIComponent(revokeMatch[1]));
        send(response, 200, { status: 'revoked', deviceId: decodeURIComponent(revokeMatch[1]) }, options.allowOrigin);
        return;
      }
      if (request.method === 'GET' && url.pathname === '/v1/kitchen/tickets') {
        send(response, 200, { tickets: await service.list(identity) }, options.allowOrigin);
        return;
      }
      if (request.method === 'POST' && url.pathname === '/v1/kitchen/tickets') {
        const body = await readJson(request, maxBodyBytes);
        const result = await service.publish(identity, {
          localTicketId: String(body.localTicketId ?? ''),
          orderOperationId: String(body.orderOperationId ?? ''),
          order: body.order as LocalKitchenOrder,
        });
        send(response, result.replayed ? 200 : 201, result, options.allowOrigin);
        return;
      }
      const eventsMatch = /^\\/v1\\/kitchen\\/tickets\\/([^/]+)\\/events$/.exec(url.pathname);
      if (request.method === 'GET' && eventsMatch) {
        const raw = url.searchParams.get('after_version') ?? '0';
        if (!/^(0|[1-9][0-9]*)$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
          send(response, 400, { error: 'kitchen event cursor is invalid' }, options.allowOrigin); return;
        }
        const events = await service.events(identity, decodeURIComponent(eventsMatch[1]), Number(raw));
        send(response, 200, { events }, options.allowOrigin); return;
      }
      const statusMatch = /^\/v1\/kitchen\/tickets\/([^/]+)\/status$/.exec(url.pathname);
      if (request.method === 'POST' && statusMatch) {
        const body = await readJson(request, maxBodyBytes);
        const event: KitchenStatusEvent = {
          eventId: String(body.eventId ?? ''),
          localTicketId: decodeURIComponent(statusMatch[1]),
          expectedVersion: Number(body.expectedVersion),
          status: body.status as KitchenStatus,
          deviceId: identity.deviceId,
          createdAt: Number(body.createdAt),
        };
        const result = await service.transition(identity, event);
        send(response, 200, result, options.allowOrigin);
        return;
      }
      if (request.method === 'POST' && url.pathname === '/v1/kitchen/reconcile') {
        const body = await readJson(request, maxBodyBytes);
        const ticket = await service.reconcile(identity, {
          localTicketId: String(body.localTicketId ?? ''),
          orderOperationId: String(body.orderOperationId ?? ''),
          cloudOrderId: String(body.cloudOrderId ?? ''),
          cloudTicketIds: Array.isArray(body.cloudTicketIds) ? body.cloudTicketIds.map(String) : [],
        });
        send(response, 200, { ticket }, options.allowOrigin);
        return;
      }
      send(response, 404, { error: 'not_found' }, options.allowOrigin);
    } catch (error) {
      const status = errorStatus(error);
      send(response, status, {
        error: status === 500 ? 'local_hub_unavailable' : (error instanceof Error ? error.message : 'invalid_request'),
      }, options.allowOrigin);
    }
  };
  if (options.tls) return createHttpsServer(options.tls, handler);
  return createHttpServer(handler);
}
