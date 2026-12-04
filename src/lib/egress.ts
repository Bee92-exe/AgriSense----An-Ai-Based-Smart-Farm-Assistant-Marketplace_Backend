import http from 'node:http';
import https from 'node:https';
import { pipeline } from 'node:stream';
import zlib from 'node:zlib';
import net from 'node:net';
import type { IncomingHttpHeaders } from 'node:http';
import type { Readable } from 'node:stream';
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
 * The name is resolved here and the socket is then pinned to the address that
 * was checked (`requestPinned`). Letting `fetch` resolve again would reopen the
 * window this closes: a DNS server that answers publicly for us and privately
 * for `fetch` reaches a blocked address through a name that passed inspection.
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
 * which one a second resolver would use.
 */
/** Validates a URL and returns it. Thin wrapper over {@link resolvePublicUrl}. */
export async function assertPublicHttpUrl(raw: string): Promise<URL> {
  return (await resolvePublicUrl(raw)).url;
}

/** A URL that passed the policy, with the address the socket must use. */
export type ResolvedTarget = {
  url: URL;
  address: string;
  family: 4 | 6;
};

/**
 * Validates a URL and resolves it to a single public address.
 *
 * Every address the name returns is checked, and the first is the one the
 * caller must connect to. If any answer is blocked the whole name is refused —
 * we cannot choose which address a second resolver would pick.
 */
export async function resolvePublicUrl(raw: string): Promise<ResolvedTarget> {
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
    return { url, address: host, family: net.isIPv6(host) ? 6 : 4 };
  }

  let records: Array<{ address: string; family: number }>;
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

  const [first] = records;
  return { url, address: first.address, family: first.family === 6 ? 6 : 4 };
}

export type UpstreamResponse = {
  status: number;
  headers: IncomingHttpHeaders;
  stream: Readable;
};

/**
 * GETs a validated target with the socket pinned to its address.
 *
 * `lookup` hands the socket the address we already checked, so nothing is
 * resolved a second time. `agent: false` is deliberate: a pooled keep-alive
 * socket is keyed by host and port, so a later request to the same publisher
 * could reuse a connection pinned to a different address.
 */
export function requestPinned(
  target: ResolvedTarget,
  options: { headers?: Record<string, string>; timeoutMs?: number } = {},
): Promise<UpstreamResponse> {
  const { url, address, family } = target;
  const transport = url.protocol === 'https:' ? https : http;
  const timeoutMs = options.timeoutMs ?? 8_000;

  const lookupPinned = (
    _hostname: string,
    lookupOptions: { all?: boolean },
    callback: (...args: never[]) => void,
  ): void => {
    const done = callback as unknown as (
      error: NodeJS.ErrnoException | null,
      addressOrList: string | Array<{ address: string; family: number }>,
      family?: number,
    ) => void;
    // Node 22 enables `autoSelectFamily` by default, which asks for every
    // address. Returning the list keeps that path working with one entry.
    if (lookupOptions?.all) {
      done(null, [{ address, family }]);
      return;
    }
    done(null, address, family);
  };

  return new Promise<UpstreamResponse>((resolve, reject) => {
    // An absolute deadline, not `request.setTimeout`: that one only fires when
    // the socket goes idle, so a publisher dripping a byte a second keeps the
    // connection "active" and the request alive forever.
    let request: http.ClientRequest | undefined;

    const deadline = setTimeout(() => {
      // `request` is set below; if `get` threw, the timer is already cleared.
      request?.destroy(new Error(`upstream deadline after ${timeoutMs}ms`));
    }, timeoutMs);

    const settle = () => clearTimeout(deadline);

    try {
      request = transport.get(
        url,
        {
          headers: options.headers,
          agent: false,
          lookup: lookupPinned as never,
        },
        (response) => {
          // The deadline covers the body too, so it is cleared when the body is
          // done rather than when the headers arrive.
          response.on('end', settle);
          response.on('close', settle);
          response.on('error', settle);
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            stream: response,
          });
        },
      );
    } catch (error) {
      // `http.get` throws synchronously on some URLs it cannot turn into a
      // request (invalid userinfo, for one). Letting that escape would leave the
      // deadline armed with no request to destroy, and the timer would throw
      // into an empty stack seconds later.
      settle();
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    request.on('error', (error) => {
      settle();
      reject(error);
    });
  });
}

/**
 * Undoes `Content-Encoding` on an upstream body.
 *
 * `fetch` decoded gzip transparently; `node:http` hands back the raw bytes, so
 * relaying a compressed picture without this would send gzip data labelled as
 * an image. An unknown encoding is left alone rather than guessed at.
 *
 * The caller must not forward `content-encoding`, and must apply its size limit
 * to the decoded stream — a small compressed body can expand a long way.
 */
export function decodeBody(stream: Readable, contentEncoding: unknown): Readable {
  const encoding = String(contentEncoding ?? '').trim().toLowerCase();

  let decoder: zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | null = null;
  if (encoding === 'gzip' || encoding === 'x-gzip') decoder = zlib.createGunzip();
  else if (encoding === 'deflate') decoder = zlib.createInflate();
  else if (encoding === 'br') decoder = zlib.createBrotliDecompress();

  if (!decoder) return stream;

  // `pipe` does not forward a source error or an early close to the decoder, so
  // a deadline that destroys the upstream response would leave the consumer
  // waiting for an end that never comes. `pipeline` tears both down, and the
  // error reaches the reader.
  pipeline(stream, decoder, (error) => {
    if (error) decoder.destroy(error);
  });

  return decoder;
}
