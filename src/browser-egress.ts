import { once } from 'node:events';
import { createServer, isIP, Socket } from 'node:net';

import { resolveBrowserNavigation } from './security.js';
import type { SsrfPolicy } from './types.js';

const protectedPolicies = new WeakSet();

export function usesBrowserEgress(policy?: SsrfPolicy): boolean {
  return policy !== undefined && protectedPolicies.has(policy);
}

const active = new Map<string, { port: number; policy: SsrfPolicy; defaultPolicy: boolean }>();

export function browserEgress(cdpUrl: string) {
  return active.get(cdpUrl.replace(/\/$/, ''));
}

// Chromium sends the original hostname in a SOCKS5 CONNECT, including for IP literals.
async function connectDestination(client: Socket, policy: SsrfPolicy): Promise<void> {
  const read = async (length: number): Promise<Buffer> => {
    for (;;) {
      const data: unknown = client.read(length);
      if (Buffer.isBuffer(data) && data.length === length) return data;
      if (client.destroyed || client.readableEnded) throw new Error('Closed browser connection');
      await once(client, 'readable');
    }
  };
  if (!(await read(3)).equals(Buffer.from([5, 1, 0]))) throw new Error('Unexpected browser handshake');
  client.write(Buffer.from([5, 0]));
  const header = await read(5);
  if (!header.subarray(0, 4).equals(Buffer.from([5, 1, 0, 3])) || !header[4])
    throw new Error('Expected a browser hostname');
  const host = (await read(header[4])).toString('utf8');
  const port = (await read(2)).readUInt16BE();
  if (!port || /[\s/@?#%\\\0]/u.test(host)) throw new Error('Invalid browser destination');
  const authority = isIP(host) === 6 ? `[${host}]` : host;
  const url = new URL(`https://${authority}:${String(port)}/`);
  const pin = await resolveBrowserNavigation({ url: url.href, ssrfPolicy: policy });
  if (client.destroyed || !pin) return;
  const upstream = new Socket();
  client.once('close', () => upstream.destroy());
  upstream.once('error', () => client.destroy());
  upstream.setNoDelay();
  upstream.connect({ host: pin.hostname, port, lookup: pin.lookup });
  await once(upstream, 'connect');
  client.setTimeout(0);
  client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
  upstream.pipe(client);
  client.pipe(upstream);
}

export async function startBrowserEgress(policy: SsrfPolicy) {
  const sockets = new Set<Socket>();
  const server = createServer({ noDelay: true }, (client) => {
    sockets.add(client);
    client.once('close', () => sockets.delete(client));
    client.once('error', () => client.destroy());
    client.setTimeout(15000, () => client.destroy());
    void connectDestination(client, policy).catch(() => client.destroy());
  });
  server.maxConnections = 512;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Could not bind browser network policy');
  const { port } = address;
  let endpoint: string | undefined;
  return {
    args: [
      `--proxy-server=socks5://127.0.0.1:${String(port)}`,
      '--proxy-bypass-list=<-loopback>',
      '--disable-quic',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    ],
    bind(cdpUrl: string, defaultPolicy: boolean) {
      protectedPolicies.add(policy);
      endpoint = cdpUrl;
      active.set(cdpUrl, { port, policy, defaultPolicy });
    },
    close: () => {
      protectedPolicies.delete(policy);
      if (endpoint !== undefined) active.delete(endpoint);
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}
