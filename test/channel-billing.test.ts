import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { createManagedApiKey, deleteManagedApiKey, getManagedApiKey } from '../src/api-keys';
import * as channelPrices from '../src/channel-prices';
import { createProvider, deleteProvider } from '../src/config';
import { getConsoleRequest, getConsoleUsageStats, listConsoleRequests, saveConsoleRequest, saveConsoleResponse } from '../src/console-store';
import { createDbClient } from '../src/db/client';
import { consoleRequests } from '../src/db/schema';
import * as modelCatalog from '../src/model-catalog';
import { deleteModelMetadataOverride, upsertModelMetadataOverride } from '../src/model-metadata-overrides';
import { __resetPricingCacheForTests, __setPricingCacheForTests } from '../src/pricing';
import { listChannelModelsWithMetadata, setChannelModelMetadata } from '../src/provider-admin';

const CHANNEL = `billing-test-${crypto.randomUUID()}`;
const MODEL = 'billing-real-model';
const ALIAS = 'billing-public-alias';
const CATALOG_PRICE = { input: 2, output: 8 };
const QUOTE = {
  pricing: { input: 50, output: 100, perRequest: 0.125 },
  source: 'synced' as const,
  rate: 2,
  version: 42,
  useForCost: true,
  useForQuota: false,
};
const SUMMARY = {
  model: ALIAS,
  stream: false,
  metadata_user_id: '',
  system_len: 0,
  system_head: '',
  first_user_len: 0,
  first_user_head: '',
  messages_count: 0,
};
const USAGE = {
  model: ALIAS,
  stop_reason: '',
  input_tokens: 10_000,
  output_tokens: 0,
  total_tokens: 10_000,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  cached_input_tokens: 0,
  reasoning_output_tokens: 0,
  ephemeral_5m_input_tokens: 0,
  ephemeral_1h_input_tokens: 0,
};

function setCatalog(): void {
  __setPricingCacheForTests(new Map([[MODEL, CATALOG_PRICE], [ALIAS, { input: 90, output: 90 }]]));
}

async function withRequest(run: (requestId: string, keyId: string) => Promise<void>): Promise<void> {
  const requestId = crypto.randomUUID();
  const { record: key } = await createManagedApiKey(requestId);
  try {
    await saveConsoleRequest({
      request_id: requestId,
      created_at: Date.now(),
      route_prefix: CHANNEL,
      upstream_type: 'openai',
      method: 'POST',
      path: '/v1/chat/completions',
      target_url: 'https://example.invalid/v1/chat/completions',
      request_model: MODEL,
      api_key_id: key.id,
      api_key_name: key.name,
      original_payload: null,
      original_payload_truncated: false,
      original_summary: SUMMARY,
      forwarded_payload: null,
      forwarded_payload_truncated: true,
      forwarded_summary: { ...SUMMARY, model: MODEL },
      original_headers: null,
      forward_headers: null,
      failover_from: null,
      failover_chain: [],
      original_route_prefix: null,
      original_request_model: null,
      failover_reason: null,
    });
    await run(requestId, key.id);
  } finally {
    await createDbClient().delete(consoleRequests).where(eq(consoleRequests.requestId, requestId));
    await deleteManagedApiKey(key.id);
  }
}

function saveResponse(requestId: string, status = 200, usage = USAGE): Promise<void> {
  return saveConsoleResponse({
    request_id: requestId,
    response_status: status,
    response_status_text: '',
    response_payload: null,
    response_payload_truncated: false,
    response_usage: usage,
  });
}

beforeEach(setCatalog);
afterEach(__resetPricingCacheForTests);

