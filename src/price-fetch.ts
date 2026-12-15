import type { LookupAddress } from 'node:dns';
import dns from 'node:dns/promises';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';

const MAX_BYTES = 5 * 1024 * 1024;
const nonPublic = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) nonPublic.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) nonPublic.addSubnet(address, prefix, 'ipv6');
const globalIpv6 = new BlockList();
globalIpv6.addSubnet('2000::', 3, 'ipv6');

function publicAddress(address: string, family: number): boolean {
  if (isIP(address) !== family) return false;
  if (family === 4) return !nonPublic.check(address, 'ipv4');
  // Allow only globally routed IPv6 space, excluding reserved ranges and transition mechanisms.
  return family === 6 && globalIpv6.check(address, 'ipv6') && !nonPublic.check(address, 'ipv6');
}

function priceUrl(raw: string): URL {
  // A query parameter can carry a credential under any name; use public, path-only URLs.
  if (!/^https:\/\/[^/\\@\s]+(?:\/|$)/i.test(raw) || /[\\?#\s]/.test(raw) || !URL.canParse(raw)) {
    throw new Error('Price source must be an HTTPS URL without credentials, query parameters or a fragment');
  }
  return new URL(raw);
}

async function resolveAddress(hostname: string): Promise<LookupAddress> {
  const family = isIP(hostname);
  if (!family && (!hostname.includes('.') || /(?:^|\.)(?:localhost|local|internal|onion|home\.arpa)(?:\.)?$/i.test(hostname))) {
    throw new Error('Price source requires a public hostname or address');
  }
  const addresses = family ? [{ address: hostname, family }] : await dns.lookup(hostname, { all: true });
  const first = addresses[0];
  if (!first || addresses.some(({ address, family }) => !publicAddress(address, family))) {
    throw new Error('Price source resolved to a non-public or unavailable address');
  }
  return first;
}

function download(url: URL, hostname: string, { address, family }: LookupAddress, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const request = https.request({
      // Only the validated IP goes to the socket; Host and TLS verification still use the original name.
      hostname: address, family, servername: isIP(hostname) ? undefined : hostname.replace(/\.$/, ''),
      port: url.port || 443, path: url.pathname, method: 'GET',
      agent: false, rejectUnauthorized: true, signal,
      headers: { Host: url.host, Accept: 'application/json', 'Accept-Encoding': 'identity' },
    }, (response) => {
      response.on('error', reject);
      signal.addEventListener('abort', () => response.destroy(), { once: true });
      const status = response.statusCode ?? 0;
      let error: Error | undefined;
      if (signal.aborted) error = signal.reason;
      else if (status >= 300 && status < 400) error = new Error('Price source redirects are not allowed');
      else if (status < 200 || status >= 300) error = new Error(`Price source returned HTTP ${status}`);
      else if (Number(response.headers['content-length']) > MAX_BYTES) error = new Error('Price source response is too large');
      else if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') {
        error = new Error('Price source returned an unsupported content encoding');
      }
      if (error) {
        reject(error);
        response.destroy();
        return;
      }

      const chunks: Buffer[] = [];
      let bytes = 0;
      response.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_BYTES) {
          reject(new Error('Price source response is too large'));
          response.destroy();
        } else chunks.push(chunk);
      });
      response.on('end', () => {
        try {
          resolve(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes))));
        } catch {
          reject(new Error('Price source returned invalid JSON'));
        }
      });
      response.on('close', () => reject(new Error('Price source response ended early')));
    });
    request.on('error', reject);
    request.end();
  });
}

export async function fetchPriceSource(raw: string, timeoutMs: number): Promise<unknown> {
  const url = priceUrl(raw);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new Error('Price source timeout must be a positive number of milliseconds');
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('Price source request timed out');
      reject(error);
      controller.abort(error);
    }, timeoutMs);
  });
  try {
    const address = await Promise.race([resolveAddress(hostname), deadline]);
    return await Promise.race([download(url, hostname, address, controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
