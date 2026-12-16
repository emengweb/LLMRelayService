import { and, eq, sql } from 'drizzle-orm';
import type { BunSQLiteDatabase } from 'drizzle-orm/bun-sqlite';
import { getDbDriver } from './db/config';
import { createDbClient } from './db/client';
import { modelMetadataOverrides } from './db/schema';
import type { ModelKind } from './model-catalog';
import type { ModelPricing } from './catalog-db';

const db = createDbClient();
const storeReady = Promise.resolve();

export interface ModelMetadataOverride {
  channelName: string;
  modelId: string;
  modelKind?: ModelKind;
  context?: number;
  pricing?: ModelPricing;
  createdAt: number;
  updatedAt: number;
}

export interface ModelMetadataOverrideInput {
  modelKind?: ModelKind | null;
  context?: number | null;
  pricing?: Partial<ModelPricing> | null;
}

// Keep existing flat token quotes readable. A kind-only override has no price.
function parseMetadata(value: string | null) {
  if (!value) return {};
  try {
    const { modelKind, ...quote } = JSON.parse(value) as Partial<ModelPricing> & { modelKind?: ModelKind };
    const pricing = normalizePricing(quote);
    return {
      ...(modelKind === 'image' || modelKind === 'text' ? { modelKind } : {}),
      ...(pricing ? { pricing } : {}),
    };
  } catch {
    return {};
  }
}

// SQLite installations migrated by Bun may lack the unused reasoning_json
// column. Only read and write fields owned by this store, on both schemas.
const columns = {
  channelName: modelMetadataOverrides.channelName,
  modelId: modelMetadataOverrides.modelId,
  contextWindow: modelMetadataOverrides.contextWindow,
  pricingJson: modelMetadataOverrides.pricingJson,
  createdAt: modelMetadataOverrides.createdAt,
  updatedAt: modelMetadataOverrides.updatedAt,
};
type OverrideRow = Pick<typeof modelMetadataOverrides.$inferSelect, keyof typeof columns>;

function rowToOverride(row: OverrideRow): ModelMetadataOverride {
  return {
    channelName: row.channelName,
    modelId: row.modelId,
    ...(row.contextWindow != null ? { context: row.contextWindow } : {}),
    ...parseMetadata(row.pricingJson),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function normalizeRequiredString(value: string, fieldName: string): string {
  const normalized = value.trim();
  if (!normalized) {
    throw new Error(`${fieldName} 不能为空`);
  }
  return normalized;
}

function normalizeOptionalContext(value: unknown): number | undefined {
  if (value == null || value === '') return undefined;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    throw new Error('context 必须是正整数');
  }
  return Math.trunc(numeric);
}

function normalizeOptionalPrice(value: unknown, fieldName: string): number | undefined {
  if (value == null || value === '') return undefined;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) {
    throw new Error(`${fieldName} 必须是非负数字`);
  }
  return numeric;
}

function normalizePricing(value: Partial<ModelPricing> | null | undefined): ModelPricing | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('pricing 必须是对象');
  if ('perRequest' in value) {
    const fee = value.perRequest;
    if (typeof fee !== 'number' || !Number.isFinite(fee) || fee < 0) {
      throw new Error('pricing.perRequest 必须是非负数字');
    }
    // Also accept the canonical fixed quote returned by GET.
    if ((value.input ?? 0) !== 0 || (value.output ?? 0) !== 0 || value.cache_read != null || value.cache_write != null) {
      throw new Error('按次价格不能与 Token 价格同时设置');
    }
    return { input: 0, output: 0, perRequest: fee };
  }
  const input = normalizeOptionalPrice(value.input, 'pricing.input');
  const output = normalizeOptionalPrice(value.output, 'pricing.output');
  const cacheRead = normalizeOptionalPrice(value.cache_read, 'pricing.cache_read');
  const cacheWrite = normalizeOptionalPrice(value.cache_write, 'pricing.cache_write');

  if (input == null && output == null && cacheRead == null && cacheWrite == null) {
    return undefined;
  }
  if (input == null || output == null) {
    throw new Error('自定义价格必须同时填写 input 和 output');
  }

  return {
    input,
    output,
    ...(cacheRead != null ? { cache_read: cacheRead } : {}),
    ...(cacheWrite != null ? { cache_write: cacheWrite } : {}),
  };
}