describe('channel billing compatibility', () => {
  test('uses the forwarded model, freezes the effective price, and keeps the default key charge', async () => {
    const quote = spyOn(channelPrices, 'getChannelQuote').mockImplementation((channel, model) => (
      channel === CHANNEL && model === MODEL ? QUOTE : undefined
    ));
    try {
      await upsertModelMetadataOverride(CHANNEL, ALIAS, { pricing: { input: 99, output: 99 } });
      await withRequest(async (requestId, keyId) => {
        await saveResponse(requestId);
        expect(quote).toHaveBeenCalledWith(CHANNEL, MODEL);
        quote.mockReturnValue({ ...QUOTE, pricing: { input: 500, output: 500 }, version: 43, useForQuota: true });
        __setPricingCacheForTests(new Map([[MODEL, { input: 80, output: 80 }]]));
        await Promise.all([saveResponse(requestId), saveResponse(requestId)]);

        const { requests } = await listConsoleRequests(50, 0, { route: CHANNEL });
        const detail = await getConsoleRequest(requestId);
        for (const usage of [detail?.record.response_usage, requests[0]?.response_usage]) {
          expect(usage).toMatchObject({
            model: ALIAS,
            cost: 0.125,
            cost_pricing: QUOTE.pricing,
            cost_pricing_model: MODEL,
            cost_pricing_source: 'synced',
            cost_pricing_rate: 2,
            cost_pricing_version: 42,
          });
        }
        const stats = await getConsoleUsageStats({ route: CHANNEL });
        expect(stats.overview.total_cost).toBe(0.125);
        expect(stats.timeseries[0]?.total_cost).toBe(0.125);
        expect((await getManagedApiKey(keyId))?.cost_used).toBe(0.02);
      });
    } finally {
      quote.mockRestore();
      await deleteModelMetadataOverride(CHANNEL, ALIAS);
    }
  });

  test('allows quota-only fixed pricing on successful requests with no token usage', async () => {
    const quote = spyOn(channelPrices, 'getChannelQuote').mockReturnValue({ ...QUOTE, useForCost: false, useForQuota: true });
    try {
      await withRequest(async (requestId, keyId) => {
        const emptyUsage = { ...USAGE, input_tokens: 0, total_tokens: 0, model: '' };
        await saveResponse(requestId, 502, emptyUsage);
        expect((await getManagedApiKey(keyId))?.cost_used).toBe(0);

        await Promise.all([saveResponse(requestId, 200, emptyUsage), saveResponse(requestId, 200, emptyUsage)]);
        expect((await getConsoleRequest(requestId))?.record.response_usage).toMatchObject({
          cost: 0, cost_pricing: CATALOG_PRICE, cost_pricing_source: 'catalog',
        });
        expect((await getManagedApiKey(keyId))?.cost_used).toBe(0.125);
      });
    } finally {
      quote.mockRestore();
    }
  });

  test('does not use catalog pricing for a rewritten alias when the forwarded model has no price', async () => {
    __setPricingCacheForTests(new Map([[ALIAS, { input: 90, output: 90 }]]));
    await withRequest(async (requestId, keyId) => {
      await saveResponse(requestId);
      setCatalog();
      const detail = await getConsoleRequest(requestId);
      expect(detail?.record.response_usage.cost).toBe(0);
      expect(detail?.record.response_usage.cost_pricing).toBeUndefined();
      expect((await getManagedApiKey(keyId))?.cost_used).toBe(0);
    });
  });

  test('does not apply modern quotes when reading legacy rows with or without a flat snapshot', async () => {
    const quote = spyOn(channelPrices, 'getChannelQuote').mockReturnValue(QUOTE);
    try {
      await withRequest(async (requestId) => {
        await saveResponse(requestId);
        const db = createDbClient();
        const setStoredPrice = (costPricingJson: string | null) => db.update(consoleRequests)
          .set({ costPricingJson, responseModel: 'upstream-codename' })
          .where(eq(consoleRequests.requestId, requestId));
        quote.mockClear();
        await setStoredPrice(null);
        expect((await getConsoleRequest(requestId))?.record.response_usage.cost).toBe(0.02);
        await saveResponse(requestId, 200, { ...USAGE, model: 'upstream-codename' });
        expect((await getConsoleRequest(requestId))?.record.response_usage.cost).toBe(0.02);
        await setStoredPrice(JSON.stringify({ input: 3, output: 8 }));
        expect((await getConsoleRequest(requestId))?.record.response_usage.cost).toBe(0.03);
        expect(quote).not.toHaveBeenCalled();
      });
    } finally {
      quote.mockRestore();
    }
  });

  test('charges the final manual image fee once without usage, never for a failed call', async () => {
    const quote = spyOn(channelPrices, 'getChannelQuote').mockReturnValue({ ...QUOTE, useForQuota: true });
    try {
      await upsertModelMetadataOverride(CHANNEL, MODEL, { modelKind: 'image', pricing: { perRequest: 0.08 } });
      await withRequest(async (requestId, keyId) => {
        const empty = { ...USAGE, input_tokens: 0, total_tokens: 0, model: '' };
        await saveResponse(requestId, 502, empty);
        expect((await getManagedApiKey(keyId))?.cost_used).toBe(0);
        await saveResponse(requestId, 200, empty);
        await saveResponse(requestId, 200, empty);
        expect((await getConsoleRequest(requestId))?.record.response_usage).toMatchObject({
          cost: 0.08, cost_pricing_source: 'manual', cost_pricing_rate: 1,
        });
        expect((await getConsoleUsageStats({ route: CHANNEL })).overview.total_cost).toBe(0.08);
        expect((await getManagedApiKey(keyId))?.cost_used).toBe(0.08);
      });
    } finally {
      quote.mockRestore();
      await deleteModelMetadataOverride(CHANNEL, MODEL);
    }
  });

  test('prefers the final manual price for billing and preserves the model page manual marker', async () => {
    const quote = spyOn(channelPrices, 'getChannelQuote').mockReturnValue({ ...QUOTE, useForQuota: true });
    const catalog = spyOn(modelCatalog, 'ensureModelCatalogLoaded').mockResolvedValue(undefined);
    const manual = { input: 4, output: 9, cache_read: 0 };
    try {
      await createProvider({ channelName: CHANNEL, type: 'openai', targetBaseUrl: 'https://example.invalid/v1', models: [MODEL] });
      const listModel = async () => (await listChannelModelsWithMetadata()).openai.find((item) => (
        (item as { channelName?: string }).channelName === CHANNEL
      ));
      expect(await listModel()).toMatchObject({ id: MODEL, pricing: QUOTE.pricing, pricingSource: 'synced' });
      const result = await setChannelModelMetadata(CHANNEL, MODEL, { pricing: manual });
      expect(result.body).toMatchObject({ pricing: manual, pricingSource: 'manual', override: { pricing: manual } });
      expect(await listModel()).toMatchObject({ pricing: manual, pricingSource: 'manual', override: { pricing: manual } });
      await withRequest(async (requestId, keyId) => {
        await saveResponse(requestId);
        expect((await getConsoleRequest(requestId))?.record.response_usage).toMatchObject({
          cost: 0.04, cost_pricing_model: MODEL, cost_pricing_source: 'manual', cost_pricing_rate: 1,
        });
        expect((await getManagedApiKey(keyId))?.cost_used).toBe(0.04);
      });
    } finally {
      quote.mockRestore();
      catalog.mockRestore();
      await deleteModelMetadataOverride(CHANNEL, MODEL);
      await deleteProvider(CHANNEL);
    }
  });
});
