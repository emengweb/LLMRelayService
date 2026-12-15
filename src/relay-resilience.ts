import type { GatewayFailoverPolicy } from './gateway-failover';
import { asRecord, classifyError, embeddedErrorStatus, isAccountPoolFailure, MAX_RETRY_DELAY_MS, parseRetryAfter, type RelayFailure } from './relay-resilience-errors';
import { SsePrefix } from './relay-resilience-sse';

export { decideFailure, type RelayDecision, type RelayFailure } from './relay-resilience-errors';

const SSE_PEEK_BYTES = 64 * 1024;
const JSON_PEEK_BYTES = 16 * 1024;
const JSON_PEEK_MS = 150;
const MAX_PEEK_CHUNKS = 512;

type Inspection = { response: Response; failure?: RelayFailure; observedFailure?: RelayFailure };

function jsonError(text: string, httpError: boolean): { error: unknown; status?: number } | undefined {
  let payload: Record<string, unknown> | undefined;
  try {
    payload = asRecord(JSON.parse(text));
  } catch {
    return undefined;
  }
  if (!payload) return undefined;
  // Some providers put data:null before error. Only protect actual output.
  if (!httpError && ['choices', 'content', 'output', 'data', 'completion', 'tool_calls', 'function_call'].some(key => {
    const value = payload[key];
    return Array.isArray(value) ? value.length > 0 : value != null && value !== '';
  })) {
    return undefined;
  }
  const explicitError = payload.type === 'error' || payload.object === 'error';
  const error = asRecord(payload.error) ?? (httpError || explicitError ? payload.error ?? payload : undefined);
  return error == null ? undefined : { error, status: embeddedErrorStatus(payload, error) };
}

function transportFailure(kind: string, status: number, message: string): Inspection {
  return {
    response: Response.json({ error: { type: kind, message } }, { status }),
    failure: { kind, status },
  };
}

