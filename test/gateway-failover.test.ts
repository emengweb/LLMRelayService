import { describe, expect, it } from 'bun:test';
import { scratchDirectory } from '../src/db/test-database';
import { decideFailure } from '../src/relay-resilience-errors';
import {
  CODE_DEFAULT_GATEWAY_FAILOVER_POLICY,
  clearGatewayFailoverPolicyCache,
  getGatewayFailoverPolicy,
  updateGatewayFailoverPolicy,
  getCustomModelFallbackModels,
  normalizeGatewayFailoverPolicy,
  shouldTriggerFailover,
} from '../src/gateway-failover';

describe('gateway failover policy', () => {
  it('normalizes defaults and configurable retry triggers', () => {
    const policy = normalizeGatewayFailoverPolicy({
      retryAttempts: 2,
      maxFallbackAttempts: 3,
      modelFallbackMode: 'any_model',
      retryOnStatusCodes: [503, 429, 429],
      retryOnStatusRanges: [],
    });

    expect(policy).toEqual({
      ...CODE_DEFAULT_GATEWAY_FAILOVER_POLICY,
      retryAttempts: 2,
      maxFallbackAttempts: 3,
      modelFallbackMode: 'any_model',
      customModelFallbacks: [],
      retryOnStatusCodes: [429, 503],
      retryOnStatusRanges: [],
    });
  });

  it('normalizes custom model fallback rules by request model name', () => {
    const policy = normalizeGatewayFailoverPolicy({
      customModelFallbacks: [
        { model: ' gpt-4o ', fallbacks: ['gpt-4o-mini', ' deepseek-chat ', 'gpt-4o-mini'] },
        { model: 'gpt-4o', fallbacks: ['claude-3-5-sonnet'] },
      ],
    });

    expect(policy.customModelFallbacks).toEqual([
      { model: 'gpt-4o', fallbacks: ['gpt-4o-mini', 'deepseek-chat', 'claude-3-5-sonnet'] },
    ]);
    expect(getCustomModelFallbackModels(policy, 'gpt-4o')).toEqual(['gpt-4o-mini', 'deepseek-chat', 'claude-3-5-sonnet']);
    expect(getCustomModelFallbackModels(policy, 'unknown')).toEqual([]);
  });

  it('validates retry and fallback limits', () => {
    expect(() => normalizeGatewayFailoverPolicy({ retryAttempts: 6 })).toThrow('retryAttempts');
    expect(() => normalizeGatewayFailoverPolicy({ maxFallbackAttempts: 21 })).toThrow('maxFallbackAttempts');
    expect(() => normalizeGatewayFailoverPolicy({ retryOnStatusCodes: [399] })).toThrow('retryOnStatusCodes');
    expect(() => normalizeGatewayFailoverPolicy({ retryOnStatusRanges: ['4xx' as any] })).toThrow('retryOnStatusRanges');
    expect(() => normalizeGatewayFailoverPolicy({ customModelFallbacks: [{ model: 'gpt-4o', fallbacks: [] }] })).toThrow('customModelFallbacks');
  });

  it('keeps smart recovery opt-in and preserves advanced settings on partial edits', () => {
    const base = normalizeGatewayFailoverPolicy({});
    expect(base.smartFailover).toBe(false);
    expect(base.defaultErrorAction).toBe('system');
    const advanced = normalizeGatewayFailoverPolicy({
      ...base, smartFailover: true, retryOnStatusCodes: [425], maxTotalAttempts: 4,
      defaultErrorAction: 'retry', errorActions: { quota: 'cooldown', upstream_auth: 'system' },
      customErrorRules: [{ field: 'code', keyword: '  overloaded  ', statuses: [503, 503], action: 'switch' }],
    });
    expect(advanced.customErrorRules[0]).toEqual({ field: 'code', keyword: 'overloaded', statuses: [503], action: 'switch' });
    expect(normalizeGatewayFailoverPolicy({ retryAttempts: 0 }, advanced)).toEqual({ ...advanced, retryAttempts: 0 });
    expect(normalizeGatewayFailoverPolicy({ customErrorRules: [] }, advanced).customErrorRules).toEqual([]);
  });

  it('rejects malformed or unbounded rules before saving', () => {
    for (const bad of [{ maxTotalAttempts: 0 }, { totalTimeoutMs: 900001 }, { firstProgressTimeoutMs: -1 },
      { defaultErrorAction: 'default' }, { defaultErrorAction: 'unknown' },
      { errorActions: { typo: 'switch' } }, { errorActions: { quota: 'ignore' } },
      { customErrorRules: [{ field: 'code', keyword: '', action: 'retry', statuses: [] }] },
      { customErrorRules: [{ field: 'message', keyword: 'x', action: 'return', statuses: [600] }] }]) {
      expect(() => normalizeGatewayFailoverPolicy(bad as never)).toThrow();
    }
  });

  it('matches timeout, network, explicit status, and 5xx triggers', () => {
    const policy = normalizeGatewayFailoverPolicy({
      retryOnStatusCodes: [408, 429],
      retryOnStatusRanges: ['5xx'],
    });

    expect(shouldTriggerFailover(policy, { kind: 'timeout' })).toBe(true);
    expect(shouldTriggerFailover(policy, { kind: 'network_error' })).toBe(true);
    expect(shouldTriggerFailover(policy, { kind: 'status', status: 429 })).toBe(true);
    expect(shouldTriggerFailover(policy, { kind: 'status', status: 502 })).toBe(true);
    expect(shouldTriggerFailover(policy, { kind: 'status', status: 400 })).toBe(false);
  });
});


