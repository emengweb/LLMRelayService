import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import app from '../src/index';
import { waitForPendingConsoleLogTasks } from '../src/console-log-tasks';
import * as consoleStore from '../src/console-store';
import { loadModelAliasesForTest, loadProviderConfigsForTest, resetProviderConfigCache, type ConfigEntry } from '../src/config';
import { clearGatewayFailoverPolicyCache, loadFailoverPolicyForTest } from '../src/gateway-failover';
import { clearGatewayTimeoutSettingsCache, forceTimeoutSettingsForTest } from '../src/gateway-timeouts';
import * as resilience from '../src/relay-resilience';
import { getReliability } from '../src/reliability';
import { clearRenewal, needsRenewal } from '../src/renewal';

const gatewayKey = 'test-relay-chain-admin-key';
const model = 'chain-model';
const sseHeaders = { 'Content-Type': 'text/event-stream' };
const tokenEvent = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n';
const lateError = 'event: error\ndata: {"error":{"code":"insufficient_quota"}}\n\n';
const requestLog: Array<{ channel: string; model: string }> = [];
const replies: Array<() => Response | Promise<Response>> = [];
let server: ReturnType<typeof Bun.serve>;
let previousGatewayKey: string | undefined;
let requestWrite: ReturnType<typeof mockRequestWrite>;
let responseWrite: ReturnType<typeof mockResponseWrite>;

const mockRequestWrite = () => spyOn(consoleStore, 'saveConsoleRequest').mockResolvedValue(undefined);
const mockResponseWrite = () => spyOn(consoleStore, 'saveConsoleResponse').mockResolvedValue(undefined);

beforeAll(() => {
  previousGatewayKey = process.env.GATEWAY_API_KEY;
  process.env.GATEWAY_API_KEY = gatewayKey;
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const channel = new URL(request.url).pathname.split('/')[1]!;
      const body = await request.json() as { model: string };
      requestLog.push({ channel, model: body.model });
      return replies.shift()?.() ?? ok(body.model);
    },
  });
});

beforeEach(() => {
  requestLog.length = 0;
  replies.length = 0;
  resetProviderConfigCache();
  loadModelAliasesForTest({});
  forceTimeoutSettingsForTest({
    defaultFirstByteTimeoutMs: 2_000,
    streamFirstByteTimeoutMs: 2_000,
    imageFirstByteTimeoutMs: 2_000,
    responseIdleTimeoutMs: 2_000,
  });
  requestWrite = mockRequestWrite();
  responseWrite = mockResponseWrite();
});

afterEach(async () => {
  await waitForPendingConsoleLogTasks();
  requestWrite.mockRestore();
  responseWrite.mockRestore();
});

afterAll(async () => {
  await server?.stop(true);
  if (previousGatewayKey === undefined) delete process.env.GATEWAY_API_KEY;
  else process.env.GATEWAY_API_KEY = previousGatewayKey;
  resetProviderConfigCache();
  clearGatewayTimeoutSettingsCache();
  clearGatewayFailoverPolicyCache();
});

function provider(channel: string, priority: number, upstreamModel = model, enabled = true): ConfigEntry {
  return {
    type: 'openai',
    targetBaseUrl: `http://127.0.0.1:${server.port}/${channel}/v1`,
    auth: { header: 'authorization', value: 'upstream-key' },
    models: [{ model: upstreamModel }],
    providerUuid: `uuid-${channel}`,
    priority,
    enabled,
  };
}

function useProviders(...channels: string[]): void {
  loadProviderConfigsForTest(Object.fromEntries(channels.map((channel, index) => [
    channel, provider(channel, channels.length - index),
  ])));
}

function request(options: { path?: string; model?: string; stream?: boolean; signal?: AbortSignal } = {}) {
  return app.fetch(new Request(`http://gateway.internal${options.path ?? '/v1/chat/completions'}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${gatewayKey}` },
    body: JSON.stringify({ model: options.model ?? model, messages: [{ role: 'user', content: 'Hello' }], stream: options.stream }),
    signal: options.signal,
  }));
}

function ok(upstreamModel = model): Response {
  return Response.json({ model: upstreamModel, choices: [{ message: { role: 'assistant', content: 'ok' } }] });
}

