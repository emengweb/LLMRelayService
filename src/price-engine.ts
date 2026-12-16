import { and, desc, eq, gte, isNotNull, lt } from 'drizzle-orm';
import { createDbClient } from './db/client';
import { consoleRequests as requests } from './db/schema';
import { ensureProviderConfigsLoaded, getProviders } from './config';
import { getModelAlias, listModelAliases } from './console-model-alias-store';
import { listModelMetadataOverrides, getModelOverrideKey } from './model-metadata-overrides';
import { getModelPricing, ensurePricingLoaded } from './pricing';
import { resolveModelKind } from './model-catalog';
import { routeHealth } from './reliability';
import { getChannelQuote, priceSettings } from './channel-prices';
import { channelState, reloadPrices, runPriceSchedule, type PriceDemand } from './price-sync';
import { readRecords, setRecord, numberIn } from './price-store';
import type { DynamicRule, DynamicView, PriceRow, PriceData } from './price-contract';
import { rank, validateRule } from './route-ranking';
import { snapshots, type RouteSnapshot } from './dynamic-snapshot';

const minute = 60000;
export async function averageUsage(model: string) {
  const rows = await createDbClient()
    .select({
      input: requests.inputTokens,
      output: requests.outputTokens,
      type: requests.upstreamType,
      hit: requests.cachedInputTokens,
      read: requests.cacheReadInputTokens,
      write: requests.cacheCreationInputTokens,
    })
    .from(requests)
    .where(
      and(
        eq(requests.requestModel, model),
        gte(requests.createdAt, Date.now() - 7 * 1440 * minute),
        isNotNull(requests.completedAt),
        gte(requests.responseStatus, 200),
        lt(requests.responseStatus, 300),
      ),
    )
    .orderBy(desc(requests.createdAt))
    .limit(5000);
  let input = 0,
    output = 0,
    cached = 0,
    total = 0;
  for (const r of rows) {
    const tokens = r.input + (r.type === 'anthropic' ? r.read + r.write : 0);
    if (!tokens && !r.output) continue;
    total++;
    input += tokens;
    output += r.output;
    cached += r.type === 'anthropic' ? r.read : r.hit;
  }
  return {
    total,
    input: total ? Math.round(input / total) : 0,
    output: total ? Math.round(output / total) : 0,
    cachePct: input ? Math.min(100, Math.round((100 * cached) / input)) : 0,
  };
}

export async function listPrices(windowMin: number): Promise<PriceData> {
  numberIn(windowMin, 5, 1440);
  await ensureProviderConfigsLoaded();
  const [overrides] = await Promise.all([
    listModelMetadataOverrides(),
    ensurePricingLoaded().catch(() => undefined),
  ]);
  const providers = getProviders(),
    channels = providers.map(channelState);
  const health = routeHealth(windowMin * minute);
  const rows: PriceRow[] = [];
  providers.forEach((p, i) => {
    const state = channels[i]!;
    for (const { model } of p.models) {
      const override = overrides.get(getModelOverrideKey(p.channelName, model));
      const synced = getChannelQuote(p.channelName, model);
      const price = override?.pricing ?? synced?.pricing ?? getModelPricing(model);
      const source = override?.pricing ? 'manual' : (synced?.source ?? (price ? 'catalog' : 'unknown'));
      const stats = health.get(JSON.stringify([p.channelName, model]));
      rows.push({
        channel: p.channelName,
        uuid: state.uuid,
        model,
        modelKind: resolveModelKind(model, override?.modelKind),
        type: p.type,
        priority: p.priority,
        enabled: p.enabled,
        explicitOnly: p.routingVisibility === 'explicit_only',
        renewal: state.renewal,
        rate: state.rate,
        price,
        source,
        groupName: state.groupName,
        stale: source === 'synced' && state.stale,
        updatedAt: override?.pricing ? override.updatedAt : (synced?.version ?? 0),
        total: stats?.total ?? 0,
        success: stats?.success ?? 0,
        avgMs: stats?.avgMs ?? null,
        p95Ms: stats?.p95Ms ?? null,
      });
    }
  });
  return { settings: priceSettings, channels, rows };
}

