import { expect, spyOn, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { analyze, AttemptWindow, getReliability, routeHealth, summarize, upstreamAttempts, validWindow } from '../src/reliability';
import { createDbClient } from '../src/db/client';
import { consoleRequests } from '../src/db/schema';
import app from '../src/index';

const sample = { channel: 'north', model: 'a', at: 100, status: 200, ms: 10 };

test('channel percentiles use individual successful samples, never model averages', () => {
  const rows = summarize([
    ...Array.from({ length: 19 }, () => ({ ...sample, ttft: 4 })),
    { ...sample, model: 'b', ms: 210, ttft: 300 },
    { ...sample, model: 'b', status: 429, ms: 1000 },
    { ...sample, status: 499 },
    { ...sample, reason: 'quota' },
    { ...sample, channel: 'other', status: 0, reason: 'timeout' },
  ]);
  expect(rows.find(r => r.channel === 'north' && r.model === null)).toMatchObject({
    total: 22, success: 20, errors: 2, avgMs: 20, p95Ms: 10, ttftMs: 4,
    errorTypes: { http_429: 1, 'quota:200': 1 },
  });
  expect(rows.find(r => r.model === 'b')).toMatchObject({ avgMs: 210, ttftMs: null, p95Ms: 210 });
  expect(rows.find(r => r.channel === 'other')).toMatchObject({ success: 0, avgMs: null, p95Ms: null, errorTypes: { timeout: 1 } });
});

test('bounded memory evicts the oldest attempt and reports only relevant truncation', () => {
  const ring = new AttemptWindow(2, 90);
  for (const at of [100, 120, 140]) ring.add({ ...sample, at });
  expect(ring.read(50, 150)).toMatchObject({ truncated: true, since: 120 });
  expect(ring.read(50, 150).rows[0]?.total).toBe(2);
  expect(ring.read(130, 150).rows[0]?.total).toBe(1);
  expect(ring.read(130, 150).truncated).toBe(false);
  expect(ring.read(151, 200).rows).toEqual([]);
});

test('route health groups retained attempts by channel and model, using only successful latency samples', () => {
  const asOf = Date.now() + 2_000;
  const channel = 'health:a';
  const routeModel = 'b:c';
  for (const [ago, status, ms, reason] of [
    [10, 200, 10], [20, 200, 50], [30, 200, 500, 'quota'], [40, 499, 500], [1_001, 200, 1000],
  ] as const) {
    upstreamAttempts.add({ channel, model: routeModel, at: asOf - ago, status, ms, reason });
  }
  upstreamAttempts.add({ channel: 'health:a:b', model: 'c', at: asOf - 10, status: 502, ms: 100 });
  const now = spyOn(Date, 'now').mockReturnValue(asOf);
  try {
    const health = routeHealth(1_000);
    expect(health.get(JSON.stringify([channel, routeModel]))).toEqual({ total: 3, success: 2, avgMs: 30, p95Ms: 50 });
    expect(health.get(JSON.stringify(['health:a:b', 'c']))).toEqual({ total: 1, success: 0, avgMs: null, p95Ms: null });
    expect(health.has(JSON.stringify([channel, null]))).toBe(false);
    expect(routeHealth(5).has(JSON.stringify([channel, routeModel]))).toBe(false);
  } finally {
    now.mockRestore();
  }
});

test('history uses final channel, real request model and completed results only', async () => {
  const db = createDbClient();
  const channel = crypto.randomUUID();
  const now = Date.now() - 1000;
  try {
    for (const [status, ago] of [[200, 0], [503, 0], [499, 0], [200, 7200000], [null, 0]] as const) {
      await db.insert(consoleRequests).values({ requestId: crypto.randomUUID(), createdAt: now - ago,
        routePrefix: channel, requestModel: 'actual', originalRequestModel: 'public-alias',
        upstreamType: 'openai', method: 'POST', path: '/v1/chat/completions', targetUrl: 'https://example.invalid',
        responseStatus: status, completedAt: status ? now - ago + 350 : null,
        firstTokenAt: now - ago + 75, failoverReason: 'http_429', originalPayload: 'must-not-return' });
    }
    const data = await getReliability('history', '1h');
    const rows = data.rows.filter(r => r.channel === channel);
    expect(rows).toHaveLength(2);
    expect(rows.find(r => r.model === 'actual')).toMatchObject({ total: 2, success: 1, avgMs: 350, ttftMs: 75, errorTypes: { http_503: 1 } });
    expect(JSON.stringify(rows)).not.toContain('must-not-return');
  } finally { await db.delete(consoleRequests).where(eq(consoleRequests.routePrefix, channel)); }
});

test('reliability is a console-only read with bounded ranges', async () => {
  expect(validWindow('history', 'all')).toBe(false);
  expect(validWindow('attempts', '30d')).toBe(false);
  const res = await app.request('/__console/api/reliability');
  expect([401, 503]).toContain(res.status);
});

test('filters recompute channel, cross-channel model and timeline from the same samples', () => {
  const raw = [sample, { ...sample, at: 101, model: 'b', ms: 999 },
    { ...sample, at: 102, channel: 'south', ms: 30 }, { ...sample, at: 195, status: 503 },
    { ...sample, at: 196 }, { ...sample, at: 103, status: 499 }];
  const data = analyze(raw, 100, 195, { model: 'a' });
  expect(data.overall).toMatchObject({ total: 3, errors: 1, avgMs: 20, p95Ms: 30 });
  expect(data.models).toEqual([{ ...data.overall, model: 'a' }]);
  expect(data.rows[0]).toMatchObject({ total: 2, p95Ms: 10 });
  expect(data.timeline).toHaveLength(48);
  expect(data.timeline[0]).toMatchObject({ start: 100, end: 102, total: 1 });
  expect(data.timeline[1]?.total).toBe(1);
  expect(data.timeline[2]).toMatchObject({ total: 0, avgMs: null, p95Ms: null });
  expect(data.timeline.at(-1)).toMatchObject({ end: 196, errors: 1 });
  expect(data.bands[0]?.cells).toEqual([[0, 1, 0], [47, 1, 1]]);
  expect(analyze(raw, 100, 195, { channel: 'south', outcome: 'success' }).overall.total).toBe(1);
  expect(analyze(raw, 100, 195, { error: 'http_503' }).overall).toMatchObject({ total: 1, success: 0, p95Ms: null });
});

test('drilling into non-divisible time ranges neither loses nor duplicates boundary samples', () => {
  const raw = Array.from({ length: 101 }, (_, at) => ({ ...sample, at }));
  const data = analyze(raw, 0, 100);
  for (const bin of data.timeline) expect(analyze(raw, bin.start, bin.end - 1).overall.total).toBe(bin.total);
  expect(data.timeline.reduce((n, bin) => n + bin.total, 0)).toBe(raw.length);
});
