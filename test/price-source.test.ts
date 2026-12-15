import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import type { LookupAddress } from 'node:dns';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import type { ClientRequest, IncomingMessage } from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { fetchPriceSource, parsePriceSource } from '../src/price-source';

const newApi = {
  success: true,
  group_ratio: { default: 1, vip: 0.5, unused: 3 },
  usable_group: { default: 'Standard', vip: 'VIP' },
  data: [
    { model_name: 'chat', quota_type: 0, model_ratio: 2, completion_ratio: 3,
      cache_ratio: 0.25, create_cache_ratio: 1.25, enable_groups: ['default', 'vip'] },
    { model_name: 'request', quota_type: 1, model_price: 0.02, enable_groups: ['vip'] },
    { model_name: 'free', quota_type: 0, model_ratio: 0, completion_ratio: 1, enable_groups: ['default'] },
    { model_name: 'hidden', quota_type: 0, model_ratio: 1, completion_ratio: 1, enable_groups: [] },
    { model_name: 'tiered', quota_type: 0, model_ratio: 1, completion_ratio: 1, billing_mode: 'tiered_expr' },
    { model_name: 'image', quota_type: 1, model_price: 1, supported_endpoint_types: ['openai-image'] },
    { model_name: 'unknown', quota_type: 2, model_price: 1 },
  ],
};

const subModels = [
  { name: 'chat', platform: 'openai', pricing: { billing_mode: 'token', input_price: 0.000004,
    output_price: 0.000012, cache_read_price: 0.000001, cache_write_price: 0.000005,
    intervals: [], per_request_price: null } },
  { name: 'request', pricing: { billing_mode: 'per_request', per_request_price: 0.015 } },
  { name: 'tiered', pricing: { billing_mode: 'token', input_price: 0.000001, output_price: 0.000002,
    intervals: [{ input_price: 0.000003 }] } },
  { name: 'image', pricing: { billing_mode: 'image', per_request_price: 0.02 } },
  { name: 'list-price-only', official_pricing: { billing_mode: 'token', input_price: 0.000001, output_price: 0.000002 } },
];

const liteLlm = {
  sample_spec: { input_cost_per_token: 0, output_cost_per_token: 0 },
  'service/chat': { mode: 'chat', input_cost_per_token: 0.000002, output_cost_per_token: 0.000008,
    cache_read_input_token_cost: 0, cache_creation_input_token_cost: 0.0000025 },
  audio: { mode: 'audio_transcription', input_cost_per_token: 0.000001, output_cost_per_token: 0 },
  tiered: { mode: 'chat', input_cost_per_token: 0.000001, output_cost_per_token: 0.000002,
    input_cost_per_token_above_128k_tokens: 0.000003 },
};

