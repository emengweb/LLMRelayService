import { getProviders, type ProviderInfo } from './config';
import { connectionId, applyGroupRate, priceRecords, priceSettings, type PriceRecord } from './channel-prices';
import { fetchPriceSource, parsePriceSource, type PriceGroup } from './price-source';
import type { Binding, ChannelPrice, PriceKind, PriceSettings, SourcePreview } from './price-contract';
import { acquirePriceLease, flag, numberIn, readRecords, setRecord, text } from './price-store';
import { needsRenewal } from './renewal';

const MIN = 60000;
const previews = new Map<
  string,
  SourcePreview & { expires: number; uuid: string; base: string; kind: PriceKind; revision?: number }
>();
const revisions = new Map<string, number>();
const fetching = new Map<string, Promise<unknown>>();
const syncing = new Map<string, Promise<ChannelPrice>>();
let running = 0;
const waiting: (() => void)[] = [];

function kindOf(value: PriceKind) {
  if (!['auto', 'sub2api', 'newapi', 'litellm', 'custom'].includes(value)) throw new Error('Unknown price format');
  return value;
}
export function providerFor(channel: string) {
  const p = getProviders().find((p) => p.channelName === channel);
  if (!p) throw new Error('Unknown channel');
  return p;
}
export const uuidOf = (p: ProviderInfo) => p.providerUuid || p.channelName;
export async function reloadPrices() {
  const [config, records] = await Promise.all([readRecords('config'), readRecords('channel')]);
  Object.assign(priceSettings, config.get('global')?.value);
  priceRecords.clear();
  revisions.clear();
  for (const [id, row] of records) {
    priceRecords.set(id, row.value);
    revisions.set(id, row.revision);
  }
}
export async function savePriceSettings(input: PriceSettings) {
  const settings = {
    enabled: flag(input.enabled),
    intervalMin: numberIn(input.intervalMin, 5, 43200),
    freshMin: numberIn(input.freshMin, 5, 43200),
    minGapMin: numberIn(input.minGapMin, 1, 1440),
    timeoutMs: numberIn(input.timeoutMs, 1000, 30000),
    concurrency: numberIn(input.concurrency, 1, 8),
    maxChangePct: numberIn(input.maxChangePct, 1, 1000, false),
  };
  await setRecord('config', 'global', settings);
  return Object.assign(priceSettings, settings);
}
export function channelState(p: ProviderInfo): ChannelPrice {
  const uuid = uuidOf(p),
    row = priceRecords.get(uuid);
  const r = row?.base === connectionId(p.channelName) ? row : undefined;
  return {
    channel: p.channelName,
    uuid,
    enabled: p.enabled,
    renewal: needsRenewal(p.channelName),
    binding: r?.binding ?? null,
    groupName: r?.groupName ?? '',
    rate: r?.binding.rateOverride ?? r?.groupRate ?? 1,
    groupRate: r?.groupRate ?? 1,
    updatedAt: r?.updatedAt ?? 0,
    checkedAt: r?.checkedAt ?? 0,
    error: r?.error ?? (row ? 'Upstream changed; confirm the price group again.' : ''),
    stale: !!r?.binding.groupId && (Date.now() - r.checkedAt >= priceSettings.freshMin * MIN || !!r.error),
    matched: r ? p.models.filter((m) => Object.hasOwn(r.prices, m.model)).length : 0,
    total: p.models.length,
  };
}
async function download(url: string) {
  const prior = fetching.get(url);
  if (prior) return prior;
  if (waiting.length >= 100) throw new Error('Price queue is full');
  const pending = (async () => {
    if (running >= priceSettings.concurrency) await new Promise<void>((resolve) => waiting.push(resolve));
    running++;
    try {
      return await fetchPriceSource(url, priceSettings.timeoutMs);
    } finally {
      running--;
      waiting.shift()?.();
    }
  })();
  fetching.set(url, pending);
  try {
    return await pending;
  } finally {
    fetching.delete(url);
  }
}
function safeUrl(url: string) {
  const u = new URL(url);
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash)
    throw new Error('Use an HTTPS price address without credentials or query parameters');
  return u.href;
}
function matchedGroups(groups: PriceGroup[], p: ProviderInfo) {
  if (groups.length > 500 || new Set(groups.map((g) => g.id)).size !== groups.length)
    throw new Error('Ambiguous or excessive price groups');
  return groups.map((g) => ({
    id: g.id,
    name: g.name,
    rate: numberIn(g.rate, 0, 10000, false),
    prices: Object.fromEntries(
      p.models.filter((m) => Object.hasOwn(g.prices, m.model)).map((m) => [m.model, g.prices[m.model]!]),
    ),
  }));
}
export async function previewSource(
  channel: string,
  kind: PriceKind,
  url: string,
  raw?: unknown,
): Promise<SourcePreview> {
  const p = providerFor(channel);
  kindOf(kind);
  const uuid = uuidOf(p),
    revision = revisions.get(uuid),
    base = connectionId(channel);
  const origin = new URL(p.targetBaseUrl).origin;
  const paths =
    kind === 'sub2api'
      ? ['/api/v1/model-plaza']
      : kind === 'newapi'
        ? ['/api/pricing']
        : ['/api/v1/model-plaza', '/api/pricing'];
  const urls = raw !== undefined ? [''] : url ? [safeUrl(url)] : paths.map((path) => safeUrl(origin + path));
  for (const endpoint of urls) {
    try {
      const groups = matchedGroups(parsePriceSource(raw !== undefined ? raw : await download(endpoint), kind), p);
      if (!groups.length) throw new Error('No price groups');
      const preview = { token: crypto.randomUUID(), url: endpoint, groups };
      if (JSON.stringify(preview).length > 4000000) throw new Error('Too many matched prices');
      for (const [key, item] of previews)
        if (item.expires < Date.now() || previews.size >= 16) previews.delete(key);
      previews.set(preview.token, { ...preview, uuid, kind, base, expires: Date.now() + 10 * MIN, revision });
      return preview;
    } catch (err) {
      if (endpoint === urls.at(-1)) throw err;
    }
  }
  throw new Error('Price source unavailable');
}
async function saveChannel(p: ProviderInfo, row: PriceRecord | null, rev?: number) {
  const uuid = uuidOf(p);
  const next = await setRecord('channel', uuid, row, rev);
  if (row) {
    priceRecords.set(uuid, row);
    revisions.set(uuid, next);
  } else {
    priceRecords.delete(uuid);
    revisions.delete(uuid);
  }
  return channelState(p);
}
export async function bindChannel(channel: string, input: Binding | null, token?: string) {
  const p = providerFor(channel),
    uuid = uuidOf(p),
    prev = priceRecords.get(uuid),
    revision = revisions.get(uuid);
  if (input === null) return saveChannel(p, null, revision);
  const b: Binding = {
    kind: kindOf(input.kind),
    url: input.url ? safeUrl(text(input.url, 2048)) : '',
    groupId: text(input.groupId),
    rateOverride: input.rateOverride === null ? null : numberIn(input.rateOverride, 0, 10000, false),
    intervalMin: input.intervalMin === 0 ? 0 : numberIn(input.intervalMin, 5, 43200),
    auto: flag(input.auto),
    dynamic: flag(input.dynamic),
    useForCost: flag(input.useForCost),
    useForQuota: flag(input.useForQuota),
  };
  if ((b.auto || b.dynamic) && !b.url) throw new Error('Automatic refresh requires a remote source');
  const now = Date.now();
  const row = {
    base: connectionId(channel),
    binding: b,
    groupName: '',
    groupRate: 1,
    prices: {},
    checkedAt: 0,
    updatedAt: now,
    attemptedAt: 0,
    error: '',
  };
  if (!b.groupId && !b.url && !token) {
    if (prev?.binding.groupId && prev.base === row.base) throw new Error('Remove the previous binding first');
    return saveChannel(p, row, revision);
  }
  if (
    !token &&
    prev &&
    prev.base === row.base &&
    prev.binding.groupId === b.groupId &&
    prev.binding.url === b.url &&
    prev.binding.kind === b.kind
  ) {
    return saveChannel(p, { ...prev, binding: b, updatedAt: now }, revision);
  }
  const view = previews.get(token ?? '');
  if (
    !view ||
    view.uuid !== uuid ||
    view.revision !== revision ||
    view.base !== row.base ||
    view.kind !== b.kind ||
    view.url !== b.url ||
    view.expires < now
  )
    throw new Error('Preview this channel and select its group first');
  const group = view.groups.find((g) => g.id === b.groupId);
  if (!group || !b.groupId || !Object.keys(group.prices).length)
    throw new Error('No matching model for this group');
  previews.delete(view.token);
  return saveChannel(
    p,
    {
      ...row,
      groupRate: group.rate,
      groupName: group.name,
      prices: group.prices,
      checkedAt: now,
      attemptedAt: now,
    },
    revision,
  );
}

