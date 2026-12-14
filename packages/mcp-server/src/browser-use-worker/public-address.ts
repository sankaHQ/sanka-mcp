import dns from 'node:dns/promises';
import net from 'node:net';

/**
 * Which addresses `public.read_page` may reach: public unicast only. Used for the requested URL,
 * the page the browser ends on, and every connection the egress proxy makes for the browser.
 */

export type AddressLookup = (hostname: string) => Promise<string[]>;

export const defaultLookup: AddressLookup = async (hostname) =>
  (await dns.lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

const ipv4Private = (address: string): boolean => {
  const [a = 0, b = 0, c = 0] = address.split('.').map((part) => Number.parseInt(part, 10));
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
};

/** The eight 16-bit groups of a valid IPv6 address, with `::` expanded and a dotted tail split. */
const ipv6Groups = (address: string): number[] => {
  const groups = (part: string): number[] =>
    part ?
      part.split(':').flatMap((piece) => {
        if (piece.includes('.')) {
          const [a = 0, b = 0, c = 0, d = 0] = piece.split('.').map((octet) => Number.parseInt(octet, 10));
          return [(a << 8) | b, (c << 8) | d];
        }
        return [Number.parseInt(piece, 16)];
      })
    : [];
  const [head = '', tail] = address.toLowerCase().split('::');
  const front = groups(head);
  if (tail === undefined) {
    return front;
  }
  const back = groups(tail);
  return [...front, ...new Array<number>(8 - front.length - back.length).fill(0), ...back];
};

const ipv6Private = (address: string): boolean => {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = ipv6Groups(address);
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0 || g5 === 0xffff)) {
    // ::/96 (IPv4-compatible, with :: and ::1) and ::ffff:0:0/96 (IPv4-mapped): judge the IPv4 address.
    return ipv4Private(`${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`);
  }
  // Only global unicast (2000::/3) is public. That leaves out NAT64 64:ff9b::/96, discard 100::/64,
  // unique local fc00::/7, link-local fe80::/10 and multicast ff00::/8.
  if ((g0 & 0xe000) !== 0x2000) {
    return true;
  }
  return (
    (g0 === 0x2001 && g1 < 0x0200) || // 2001::/23 protocol assignments, Teredo among them
    (g0 === 0x2001 && g1 === 0x0db8) || // documentation
    g0 === 0x2002 || // 6to4 carries an IPv4 address
    (g0 === 0x3fff && g1 < 0x1000) // documentation
  );
};

/** Whether an address is anything but a public unicast one. */
export const isPrivateAddress = (address: string): boolean => {
  const kind = net.isIP(address);
  if (kind === 4) {
    return ipv4Private(address);
  }
  if (kind === 6) {
    return ipv6Private(address);
  }
  return true;
};

/**
 * The addresses of a public host, or why it is refused. `hostname` is a URL hostname (IPv6 in
 * brackets or not). Every address it resolves to must be public, not just one.
 */
export const resolvePublicHost = async (
  hostname: string,
  lookup: AddressLookup = defaultLookup,
): Promise<{ ok: true; addresses: string[] } | { ok: false; reason: string }> => {
  const host = hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    !(net.isIP(host) || host.includes('.'))
  ) {
    return { ok: false, reason: 'private_address' };
  }
  let addresses: string[];
  try {
    addresses = net.isIP(host) ? [host] : await lookup(host);
  } catch {
    return { ok: false, reason: 'not_resolved' };
  }
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    return { ok: false, reason: 'private_address' };
  }
  return { ok: true, addresses };
};

/** A public https:// address on the default port, or why it is refused. */
export const checkPublicUrl = async (
  value: string,
  lookup: AddressLookup = defaultLookup,
): Promise<{ ok: true; url: string } | { ok: false; reason: string }> => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: 'not_a_url' };
  }
  if (url.protocol !== 'https:') {
    return { ok: false, reason: 'not_https' };
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'credentials_in_url' };
  }
  if (url.port && url.port !== '443') {
    return { ok: false, reason: 'non_standard_port' };
  }
  const host = await resolvePublicHost(url.hostname, lookup);
  if (!host.ok) {
    return host;
  }
  return { ok: true, url: url.toString() };
};
