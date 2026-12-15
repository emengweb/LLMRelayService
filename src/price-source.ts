export { fetchPriceSource } from './price-fetch';

import type { PriceKind, Quote } from './price-contract';
export type { PriceKind, Quote } from './price-contract';
export type PriceGroup = { id: string; name: string; rate: number; prices: Record<string, Quote> };

type Dict = Record<string, unknown>;
type Groups = Map<string, PriceGroup>;
const TOKENS_PER_MILLION = 1_000_000;

function record(value: unknown): Dict | undefined {
  if (value === null || typeof value !== 'object') return;
  const prototype = Object.getPrototypeOf(value);
  if (prototype === Object.prototype || prototype === null) return value as Dict;
}

function rows(value: unknown): Dict[] {
  return Array.isArray(value) ? value.map(record).filter((row): row is Dict => row !== undefined) : [];
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

function key(value: unknown): string | undefined {
  const id = text(value);
  if (id && id !== '__proto__' && id !== 'constructor' && id !== 'prototype') return id;
}

function own(data: Dict | undefined, name: string): unknown {
  return data && Object.prototype.hasOwnProperty.call(data, name) ? data[name] : undefined;
}

function amount(value: unknown, scale = 1): number | undefined {
  if (typeof value === 'string' && /^\+?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) {
    value = Number(value);
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return;
  const scaled = value * scale;
  if (Number.isFinite(scaled)) return scaled === 0 ? 0 : scaled;
}

function tokenQuote(input: unknown, output: unknown, read?: unknown, write?: unknown, scale = 1): Quote | undefined {
  const inputPrice = amount(input, scale);
  const outputPrice = amount(output, scale);
  const cacheRead = amount(read, scale);
  const cacheWrite = amount(write, scale);
  if (inputPrice === undefined || outputPrice === undefined ||
    (read != null && cacheRead === undefined) || (write != null && cacheWrite === undefined)) return;
  return {
    input: inputPrice, output: outputPrice,
    ...(cacheRead === undefined ? {} : { cache_read: cacheRead }),
    ...(cacheWrite === undefined ? {} : { cache_write: cacheWrite }),
  };
}

function requestQuote(value: unknown): Quote | undefined {
  const perRequest = amount(value);
  if (perRequest !== undefined) return { input: 0, output: 0, perRequest };
}

function addPrice(groups: Groups, id: string, name: string, rate: number, model: string, quote: Quote): void {
  let group = groups.get(id);
  if (!group) {
    group = { id, name, rate, prices: Object.create(null) as Record<string, Quote> };
    groups.set(id, group);
  }
  if (group.rate === rate) group.prices[model] = quote;
}

const media = /(?:image|audio|video|speech|transcri|midjourney|^mj[-_]|text.to.speech)/i;

function hasComplexPrice(data: Dict): boolean {
  return Object.entries(data).some(([name, value]) => {
    if (value == null || value === false || value === '') return false;
    const field = name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
    if (/(?:^|_)(?:tiers?|intervals?|tiered|(?:billing|pricing)_expr(?:ession)?)(?:_|$)|_(?:above|below|over|after|up_to)_/.test(field)) {
      return !Array.isArray(value) || value.length > 0;
    }
    return /(?:cost|price|ratio)/.test(field) && (media.test(field) || /(?:per_second|per_character|per_pixel|per_query|per_minute|per_reasoning_token|output_cost_per_request)/.test(field))
      && amount(value) !== 0;
  });
}

function parseNewApi(root: Dict, groups: Groups): void {
  const ratios = record(root.group_ratio);
  const names = record(root.usable_group);
  for (const row of rows(root.data)) {
    const model = key(row.model_name);
    const mode = text(row.billing_mode);
    if (!model || hasComplexPrice(row) || (mode && !['ratio', 'token', 'request', 'per_request', 'fixed'].includes(mode)) ||
      (Array.isArray(row.supported_endpoint_types) && row.supported_endpoint_types.some(
        (item) => typeof item === 'string' && media.test(item),
      ))) continue;

    let quote: Quote | undefined;
    const quota = amount(row.quota_type);
    if (quota === 1) {
      quote = requestQuote(row.model_price);
    } else if (quota === 0) {
      const modelRatio = amount(row.model_ratio);
      const outputRatio = amount(row.completion_ratio);
      if (modelRatio === undefined || outputRatio === undefined) continue;
      const input = modelRatio * 2; // New API's base quota is $2 per million tokens at a 1x model ratio.
      const readRatio = row.cache_ratio ?? row.cache_read_ratio;
      const read = readRatio == null ? undefined : amount(readRatio, input);
      const writeRatio = row.create_cache_ratio ?? row.cache_write_ratio;
      const write = writeRatio == null ? undefined : amount(writeRatio, input);
      if ((readRatio != null && read === undefined) || (writeRatio != null && write === undefined)) continue;
      const tokens = tokenQuote(input, input * outputRatio, read, write);
      if (tokens) quote = { ...tokens, modelRatio, outputRatio };
    }
    if (!quote) continue;

    const enabled = row.enable_groups == null ? ['default'] : row.enable_groups;
    if (!Array.isArray(enabled)) continue;
    for (const group of enabled) {
      const id = key(group);
      if (!id) continue;
      const rate = amount(own(ratios, id) ?? 1);
      if (rate !== undefined) addPrice(groups, id, text(own(names, id)) ?? id, rate, model, quote);
    }
  }
}

function addSub2ApiGroups(groups: Groups, source: unknown, supportedModels?: unknown): void {
  for (const group of rows(source)) {
    const id = key(Number.isSafeInteger(group.id) && Number(group.id) >= 0 ? String(group.id) : group.id);
    const rate = amount(group.user_rate_multiplier ?? group.rate_multiplier ?? 1);
    if (!id || rate === undefined) continue;
    for (const row of rows(group.models ?? supportedModels)) {
      const model = key(row.name);
      const pricing = record(row.pricing);
      if (!model || !pricing || hasComplexPrice(pricing) || row.time_pricing != null || group.peak_rate_enabled === true
        || Object.keys(record(pricing.reasoning_effort_multipliers) ?? {}).length) continue;
      const mode = pricing.billing_mode;
      let quote: Quote | undefined;
      if (mode === 'token') {
        if (pricing.per_request_price != null && amount(pricing.per_request_price) !== 0) continue;
        quote = tokenQuote(pricing.input_price, pricing.output_price,
          pricing.cache_read_price, pricing.cache_write_price, TOKENS_PER_MILLION);
      } else if (mode === 'per_request' || mode === 'request') {
        quote = requestQuote(pricing.per_request_price);
      }
      if (quote) addPrice(groups, id, text(group.name) ?? id, rate, model, quote);
    }
  }
}

function parseSub2Api(root: Dict, groups: Groups): void {
  addSub2ApiGroups(groups, record(root.data)?.groups);
  for (const channel of rows(root.data)) {
    for (const platform of rows(channel.platforms)) {
      addSub2ApiGroups(groups, platform.groups, platform.supported_models);
    }
  }
}

function parseLiteLlm(root: Dict, groups: Groups): void {
  for (const [name, value] of Object.entries(root)) {
    const model = key(name);
    const row = record(value);
    if (!model || model === 'sample_spec' || !row || hasComplexPrice(row)) continue;
    const mode = text(row.mode);
    if (mode && !['chat', 'completion', 'embedding', 'responses'].includes(mode)) continue;
    const hasTokenPrice = row.input_cost_per_token != null || row.output_cost_per_token != null;
    const quote = row.input_cost_per_request == null
      ? tokenQuote(row.input_cost_per_token, row.output_cost_per_token,
        row.cache_read_input_token_cost, row.cache_creation_input_token_cost, TOKENS_PER_MILLION)
      : !hasTokenPrice ? requestQuote(row.input_cost_per_request) : undefined;
    if (quote) addPrice(groups, 'default', 'default', 1, model, quote);
  }
}

function addCustomPrices(groups: Groups, id: string, name: string, rate: number, prices: unknown): void {
  const entries = Array.isArray(prices)
    ? rows(prices).map((row) => [row.model ?? row.model_name ?? row.name, row] as const)
    : Object.entries(record(prices) ?? {});
  for (const [modelName, value] of entries) {
    const model = key(modelName);
    const row = record(value);
    const mode = row?.billing_mode ?? row?.mode;
    if (!model || !row || hasComplexPrice(row) || (mode != null &&
      mode !== 'token' && mode !== 'per_request' && mode !== 'request')) continue;
    if ((mode === 'token' && row.perRequest != null) ||
      ((mode === 'per_request' || mode === 'request') && row.perRequest == null)) continue;
    const quote = row.perRequest == null
      ? tokenQuote(row.input, row.output, row.cache_read, row.cache_write)
      : [row.input, row.output, row.cache_read, row.cache_write].every((price) => price == null || amount(price) === 0)
        ? requestQuote(row.perRequest) : undefined;
    if (!quote) continue;
    const modelRatio = amount(row.modelRatio);
    const outputRatio = amount(row.outputRatio);
    if ((row.modelRatio != null && modelRatio === undefined) || (row.outputRatio != null && outputRatio === undefined)) continue;
    if (modelRatio !== undefined) quote.modelRatio = modelRatio;
    if (outputRatio !== undefined) quote.outputRatio = outputRatio;
    addPrice(groups, id, name, rate, model, quote);
  }
}

function parseCustom(root: Dict, groups: Groups): void {
  const grouped = Array.isArray(root.groups);
  for (const group of grouped ? rows(root.groups) : [root]) {
    const id = key(group.id ?? 'default');
    const rate = amount(group.rate ?? 1);
    if (id && rate !== undefined) {
      addCustomPrices(groups, id, text(group.name) ?? id, rate, group.prices ?? group.models ?? (grouped ? undefined : root));
    }
  }
}

function detectKind(root: Dict): Exclude<PriceKind, 'auto'> {
  const items = rows(root.data);
  if (Array.isArray(record(root.data)?.groups) || items.some((row) => Array.isArray(row.platforms))) return 'sub2api';
  if (root.group_ratio != null || items.some((row) => row.model_name != null)) return 'newapi';
  if (Object.entries(root).some(([name, value]) => {
    const row = record(value);
    return name !== 'sample_spec' && row && (row.input_cost_per_token != null || row.input_cost_per_request != null || row.output_cost_per_token != null);
  })) return 'litellm';
  return 'custom';
}

export function parsePriceSource(raw: unknown, kind: PriceKind): PriceGroup[] {
  const root = Array.isArray(raw) && (kind === 'auto' || kind === 'custom')
    ? (rows(raw).some((row) => row.prices != null || row.models != null) ? { groups: raw } : { prices: raw })
    : record(raw);
  if (!root || root.success === false) return [];
  const groups: Groups = new Map();
  switch (kind === 'auto' ? detectKind(root) : kind) {
    case 'newapi': parseNewApi(root, groups); break;
    case 'sub2api':
      if (root.code == null || amount(root.code) === 0) parseSub2Api(root, groups);
      break;
    case 'litellm': parseLiteLlm(root, groups); break;
    case 'custom': parseCustom(root, groups); break;
  }
  return [...groups.values()];
}