function httpError(status: number, message = 'Upstream unavailable', headers?: HeadersInit): Response {
  return Response.json({ error: { message } }, { status, headers });
}

function calledChannels(): string[] {
  return requestLog.map(({ channel }) => channel);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('two-level recovery budgets', () => {
  const policy = {
    smartFailover: true, smartBudgetMode: 'request', defaultErrorAction: 'wait',
    retryAttempts: 0, maxFallbackAttempts: 0, smartChannelRetries: 2, maxTotalAttempts: 4,
    retryInitialMs: 100, retryMaxMs: 100,
  } as const;

  it('waits for a single overloaded channel without needing a fallback', async () => {
    useProviders('wait-only');
    loadFailoverPolicyForTest(policy);
    replies.push(() => httpError(503, 'The model is overloaded.'), () => httpError(429));
    expect((await request()).status).toBe(200);
    expect(calledChannels()).toEqual(['wait-only', 'wait-only', 'wait-only']);
  });

  it('shares a request cap across switches even with the legacy fallback limit at zero', async () => {
    useProviders('cap-a', 'cap-b', 'cap-c', 'cap-d');
    loadFailoverPolicyForTest({ ...policy, smartChannelRetries: null, maxTotalAttempts: 3 });
    replies.push(() => httpError(503), () => httpError(503), () => httpError(503));
    expect((await request()).status).toBe(503);
    expect(calledChannels()).toEqual(['cap-a', 'cap-b', 'cap-c']);
  });

  it('does not renew a channel retry allowance when a fallback changes its model', async () => {
    loadProviderConfigsForTest({ shared: { ...provider('shared', 10), models: [{ model }, { model: 'second' }] }, other: provider('other', 5) });
    loadFailoverPolicyForTest({ ...policy, smartChannelRetries: 1, maxTotalAttempts: 6,
      customModelFallbacks: [{ model, fallbacks: ['shared:second'] }] });
    replies.push(() => httpError(500), () => httpError(500), () => httpError(500));
    expect((await request()).status).toBe(200);
    expect(calledChannels()).toEqual(['shared', 'shared', 'shared', 'other']);
    expect(requestLog[2]?.model).toBe('second');
  });

  it('restores ordinary pool retry when smart mode is switched off', async () => {
    loadProviderConfigsForTest({ pool: { ...provider('normal-pool', 10), accountPoolRetry: true } });
    loadFailoverPolicyForTest({ ...policy, smartFailover: false, maxTotalAttempts: 1, totalTimeoutMs: 1 });
    replies.push(() => httpError(429));
    expect((await request()).status).toBe(200);
    expect(calledChannels()).toEqual(['normal-pool', 'normal-pool']);
  });

  it('does not allow a pool retry to exceed a zero extra-request budget', async () => {
    loadProviderConfigsForTest({ only: { ...provider('pool-zero', 10), accountPoolRetry: true } });
    loadFailoverPolicyForTest({ ...policy, maxTotalAttempts: 1 });
    replies.push(() => httpError(429));
    expect((await request()).status).toBe(429);
    expect(calledChannels()).toEqual(['pool-zero']);
  });
});

describe('relay route chain', () => {
  it('continues through three queued fallbacks when each preceding route fails', async () => {
    useProviders('long-a', 'long-b', 'long-c', 'long-d');
    loadFailoverPolicyForTest({ retryAttempts: 0, maxFallbackAttempts: 3, modelFallbackMode: 'same_model' });
    replies.push(() => httpError(500), () => httpError(502), () => httpError(503));

    const response = await request();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ model });
    expect(calledChannels()).toEqual(['long-a', 'long-b', 'long-c', 'long-d']);
    const { rows } = await getReliability('attempts', '5m');
    const attempts = rows.filter(r => r.channel.startsWith('long-') && r.model === model);
    expect(attempts.map(r => [r.channel, r.success, r.errorTypes])).toEqual([
      ['long-a', 0, { http_500: 1 }], ['long-b', 0, { http_502: 1 }],
      ['long-c', 0, { http_503: 1 }], ['long-d', 1, {}],
    ]);
    expect(requestWrite.mock.calls[0]?.[0].failover_chain).toEqual(['long-a', 'long-b', 'long-c']);
  });

  it('dedupes alias, custom, and global candidates in their first-seen order', async () => {
    loadProviderConfigsForTest({
      'alias-a': provider('alias-a', 40, 'real-a'),
      'alias-b': provider('alias-b', 30, 'real-b'),
      'alias-c': provider('alias-c', 20, 'real-c'),
      'alias-d': provider('alias-d', 10, 'real-d'),
      'alias-disabled': provider('alias-disabled', 50, 'real-off', false),
    });
    loadModelAliasesForTest({
      virtual: {
        provider: 'uuid-alias-a', model: 'real-a',
        targets: [
          { provider: 'uuid-alias-a', model: 'real-a' },
          { provider: 'alias-disabled', model: 'real-off' },
          { provider: 'uuid-alias-b', model: 'real-b' },
          { provider: 'alias-b', model: 'real-b' },
        ],
      },
      duplicate: { provider: 'alias-b', model: 'real-b' },
    });
    loadFailoverPolicyForTest({
      retryAttempts: 0,
      maxFallbackAttempts: 3,
      modelFallbackMode: 'any_model',
      customModelFallbacks: [{ model: 'virtual', fallbacks: ['duplicate', 'alias-c:real-c', 'alias-a:real-a'] }],
    });
    replies.push(() => httpError(500), () => httpError(500), () => httpError(500));

    const response = await request({ model: 'virtual' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ model: 'real-d' });
    expect(requestLog).toEqual([
      { channel: 'alias-a', model: 'real-a' },
      { channel: 'alias-b', model: 'real-b' },
      { channel: 'alias-c', model: 'real-c' },
      { channel: 'alias-d', model: 'real-d' },
    ]);
  });

  it('allows same-route retries but never switches an explicit provider request', async () => {
    useProviders('explicit-a', 'explicit-b');
    loadModelAliasesForTest({ virtual: { provider: 'explicit-b', model } });
    loadFailoverPolicyForTest({
      smartFailover: true,
      retryAttempts: 1,
      maxFallbackAttempts: 3,
      modelFallbackMode: 'any_model',
      customModelFallbacks: [{ model: 'virtual', fallbacks: [`explicit-b:${model}`] }],
    });
    replies.push(() => httpError(500), () => httpError(502, 'Explicit route final error'));

    const response = await request({ path: '/providers/explicit-a/v1/chat/completions', model: 'virtual' });
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: { message: 'Explicit route final error' } });
    expect(requestLog).toEqual([
      { channel: 'explicit-a', model: 'virtual' },
      { channel: 'explicit-a', model: 'virtual' },
    ]);
  });

  it('does not retry, switch, or cool down when failover is disabled', async () => {
    useProviders('disabled-a', 'disabled-b');
    loadFailoverPolicyForTest({ enabled: false, smartFailover: true });
    replies.push(() => httpError(429, 'Disabled'), () => ok());

    const failed = await request();
    expect(failed.status).toBe(429);
    expect(await failed.json()).toEqual({ error: { message: 'Disabled' } });
    loadFailoverPolicyForTest({ smartFailover: true });
    const again = await request();
    expect(again.status).toBe(200);
    await again.text();
    expect(calledChannels()).toEqual(['disabled-a', 'disabled-a']);
  });

  it('counts per-route retries independently and returns the last error at the total attempt limit', async () => {
    useProviders('budget-a', 'budget-b', 'budget-c');
    loadFailoverPolicyForTest({ smartFailover: true, retryAttempts: 1, maxFallbackAttempts: 2, maxTotalAttempts: 4 });
    replies.push(() => httpError(500), () => httpError(500), () => httpError(500), () => httpError(502, 'Final attempt'));

    const response = await request();
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: { message: 'Final attempt' } });
    expect(calledChannels()).toEqual(['budget-a', 'budget-a', 'budget-b', 'budget-b']);
    expect(requestWrite.mock.calls[0]?.[0]).toMatchObject({ retry_attempt: 1, failover_from: 'budget-a' });
  });
});