function candidates(data: PriceData, rule: DynamicRule, previous?: RouteSnapshot) {
  const checks = new Map(data.channels.map((c) => [c.uuid, c]));
  const rows = data.rows
    .filter((row) => row.model === rule.model && row.type === rule.type)
    .map((row) => {
      if (row.source !== 'synced' || !rule.freshMin) return row;
      const channel = checks.get(row.uuid)!;
      return { ...row, stale: !!channel.error || Date.now() - channel.checkedAt >= rule.freshMin * minute };
    });
  const last = previous?.rows[0];
  return rank(rows, rule, last ? { uuid: last.uuid, since: previous!.since } : undefined);
}
export async function previewRule(input: DynamicRule): Promise<DynamicView> {
  const rule = validateRule(input);
  return { rule, rows: candidates(await listPrices(rule.windowMin), rule), updatedAt: Date.now() };
}
export async function dynamicView(id: number): Promise<DynamicView> {
  const item = snapshots.get(id);
  if (item) return { rule: item.rule, rows: item.rows, updatedAt: item.updatedAt };
  const stored = (await readRecords('dynamic')).get(String(id));
  return { rule: stored?.value ?? null, rows: [], updatedAt: 0 };
}
export async function saveRule(id: number, input: DynamicRule | null) {
  if (!(await getModelAlias(id))) throw new Error('Save the route first');
  if (input === null) {
    await setRecord('dynamic', String(id), null);
    snapshots.delete(id);
    return { rule: null, rows: [], updatedAt: 0 };
  }
  const { rule, rows, updatedAt } = await previewRule(input);
  if (!rule) throw new Error('Invalid rule');
  const revision = await setRecord('dynamic', String(id), rule);
  snapshots.set(id, { rule, rows, updatedAt, since: updatedAt, revision });
  return { rule, rows, updatedAt };
}

// Recompute once per reliability window, never once per inbound request.
export async function refreshGroups(force = false) {
  const rules = await readRecords('dynamic');
  for (const id of snapshots.keys()) if (!rules.has(String(id))) snapshots.delete(id);
  const demand = new Map<string, PriceDemand>();
  if (!rules.size) return demand;
  const aliases = new Set((await listModelAliases()).filter((a) => a.enabled).map((a) => a.id));
  const byWindow = new Map<number, Promise<PriceData>>();
  const now = Date.now();
  for (const [key, { value, revision }] of rules) {
    const id = Number(key),
      rule = validateRule(value),
      prior = snapshots.get(id);
    if (!aliases.has(id) || !rule.enabled) {
      snapshots.delete(id);
      continue;
    }
    const same = prior?.revision === revision;
    if (!force && same && now - prior.updatedAt < rule.refreshMin * minute) continue;
    const data = byWindow.get(rule.windowMin) ?? listPrices(rule.windowMin);
    byWindow.set(rule.windowMin, data);
    const prices = await data;
    if (snapshots.get(id) !== prior) continue;
    const rows = candidates(prices, rule, same ? prior : undefined);
    const since = same && rows[0]?.uuid === prior.rows[0]?.uuid ? prior.since : now;
    snapshots.set(id, { rule, rows, revision, since, updatedAt: now });
  }
  // Price schedules are independent of the ranking interval, including for models
  // that are not ranked yet because their prices are missing or too old.
  for (const p of getProviders()) {
    if (!p.enabled || p.routingVisibility === 'explicit_only') continue;
    const id = p.providerUuid || p.channelName;
    for (const { rule } of snapshots.values()) {
      if (
        !rule.enabled ||
        p.type !== rule.type ||
        rule.exclude.includes(id) ||
        !p.models.some((m) => m.model === rule.model)
      )
        continue;
      const interval = rule.priceRefreshMin || priceSettings.intervalMin;
      const fresh = rule.freshMin || priceSettings.freshMin;
      const previous = demand.get(id);
      if (!previous || Math.max(interval, fresh) < Math.max(previous.interval, previous.fresh))
        demand.set(id, { interval, fresh });
    }
  }
  return demand;
}

let ticking = false;
export async function priceTick() {
  if (ticking) return;
  ticking = true;
  try {
    await ensureProviderConfigsLoaded();
    await reloadPrices();
    const demand = await refreshGroups();
    await runPriceSchedule(demand);
  } finally {
    ticking = false;
  }
}