describe('parsePriceSource', () => {
  it('imports New API token, cache and per-request rates without applying the selected group multiplier', () => {
    const chat = { input: 4, output: 12, cache_read: 1, cache_write: 5, modelRatio: 2, outputRatio: 3 };
    const groups = parsePriceSource(newApi, 'newapi');
    expect(groups).toEqual([
      { id: 'default', name: 'Standard', rate: 1, prices: { chat, free: { input: 0, output: 0, modelRatio: 0, outputRatio: 1 } } },
      { id: 'vip', name: 'VIP', rate: 0.5, prices: { chat, request: { input: 0, output: 0, perRequest: 0.02 } } },
    ]);
    expect(parsePriceSource(newApi, 'auto')).toEqual(groups);
    expect(parsePriceSource({ ...newApi, success: false }, 'auto')).toEqual([]);
  });

  it('imports both Sub2API envelopes with customer-specific rates, including zero', () => {
    const channelGroups = [{ id: 42, name: 'VIP', rate_multiplier: 2, user_rate_multiplier: 0 },
      { id: 43, name: 'Standard', rate_multiplier: 1.5 }];
    const plaza = { code: 0, data: { groups: channelGroups.map((group) => ({ ...group, models: subModels })) } };
    const channels = { code: 0, data: [{ id: 1, name: 'Channel', platforms: [{ platform: 'openai',
      groups: channelGroups, supported_models: subModels }] }] };
    const prices = {
      chat: { input: 4, output: 12, cache_read: 1, cache_write: 5 },
      request: { input: 0, output: 0, perRequest: 0.015 },
    };
    const groups = [
      { id: '42', name: 'VIP', rate: 0, prices },
      { id: '43', name: 'Standard', rate: 1.5, prices },
    ];
    expect(parsePriceSource(plaza, 'auto')).toEqual(groups);
    expect(parsePriceSource(channels, 'sub2api')).toEqual(groups);
    expect(parsePriceSource(channels, 'auto')).toEqual(groups);
  });

  it('normalizes LiteLLM dollar-per-token data and ignores media, tiered and metadata rows', () => {
    const groups = [{ id: 'default', name: 'default', rate: 1,
      prices: { 'service/chat': { input: 2, output: 8, cache_read: 0, cache_write: 2.5 } } }];
    expect(parsePriceSource(liteLlm, 'litellm')).toEqual(groups);
    expect(parsePriceSource(liteLlm, 'auto')).toEqual(groups);
  });

  it('accepts already-normalized custom groups and filters malformed money and prototype keys', () => {
    const raw = JSON.parse(`{"groups":[{"id":"custom","name":"Quoted","rate":2,"prices":{
      "chat":{"input":"2.5","output":5,"cache_read":0},"request":{"perRequest":0.01},
      "invalid":{"input":-2,"output":1},"missing":{"input":1},"not-a-number":{"input":true,"output":1},
      "overflow":{"input":1e999,"output":1},"tiered":{"input":1,"output":1,"tiers":[{}]},
      "__proto__":{"input":5,"output":5},"constructor":{"input":5,"output":5},"prototype":{"input":5,"output":5}
    }},{"id":"__proto__","prices":{"chat":{"input":1,"output":1}}}]}`);
    expect(parsePriceSource(raw, 'auto')).toEqual([{ id: 'custom', name: 'Quoted', rate: 2,
      prices: { chat: { input: 2.5, output: 5, cache_read: 0 }, request: { input: 0, output: 0, perRequest: 0.01 } } }]);
    expect(parsePriceSource([{ model: 'chat', input: 2, output: 3 }], 'auto')).toEqual([
      { id: 'default', name: 'default', rate: 1, prices: { chat: { input: 2, output: 3 } } },
    ]);
    expect(parsePriceSource(Object.create({ model: { input: 1, output: 1 } }), 'custom')).toEqual([]);
    expect(parsePriceSource(newApi, 'litellm')).toEqual([]);
    expect(parsePriceSource(null, 'auto')).toEqual([]);
  });
});

const priceUrl = 'https://prices.example.com/full/path';
const publicAddress = '93.184.216.34';
type RequestOptions = https.RequestOptions;
let requestOptions: RequestOptions | undefined;
let sendResponse: ((callback: (response: IncomingMessage) => void) => void) | undefined;
let lookupMock: ReturnType<typeof spyOn<typeof dns, 'lookup'>>;
let requestMock: ReturnType<typeof spyOn<typeof https, 'request'>>;

function respond(statusCode: number, chunks: Buffer[], headers: IncomingMessage['headers'] = {}) {
  sendResponse = (callback) => {
    const response = Object.assign(Readable.from(chunks), { statusCode, headers });
    callback(response as unknown as IncomingMessage);
  };
}