describe('smart default action inheritance', () => {
  const smart = normalizeGatewayFailoverPolicy({ smartFailover: true });
  const quota = { kind: 'quota', status: 402 };
  const rateLimit = { kind: 'status', status: 429 };
  it('keeps the original system policy until a global action is explicitly chosen', () => {
    expect(decideFailure(smart, quota, 0)).toMatchObject({ action: 'switch', cooldownMs: 5000 });
    expect(decideFailure(smart, { kind: 'upstream_auth' }, 0).action).toBe('switch');
    expect(decideFailure(smart, { kind: 'network_error' }, 0).action).toBe('retry');
  });
  it('applies a shared action unless a category selects the system policy or its own action', () => {
    const policy = normalizeGatewayFailoverPolicy({ defaultErrorAction: 'retry',
      errorActions: { status_429: 'system', upstream_auth: 'return' } }, smart);
    expect(decideFailure(policy, quota, 0).action).toBe('retry');
    expect(decideFailure(policy, quota, 1).action).toBe('switch');
    expect(decideFailure(policy, rateLimit, 0)).toMatchObject({ action: 'switch', cooldownMs: 5000 });
    expect(decideFailure(policy, { kind: 'upstream_auth' }, 0).action).toBe('return');
    expect(decideFailure(policy, { kind: 'invalid_request', status: 400 }, 0).action).toBe('return');
    expect(decideFailure({ ...policy, retryOnTimeout: false }, { kind: 'timeout' }, 0).action).toBe('return');
    expect(decideFailure({ ...policy, retryOnStatusCodes: [] }, { kind: 'status_429', status: 200 }, 0).action).toBe('return');
    expect(decideFailure({ ...policy, smartFailover: false }, quota, 0).action).toBe('return');
    expect(decideFailure({ ...policy, defaultErrorAction: 'return' }, quota, 0, true).action).toBe('return');
  });
  it('allows all four actions as defaults and allows resetting to system', () => {
    for (const action of ['retry', 'return', 'switch', 'cooldown'] as const) {
      const policy = normalizeGatewayFailoverPolicy({ defaultErrorAction: action }, smart);
      expect(decideFailure(policy, rateLimit, 0)).toMatchObject({
        action: action === 'cooldown' ? 'switch' : action, cooldownMs: action === 'cooldown' ? 5000 : 0,
      });
      expect(normalizeGatewayFailoverPolicy({ defaultErrorAction: 'system' }, policy)).toEqual(smart);
    }
  });
});

// Only exercise writes against the runner's disposable SQLite database.
it.skipIf(!scratchDirectory)('persists the smart default and system exceptions across cache clears and partial updates', async () => {
  const original = await getGatewayFailoverPolicy();
  try {
    const edit = { defaultErrorAction: 'retry', errorActions: { quota: 'system', status_429: 'switch' } } as const;
    await updateGatewayFailoverPolicy(edit);
    clearGatewayFailoverPolicyCache();
    expect(await getGatewayFailoverPolicy()).toMatchObject(edit);
    expect(await updateGatewayFailoverPolicy({ maxTotalAttempts: 5 })).toMatchObject(edit);
    await updateGatewayFailoverPolicy({ defaultErrorAction: 'system', errorActions: {} });
    clearGatewayFailoverPolicyCache();
    const reset = await getGatewayFailoverPolicy();
    expect(reset.defaultErrorAction).toBe('system');
    expect(reset.errorActions).toEqual({});
  } finally {
    await updateGatewayFailoverPolicy(original);
    clearGatewayFailoverPolicyCache();
  }
});
