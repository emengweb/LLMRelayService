import { test, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { registerPriceRoutes } from '../src/price-api';
import {
  loadProviderConfigsForTest,
  resetProviderConfigCache,
  loadModelAliasesForTest,
  resolveRoutesByModel,
} from '../src/config';
import { getChannelQuote, priceRecords, priceSettings } from '../src/channel-prices';
import { bindChannel, dueChannels, previewSource, syncPrice } from '../src/price-sync';
import { createModelAlias, deleteModelAlias } from '../src/console-model-alias-store';
import { saveRule, refreshGroups } from '../src/price-engine';
import { snapshots } from '../src/dynamic-snapshot';
import * as remote from '../src/price-fetch';
import { scratchDirectory } from '../src/db/test-database';
import { __setPricingCacheForTests, __resetPricingCacheForTests } from '../src/pricing';
import { defaultRule } from '../console/ai-proxy-dashboard/src/features/dashboard/components/price-client';

const source = 'https://price.example.invalid/prices';
const rates = { groups: [{ id: 'vip', name: 'VIP', rate: 0.25, prices: { demo: { input: 4, output: 12 } } }] };
const binding = {
  kind: 'custom' as const,
  url: source,
  groupId: 'vip',
  rateOverride: null,
  intervalMin: 0,
  auto: false,
  dynamic: true,
  useForCost: true,
  useForQuota: false,
};

test('price API protects reads and writes before invoking a price source', async () => {
  const app = new Hono();
  registerPriceRoutes(app, (c) => c.req.header('x-test') === 'yes');
  const root = '/__console/api/prices/';
  expect((await app.request(root + 'list')).status).toBe(401);
  expect(
    (
      await app.request(root + 'preview', {
        method: 'POST',
        headers: { 'x-test': 'yes', origin: 'https://another.invalid', 'content-type': 'application/json' },
        body: '{}',
      })
    ).status,
  ).toBe(403);
});

test.skipIf(!scratchDirectory)(
  'preview → bind → dynamic activation → merged refresh, price guard and restart',
  async () => {
    const fake = spyOn(remote, 'fetchPriceSource').mockResolvedValue(rates);
    const a = {
      providerUuid: 'a-price',
      type: 'openai' as const,
      models: [{ model: 'demo' }],
      targetBaseUrl: 'https://left.invalid/v1',
    };
    const b = { ...a, providerUuid: 'b-price', targetBaseUrl: 'https://right.invalid/v1' };
    loadProviderConfigsForTest({ left: a, right: b });
    __setPricingCacheForTests(new Map());
    const alias = await createModelAlias({
      alias: 'test-' + crypto.randomUUID(),
      provider: 'b-price',
      model: 'demo',
    });
    loadModelAliasesForTest({ [alias.alias]: alias });
    try {
      const [l, r] = await Promise.all(['left', 'right'].map((name) => previewSource(name, 'custom', source)));
      expect(fake).toHaveBeenCalledTimes(1);
      await bindChannel('left', binding, l!.token);
      await bindChannel('right', { ...binding, rateOverride: 0.5 }, r!.token);
      expect(getChannelQuote('right', 'demo')?.pricing.input).toBe(2);
      const draft = { ...defaultRule('demo', 'openai'), strategy: 'cost' as const, enabled: true };
      const view = await saveRule(alias.id, draft);
      expect(view.rows.map((row) => row.channel)).toEqual(['left', 'right']);
      snapshots.clear();
      const demand = await refreshGroups();
      expect(demand.size).toBe(2);
      const original = priceSettings.enabled;
      try {
        priceSettings.enabled = false;
        const later = Date.now() + 24 * 3600000;
        expect(dueChannels(demand, later)).toHaveLength(0);
        priceSettings.enabled = true;
        expect(dueChannels(demand)).toHaveLength(0);
        expect(dueChannels(new Map(), later)).toHaveLength(0);
        expect(dueChannels(demand, later)).toHaveLength(2);
        expect(
          dueChannels(new Map([['a-price', { interval: 5, fresh: 120 }]]), Date.now() + 3600000),
        ).toHaveLength(0);
      } finally {
        priceSettings.enabled = original;
      }
      expect(resolveRoutesByModel('/v1/chat/completions', '', alias.alias)[0]?.channelName).toBe('left');
      await syncPrice('left');
      expect(fake).toHaveBeenCalledTimes(1);
      priceRecords.get('a-price')!.attemptedAt = Date.now() - (priceSettings.minGapMin + 1) * 60000;
      fake.mockResolvedValue({ groups: [{ ...rates.groups[0], rate: 0 }] });
      expect((await syncPrice('left')).error).toContain('confirm');
      expect(getChannelQuote('left', 'demo')?.pricing.input).toBe(1);
      await saveRule(alias.id, null);
      expect(resolveRoutesByModel('/v1/chat/completions', '', alias.alias)[0]?.channelName).toBe('right');
      loadProviderConfigsForTest({
        left: { ...a, auth: { header: 'authorization', value: 'fake-new-key' } },
        right: b,
      });
      expect(getChannelQuote('left', 'demo')).toBeUndefined();
    } finally {
      fake.mockRestore();
      await saveRule(alias.id, null);
      await deleteModelAlias(alias.id);
      for (const channel of ['left', 'right']) await bindChannel(channel, null);
      __resetPricingCacheForTests();
      resetProviderConfigCache();
    }
  },
);
