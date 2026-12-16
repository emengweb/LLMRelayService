import { describe, expect, it } from 'bun:test';
import { CODE_DEFAULT_GATEWAY_FAILOVER_POLICY, type GatewayFailoverPolicy } from '../src/gateway-failover';
import { cooldownRemaining, decideFailure, inspectResponse, noteCooldown, waitForDelay, withRetrySlot } from '../src/relay-resilience';

const signal = new AbortController().signal;
const encoder = new TextEncoder();
const sseHeaders = { 'content-type': 'text/event-stream; charset=utf-8' };

function policy(overrides: Partial<GatewayFailoverPolicy> = {}): GatewayFailoverPolicy {
  return { ...CODE_DEFAULT_GATEWAY_FAILOVER_POLICY, smartFailover: true, firstProgressTimeoutMs: 0, ...overrides };
}

function sse(chunks: Uint8Array[]): Response {
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks.shift();
      if (next) controller.enqueue(next);
      else controller.close();
    },
  }), { headers: sseHeaders });
}

function inspectSse(text: string, overrides?: Partial<GatewayFailoverPolicy>) {
  return inspectResponse(sse([encoder.encode(text)]), policy(overrides), signal);
}

const chatRole = 'data: {"object":"chat.completion.chunk","choices":[{"delta":{"role":"assistant"},"finish_reason":null}]}\n\n';
const quotaEvent = 'event: error\ndata: {"error":{"code":"insufficient_quota"}}\n\n';

function stalledResponse(prefix: string, headers = sseHeaders, status = 200) {
  let canceled: unknown;
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(encoder.encode(prefix)); },
    cancel(reason) { canceled = reason; return new Promise<void>(() => {}); },
  }), { headers, status });
  return { response, cancellation: () => canceled };
}