describe('fetchPriceSource (offline)', () => {
  beforeEach(() => {
    requestOptions = undefined;
    sendResponse = undefined;
    lookupMock = spyOn(dns, 'lookup');
    lookupMock.mockImplementation((async () => [{ address: publicAddress, family: 4 }]) as unknown as typeof dns.lookup);
    requestMock = spyOn(https, 'request');
    requestMock.mockImplementation(((options: RequestOptions, callback: (response: IncomingMessage) => void) => {
      requestOptions = options;
      return Object.assign(new EventEmitter(), {
        end() { queueMicrotask(() => sendResponse?.(callback)); },
        destroy() {},
      }) as unknown as ClientRequest;
    }) as typeof https.request);
  });

  afterEach(() => {
    requestMock.mockRestore();
    lookupMock.mockRestore();
  });

  it('uses the exact path, pins the single DNS result for HTTPS, and sends no credentials', async () => {
    respond(200, [Buffer.from('{"ok":true}')]);
    expect(await fetchPriceSource(priceUrl, 1000)).toEqual({ ok: true });
    expect(lookupMock).toHaveBeenCalledTimes(1);
    expect(lookupMock).toHaveBeenCalledWith('prices.example.com', { all: true });
    expect(requestOptions).toMatchObject({ hostname: publicAddress, servername: 'prices.example.com',
      path: '/full/path', rejectUnauthorized: true, agent: false });
    expect(requestOptions?.headers).toEqual({ Host: 'prices.example.com', Accept: 'application/json', 'Accept-Encoding': 'identity' });
    expect(requestOptions?.auth).toBeUndefined();
  });

  it('rejects insecure or credentialed URLs and private or reserved address literals before any connection', async () => {
    for (const url of ['http://prices.example.com', 'https://user:secret@prices.example.com',
      'https://prices.example.com/?api_key=secret', 'https://localhost', 'https://127.0.0.1',
      'https://10.0.0.1', 'https://100.64.0.1', 'https://192.0.2.1', 'https://224.0.0.1',
      'https://[::ffff:127.0.0.1]', 'https://[fc00::1]', 'https://[fe80::1]', 'https://[2001:db8::1]']) {
      await expect(fetchPriceSource(url, 1000)).rejects.toThrow();
    }
    expect(lookupMock).not.toHaveBeenCalled();
    expect(requestMock).not.toHaveBeenCalled();
  });

  it('rejects a mixed DNS answer instead of selecting around a private address', async () => {
    lookupMock.mockImplementation((async () => [
      { address: publicAddress, family: 4 }, { address: '192.168.0.2', family: 4 },
    ]) as unknown as typeof dns.lookup);
    await expect(fetchPriceSource(priceUrl, 1000)).rejects.toThrow(/address/i);
    expect(requestMock).not.toHaveBeenCalled();
  });

  it('rejects redirects and limits both declared and streamed response bytes', async () => {
    respond(302, [], { location: 'https://other.example.com' });
    await expect(fetchPriceSource(priceUrl, 1000)).rejects.toThrow(/redirect/i);
    expect(requestMock).toHaveBeenCalledTimes(1);
    respond(200, [], { 'content-length': String(20 * 1024 * 1024) });
    await expect(fetchPriceSource(priceUrl, 1000)).rejects.toThrow(/large/i);
    respond(200, Array.from({ length: 6 }, () => Buffer.alloc(1024 * 1024)));
    await expect(fetchPriceSource(priceUrl, 1000)).rejects.toThrow(/large/i);
    respond(200, [Buffer.from('{ invalid')]);
    await expect(fetchPriceSource(priceUrl, 1000)).rejects.toThrow(/JSON/i);
  });

  it('times out during DNS or the response body and never connects on a late DNS answer', async () => {
    let finishLookup!: (addresses: LookupAddress[]) => void;
    lookupMock.mockImplementation((() => new Promise<LookupAddress[]>((resolve) => { finishLookup = resolve; })) as unknown as typeof dns.lookup);
    await expect(fetchPriceSource(priceUrl, 10)).rejects.toThrow(/timed out/i);
    finishLookup([{ address: publicAddress, family: 4 }]);
    await Promise.resolve();
    expect(requestMock).not.toHaveBeenCalled();

    lookupMock.mockImplementation((async () => [{ address: publicAddress, family: 4 }]) as unknown as typeof dns.lookup);
    const body = Object.assign(new Readable({ read() {} }), { statusCode: 200, headers: {} });
    sendResponse = (callback) => callback(body as unknown as IncomingMessage);
    await expect(fetchPriceSource(priceUrl, 20)).rejects.toThrow(/timed out/i);
    expect(requestOptions?.signal?.aborted).toBe(true);
    expect(body.destroyed).toBe(true);
  });
});
