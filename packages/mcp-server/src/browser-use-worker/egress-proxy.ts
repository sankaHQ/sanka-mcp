import http from 'node:http';
import net from 'node:net';
import { AddressLookup, defaultLookup, resolvePublicHost } from './public-address';

/**
 * The only way out for a `public.read_page` browser. The browser is launched with this as its
 * proxy (loopback included), so every request it makes, the page, its redirects, frames,
 * sub-resources and sockets, comes here first. Only a tunnel to port 443 of a host whose every
 * address is public is opened, to the address that was checked, so DNS cannot answer differently
 * later. Plain http and any other port are refused.
 */

export type EgressProxy = {
  /** `http://127.0.0.1:<port>`, for the browser's proxy setting. */
  url: string;
  /** How many requests were refused. */
  refused(): number;
  close(): Promise<void>;
};

const CONNECT_TARGET = /^(\[[0-9a-f:.]+\]|[^\s/?#@[\]:]+):(\d{1,5})$/i;
const DIAL_TIMEOUT_MS = 10000;

const refuse = (socket: net.Socket): void => {
  socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
};

export const startEgressProxy = async ({
  lookup = defaultLookup,
}: { lookup?: AddressLookup } = {}): Promise<EgressProxy> => {
  let refused = 0;
  const sockets = new Set<net.Socket>();
  const track = (socket: net.Socket): void => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  };

  const server = http.createServer((_request, response) => {
    // Proxied plain-http requests (and anything else that is not CONNECT).
    refused += 1;
    response.writeHead(403, { 'Content-Length': '0', Connection: 'close' });
    response.end();
  });
  server.on('connection', track);
  server.on('upgrade', (_request, socket: net.Socket) => {
    refused += 1;
    refuse(socket);
  });
  server.on('connect', (request: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    client.on('error', () => client.destroy());
    const target = CONNECT_TARGET.exec(request.url ?? '');
    if (!target?.[1] || target[2] !== '443') {
      refused += 1;
      refuse(client);
      return;
    }
    void resolvePublicHost(target[1], lookup).then((host) => {
      const address = host.ok ? host.addresses[0] : undefined;
      if (!address || client.destroyed) {
        refused += 1;
        refuse(client);
        return;
      }
      const upstream = net.connect({ host: address, port: 443, timeout: DIAL_TIMEOUT_MS });
      track(upstream);
      upstream.once('timeout', () => upstream.destroy());
      upstream.once('error', () => client.destroy());
      upstream.once('close', () => client.destroy());
      client.once('close', () => upstream.destroy());
      upstream.once('connect', () => {
        upstream.setTimeout(0);
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) {
          upstream.write(head);
        }
        upstream.pipe(client);
        client.pipe(upstream);
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as net.AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    refused: () => refused,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) {
          socket.destroy();
        }
        server.close(() => resolve());
      }),
  };
};