describe('relay response inspection', () => {
  it('does not read or wrap disabled and legacy responses', async () => {
    for (const overrides of [{ enabled: false }, { smartFailover: false }]) {
      const source = sse([encoder.encode(quotaEvent)]);
      const inspection = await inspectResponse(source, policy(overrides), signal);
      expect(inspection.response).toBe(source);
      expect(inspection.failure).toBeUndefined();
      expect(source.bodyUsed).toBe(false);
      expect(await source.text()).toBe(quotaEvent);
    }
  });

  it('recognizes an early multiline SSE error across chunks and replays exact bytes and headers', async () => {
    const text = '\uFEFF: 心跳\r\n\r\n' + chatRole + 'event: response.failed\rdata: {"type":"response.failed",\r'
      + 'data: "response":{"error":{"code":"model_not_found","message":"不存在"}},"status_code":404}\r\r';
    const bytes = encoder.encode(text);
    const original = sse(Array.from(bytes, (byte) => Uint8Array.of(byte)));
    original.headers.set('x-test-upstream', 'example');
    const { response, failure } = await inspectResponse(original, policy(), signal);
    expect(failure).toMatchObject({ kind: 'model_unavailable', status: 404 });
    expect(response.headers.get('x-test-upstream')).toBe('example');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array(bytes));
    expect(original.body?.locked).toBe(false);
  });

  it('passes through emitted text, tool calls, refusals, and unknown protocols even if an error follows in the same chunk', async () => {
    for (const progress of [
      'data: {"choices":[{"delta":{"content":"The API says insufficient_quota"}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"type":"function","index":0}]}}]}\n\n',
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"type":"function_call"}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","content_block":{"type":"tool_use","name":"example"}}\n\n',
      'event: response.refusal.delta\ndata: {"type":"response.refusal.delta","delta":"I cannot help"}\n\n',
      'data: [DONE]\n\n',
      'event: custom\ndata: {"output":"custom provider"}\n\n',
      'data: custom bytes\n\n',
    ]) {
      const text = progress + quotaEvent;
      const { response, failure } = await inspectSse(text);
      expect(failure).toBeUndefined();
      expect(await response.text()).toBe(text);
    }
  });

  it('fails open at the SSE byte cap and stops looking for errors beyond it', async () => {
    const text = ': ' + 'x'.repeat(96 * 1024) + '\n\n' + quotaEvent;
    const { response, failure } = await inspectSse(text);
    expect(failure).toBeUndefined();
    expect(await response.text()).toBe(text);
  });

  it('distinguishes premature EOF from a valid terminal event and keeps original bytes on EOF', async () => {
    const eof = await inspectSse(chatRole + ': keepalive\n\n');
    expect(eof.failure?.kind).toBe('invalid_response');
    expect(await eof.response.text()).toBe(chatRole + ': keepalive\n\n');
    const completed = await inspectSse('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    expect(completed.failure).toBeUndefined();
    await completed.response.body?.cancel();
  });

  it('times out a metadata-only stream before writing, without waiting on upstream cancellation', async () => {
    const upstream = stalledResponse(chatRole + ': ping\n\n');
    const { response, failure } = await inspectResponse(upstream.response, policy({ firstProgressTimeoutMs: 15 }), signal);
    expect(failure?.kind).toBe('first_progress_timeout');
    expect(response.status).toBe(504);
    expect(upstream.cancellation()).toBeInstanceOf(DOMException);
    expect(upstream.response.body?.locked).toBe(false);
  });

  it('cancels a blocked body with the original abort reason rather than classifying it as retryable', async () => {
    const upstream = stalledResponse(chatRole);
    const controller = new AbortController();
    const reason = new DOMException('client disconnected', 'AbortError');
    const inspecting = inspectResponse(upstream.response, policy(), controller.signal);
    controller.abort(reason);
    await expect(inspecting).rejects.toBe(reason);
    expect(upstream.cancellation()).toBe(reason);
    expect(upstream.response.body?.locked).toBe(false);
  });

  it('leaves a post-progress source unbuffered and propagates downstream cancellation', async () => {
    const token = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n';
    const upstream = stalledResponse(chatRole + token);
    const inspected = await inspectResponse(upstream.response, policy(), signal);
    const reader = inspected.response.body!.getReader();
    expect(inspected.failure).toBeUndefined();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(chatRole + token);
    await reader.cancel('downstream closed');
    reader.releaseLock();
    expect(upstream.cancellation()).toBe('downstream closed');
    expect(upstream.response.body?.locked).toBe(false);
  });

  it('classifies a transport failure before progress without retrying failures after progress', async () => {
    for (const [name, kind, status] of [
      ['TypeError', 'network_error', 502], ['TimeoutError', 'timeout', 504],
    ] as const) {
      const transportError = new DOMException('upstream connection lost', name);
      const upstream = new Response(new ReadableStream({ start(controller) { controller.error(transportError); } }), { headers: sseHeaders });
      const { response, failure } = await inspectResponse(upstream, policy(), signal);
      expect(failure?.kind).toBe(kind);
      expect(response.status).toBe(status);
      expect(upstream.body?.locked).toBe(false);
    }
    const token = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n';
    const stream = new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(encoder.encode(token)); },
      pull(controller) { controller.error(new TypeError('upstream disconnected')); },
    }, { highWaterMark: 0 }), { headers: sseHeaders });
    const { response, failure } = await inspectResponse(stream, policy(), signal);
    expect(failure).toBeUndefined();
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(token);
    await expect(reader.read()).rejects.toThrow('upstream disconnected');
    reader.releaseLock();
    expect(stream.body?.locked).toBe(false);
  });

  it('classifies structured JSON error fields without scanning a normal response or an echoed document', async () => {
    const nested = await inspectResponse(Response.json({ data: null, status: 429, error: { code: 'insufficient_quota' } }), policy(), signal);
    expect(nested.failure).toMatchObject({ kind: 'quota', status: 429 });
    await nested.response.text();
    const embedded = Response.json({ error: { code: 'insufficient_quota' } });
    const embeddedResult = await inspectResponse(embedded, policy(), signal);
    expect(embeddedResult.failure?.kind).toBe('quota');
    expect(await embeddedResult.response.json()).toEqual({ error: { code: 'insufficient_quota' } });
    const source = Response.json({ error: { type: 'invalid_request_error', message: 'Unsupported argument' }, echo: 'insufficient_quota' }, { status: 400 });
    const rejected = await inspectResponse(source, policy(), signal);
    expect(decideFailure(policy(), rejected.failure!, 0).action).toBe('return');
    const normal = stalledResponse('{"choices":[{"message":{"content":"insufficient_quota"}}],', { 'content-type': 'application/json' });
    const streamed = await inspectResponse(normal.response, policy(), signal);
    expect(streamed.failure).toBeUndefined();
    await streamed.response.body?.cancel('done');
    expect(normal.cancellation()).toBe('done');
  });

  it.each([true, false])('bounds slow error-body inspection and forwards the pending read (smart=%s)', async (smartFailover) => {
    const reason = { error: { message: 'Service temporarily unavailable' } };
    const text = JSON.stringify(reason);
    const split = text.indexOf('Service');
    let writer!: ReadableStreamDefaultController<Uint8Array>;
    const upstream = new Response(new ReadableStream<Uint8Array>({
      start(controller) { writer = controller; writer.enqueue(encoder.encode(text.slice(0, split))); },
    }), { status: 503, headers: { 'content-type': 'application/json' } });
    const inspected = await inspectResponse(upstream, policy({ smartFailover }), signal);
    expect(inspected.failure).toMatchObject({ kind: 'status', status: 503 });
    writer.enqueue(encoder.encode(text.slice(split)));
    writer.close();
    expect(await inspected.response.text()).toBe(text);
    expect(upstream.body?.locked).toBe(false);
  });
});