export function getModelOverrideKey(channelName: string, modelId: string): string {
  return `${channelName}\u0000${modelId}`;
}

export async function listModelMetadataOverrides(): Promise<Map<string, ModelMetadataOverride>> {
  await storeReady;
  const rows = await db.select(columns).from(modelMetadataOverrides);
  return new Map(rows.map((row) => {
    const override = rowToOverride(row);
    return [getModelOverrideKey(override.channelName, override.modelId), override];
  }));
}

export async function getModelMetadataOverride(
  channelName: string,
  modelId: string,
): Promise<ModelMetadataOverride | null> {
  await storeReady;
  const normalizedChannelName = normalizeRequiredString(channelName, 'channelName');
  const normalizedModelId = normalizeRequiredString(modelId, 'modelId');
  const [row] = await db.select(columns).from(modelMetadataOverrides)
    .where(and(
      eq(modelMetadataOverrides.channelName, normalizedChannelName),
      eq(modelMetadataOverrides.modelId, normalizedModelId),
    ))
    .limit(1);
  return row ? rowToOverride(row) : null;
}

export async function upsertModelMetadataOverride(
  channelName: string,
  modelId: string,
  input: ModelMetadataOverrideInput,
): Promise<ModelMetadataOverride | null> {
  await storeReady;
  const normalizedChannelName = normalizeRequiredString(channelName, 'channelName');
  const normalizedModelId = normalizeRequiredString(modelId, 'modelId');
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('无效的模型设置');
  const previous = input.modelKind === undefined || input.context === undefined || input.pricing === undefined
    ? await getModelMetadataOverride(normalizedChannelName, normalizedModelId) : null;
  const modelKind = input.modelKind === undefined ? previous?.modelKind : input.modelKind;
  if (modelKind != null && modelKind !== 'image' && modelKind !== 'text') throw new Error('无效的模型类型');
  const context = input.context === undefined ? previous?.context : normalizeOptionalContext(input.context);
  const pricing = input.pricing === undefined ? previous?.pricing : normalizePricing(input.pricing);
  const pricingJson = pricing || modelKind ? JSON.stringify({ ...pricing, modelKind: modelKind ?? undefined }) : null;

  if (context == null && pricingJson == null) {
    await deleteModelMetadataOverride(normalizedChannelName, normalizedModelId);
    return null;
  }

  const now = Date.now();
  if (getDbDriver() === 'sqlite') {
    // Drizzle's default INSERT enumerates every schema column, including optional ones.
    const sqlite = db as unknown as BunSQLiteDatabase;
    sqlite.run(sql`
      INSERT INTO model_metadata_overrides
        (channel_name, model_id, context_window, pricing_json, created_at, updated_at)
      VALUES (${normalizedChannelName}, ${normalizedModelId}, ${context ?? null},
              ${pricingJson}, ${now}, ${now})
      ON CONFLICT(channel_name, model_id) DO UPDATE SET
        context_window = excluded.context_window, pricing_json = excluded.pricing_json,
        updated_at = excluded.updated_at
    `);
    return getModelMetadataOverride(normalizedChannelName, normalizedModelId);
  }
  const [row] = await db.insert(modelMetadataOverrides)
    .values({
      channelName: normalizedChannelName,
      modelId: normalizedModelId,
      contextWindow: context ?? null,
      pricingJson,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [modelMetadataOverrides.channelName, modelMetadataOverrides.modelId],
      set: {
        contextWindow: context ?? null,
        pricingJson,
        updatedAt: now,
      },
    })
    .returning(columns);

  return row ? rowToOverride(row) : null;
}

export async function deleteModelMetadataOverride(channelName: string, modelId: string): Promise<boolean> {
  await storeReady;
  const normalizedChannelName = normalizeRequiredString(channelName, 'channelName');
  const normalizedModelId = normalizeRequiredString(modelId, 'modelId');
  const rows = await db.delete(modelMetadataOverrides)
    .where(and(
      eq(modelMetadataOverrides.channelName, normalizedChannelName),
      eq(modelMetadataOverrides.modelId, normalizedModelId),
    ))
    .returning({ id: modelMetadataOverrides.id });
  return rows.length > 0;
}