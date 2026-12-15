import { and, desc, gte, isNotNull, lte, ne } from 'drizzle-orm';
import { createDbClient } from './db/client';
import { consoleRequests as requests } from './db/schema';

const HOUR = 3_600_000;
const windows = { '5m': HOUR / 12, '1h': HOUR, '24h': 24 * HOUR, '72h': 72 * HOUR, '7d': 168 * HOUR, '30d': 720 * HOUR };
const HISTORY_LIMIT = 50_000;
const ATTEMPT_LIMIT = 20_000;

type Mode = 'history' | 'attempts';
type Sample = {
  channel: string;
  model: string;
  at: number;
  ms: number;
  ttft?: number;
  status: number;
  reason?: string;
};

type RouteHealth = { total: number; success: number; avgMs: number | null; p95Ms: number | null };

export class AttemptWindow {
  private samples: Sample[] = [];
  private next = 0;
  private overwrittenAt = -Infinity;

  constructor(private capacity = ATTEMPT_LIMIT, private started = Date.now()) {}

  add(sample: Sample) {
    const previous = this.samples[this.next];
    if (previous) this.overwrittenAt = previous.at;
    // Bound the retained labels as well as the record count; never retain the request or error body.
    this.samples[this.next] = {
      channel: sample.channel.slice(0, 256), model: sample.model.slice(0, 256),
      at: sample.at, ms: sample.ms, status: sample.status, reason: sample.reason,
    };
    this.next = (this.next + 1) % this.capacity;
  }

  private snapshot(since: number, asOf: number) {
    const truncated = this.overwrittenAt >= since;
    const oldest = this.samples[this.next]?.at ?? this.started;
    const start = Math.min(asOf, Math.max(since, this.started, truncated ? oldest : 0));
    const samples = this.samples.filter(s => s.at >= start && s.at <= asOf);
    return { since: start, truncated, samples };
  }

  read(since: number, asOf: number, filters: Filters = {}) {
    const snapshot = this.snapshot(since, asOf);
    return { since: snapshot.since, truncated: snapshot.truncated, ...analyze(snapshot.samples, snapshot.since, asOf, filters) };
  }

  health(since: number, asOf: number): Map<string, RouteHealth> {
    const groups = new Map<string, Bucket>();
    for (const sample of this.snapshot(since, asOf).samples) {
      if (sample.status === 499) continue;
      const key = JSON.stringify([sample.channel, sample.model]);
      const group = groups.get(key) ?? bucket();
      groups.set(key, group);
      add(group, sample);
    }
    return new Map(Array.from(groups, ([key, group]) => {
      const { total, success, avgMs, p95Ms } = result('', null, group);
      return [key, { total, success, avgMs, p95Ms }];
    }));
  }
}

export const upstreamAttempts = new AttemptWindow();

export function routeHealth(windowMs: number): Map<string, RouteHealth> {
  const asOf = Date.now();
  return windowMs > 0 ? upstreamAttempts.health(asOf - windowMs, asOf) : new Map();
}

function bucket() {
  return { total: 0, lastAt: 0, errors: 0, durations: [] as number[], firstTotal: 0, firstCount: 0, types: new Map<string, number>() };
}
type Bucket = ReturnType<typeof bucket>;

function errorKey({ status, reason }: Sample) {
  if (!reason && status >= 200 && status < 300) return '';
  return !reason || reason === 'status' ? `http_${status}` : `${reason}${status ? `:${status}` : ''}`;
}

function add(b: Bucket, sample: Sample) {
  const { ms, ttft } = sample;
  const kind = errorKey(sample);
  b.total++;
  b.lastAt = Math.max(b.lastAt, sample.at);
  if (kind) {
    b.errors++;
    b.types.set(kind, (b.types.get(kind) ?? 0) + 1);
    return;
  }
  if (Number.isFinite(ms) && ms >= 0) b.durations.push(ms);
  if (ttft != null && ttft >= 0 && ttft <= ms) {
    b.firstTotal += ttft;
    b.firstCount++;
  }
}

function result(channel: string, model: string | null, b: Bucket) {
  const durations = b.durations.sort((a, b) => a - b);
  const n = durations.length;
  return {
    channel, model, total: b.total, success: b.total - b.errors, errors: b.errors,
    avgMs: n ? Math.round(durations.reduce((sum, t) => sum + t, 0) / n) : null,
    p95Ms: n ? Math.round(durations[Math.ceil(n * 0.95) - 1]!) : null,
    ttftMs: b.firstCount ? Math.round(b.firstTotal / b.firstCount) : null,
    errorTypes: Object.fromEntries(b.types), lastAt: b.lastAt,
  };
}

export function summarize(samples: Iterable<Sample>) {
  const groups = new Map<string, Map<string | null, Bucket>>();
  for (const sample of samples) {
    if (sample.status === 499) continue;
    const models = groups.get(sample.channel) ?? new Map<string | null, Bucket>();
    groups.set(sample.channel, models);
    for (const key of [null, sample.model]) {
      const b = models.get(key) ?? bucket();
      models.set(key, b);
      add(b, sample);
    }
  }
  return Array.from(groups).flatMap(([channel, models]) => Array.from(models, ([model, b]) => result(channel, model, b)));
}