describe('relay failover decisions', () => {
  it('preserves legacy retry order without delays and respects disabled trigger switches', () => {
    const legacy = policy({ smartFailover: false });
    const failure = { kind: 'status', status: 429, retryAfterMs: 3_000 };
    expect(decideFailure(legacy, failure, 0)).toEqual({ action: 'retry', reason: 'http_429', delayMs: 0, cooldownMs: 0 });
    expect(decideFailure(legacy, failure, legacy.retryAttempts).action).toBe('switch');
    expect(decideFailure(policy({ enabled: false }), failure, 0).action).toBe('return');
    expect(decideFailure(policy({ retryOnStatusCodes: [] }), failure, 0).action).toBe('return');
    expect(decideFailure(policy({ retryOnTimeout: false }), { kind: 'first_progress_timeout' }, 0).action).toBe('return');
    expect(decideFailure(policy({ retryOnNetworkError: false }), { kind: 'network_error' }, 0).action).toBe('return');
  });

  it.each([true, false])('preserves pool retry opt-outs and does not stack after an ordinary retry (smart=%s)', async (smartFailover) => {
    const configured = policy({
      smartFailover,
      retryOnStatusCodes: [],
      customErrorRules: [{ field: 'message', keyword: 'do not replay', statuses: [], action: 'return' }],
    });
    for (const [status, code, message, optedOut] of [
      [429, 'insufficient_quota', '', true],
      [200, 'rate_limit_exceeded', '', true],
      [402, 'insufficient_quota', 'do not replay', true],
      [402, 'insufficient_quota', '', false],
    ] as const) {
      const upstream = Response.json({ error: { code, message } }, { status });
      const { response, failure } = await inspectResponse(upstream, configured, signal, true);
      expect(decideFailure(configured, failure!, 0, true).action).toBe(optedOut ? 'return' : 'retry');
      expect(decideFailure(configured, failure!, 1, true).action).toBe(optedOut ? 'return' : 'switch');
      await response.body?.cancel();
    }
    const rateLimit = { kind: 'status', status: 429 };
    expect(decideFailure(policy({ smartFailover, errorActions: { status_429: 'return' } }), rateLimit, 0, true).action).toBe('return');
    expect(decideFailure(policy({ smartFailover, enabled: false }), rateLimit, 0, true).action).toBe('return');
  });

  it('switches and cools down on rate limit or capacity, and switches only on structured upstream auth', async () => {
    for (const [status, code, kind] of [
      [503, 'overloaded_error', 'capacity'], [429, 'insufficient_quota', 'quota'], [401, 'invalid_api_key', 'upstream_auth'],
    ] as const) {
      const upstream = Response.json({ error: { code } }, { status, headers: { 'retry-after': '3' } });
      const { response, failure } = await inspectResponse(upstream, policy(), signal);
      expect(failure).toMatchObject({ kind, status, retryAfterMs: 3_000 });
      const decision = decideFailure(policy(), failure!, 0);
      expect(decision.action).toBe('switch');
      if (kind !== 'upstream_auth') expect(decision.cooldownMs).toBeGreaterThanOrEqual(3_000);
      await response.body?.cancel();
    }
    const unknown = await inspectResponse(new Response('unauthorized', { status: 401 }), policy(), signal);
    expect(decideFailure(policy(), unknown.failure!, 0).action).toBe('return');
  });

  it('uses Retry-After dates only for cooldown and keeps retry timing local', async () => {
    const date = new Date(Date.now() + 10_000).toUTCString();
    const retryPolicy = policy({ retryAttempts: 3, errorActions: { status_429: 'retry' } });
    const upstream = new Response(null, { status: 429, headers: { 'retry-after': date } });
    const { failure } = await inspectResponse(upstream, retryPolicy, signal);
    expect(failure?.retryAfterMs).toBeGreaterThan(8_000);
    expect(failure?.retryAfterMs).toBeLessThanOrEqual(10_000);
    expect(decideFailure(policy(), failure!, 0).cooldownMs).toBe(failure!.retryAfterMs!);
    const retry = decideFailure(retryPolicy, failure!, 0);
    expect(retry.action).toBe('retry');
    expect(retry.delayMs).toBeGreaterThanOrEqual(50);
    expect(retry.delayMs).toBeLessThanOrEqual(100);
    expect(decideFailure(retryPolicy, failure!, 0, true).delayMs).toBe(0);
    const network = { kind: 'network_error' };
    const first = decideFailure(retryPolicy, network, 0);
    const later = decideFailure(retryPolicy, network, 2);
    expect(first.action).toBe('retry');
    expect(first.delayMs).toBeGreaterThan(0);
    expect(later.delayMs).toBeGreaterThan(first.delayMs);
  });

  it('applies first matching custom error field and status before standard actions; user errors return by default', async () => {
    const overrides = policy({
      errorActions: { capacity: 'return' },
      customErrorRules: [
        { field: 'code', keyword: 'overloaded', action: 'return', statuses: [429] },
        { field: 'code', keyword: 'OVERLOADED', action: 'switch', statuses: [503] },
      ],
    });
    const upstream = Response.json({ error: { code: 'overloaded_error' } }, { status: 503 });
    const { response, failure } = await inspectResponse(upstream, overrides, signal);
    expect(decideFailure(overrides, failure!, 0).action).toBe('switch');
    await response.body?.cancel();
    const rejected = await inspectSse('event: error\ndata: {"error":{"code":"context_length_exceeded","message":"mentions capacity"}}\n\n');
    expect(decideFailure(policy(), rejected.failure!, 0).action).toBe('return');
    await rejected.response.body?.cancel();
  });
});