export function requiresApproval(prev: PriceRecord, next: PriceGroup, threshold: number) {
  const before = prev.binding.rateOverride ?? prev.groupRate,
    after = prev.binding.rateOverride ?? next.rate;
  if (!Object.keys(next.prices).length) return true;
  for (const [id, price] of Object.entries(prev.prices)) {
    const updated = Object.hasOwn(next.prices, id) ? next.prices[id] : undefined;
    if (!updated) return true;
    const a = applyGroupRate(price, before),
      b = applyGroupRate(updated, after);
    for (const key of ['input', 'output', 'cache_read', 'cache_write', 'perRequest'] as const) {
      const old = a[key],
        value = b[key];
      if (old === value) continue;
      if (old == null || value == null || !old || !value || Math.abs(value - old) * 100 > threshold * old)
        return true;
    }
  }
  return false;
}

async function refresh(p: ProviderInfo, cache: Map<string, Promise<unknown>>) {
  const id = uuidOf(p),
    prev = priceRecords.get(id),
    revision = revisions.get(id);
  if (!prev?.binding.url || prev.base !== connectionId(p.channelName) || !p.enabled)
    throw new Error('Select an enabled channel with a confirmed source');
  const now = Date.now();
  if (now - prev.attemptedAt < priceSettings.minGapMin * MIN) return channelState(p);
  const { url, groupId, kind } = prev.binding;
  let next: PriceRecord;
  try {
    const pending = cache.get(url) ?? download(url);
    cache.set(url, pending);
    const selected = matchedGroups(parsePriceSource(await pending, kind), p).find((g) => g.id === groupId);
    if (
      !selected ||
      selected.name !== prev.groupName ||
      requiresApproval(prev, selected, priceSettings.maxChangePct)
    )
      throw new Error('review');
    const changed =
      prev.groupRate !== selected.rate || JSON.stringify(prev.prices) !== JSON.stringify(selected.prices);
    next = {
      ...prev,
      prices: selected.prices,
      groupRate: selected.rate,
      groupName: selected.name,
      checkedAt: now,
      attemptedAt: now,
      error: '',
      updatedAt: changed ? now : prev.updatedAt,
    };
  } catch (err) {
    next = {
      ...prev,
      attemptedAt: now,
      error:
        err instanceof Error && err.message === 'review'
          ? 'Group or price changed. Preview and confirm.'
          : 'Sync failed. Previous prices retained.',
    };
  }
  return saveChannel(p, next, revision);
}
export async function syncPrice(channel: string, cache = new Map<string, Promise<unknown>>()) {
  const existing = syncing.get(channel);
  if (existing) return existing;
  const result = refresh(providerFor(channel), cache).finally(() => syncing.delete(channel));
  syncing.set(channel, result);
  return result;
}
export type PriceDemand = { interval: number; fresh: number };
export function dueChannels(demand: Map<string, PriceDemand>, now = Date.now()) {
  if (!priceSettings.enabled) return [];
  return getProviders().filter((p) => {
    const id = uuidOf(p),
      r = priceRecords.get(id);
    if (
      !r?.binding.url ||
      !p.enabled ||
      r.base !== connectionId(p.channelName) ||
      now - r.attemptedAt < priceSettings.minGapMin * MIN
    )
      return false;
    const b = r.binding,
      d = demand.get(id);
    return (
      (b.auto &&
        now - r.checkedAt >= Math.max(b.intervalMin || priceSettings.intervalMin, priceSettings.freshMin) * MIN) ||
      (b.dynamic && d && now - r.checkedAt >= Math.max(d.interval, d.fresh) * MIN)
    );
  });
}
export async function runPriceSchedule(demand: Map<string, PriceDemand>) {
  const now = Date.now();
  const due = dueChannels(demand, now);
  if (!due.length || !(await acquirePriceLease(now))) return;
  const cache = new Map<string, Promise<unknown>>();
  const queue = due
    .sort((a, b) => priceRecords.get(uuidOf(a))!.attemptedAt - priceRecords.get(uuidOf(b))!.attemptedAt)
    .slice(0, 100);
  await Promise.all(
    Array.from({ length: priceSettings.concurrency }, async () => {
      for (let p = queue.shift(); p; p = queue.shift()) {
        if (Date.now() - now > 50000) break;
        // Limit retained response bodies when many channels have distinct sources.
        if (cache.size >= 8) cache.delete(cache.keys().next().value!);
        try {
          await syncPrice(p.channelName, cache);
        } catch {
          /* A manual edit wins over a pending automatic refresh. */
        }
      }
    }),
  );
}
