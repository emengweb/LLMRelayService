import { expect, spyOn, test } from 'bun:test';
import { defaultRule } from '../console/ai-proxy-dashboard/src/features/dashboard/components/price-client';
import { applyGroupRate } from '../src/channel-prices';
import { createProvider, deleteProvider } from '../src/config';
import * as catalog from '../src/model-catalog';
import { deleteModelMetadataOverride } from '../src/model-metadata-overrides';
import { previewRule } from '../src/price-engine';
import { __resetPricingCacheForTests, __setPricingCacheForTests } from '../src/pricing';
import { listChannelModelsWithMetadata, setChannelModelMetadata } from '../src/provider-admin';

const channel = `image-${crypto.randomUUID()}`;
const model = 'studio-custom';

test('image output metadata and familiar IDs mark generators, not vision inputs', () => {
  const { reasoningMap } = catalog.buildCatalogMapsFromModelsDev({ demo: { models: {
    painter: { modalities: { output: ['image', 'text'] } },
    vision: { modalities: { input: ['image'], output: ['text'] } },
  } } });
  catalog.setReasoningCacheForTest(reasoningMap);
  try {
    for (const id of ['painter', 'openai/gpt-image-1.5', 'dall-e-3', 'gemini-2.5-flash-image-preview', 'nano-banana-pro']) {
      expect(catalog.resolveModelKind(id)).toBe('image');
    }
    expect(catalog.resolveModelKind('vision')).toBe('text');
    expect(catalog.resolveModelKind('gpt-image-1', 'text')).toBe('text');
    expect(applyGroupRate({ input: 0, output: 0, perRequest: 0.05 }, 2).perRequest).toBe(0.1);
  } finally {
    catalog.setReasoningCacheForTest(null);
  }
});

test('catalog persists channel-specific image overrides, filters smart routes and restores automatic prices', async () => {
  const loaded = spyOn(catalog, 'ensureModelCatalogLoaded').mockResolvedValue(undefined);
  __setPricingCacheForTests(new Map([[model, { input: 4, output: 8 }]]));
  const update = (body: unknown) => setChannelModelMetadata(channel, model, body);
  const listed = async () => (await listChannelModelsWithMetadata()).openai.find((row) =>
    (row as { channelName: string }).channelName === channel);
  try {
    await createProvider({ channelName: channel, type: 'openai', targetBaseUrl: 'https://example.invalid/v1', models: [model] });
    const rule = { ...defaultRule(model, 'openai'), modelKind: 'image' as const, enabled: true };
    expect((await previewRule(rule)).rows).toHaveLength(0);
    expect((await update({ modelKind: 'image', pricing: { perRequest: 0.08 } })).status).toBe(200);
    expect(await listed()).toMatchObject({ modelKind: 'image', channelRate: 1, pricingSource: 'manual', override: { modelKind: 'image', pricing: { perRequest: 0.08 } } });
    expect((await previewRule(rule)).rows[0]).toMatchObject({ channel, cost: 0.08 });
    expect((await previewRule({ ...rule, modelKind: 'text' })).rows).toHaveLength(0);
    for (const pricing of [{ perRequest: -1 }, { perRequest: ' ' }, { perRequest: 1, input: 2, output: 3 }]) {
      expect((await update({ modelKind: 'image', pricing })).status).toBe(400);
    }
    expect((await update({ modelKind: 'image', pricing: { perRequest: 0 } })).body).toMatchObject({ pricing: { perRequest: 0 } });
    await update({ modelKind: 'image', pricing: null });
    expect(await listed()).toMatchObject({ modelKind: 'image', pricingSource: 'catalog', pricing: { input: 4 } });
    await update({ modelKind: null, pricing: null });
    expect(await listed()).toMatchObject({ modelKind: 'text' });
    expect(await listed()).not.toHaveProperty('override');
  } finally {
    loaded.mockRestore();
    __resetPricingCacheForTests();
    await deleteModelMetadataOverride(channel, model);
    await deleteProvider(channel);
  }
});
