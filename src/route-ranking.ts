import type { DynamicRule, PriceRow, Ranked } from './price-contract';
import { flag, numberIn, text } from './price-store';

export function validateRule(input: DynamicRule): DynamicRule {
  const { type, strategy, weights } = input;
  const model = text(input.model);
  if (
    !model ||
    (input.modelKind !== undefined && input.modelKind !== 'image' && input.modelKind !== 'text') ||
    !['openai', 'anthropic'].includes(type) ||
    !['priority', 'cost', 'value', 'balanced', 'reliability', 'latency'].includes(strategy)
  )
    throw new Error('Invalid dynamic target');
  if (!Array.isArray(input.exclude) || input.exclude.length > 5000) throw new Error('Invalid channel exclusions');
  const pct = (value: number) => numberIn(value, 0, 100, false);
  const w = {
    cost: pct(weights.cost),
    reliability: pct(weights.reliability),
    latency: pct(weights.latency),
    priority: pct(weights.priority),
  };
  if (!Object.values(w).some(Boolean)) throw new Error('At least one weight must be positive');
  return {
    model,
    ...(input.modelKind ? { modelKind: input.modelKind } : {}),
    type,
    strategy,
    weights: w,
    enabled: flag(input.enabled),
    exclude: input.exclude.map((v) => text(v)),
    pin: text(input.pin),
    limit: numberIn(input.limit, 1, 100),
    minSamples: numberIn(input.minSamples, 0, 20000),
    minSuccess: pct(input.minSuccess),
    maxRate: numberIn(input.maxRate, 0, 10000, false),
    requireFresh: flag(input.requireFresh),
    requirePrice: flag(input.requirePrice),
    excludeRenewal: flag(input.excludeRenewal),
    windowMin: numberIn(input.windowMin, 5, 1440),
    refreshMin: numberIn(input.refreshMin, 1, 1440),
    priceRefreshMin: input.priceRefreshMin === 0 ? 0 : numberIn(input.priceRefreshMin, 5, 43200),
    freshMin: input.freshMin === 0 ? 0 : numberIn(input.freshMin, 5, 43200),
    holdMin: numberIn(input.holdMin, 0, 1440),
    margin: pct(input.margin),
    input: numberIn(input.input, 0, 1000000000),
    output: numberIn(input.output, 0, 1000000000),
    cachePct: pct(input.cachePct),
  };
}

export function estimate(row: PriceRow, rule: DynamicRule) {
  if (!row.price) return null;
  const p = row.price,
    cached = (rule.input * rule.cachePct) / 100;
  return (
    p.perRequest ??
    ((rule.input - cached) * p.input + cached * (p.cache_read ?? p.input) + rule.output * p.output) / 1e6
  );
}

export function rank(
  rows: PriceRow[],
  rule: DynamicRule,
  previous?: { uuid: string; since: number },
  now = Date.now(),
): Ranked[] {
  const excluded = new Set(rule.exclude);
  const pool = rows.filter(
    (r) =>
      r.model === rule.model &&
      r.type === rule.type &&
      (!rule.modelKind || r.modelKind === rule.modelKind) &&
      r.enabled &&
      !r.explicitOnly &&
      !excluded.has(r.uuid) &&
      !(rule.excludeRenewal && r.renewal) &&
      (!rule.maxRate || r.rate <= rule.maxRate) &&
      (!rule.requirePrice || r.price) &&
      (!rule.requireFresh || (r.price && !r.stale && r.source !== 'catalog')) &&
      r.total >= rule.minSamples &&
      (!rule.minSuccess || (r.total && (100 * r.success) / r.total >= rule.minSuccess)),
  );
  const priced = pool.map((row) => ({ ...row, cost: estimate(row, rule) }));
  const costs = priced.flatMap((r) => (r.cost == null ? [] : [r.cost]));
  const latencies = pool.flatMap((r) => (r.p95Ms == null ? [] : [r.p95Ms]));
  function scale(vals: number[], reverse = false) {
    const lo = Math.min(...vals),
      hi = Math.max(...vals);
    return (x: number | null) =>
      x === null ? 0 : hi === lo ? 100 : (100 * (reverse ? hi - x : x - lo)) / (hi - lo);
  }
  const costScore = scale(costs, true),
    latencyScore = scale(latencies, true),
    priorityScore = scale(pool.map((r) => r.priority));
  const w = rule.weights,
    weight = w.cost + w.latency + w.reliability + w.priority;
  const ranked = priced.map((row) => {
    // A small prior prevents one lucky observation from outranking a proven channel.
    const reliability = (100 * (row.success + 1)) / (row.total + 2);
    const cost = costScore(row.cost),
      latency = latencyScore(row.p95Ms),
      priority = priorityScore(row.priority);
    const scores = {
      priority,
      cost,
      latency,
      reliability,
      value: cost * 0.6 + reliability * 0.4,
      balanced:
        (w.cost * cost + w.latency * latency + w.reliability * reliability + w.priority * priority) / weight,
    };
    return { ...row, score: scores[rule.strategy] };
  });
  const missing = (r: Ranked) =>
    Number(
      rule.strategy === 'cost' || rule.strategy === 'value'
        ? r.cost === null
        : rule.strategy === 'latency'
          ? r.p95Ms === null
          : rule.strategy === 'reliability'
            ? !r.total
            : false,
    );
  ranked.sort(
    (a, b) =>
      missing(a) - missing(b) ||
      b.score - a.score ||
      b.priority - a.priority ||
      a.channel.localeCompare(b.channel),
  );
  const best = ranked[0];
  if (!best) return [];
  const pinned = ranked.find((r) => r.uuid === rule.pin);
  const prior = ranked.find((r) => r.uuid === previous?.uuid);
  const keep =
    previous &&
    prior &&
    missing(prior) <= missing(best) &&
    (now - previous.since < rule.holdMin * 60000 || best.score - prior.score < rule.margin);
  const first = pinned ?? (keep ? prior : best);
  return [first, ...ranked.filter((r) => r !== first)].slice(0, rule.limit);
}
