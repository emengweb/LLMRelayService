import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { defaultRule } from '../console/ai-proxy-dashboard/src/features/dashboard/components/price-client';
import { getChannelQuote, priceRecords, priceSettings } from '../src/channel-prices';
import {
  loadModelAliasesForTest,
  loadProviderConfigsForTest,
  resetProviderConfigCache,
  resolveRoutesByModel,
  resolveRoutesForFallbackModels,
} from '../src/config';
import { snapshots } from '../src/dynamic-snapshot';
import type { Binding, PriceRow } from '../src/price-contract';
import { estimate, rank, validateRule } from '../src/route-ranking';
import { bindChannel, previewSource, reloadPrices, requiresApproval, savePriceSettings } from '../src/price-sync';
import { acquirePriceLease } from '../src/price-store';
import { scratchDirectory } from '../src/db/test-database';

const rule = defaultRule('demo', 'openai');
const row: PriceRow = {
  channel: 'left',
  uuid: 'a',
  enabled: true,
  explicitOnly: false,
  model: 'demo',
  type: 'openai',
  priority: 1,
  renewal: false,
  total: 100,
  success: 99,
  p95Ms: 300,
  avgMs: 200,
  price: { input: 1, output: 4 },
  rate: 0.25,
  source: 'synced',
  stale: false,
  updatedAt: 100,
  groupName: 'standard',
};
const other = { ...row, channel: 'right', uuid: 'b', price: { input: 2, output: 8 }, priority: 20 };
const primary = { ...rule, enabled: true, strategy: 'cost' as const };
const providers = {
  left: {
    type: 'openai' as const,
    providerUuid: 'a',
    targetBaseUrl: 'https://left.invalid/v1',
    models: [{ model: 'demo' }],
  },
  right: {
    type: 'openai' as const,
    providerUuid: 'b',
    targetBaseUrl: 'https://right.invalid/v1',
    models: [{ model: 'demo' }],
  },
};
const binding: Binding = {
  groupId: 'vip',
  kind: 'custom',
  url: '',
  auto: false,
  dynamic: false,
  rateOverride: null,
  intervalMin: 0,
  useForCost: true,
  useForQuota: false,
};
const group = {
  id: 'vip',
  name: 'VIP',
  rate: 0.25,
  prices: { demo: { input: 4, output: 16, cache_read: 1 }, unrelated: { input: 1, output: 1 } },
};

test('ranking keeps unknown distinct from free and never promotes ineligible channels', () => {
  const filtered = [
    row,
    other,
    { ...row, enabled: false },
    { ...row, explicitOnly: true },
    { ...row, type: 'anthropic' as const },
    { ...row, renewal: true },
    { ...row, model: 'other' },
    { ...row, uuid: 'unknown', price: null, source: 'unknown' as const },
    { ...row, uuid: 'free', price: { input: 0, output: 0 } },
  ];
  expect(rank(filtered, primary).map((r) => r.uuid)).toEqual(['free', 'a', 'b', 'unknown']);
  expect(
    rank(filtered, { ...primary, requirePrice: true, exclude: ['free'], pin: 'b' }).map((r) => r.uuid),
  ).toEqual(['b', 'a']);
  expect(rank([{ ...row, stale: true }, other], { ...rule, requireFresh: true })[0]?.uuid).toBe('b');
  expect(rank([row, other], { ...rule, minSuccess: 100 })).toHaveLength(0);
  expect(rank([row, other], { ...rule, minSamples: 101 })).toHaveLength(0);
  expect(rank([row, other], { ...rule, strategy: 'priority' })[0]?.uuid).toBe('b');
  expect(rank([row, other], primary, { uuid: 'b', since: Date.now() })[0]?.uuid).toBe('b');
  expect(rank([row, other], primary, { uuid: 'b', since: 0 })[0]?.uuid).toBe('a');
  expect(estimate(row, rule)).toBeCloseTo(0.018);
  expect(estimate({ ...row, price: { input: 0, output: 0, perRequest: 0.09 } }, rule)).toBe(0.09);
  expect(() => validateRule({ ...rule, refreshMin: 0 })).toThrow();
  expect(() => validateRule({ ...rule, weights: { cost: 0, reliability: 0, latency: 0, priority: 0 } })).toThrow();
});

describe('channel quote and dynamic alias integration', () => {
  beforeEach(() => loadProviderConfigsForTest(providers));
  afterEach(() => {
    snapshots.clear();
    resetProviderConfigCache();
  });
  test('snapshots apply to primary and custom aliases, not disabled channels or disabled rules', () => {
    loadModelAliasesForTest({ virtual: { id: 10, provider: 'b', model: 'demo' } });
    const snapshot = { rule: primary, rows: rank([row, other], primary), updatedAt: 1, since: 1, revision: 1 };
    snapshots.set(10, snapshot);
    const path = '/v1/chat/completions';
    const lookup = () => resolveRoutesByModel(path, '', 'virtual').map((r) => r.channelName);
    expect(lookup()).toEqual(['left', 'right']);
    expect(resolveRoutesForFallbackModels(path, '', ['virtual']).map((r) => r.channelName)).toEqual([
      'left',
      'right',
    ]);
    snapshots.set(10, { ...snapshot, rule: { ...primary, enabled: false } });
    expect(lookup()).toEqual(['right']);
    snapshots.set(10, { ...snapshot, rows: [] });
    expect(lookup()).toEqual(['right']);
    snapshots.set(10, snapshot);
    loadProviderConfigsForTest({ ...providers, left: { ...providers.left, enabled: false } });
    expect(lookup()).toEqual(['right']);
  });
  test.skipIf(!scratchDirectory)(
    'group replaces the channel rate, manual override never multiplies twice, binding needs a scoped preview',
    async () => {
      const payload = { groups: [group] };
      const view = await previewSource('left', 'custom', '', payload);
      expect(Object.keys(view.groups[0]!.prices)).toEqual(['demo']);
      await expect(bindChannel('right', binding, view.token)).rejects.toThrow();
      await expect(bindChannel('left', binding)).rejects.toThrow();
      try {
        await bindChannel('left', binding, view.token);
        expect(getChannelQuote('left', 'demo')).toMatchObject({
          pricing: { input: 1, output: 4, cache_read: 0.25 },
          rate: 0.25,
          useForQuota: false,
        });
        await bindChannel('left', { ...binding, rateOverride: 0.5 });
        priceRecords.clear();
        await reloadPrices();
        expect(getChannelQuote('left', 'demo')).toMatchObject({ pricing: { input: 2, output: 8 }, rate: 0.5 });
        const record = priceRecords.get('a')!;
        expect(requiresApproval(record, group, 50)).toBe(false);
        expect(requiresApproval(record, { ...group, prices: {} }, 50)).toBe(true);
        expect(requiresApproval(record, { ...group, prices: { demo: { input: 0, output: 16 } } }, 50)).toBe(true);
        await expect(bindChannel('left', { ...binding, groupId: 'new' })).rejects.toThrow();
        await expect(savePriceSettings({ ...priceSettings, intervalMin: 0 })).rejects.toThrow();
        await expect(bindChannel('left', { ...binding, rateOverride: -1 })).rejects.toThrow();
      } finally {
        await bindChannel('left', null);
      }
      expect(getChannelQuote('left', 'demo')).toBeUndefined();
    },
  );
  test.skipIf(!scratchDirectory)('only one automatic refresh worker per lease', async () => {
    const now = Date.now();
    expect(await acquirePriceLease(now)).toBe(true);
    expect(await acquirePriceLease(now + 1)).toBe(false);
  });
});