/** Peek only before delivering the body. The caller must forward or cancel the returned response. */
export async function inspectResponse(
  response: Response, policy: GatewayFailoverPolicy, signal: AbortSignal, accountPoolRetry = false,
): Promise<Inspection> {
  if (signal.aborted) {
    void response.body?.cancel(signal.reason).catch(() => undefined);
    throw signal.reason;
  }

  const httpError = response.status >= 400;
  const originalFailure: RelayFailure | undefined = httpError ? { kind: 'status', status: response.status } : undefined;
  const inspectForFailover = policy.enabled && (policy.smartFailover || accountPoolRetry);
  // Without smart/pool handling, only observe explicit HTTP errors. Keep the legacy decision and headers.
  if (!inspectForFailover && !httpError) return { response, failure: originalFailure };
  const mediaType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  const isJson = mediaType === 'application/json' || mediaType?.endsWith('+json');
  const isSse = inspectForFailover && response.ok && mediaType === 'text/event-stream';
  const smart = inspectForFailover && policy.smartFailover;
  const retryAfterMs = inspectForFailover ? parseRetryAfter(response.headers.get('retry-after')) : undefined;
  if (originalFailure && retryAfterMs !== undefined) originalFailure.retryAfterMs = retryAfterMs;

  const inspectError = (error: unknown, fallback: 'status' | 'stream_error' | 'invalid_response', status: number) => {
    const observedFailure = classifyError(policy, error, fallback, status, retryAfterMs);
    const failure = smart || (inspectForFailover && isAccountPoolFailure(observedFailure)) ? observedFailure : originalFailure;
    return forward(failure, observedFailure);
  };
  if (!response.body) return { response, failure: isSse && smart ? { kind: 'invalid_response' } : originalFailure };
  if (!isSse && (!isJson || (!response.ok && !httpError) || Number(response.headers.get('content-length')) > JSON_PEEK_BYTES)) {
    return { response, failure: originalFailure };
  }

  const reader = response.body.getReader();
  const prefix: Uint8Array[] = [];
  let pending: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;
  const abortReading = (reason: unknown): void => {
    // Some stream sources never settle their underlying cancel promise.
    void reader.cancel(reason).catch(() => undefined);
    reader.releaseLock();
  };
  function forward(failure?: RelayFailure, observedFailure?: RelayFailure): Inspection {
    // The bounded prefix is the original bytes, not decoded/re-encoded text. The
    // pending read (if a JSON peek timed out) belongs to this same reader.
    let finished = false;
    let onAbort: () => void;
    const finish = (): void => {
      finished = true;
      signal.removeEventListener('abort', onAbort);
      prefix.length = 0;
    };
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        onAbort = () => {
          finish();
          abortReading(signal.reason);
          controller.error(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
      },
      async pull(controller) {
        try {
          const buffered = prefix.shift();
          if (buffered) {
            controller.enqueue(buffered);
            return;
          }
          const next = await (pending ?? reader.read());
          pending = undefined;
          if (finished) return;
          if (next.done) {
            finish();
            reader.releaseLock();
            controller.close();
          } else {
            controller.enqueue(next.value);
          }
        } catch (error) {
          if (finished) return;
          finish();
          reader.releaseLock();
          controller.error(error);
        }
      },
      cancel(reason) {
        if (finished) return;
        finish();
        abortReading(reason);
      },
    }, { highWaterMark: 0 });
    return { response: new Response(body, response), failure, observedFailure };
  }

  const sse = isSse ? new SsePrefix() : undefined;
  const jsonDecoder = sse ? undefined : new TextDecoder();
  const peekLimit = sse ? SSE_PEEK_BYTES : JSON_PEEK_BYTES;
  const peekTimeout = sse ? policy.firstProgressTimeoutMs : JSON_PEEK_MS;
  const deadline = new DOMException('Upstream response inspection timed out', 'TimeoutError');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort!: () => void;
  const interrupted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    if (peekTimeout > 0) timer = setTimeout(() => reject(deadline), peekTimeout);
  });

  let json = '';
  let size = 0;
  try {
    for (let count = 0; count < MAX_PEEK_CHUNKS; count += 1) {
      pending = reader.read();
      const next = await Promise.race([pending, interrupted]);
      signal.throwIfAborted();
      pending = undefined;
      if (next.done) {
        if (sse) return forward(smart ? { kind: 'invalid_response' } : undefined);
        const observed = jsonError(json + jsonDecoder!.decode(), httpError);
        return observed ? inspectError(
          observed.error, httpError ? 'status' : 'invalid_response',
          httpError ? response.status : observed.status ?? response.status,
        ) : forward(originalFailure);
      }
      const bytes = next.value;
      prefix.push(bytes);
      const sample = bytes.subarray(0, peekLimit - size);
      size += sample.byteLength;
      if (sse) {
        const observation = sse.push(sample);
        if (observation === 'pass') return forward();
        if (observation) return inspectError(observation.error, 'stream_error', observation.status ?? response.status);
      } else {
        json += jsonDecoder!.decode(sample, { stream: true });
        // Key order cannot identify an error. Read until EOF or the byte/time cap.
      }
      if (size >= peekLimit) break;
    }
    return forward(originalFailure);
  } catch (error) {
    if (signal.aborted) {
      abortReading(signal.reason);
      throw signal.reason;
    }
    if (!sse || !smart) return forward(originalFailure);
    abortReading(error);
    if (error === deadline) return transportFailure('first_progress_timeout', 504, 'No upstream progress before the deadline');
    if (asRecord(error)?.name === 'TimeoutError') return transportFailure('timeout', 504, 'Upstream body timed out');
    return transportFailure('network_error', 502, 'Upstream response body failed');
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

const cooldowns = new Map<string, number>();
const MAX_COOLDOWN_KEYS = 1_024;

export function cooldownRemaining(key: string): number {
  const deadline = cooldowns.get(key);
  if (deadline === undefined) return 0;
  const remaining = deadline - Date.now();
  if (remaining > 0) return remaining;
  cooldowns.delete(key);
  return 0;
}

export function noteCooldown(key: string, ms: number): void {
  if (!(ms > 0)) return;
  const now = Date.now();
  const deadline = now + Math.min(ms, MAX_RETRY_DELAY_MS);
  const existing = cooldowns.get(key);
  if (existing !== undefined && existing >= deadline) return;
  if (existing === undefined && cooldowns.size >= MAX_COOLDOWN_KEYS) {
    for (const [entry, expires] of cooldowns) {
      if (expires <= now) cooldowns.delete(entry);
    }
    if (cooldowns.size >= MAX_COOLDOWN_KEYS) cooldowns.delete(cooldowns.keys().next().value!);
  }
  cooldowns.set(key, deadline);
}

export async function waitForDelay(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (!(ms > 0)) return;
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, Math.min(ms, MAX_RETRY_DELAY_MS));
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

const retryQueues = new Map<string, Set<() => void>>();
const MAX_RETRY_WAITERS = 16;

export class RetryQueueFullError extends Error {
  constructor() {
    super('Upstream retry queue is full');
    this.name = 'RetryQueueFullError';
  }
}

/** Queue retries per key. Running work must cooperate with the same abort signal. */
export async function withRetrySlot<T>(key: string, signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let waiters = retryQueues.get(key);
  if (!waiters) {
    waiters = new Set();
    retryQueues.set(key, waiters);
  } else {
    if (waiters.size >= MAX_RETRY_WAITERS) throw new RetryQueueFullError();
    const queue = waiters;
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        queue.delete(acquire);
        reject(signal.reason);
      };
      const acquire = () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      queue.add(acquire);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  try {
    signal.throwIfAborted();
    return await run();
  } finally {
    const next = waiters.values().next().value;
    if (next) {
      waiters.delete(next);
      next();
    } else {
      retryQueues.delete(key);
    }
  }
}
