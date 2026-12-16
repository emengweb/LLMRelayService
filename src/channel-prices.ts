import { createHash } from 'node:crypto';
import { getProviderConfig } from './config';
import { getModelPricing } from './pricing';
import type { Binding, PriceSettings, Quote } from './price-contract';

export type PriceRecord = {
  binding: Binding;
  groupName: string;
  groupRate: number;
  prices: Record<string, Quote>;
  checkedAt: number;
  updatedAt: number;
  error: string;
  attemptedAt: number;
  base: string;
};
export const priceRecords = new Map<string, PriceRecord>();
export const priceSettings: PriceSettings = {
  enabled: false,
  intervalMin: 360,
  freshMin: 360,
  minGapMin: 15,
  concurrency: 3,
  timeoutMs: 15000,
  maxChangePct: 50,
};

export function applyGroupRate(price: Quote, rate: number): Quote {
  const result = { ...price };
  for (const key of ['input', 'output', 'cache_read', 'cache_write', 'perRequest'] as const) {
    const base = price[key];
    if (base != null) result[key] = base * rate;
  }
  return result;
}

// Key rotation can change the upstream billing group even at the same URL.
export function connectionId(channel: string) {
  const p = getProviderConfig(channel);
  if (!p) throw new Error('Unknown channel');
  return createHash('sha256')
    .update(JSON.stringify([p.type, p.targetBaseUrl, p.auth?.header, p.auth?.value]))
    .digest('hex');
}

function channelRecord(channelName: string) {
  const provider = getProviderConfig(channelName);
  if (!provider) return;
  const record = priceRecords.get(provider.providerUuid || channelName);
  if (!record || record.base !== connectionId(channelName)) return;
  return record;
}

export function getChannelRate(channelName: string) {
  const record = channelRecord(channelName);
  return record?.binding.rateOverride ?? record?.groupRate ?? 1;
}

// Synchronous hot path. The stored price is always before the single group rate.
export function getChannelQuote(channelName: string, model: string) {
  const record = channelRecord(channelName);
  if (!record) return;
  const { rateOverride, useForCost, useForQuota } = record.binding;
  const rate = rateOverride ?? record.groupRate;
  const matched = Object.hasOwn(record.prices, model);
  // Never substitute an unrelated catalog price for a missing group model.
  const base = matched
    ? record.prices[model]
    : !record.binding.groupId && rateOverride != null
      ? getModelPricing(model)
      : null;
  if (!base) return;
  return {
    pricing: applyGroupRate(base, rate),
    source: matched ? ('synced' as const) : ('catalog' as const),
    rate,
    version: record.updatedAt,
    useForCost,
    useForQuota,
  };
}