describe('smart policy action selection', () => {
  it.each(['retry', 'system'] as const)('handles quota on the wire with default %s and no account pool', async (defaultErrorAction) => {
    const primary = `inherit-${defaultErrorAction}`;
    const backup = `${primary}-backup`;
    loadProviderConfigsForTest({ [primary]: provider(primary, 2), [backup]: provider(backup, 1) });
    loadFailoverPolicyForTest({ smartFailover: true, defaultErrorAction });
    replies.push(() => Response.json({ error: { code: 'insufficient_quota' } }, { status: 402 }));
    const response = await request();
    expect(response.status).toBe(200);
    await response.text();
    expect(calledChannels()).toEqual([primary, defaultErrorAction === 'retry' ? primary : backup]);
  });
});

const quotaResponse = () => Response.json({ error: { code: 'insufficient_quota' } }, { status: 402 });

describe('upstream balance', () => {
  it('requires two confirmations in 30 minutes, keeps state across a rename and clears on success or manually', async () => {
    const old = 'balance-old';
    const renamed = 'balance-renamed';
    const providerUuid = crypto.randomUUID();
    const configure = (channel: string) => loadProviderConfigsForTest({ [channel]: { ...provider(channel, 1), providerUuid } });
    configure(old);
    loadFailoverPolicyForTest({ enabled: false, smartFailover: false });
    replies.push(quotaResponse, () => httpError(429, 'Rate limited'), quotaResponse, ok,
      quotaResponse, quotaResponse, quotaResponse, quotaResponse);

    const first = await request();
    expect(first.status).toBe(402);
    expect(await first.json()).toEqual({ error: { code: 'insufficient_quota' } });
    const limited = await request();
    expect(limited.status).toBe(429);
    await limited.text();
    expect(needsRenewal(old)).toBe(false);

    configure(renamed);
    await (await request()).text();
    expect(needsRenewal(renamed)).toBe(true);
    expect(await (await request()).json()).toMatchObject({ model });
    expect(needsRenewal(renamed)).toBe(false);

    await (await request()).text();
    expect(needsRenewal(renamed)).toBe(false);
    await (await request()).text();
    expect(needsRenewal(renamed)).toBe(true);
    clearRenewal(renamed);
    expect(needsRenewal(renamed)).toBe(false);

    await (await request()).text();
    expect(needsRenewal(renamed)).toBe(false);
    await (await request()).text();
    expect(needsRenewal(renamed)).toBe(true);
    const now = spyOn(Date, 'now').mockReturnValue(Date.now() + 30 * 60 * 1000 + 1);
    try {
      expect(needsRenewal(renamed)).toBe(false);
    } finally {
      now.mockRestore();
    }
  });

  it('observes legacy quota errors without changing the status-based fallback', async () => {
    const first = 'balance-legacy';
    const backup = 'balance-backup';
    useProviders(first, backup);
    loadFailoverPolicyForTest({ smartFailover: false, retryAttempts: 0, maxFallbackAttempts: 1 });
    const limited = () => Response.json({ error: { code: 'insufficient_quota' } }, { status: 429 });
    replies.push(limited, ok, limited, ok);
    for (const needed of [false, true]) {
      const response = await request();
      expect(response.status).toBe(200);
      await response.text();
      expect(needsRenewal(first)).toBe(needed);
    }
    expect(needsRenewal(backup)).toBe(false);
    expect(calledChannels()).toEqual([first, backup, first, backup]);
  });
});

