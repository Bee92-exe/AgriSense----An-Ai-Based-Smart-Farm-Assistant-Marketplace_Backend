import http from 'node:http';
import type { AddressInfo } from 'node:net';
import zlib from 'node:zlib';
import type { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';

import {
  assertPublicHttpUrl,
  decodeBody,
  EgressBlockedError,
  requestPinned,
  resolvePublicUrl,
} from '../src/lib/egress';

/**
 * The relay fetches a URL scraped from a publisher page, so this is the only
 * thing standing between a compromised publisher and the API's own network.
 */
describe('assertPublicHttpUrl', () => {
  it('refuses the cloud metadata address', async () => {
    await expect(assertPublicHttpUrl('http://169.254.169.254/latest/meta-data/')).rejects.toBeInstanceOf(
      EgressBlockedError,
    );
  });

  it('refuses loopback in every spelling', async () => {
    for (const url of [
      'http://127.0.0.1/x',
      'http://127.1.2.3/',
      'http://[::1]/',
      'http://[::]/',
      'http://[::ffff:127.0.0.1]/',
    ]) {
      await expect(assertPublicHttpUrl(url)).rejects.toBeInstanceOf(EgressBlockedError);
    }
  });

  it('refuses private and link-local ranges', async () => {
    for (const url of ['http://10.0.0.5/', 'http://172.16.4.4/', 'http://192.168.1.10/', 'http://100.64.0.1/']) {
      await expect(assertPublicHttpUrl(url)).rejects.toBeInstanceOf(EgressBlockedError);
    }
  });

  it('refuses a name that resolves to loopback', async () => {
    await expect(assertPublicHttpUrl('http://localhost:3000/')).rejects.toBeInstanceOf(EgressBlockedError);
  });

  it('refuses non-http schemes', async () => {
    for (const url of ['file:///etc/passwd', 'ftp://example.com/a.png', 'javascript:alert(1)']) {
      await expect(assertPublicHttpUrl(url)).rejects.toBeInstanceOf(EgressBlockedError);
    }
  });

  it('refuses a value that is not a URL at all', async () => {
    await expect(assertPublicHttpUrl('not a url')).rejects.toBeInstanceOf(EgressBlockedError);
  });

  it('allows a public address', async () => {
    // A literal public address, so the test does not depend on DNS.
    const url = await assertPublicHttpUrl('https://1.1.1.1/image.png');
    expect(url.hostname).toBe('1.1.1.1');
  });
});

describe('resolvePublicUrl', () => {
  it('returns the address the socket must use', async () => {
    const target = await resolvePublicUrl('https://1.1.1.1/image.png');
    expect(target.address).toBe('1.1.1.1');
    expect(target.family).toBe(4);
  });
});

describe('requestPinned', () => {
  it('connects to the pinned address, not to whatever the name resolves to', async () => {
    // The proof that the socket is pinned: `example.invalid` does not resolve at
    // all, so this request can only succeed if the pinned address is used.
    const server = http.createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'image/png' });
      response.end(Buffer.from('pinned'));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    try {
      const response = await requestPinned({
        url: new URL(`http://example.invalid:${port}/x.png`),
        address: '127.0.0.1',
        family: 4,
      });

      const body = await new Promise<string>((resolve, reject) => {
        const parts: Buffer[] = [];
        response.stream.on('data', (chunk: Buffer) => parts.push(chunk));
        response.stream.on('end', () => resolve(Buffer.concat(parts).toString()));
        response.stream.on('error', reject);
      });

      expect(response.status).toBe(200);
      expect(body).toBe('pinned');
    } finally {
      server.close();
    }
  });
});

function collect(stream: Readable): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => parts.push(chunk));
    stream.on('end', () => resolve(Buffer.concat(parts)));
    stream.on('error', reject);
  });
}

async function withServer(
  handler: http.RequestListener,
  run: (port: number) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(port);
  } finally {
    server.close();
  }
}

describe('requestPinned deadline', () => {
  it('fires even while the publisher keeps sending', async () => {
    // A byte every 40ms never leaves the socket idle, so an idle-based timeout
    // would wait forever. The deadline is absolute.
    await withServer(
      (_request, response) => {
        response.writeHead(200, { 'content-type': 'image/png' });
        const drip = setInterval(() => response.write('x'), 40);
        response.on('close', () => clearInterval(drip));
      },
      async (port) => {
        const response = await requestPinned(
          { url: new URL(`http://example.invalid:${port}/x.png`), address: '127.0.0.1', family: 4 },
          { timeoutMs: 300 },
        );
        await expect(collect(response.stream)).rejects.toThrow();
      },
    );
  });
});

describe('decodeBody', () => {
  it('gunzips a compressed body so it is not relayed as an image', async () => {
    const payload = Buffer.from('not really a png, but the bytes matter');
    await withServer(
      (_request, response) => {
        response.writeHead(200, { 'content-type': 'image/png', 'content-encoding': 'gzip' });
        response.end(zlib.gzipSync(payload));
      },
      async (port) => {
        const response = await requestPinned({
          url: new URL(`http://example.invalid:${port}/x.png`),
          address: '127.0.0.1',
          family: 4,
        });
        const body = decodeBody(response.stream, response.headers['content-encoding']);
        expect(await collect(body)).toEqual(payload);
      },
    );
  });

  it('passes an unencoded body through untouched', async () => {
    const payload = Buffer.from('plain bytes');
    await withServer(
      (_request, response) => {
        response.writeHead(200, { 'content-type': 'image/png' });
        response.end(payload);
      },
      async (port) => {
        const response = await requestPinned({
          url: new URL(`http://example.invalid:${port}/x.png`),
          address: '127.0.0.1',
          family: 4,
        });
        const body = decodeBody(response.stream, response.headers['content-encoding']);
        expect(await collect(body)).toEqual(payload);
      },
    );
  });
});

describe('upstream failures reach the reader', () => {
  it('rejects a compressed body whose upstream dies, instead of hanging', async () => {
    // The deadline destroys the upstream response mid-body. `pipe` would leave
    // the gunzip decoder waiting for an end that never arrives, so the handler
    // would hold the request open forever.
    await withServer(
      (_request, response) => {
        response.writeHead(200, { 'content-type': 'image/png', 'content-encoding': 'gzip' });
        // Valid gzip header, then nothing — the stream never ends.
        response.write(Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00]));
      },
      async (port) => {
        const response = await requestPinned(
          { url: new URL(`http://example.invalid:${port}/x.png`), address: '127.0.0.1', family: 4 },
          { timeoutMs: 300 },
        );
        const body = decodeBody(response.stream, response.headers['content-encoding']);
        await expect(collect(body)).rejects.toThrow();
      },
    );
  });

  it('rejects rather than throwing when the request cannot be built', async () => {
    // `http.get` throws synchronously on this one. Escaping here would leave the
    // deadline armed with no request, and the timer would throw seconds later
    // with no stack to catch it.
    await expect(
      requestPinned({ url: new URL('http://%FF@1.1.1.1/x.png'), address: '1.1.1.1', family: 4 }),
    ).rejects.toThrow();
  });
});
