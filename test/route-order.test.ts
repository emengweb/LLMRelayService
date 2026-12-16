import { expect, test } from 'bun:test';
import { orderFallbackRoutes } from '../src/route-order';
import { buildRoutePlan } from '../console/ai-proxy-dashboard/src/features/dashboard/components/route-chain-model';
import type { GatewayFailoverPolicy, ModelAlias, ProviderInfo } from '../console/ai-proxy-dashboard/src/features/dashboard/types';

const policy: GatewayFailoverPolicy = {
  enabled: true, smartFailover: true, retryAttempts: 1, maxFallbackAttempts: 3, maxTotalAttempts: 2,
  modelFallbackMode: 'any_model', customModelFallbacks: [], firstProgressTimeoutMs: 0, totalTimeoutMs: 0,
  retryOnTimeout: true, retryOnNetworkError: true, retryOnStatusCodes: [], retryOnStatusRanges: [],
  errorActions: {}, customErrorRules: [],
};

function provider(channelName: string, models: string[], options: Partial<ProviderInfo> = {}): ProviderInfo {
  return {
    channelName, models: models.map((model) => ({ model })), providerUuid: `${channelName}-uuid`,
    type: 'openai', priority: 0, enabled: true, routingVisibility: 'direct', targetBaseUrl: 'https://example.invalid',
    auth: null, extraFields: null, systemPrompt: null, ...options,
  };
}

const backup: ModelAlias = {
  id: 1, alias: 'backup', provider: 'explicit', model: 'manual', targets: [{ provider: 'explicit', model: 'manual' }],
  description: null, enabled: true, visible: false, returnRealModel: false, createdAt: 0, updatedAt: 0,
};

test('fallback ordering keeps the first occurrence across alias, custom and site routes', () => {
  const duplicates: string[] = [];
  const result = orderFallbackRoutes('p:m', ['a:m', 'p:m'], ['a:m', 'a:other'], ['a:other', 'b:m'],
    (route) => route, (route) => duplicates.push(route));
  expect(result).toEqual(['a:m', 'a:other', 'b:m']);
  expect(duplicates).toEqual(['p:m', 'a:m', 'a:other']);
});

test('draft previews preserve alias and custom order, then provider priority and model order', () => {
  const plan = buildRoutePlan({
    requestModel: 'public', requestType: 'openai', policy, aliases: [backup],
    providers: [
      provider('beta', ['b'], { priority: 8 }), provider('first', ['listed']),
      provider('alpha', ['a2', 'a1'], { priority: 8 }),
      provider('explicit', ['manual', 'explicit-only'], { routingVisibility: 'explicit_only' }),
      provider('claude', ['sonnet'], { type: 'anthropic' }), provider('off', ['model'], { enabled: false }),
    ],
    draftTargets: [
      { provider: 'off', model: 'model' }, { provider: 'claude', model: 'sonnet' },
      { provider: 'first-uuid', model: 'not-listed' }, { provider: 'first', model: 'not-listed' },
      { provider: 'explicit', model: 'manual' },
    ],
    fallbacks: ['backup', 'first:missing', 'alpha:a1', 'missing-alias', 'alpha:a1'],
  });
  expect(plan.primary).toMatchObject({ provider: 'first', model: 'not-listed', source: 'alias', modelKnown: false });
  expect(plan.fallbackCandidates.map(({ provider, model, source }) => [provider, model, source])).toEqual([
    ['explicit', 'manual', 'alias'], ['alpha', 'a1', 'custom'], ['alpha', 'a2', 'any_model'],
    ['beta', 'b', 'any_model'], ['first', 'listed', 'any_model'],
  ]);
  expect(plan.excluded.map(({ reason }) => reason)).toEqual(expect.arrayContaining([
    'disabled_provider', 'incompatible', 'duplicate', 'unknown_model', 'unknown_alias',
  ]));
  expect(plan).toMatchObject({ switchBudget: 3, maxSwitches: 1, maxTotalAttempts: 2, attemptsNeeded: 8 });
});

test('request budget replaces the legacy switch limit in previews', () => {
  const plan = buildRoutePlan({ requestModel: 'm', requestType: 'openai', aliases: [],
    providers: [provider('a', ['m']), provider('b', ['m']), provider('c', ['m'])],
    policy: { ...policy, smartBudgetMode: 'request', smartChannelRetries: 4, maxFallbackAttempts: 0 },
  });
  expect(plan).toMatchObject({ requestMode: true, channelLimit: 4, maxSwitches: 1, maxTotalAttempts: 2 });
});

test('an enabled alias without an eligible primary never starts from direct or custom fallback routes', () => {
  const plan = buildRoutePlan({
    requestModel: 'public', requestType: 'anthropic', policy, aliases: [], draftTargets: [],
    providers: [provider('claude', ['public', 'sonnet'], { type: 'anthropic' })], fallbacks: ['claude:sonnet'],
  });
  expect(plan.primary).toBeUndefined();
  expect(plan.fallbackCandidates).toEqual([]);
  expect(plan.excluded.map(({ reason }) => reason)).toEqual(expect.arrayContaining(['no_target', 'alias_override', 'no_primary']));
  expect(plan.maxSwitches).toBe(0);
});

test('direct same-model fallback follows priority; a zero switch budget keeps only the primary', () => {
  const providers = [provider('beta', ['m']), provider('alpha', ['m']), provider('explicit', ['m'], { priority: 9, routingVisibility: 'explicit_only' })];
  const input = { requestModel: 'm', requestType: 'openai' as const, providers, aliases: [] };
  const sameModel = { ...policy, smartFailover: false, modelFallbackMode: 'same_model' as const };
  const plan = buildRoutePlan({ ...input, policy: sameModel });
  expect(plan.primary?.provider).toBe('alpha');
  expect(plan.fallbackCandidates.map(({ provider }) => provider)).toEqual(['beta']);
  expect(plan.maxSwitches).toBe(1);
  const noSwitch = buildRoutePlan({ ...input, fallbacks: ['beta:m'], policy: { ...sameModel, maxFallbackAttempts: 0 } });
  expect(noSwitch.primary?.provider).toBe('alpha');
  expect(noSwitch.fallbackCandidates).toEqual([]);
  expect(noSwitch.excluded).toContainEqual(expect.objectContaining({ provider: 'beta', reason: 'switch_budget' }));
});