describe('account-pool retry', () => {
  it('does not count a recovered account swap or count repeated quota attempts twice', async () => {
    const channel = 'balance-pool';
    loadProviderConfigsForTest({ [channel]: { ...provider(channel, 1), accountPoolRetry: true } });
    loadFailoverPolicyForTest({ smartFailover: false, retryAttempts: 0, maxFallbackAttempts: 0 });
    replies.push(quotaResponse, ok, quotaResponse, quotaResponse, quotaResponse);
    const recovered = await request();
    expect(recovered.status).toBe(200);
    await recovered.text();
    const failed = await request();
    expect(failed.status).toBe(402);
    await failed.text();
    expect(calledChannels()).toEqual([channel, channel, channel, channel]);
    expect(needsRenewal(channel)).toBe(false);

    loadFailoverPolicyForTest({ enabled: false });
    await (await request()).text();
    expect(needsRenewal(channel)).toBe(true);
  });
  it.each([true, false])('retries a 429 once before cooling and switching (smart=%s)', async (smartFailover) => {
    const primary = `pool-rate-${smartFailover}`;
    const backup = `${primary}-backup`;
    loadProviderConfigsForTest({
      [primary]: { ...provider(primary, 2), accountPoolRetry: true },
      [backup]: provider(backup, 1),
    });
    loadFailoverPolicyForTest({ smartFailover, retryAttempts: 4, maxFallbackAttempts: 1 });
    let limitedAt = 0;
    let retriedAt = 0;
    replies.push(
      () => { limitedAt = performance.now(); return httpError(429, 'Limited', { 'Retry-After': '1' }); },
      () => { retriedAt = performance.now(); return httpError(429, 'Still limited'); },
    );

    const response = await request();
    expect(response.status).toBe(200);
    await response.text();
    expect(calledChannels()).toEqual([primary, primary, backup]);
    expect(retriedAt - limitedAt).toBeGreaterThanOrEqual(990);

    const next = await request();
    await next.text();
    expect(calledChannels()).toEqual([primary, primary, backup, backup]);
  });

  it.each([true, false])('retries a structured upstream quota error without stacking ordinary retries (smart=%s)', async (smartFailover) => {
    const primary = `pool-quota-${smartFailover}`;
    const backup = `${primary}-backup`;
    loadProviderConfigsForTest({
      [primary]: { ...provider(primary, 2), accountPoolRetry: true },
      [backup]: provider(backup, 1),
    });
    loadFailoverPolicyForTest({ smartFailover, retryAttempts: 4, maxFallbackAttempts: 1 });
    replies.push(
      () => Response.json({ error: { code: 'insufficient_quota' } }, { status: 402 }),
      () => httpError(503),
    );

    const response = await request();
    expect(response.status).toBe(200);
    await response.text();
    expect(calledChannels()).toEqual([primary, primary, backup]);
  });

  it('retries an early SSE quota error with the same resolved model, not a quota error after output', async () => {
    const channel = 'pool-stream';
    loadProviderConfigsForTest({ [channel]: { ...provider(channel, 1, 'real-model'), accountPoolRetry: true } });
    loadModelAliasesForTest({ virtual: { provider: channel, model: 'real-model' } });
    loadFailoverPolicyForTest({ smartFailover: false, retryAttempts: 0, maxFallbackAttempts: 0 });
    replies.push(
      () => new Response(lateError, { headers: sseHeaders }),
      () => new Response(tokenEvent + lateError, { headers: sseHeaders }),
    );

    const response = await request({ model: 'virtual', stream: true });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(tokenEvent + lateError);
    expect(requestLog).toEqual([
      { channel, model: 'real-model' }, { channel, model: 'real-model' },
    ]);
  });

  it('respects the total attempt cap when a legacy fallback is a pool route', async () => {
    const channel = 'pool-attempt-budget';
    loadProviderConfigsForTest({
      primary: provider('primary', 2),
      [channel]: { ...provider(channel, 1), accountPoolRetry: true },
    });
    loadFailoverPolicyForTest({ smartFailover: false, retryAttempts: 0, maxTotalAttempts: 2 });
    replies.push(() => httpError(500), () => httpError(429));

    const response = await request();
    expect(response.status).toBe(429);
    await response.text();
    expect(calledChannels()).toEqual(['primary', channel]);
  });

  it.each([false, true])('stops waiting on Retry-After without sending another request (client cancels=%s)', async (canceled) => {
    const channel = `pool-delay-${canceled}`;
    loadProviderConfigsForTest({ [channel]: { ...provider(channel, 1), accountPoolRetry: true } });
    loadFailoverPolicyForTest({ smartFailover: false, retryAttempts: 0, totalTimeoutMs: 500 });
    replies.push(() => canceled
      ? Response.json({ error: { code: 'insufficient_quota' } }, { status: 429, headers: { 'Retry-After': '2' } })
      : httpError(429, 'Limited', { 'Retry-After': '2' }));

    const controller = new AbortController();
    const waitForDelay = resilience.waitForDelay;
    const waiting = spyOn(resilience, 'waitForDelay').mockImplementation((ms, signal) => {
      const wait = waitForDelay(ms, signal);
      if (canceled) controller.abort();
      return wait;
    });
    try {
      const response = await request({ signal: controller.signal });
      expect(response.status).toBe(canceled ? 499 : 504);
      await response.text();
      expect(waiting).toHaveBeenCalledWith(2_000, expect.any(AbortSignal));
      expect(calledChannels()).toEqual([channel]);
      if (canceled) {
        loadFailoverPolicyForTest({ enabled: false });
        replies.push(quotaResponse);
        await (await request()).text();
        expect(needsRenewal(channel)).toBe(false);
      }
    } finally {
      waiting.mockRestore();
    }
  });
});