describe('relay retry coordination', () => {
  it('extends cooldown by key, does not shorten it, and expires without blocking other keys', async () => {
    const key = 'cooldown-a';
    noteCooldown(key, 40);
    noteCooldown(key, 1);
    expect(cooldownRemaining(key)).toBeGreaterThan(1);
    expect(cooldownRemaining('cooldown-b')).toBe(0);
    await Bun.sleep(50);
    expect(cooldownRemaining(key)).toBe(0);
  });

  it('cancels an abortable retry delay with the original reason', async () => {
    const controller = new AbortController();
    const reason = new DOMException('cancel retry delay', 'AbortError');
    const delay = waitForDelay(1_000, controller.signal);
    controller.abort(reason);
    await expect(delay).rejects.toBe(reason);
    await expect(waitForDelay(0, controller.signal)).rejects.toBe(reason);
  });

  it('bounds a serial per-key queue, removes canceled waiters, and advances after failure', async () => {
    const key = 'retry-queue-a';
    const order: number[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const first = withRetrySlot(key, signal, async () => { await held; throw new Error('upstream failed'); });
    const firstError = first.catch((error: Error) => error.message);
    const cancel = new AbortController();
    const skipped = withRetrySlot(key, cancel.signal, async () => { order.push(-1); });
    const skippedError = skipped.catch((error: unknown) => error);
    const queued = Array.from({ length: 32 }, (_, index) => withRetrySlot(key, signal, async () => {
      order.push(index);
    }).then(() => null, (error: Error) => error.name));
    await expect(withRetrySlot('retry-queue-b', signal, async () => 'independent')).resolves.toBe('independent');
    expect(order).toEqual([]);
    cancel.abort('canceled');
    release();
    expect(await skippedError).toBe('canceled');
    expect(await firstError).toBe('upstream failed');
    const results = await Promise.all(queued);
    expect(results).toContain('RetryQueueFullError');
    expect(order.length).toBeGreaterThan(0);
    expect(order).toEqual(Array.from({ length: order.length }, (_, index) => index));
    await expect(withRetrySlot(key, signal, async () => 42)).resolves.toBe(42);
  });
});
