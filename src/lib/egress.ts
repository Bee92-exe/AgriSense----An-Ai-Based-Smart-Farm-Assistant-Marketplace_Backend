import net from 'node:net';
import { lookup } from 'node:dns/promises';

/**
 * Egress policy for URLs that did not come from our own configuration.
 *
 * `SECURITY_MODEL.md` says outbound URLs come from config only. The news image
 * relay is the one place where that is not true: the destination is an og:image
 * scraped from a publisher's page, so whoever controls that page controls where
 * the API connects. Without this check they can point it at the cloud metadata
 * service or anything else reachable from inside the network, and read the
 * response back through the relay.
 *
 * This is address filtering, not a sandbox: a hostname is resolved once here and
 * then resolved again by `fetch`, so a DNS server that answers differently the
 * second time can still reach a blocked address. That window is accepted, and
 * the alternative — pinning the socket to the address we validated — needs a
 * custom agent rather than `fetch`.
 */

/** Addresses that must never be reachable from a user-influenced URL. */
const BLOCKED = new net.BlockList();

// IPv4: "this network", private, carrier NAT, loopback, link-local (metadata),
// reserved, multicast, and the 240/4 block.
BLOCKED.addSubnet('0.0.0.0', 8, 'ipv4');
BLOCKED.addSubnet('10.0.0.0', 8, 'ipv4');
BLOCKED.addSubnet('100.64.0.0', 10, 'ipv4');
BLOCKED.addSubnet('127.0.0.0', 8, 'ipv4');
BLOCKED.addSubnet('169.254.0.0', 16, 'ipv4');
BLOCKED.addSubnet('172.16.0.0', 12, 'ipv4');
BLOCKED.addSubnet('192.0.0.0', 24, 'ipv4');
BLOCKED.addSubnet('192.168.0.0', 16, 'ipv4');
BLOCKED.addSubnet('198.18.0.0', 15, 'ipv4');
BLOCKED.addSubnet('224.0.0.0', 4, 'ipv4');
BLOCKED.addSubnet('240.0.0.0', 4, 'ipv4');

// IPv6: unspecified, loopback, unique-local, link-local. `::` is not loopback,
// but several stacks treat a connection to it as one.
BLOCKED.addAddress('::', 'ipv6');
BLOCKED.addAddress('::1', 'ipv6');
BLOCKED.addSubnet('fc00::', 7, 'ipv6');
BLOCKED.addSubnet('fe80::', 10, 'ipv6');

/** Thrown when a URL fails the policy. Callers turn this into a 502/404. */
export class EgressBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EgressBlockedError';
  }
}

function isBlockedAddress(address: string): boolean {
  // An IPv4-mapped IPv6 address (::ffff:127.0.0.1) must be judged as IPv4, or
  // the whole 127/8 block is reachable through its IPv6 spelling.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return BLOCKED.check(mapped[1], 'ipv4');
  if (net.isIPv4(address)) return BLOCKED.check(address, 'ipv4');
  if (net.isIPv6(address)) return BLOCKED.check(address, 'ipv6');
  return false;
}

/**
 * Returns the URL when it is http(s) and resolves only to public addresses.
 *
 * Resolution is checked for *every* address a name returns: a host that answers
 * with one public and one private address is rejected, because we cannot choose
 * which one `fetch` will use.
 */
export async function assertPublicHttpUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new EgressBlockedError(`Not a URL: ${raw.slice(0, 80)}`);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new EgressBlockedError(`Refusing scheme ${url.protocol}`);
  }

  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host) throw new EgressBlockedError('URL has no host');

  if (net.isIP(host)) {
    if (isBlockedAddress(host)) {
      throw new EgressBlockedError(`Refusing address ${host}`);
    }
    return url;
  }

  let records: Array<{ address: string }>;
  try {
    records = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new EgressBlockedError(`Cannot resolve ${host}`);
  }

  if (records.length === 0) {
    throw new EgressBlockedError(`No addresses for ${host}`);
  }
  for (const record of records) {
    if (isBlockedAddress(record.address)) {
      throw new EgressBlockedError(`${host} resolves to ${record.address}`);
    }
  }

  return url;
}