describe('smart relay before the first write', () => {
  it('runs business JSON and early SSE errors through failover, but preserves an error after progress', async () => {
    useProviders('stream-a', 'stream-b', 'stream-c', 'stream-d');
    loadFailoverPolicyForTest({ smartFailover: true, retryAttempts: 0, maxFallbackAttempts: 3 });
    const earlyError = 'event: error\ndata: {"error":{"code":"invalid_api_key"}}\n\n';
    replies.push(
      () => Response.json({ error: { code: 'insufficient_quota' } }),
      () => new Response(earlyError, { headers: sseHeaders }),
      () => new Response(tokenEvent + lateError, { headers: sseHeaders }),
    );

    const response = await request({ stream: true });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(tokenEvent + lateError);
    expect(calledChannels()).toEqual(['stream-a', 'stream-b', 'stream-c']);
  });

  it('skips cooled candidates without consuming a switch and returns Retry-After when none are healthy', async () => {
    useProviders('cool-a', 'cool-b', 'cool-c', 'cool-d');
    loadFailoverPolicyForTest({ smartFailover: true, retryAttempts: 0, maxFallbackAttempts: 2 });
    const limited = () => httpError(429, 'Rate limited', { 'Retry-After': '30' });
    replies.push(limited, limited, () => httpError(503), () => ok());
    const explicitPath = '/providers/cool-b/v1/chat/completions';
    const first = await request({ path: explicitPath });
    expect(first.status).toBe(429);
    await first.text();
    const cooled = await request({ path: explicitPath });
    expect(cooled.status).toBe(503);
    expect(Number(cooled.headers.get('Retry-After'))).toBeGreaterThan(0);
    await cooled.text();

    const response = await request();
    expect(response.status).toBe(200);
    await response.text();
    expect(calledChannels()).toEqual(['cool-b', 'cool-a', 'cool-c', 'cool-d']);

    const again = await request();
    expect(again.status).toBe(200);
    await again.text();
    expect(requestLog[requestLog.length - 1]?.channel).toBe('cool-c');
  });

  it('counts the first backup against the switch budget when the primary is cooling', async () => {
    useProviders('cool-primary', 'cool-backup', 'cool-over-budget');
    loadFailoverPolicyForTest({ smartFailover: true, retryAttempts: 0, maxFallbackAttempts: 1 });
    replies.push(() => httpError(429), () => httpError(503), () => ok());
    const limited = await request({ path: '/providers/cool-primary/v1/chat/completions' });
    await limited.text();
    const response = await request();
    expect(response.status).toBe(503);
    await response.text();
    expect(calledChannels()).toEqual(['cool-primary', 'cool-backup']);
  });

  it('starts the stream progress deadline before the upstream sends headers', async () => {
    useProviders('slow-headers', 'fast-headers');
    loadFailoverPolicyForTest({ smartFailover: true, retryAttempts: 0, firstProgressTimeoutMs: 100 });
    replies.push(async () => { await Bun.sleep(350); return ok(); }, () => ok());
    const response = await request({ stream: true });
    await response.text();
    expect(calledChannels()).toEqual(['slow-headers', 'fast-headers']);
  });

  it('publishes a retry cooldown before the next queued same-route retry can start', async () => {
    useProviders('slot-a', 'slot-b');
    loadFailoverPolicyForTest({ smartFailover: true, retryAttempts: 1, maxFallbackAttempts: 1 });
    const queued = deferred<void>();
    const heldRetry = deferred<Response>();
    const originalWithRetrySlot = resilience.withRetrySlot;
    let entries = 0;
    const slot = spyOn(resilience, 'withRetrySlot').mockImplementation((key, signal, run) => {
      const result = originalWithRetrySlot(key, signal, run);
      if (++entries === 2) queued.resolve();
      return result;
    });
    const bothInitial = deferred<void>();
    replies.push(
      async () => { await bothInitial.promise; return httpError(500); },
      () => { bothInitial.resolve(); return httpError(500); },
      () => heldRetry.promise,
    );

    const requests = [request(), request()];
    try {
      await Promise.race([queued.promise, ...requests]);
      expect(entries).toBe(2);
      heldRetry.resolve(httpError(429, 'Rate limited'));
      const responses = await Promise.all(requests);
      expect(responses.map(({ status }) => status)).toEqual([200, 200]);
      await Promise.all(responses.map((response) => response.text()));
      expect(calledChannels()).toEqual(['slot-a', 'slot-a', 'slot-a', 'slot-b', 'slot-b']);
    } finally {
      bothInitial.resolve();
      heldRetry.resolve(ok());
      try {
        await Promise.all(requests.map(async (pending) => {
          const response = await pending;
          if (!response.bodyUsed) await response.body?.cancel();
        }));
      } finally {
        slot.mockRestore();
      }
    }
  });

  it('expires the total budget while waiting on Retry-After without making another request', async () => {
    useProviders('delay-a', 'delay-b');
    loadFailoverPolicyForTest({ smartFailover: true, totalTimeoutMs: 250, errorActions: { status_429: 'retry' } });
    replies.push(() => httpError(429, 'Rate limited', { 'Retry-After': '2' }));

    const response = await request();
    expect(response.status).toBe(504);
    expect(await response.text()).toContain('Total upstream time budget');
    expect(calledChannels()).toEqual(['delay-a']);
  });

  it('expires the total budget while inspecting a stalled, metadata-only SSE stream', async () => {
    useProviders('stall-a', 'stall-b');
    loadFailoverPolicyForTest({ smartFailover: true, firstProgressTimeoutMs: 0, totalTimeoutMs: 250 });
    replies.push(() => new Response(new ReadableStream({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode(': keepalive\n\n'));
        await Bun.sleep(500);
        controller.close();
      },
    }), { headers: sseHeaders }));

    const response = await request({ stream: true });
    expect(response.status).toBe(504);
    expect(await response.text()).toContain('Total upstream time budget');
    expect(calledChannels()).toEqual(['stall-a']);
  });

  it('does not retry or switch after the client cancels an in-flight request', async () => {
    useProviders('cancel-a', 'cancel-b');
    loadFailoverPolicyForTest({ smartFailover: true });
    const seen = deferred<void>();
    const release = deferred<Response>();
    replies.push(() => {
      seen.resolve();
      return release.promise;
    });
    const controller = new AbortController();
    const pending = request({ signal: controller.signal });
    try {
      await seen.promise;
      controller.abort();
      const response = await pending;
      expect(response.status).toBe(499);
      await response.text();
      expect(calledChannels()).toEqual(['cancel-a']);
    } finally {
      release.resolve(ok());
    }
  });

  it('does not abort a committed SSE stream when the total budget expires', async () => {
    useProviders('commit-a', 'commit-b');
    loadFailoverPolicyForTest({ smartFailover: true, totalTimeoutMs: 300 });
    const lateChunk = deferred<string>();
    const encoder = new TextEncoder();
    replies.push(() => new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode(tokenEvent));
        controller.enqueue(encoder.encode(await lateChunk.promise));
        controller.close();
      },
    }), { headers: sseHeaders }));

    const response = await request({ stream: true });
    try {
      expect(response.status).toBe(200);
      await Bun.sleep(350);
      lateChunk.resolve(lateError);
      expect(await response.text()).toBe(tokenEvent + lateError);
      expect(calledChannels()).toEqual(['commit-a']);
    } finally {
      lateChunk.resolve(lateError);
      if (!response.bodyUsed) await response.body?.cancel();
    }
  });
});