type Filters = { channel?: string; model?: string; error?: string; outcome?: string };

// Fixed-size time grid: no per-model time series table or background rollup.
export function analyze(raw: Sample[], since: number, asOf: number, filters: Filters = {}) {
  const channels = new Set<string>(), models = new Set<string>(), errors = new Set<string>();
  const all = bucket();
  const span = Math.max(1, asOf + 1 - since);
  const count = Math.min(48, span);
  const bins = Array.from({ length: count }, () => bucket());
  const startOf = (i: number) => since + Math.ceil(span * i / count);
  const byModel = new Map<string, Bucket>();
  const bands = new Map<string, Map<number, [number, number]>>();
  const selected: Sample[] = [];
  for (const sample of raw) {
    if (sample.status === 499 || sample.at < since || sample.at > asOf) continue;
    const { channel, model } = sample;
    const error = errorKey(sample);
    channels.add(channel);
    if (filters.channel && filters.channel !== channel) continue;
    models.add(model);
    if (filters.model && filters.model !== model) continue;
    if (error) errors.add(error);
    if ((filters.error && error !== filters.error) || (filters.outcome === 'success' && error) || (filters.outcome === 'error' && !error)) continue;
    selected.push(sample);
    const i = Math.floor((sample.at - since) * count / span);
    add(bins[i]!, sample);
    add(all, sample);
    const group = byModel.get(model) ?? bucket();
    byModel.set(model, group);
    add(group, sample);
    const band = bands.get(channel) ?? new Map<number, [number, number]>();
    bands.set(channel, band);
    const cell: [number, number] = band.get(i) ?? [0, 0];
    cell[0]++;
    if (error) cell[1]++;
    band.set(i, cell);
  }
  const timeline = bins.map((b, i) => {
    const { total, success, errors, avgMs, p95Ms, ttftMs } = result('', null, b);
    return { start: startOf(i), end: startOf(i + 1), total, success, errors, avgMs, p95Ms, ttftMs };
  });
  return {
    overall: result('', null, all), rows: summarize(selected), timeline,
    models: Array.from(byModel, ([model, b]) => result('', model, b)),
    options: { channels: [...channels].sort(), models: [...models].sort(), errors: [...errors].sort() },
    bands: Array.from(bands, ([channel, cells]) => ({ channel, cells: Array.from(cells, ([i, [n, e]]) => [i, n, e]) })),
  };
}

async function history(since: number, asOf: number) {
  // Use the existing created_at index. No bodies, headers, error messages or extra writes.
  const rows = await createDbClient().select({
    channel: requests.routePrefix, model: requests.requestModel, status: requests.responseStatus,
    at: requests.createdAt, done: requests.completedAt, first: requests.firstTokenAt,
  }).from(requests).where(and(
    gte(requests.createdAt, since), lte(requests.createdAt, asOf),
    isNotNull(requests.completedAt), ne(requests.responseStatus, 499),
  )).orderBy(desc(requests.createdAt)).limit(HISTORY_LIMIT + 1);
  const truncated = rows.length > HISTORY_LIMIT;
  if (truncated) rows.pop();
  function* samples() {
    for (const row of rows) {
      if (row.done == null || row.status == null) continue;
      yield {
        channel: row.channel, model: row.model, status: row.status, at: row.at,
        ms: row.done - row.at, ttft: row.first == null ? undefined : row.first - row.at,
      };
    }
  }
  return { since: truncated || since === 0 ? rows.at(-1)?.at ?? since : since, asOf, truncated, samples: Array.from(samples()) };
}

// Coalesce simultaneous dashboard reads without caching stale snapshots across refreshes.
const pending = new Map<string, ReturnType<typeof history>>();
export async function getReliability(mode: Mode, range: keyof typeof windows | 'custom' | 'all', filters: Filters = {}, from = 0, to = Date.now()) {
  const asOf = Math.min(Date.now(), to);
  const since = range === 'custom' ? from : range === 'all' ? 0 : asOf - windows[range];
  if (mode === 'attempts') return { mode, range, asOf, ...upstreamAttempts.read(Math.max(since, Date.now() - 24 * HOUR), asOf, filters) };
  const key = range === 'custom' ? `${from}:${to}` : range;
  let query = pending.get(key);
  if (!query) {
    query = history(since, asOf).finally(() => pending.delete(key));
    pending.set(key, query);
  }
  const snapshot = await query;
  return { mode, range, asOf: snapshot.asOf, since: snapshot.since, truncated: snapshot.truncated,
    ...analyze(snapshot.samples, snapshot.since, snapshot.asOf, filters) };
}

export function validWindow(mode: Mode, range: string): range is keyof typeof windows {
  return Object.hasOwn(windows, range) && (mode === 'history' ? range !== '5m' : windows[range as keyof typeof windows] <= 24 * HOUR);
}
