import { shouldTriggerFailover, type GatewayFailoverPolicy, type RelayErrorAction } from './gateway-failover';

export interface RelayFailure {
  kind: string;
  status?: number;
  retryAfterMs?: number;
}

export interface RelayDecision {
  action: 'return' | 'retry' | 'switch';
  reason: string;
  delayMs: number;
  cooldownMs: number;
  accountPoolRetry?: true;
}

export const MAX_RETRY_DELAY_MS = 2_147_483_647;
const COOLDOWN_DEFAULT_MS = 5_000;
// Keep error contents out of the decision/logging contract. Only the matched rule's action is retained.
const customActions = new WeakMap<RelayFailure, RelayErrorAction>();

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function embeddedErrorStatus(...values: unknown[]): number | undefined {
  for (const value of values) {
    const record = asRecord(value);
    for (const field of [record?.status_code, record?.status, record?.http_status]) {
      const status = typeof field === 'string' && /^\d{3}$/.test(field) ? Number(field) : field;
      if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599) return status;
    }
  }
  return undefined;
}

export function parseRetryAfter(value: string | null): number | undefined {
  const normalized = value?.trim();
  if (!normalized) return undefined;
  const delay = /^\d+$/.test(normalized)
    ? Number(normalized) * 1_000
    : /^[a-z]{3,9}[ ,]/i.test(normalized) ? Date.parse(normalized) - Date.now() : NaN;
  return Number.isNaN(delay) ? undefined : Math.min(MAX_RETRY_DELAY_MS, Math.max(0, delay));
}

const errorCategories = [
  ['invalid_request', /^(?:context_length_exceeded|context_window_exceeded|content_filter|content_policy_violation|safety_violation|invalid_parameter|unsupported_parameter|invalid_prompt|max_output_tokens|request_too_large(?:_error)?)$/],
  ['quota', /^(?:insufficient_(?:quota|credits?|balance)|quota_exceeded|billing_hard_limit_reached|credits_exhausted|token_budget_exceeded)$/],
  ['capacity', /^(?:(?:server_|service_|model_)?overloaded(?:_error)?|capacity_exceeded|capacity_error|insufficient_capacity|no_available_capacity)$/],
  ['model_unavailable', /^(?:model_(?:not_found|unavailable|not_available|not_configured|not_enabled|not_supported)|unsupported_model)$/],
  ['upstream_auth', /^(?:authentication_error|invalid_api_key(?:_error)?|incorrect_api_key|expired_api_key|invalid_(?:auth_token|token|credentials))$/],
  ['invalid_request', /^(?:invalid_request(?:_error)?|permission_(?:error|denied)|bad_request|validation_error)$/],
  ['status_429', /^(?:rate_limit(?:_error|_exceeded)?|too_many_requests)$/],
] as const;

const errorMessages = [
  ['invalid_request', /^(?:this model['’]s maximum context length|maximum context length|context length exceeded|prompt is too long|content policy violation)\b/],
  ['quota', /^(?:(?:insufficient (?:quota|credits?|balance)|quota (?:exceeded|exhausted)|you exceeded your current quota)\b|额度不足|额度已用尽|余额不足)/],
  ['capacity', /^(?:(?:(?:the |upstream )?(?:server|service|model|system) is (?:currently )?(?:overloaded|at capacity)|overloaded|insufficient capacity|no available capacity)\b|容量不足)/],
  ['model_unavailable', /^(?:(?:the )?model\b.{0,100}\b(?:not (?:found|configured|available|enabled)|unavailable|does not exist)\b|模型.{0,80}(?:未配置|不可用|不存在))/],
  ['upstream_auth', /^(?:incorrect|invalid|expired) (?:upstream )?api key\b/],
] as const;

function normalizedField(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

export function classifyError(
  policy: GatewayFailoverPolicy,
  rawError: unknown,
  fallback: 'status' | 'stream_error' | 'invalid_response',
  status: number,
  retryAfterMs?: number,
): RelayFailure {
  const error = asRecord(rawError);
  const fields = {
    code: normalizedField(error?.code),
    type: normalizedField(error?.type),
    message: normalizedField(typeof rawError === 'string' ? rawError : error?.message),
  };
  const categorize = (value: string) => {
    const normalized = value.replace(/[\s-]+/g, '_');
    return errorCategories.find(([, pattern]) => pattern.test(normalized))?.[0];
  };
  const kind = categorize(fields.code) ?? categorize(fields.type) ?? categorize(normalizedField(error?.reason))
    ?? errorMessages.find(([, pattern]) => pattern.test(fields.message))?.[0] ?? fallback;
  const failure: RelayFailure = { kind, status, retryAfterMs };
  const custom = policy.customErrorRules.find((rule) => (
    rule.keyword &&
    (rule.statuses.length === 0 || rule.statuses.includes(status)) &&
    fields[rule.field].includes(rule.keyword.toLowerCase())
  ));
  if (custom) customActions.set(failure, custom.action);
  return failure;
}

const defaultActions = new Map<string, RelayErrorAction>([
  ['timeout', 'retry'],
  ['network_error', 'retry'],
  ['status_429', 'cooldown'],
  ['status_5xx', 'retry'],
  ['quota', 'cooldown'],
  ['capacity', 'cooldown'],
  ['model_unavailable', 'cooldown'],
  ['upstream_auth', 'switch'],
  ['stream_error', 'retry'],
  ['first_progress_timeout', 'retry'],
  ['invalid_response', 'retry'],
]);

export function isAccountPoolFailure(failure: RelayFailure): boolean {
  return failure.kind === 'quota' || failure.kind === 'status_429' || failure.status === 429;
}

export function usesRequestBudget(policy: GatewayFailoverPolicy): boolean {
  return policy.smartFailover && policy.smartBudgetMode === 'request';
}

function retryDelay(policy: GatewayFailoverPolicy, index: number, retryAfter: number): number {
  const adaptive = usesRequestBudget(policy) || (policy.smartFailover && policy.defaultErrorAction === 'wait');
  const base = adaptive ? policy.retryInitialMs : 100;
  const cap = adaptive ? policy.retryMaxMs : 2_000;
  const jitter = adaptive ? 0.9 + 0.1 * Math.random() : 0.5 + 0.5 * Math.random();
  return Math.max(retryAfter, Math.ceil(Math.min(cap, base * 2 ** index) * jitter));
}

export function decideFailure(
  policy: GatewayFailoverPolicy,
  failure: RelayFailure,
  retryIndex: number,
  accountPoolRetry = false,
  afterAccountPoolRetry = false,
): RelayDecision {
  const { kind, status } = failure;
  const is5xx = status != null && status >= 500 && status <= 599;
  const category = kind === 'status' ? (status === 429 ? 'status_429' : is5xx ? 'status_5xx' : kind) : kind;
  const reason = kind === 'status' ? `http_${status}` : kind;
  const stop: RelayDecision = { action: 'return', reason, delayMs: 0, cooldownMs: 0 };
  if (!policy.enabled) return stop;

  const requestBudget = usesRequestBudget(policy);
  const retries = requestBudget ? policy.smartChannelRetries ?? policy.retryAttempts : policy.retryAttempts;
  const canRetry = !afterAccountPoolRetry && retryIndex < retries;
  const canSwitch = requestBudget ? policy.maxTotalAttempts > 1 : policy.maxFallbackAttempts > 0;
  const statusEnabled = status != null && shouldTriggerFailover(policy, { kind: 'status', status });
  const statusTriggerDisabled = ((status === 408 || status === 429 || is5xx) && !statusEnabled)
    || (kind === 'status_429' && !policy.retryOnStatusCodes.includes(429));
  const custom = customActions.get(failure);
  // Only configured, recoverable categories inherit the smart default. Unknown client
  // errors must not become replayable when an operator chooses 'retry' globally.
  const selected = defaultActions.has(category)
    ? policy.errorActions[category] ?? (policy.smartFailover ? policy.defaultErrorAction : undefined)
    : undefined;
  const wait = selected === 'wait' && (category === 'capacity' || category === 'status_429');
  const override = custom ?? (wait ? 'retry' : selected === 'system' || selected === 'wait' ? undefined : selected);
  if (accountPoolRetry && isAccountPoolFailure(failure)) {
    if (override === 'return' || statusTriggerDisabled) return stop;
    // An ordinary retry already spent this route's chance to try another pool account.
    const retryAfter = failure.retryAfterMs ?? 0;
    const cooldownMs = Math.max(COOLDOWN_DEFAULT_MS, retryAfter);
    if (retryIndex === 0) {
      const delayMs = requestBudget ? retryDelay(policy, retryIndex, retryAfter) : retryAfter;
      return { ...stop, action: 'retry', delayMs, cooldownMs, accountPoolRetry: true };
    }
    return { ...stop, action: canSwitch ? 'switch' : 'return', cooldownMs };
  }
  if (!policy.smartFailover) {
    const enabled = kind === 'timeout' ? policy.retryOnTimeout : kind === 'network_error' ? policy.retryOnNetworkError : (
      kind === 'status' && statusEnabled
    );
    return enabled ? { ...stop, action: canRetry ? 'retry' : canSwitch ? 'switch' : 'return' } : stop;
  }

  // Built-in trigger switches still take precedence over action overrides.
  if (kind === 'timeout' || kind === 'first_progress_timeout') {
    if (!policy.retryOnTimeout) return stop;
  } else if (kind === 'network_error') {
    if (!policy.retryOnNetworkError) return stop;
  } else if (statusTriggerDisabled) {
    return stop;
  }

  if (kind === 'status' && !statusEnabled && !custom) return stop;
  // An explicit client error status inside an otherwise successful response is not enough to replay it.
  if ((kind === 'stream_error' || kind === 'invalid_response') && status != null && status >= 400 && !statusEnabled && !custom) return stop;
  const action = override ?? defaultActions.get(category) ?? (kind === 'status' ? 'retry' : 'return');
  const retryAfter = Math.max(0, Math.min(MAX_RETRY_DELAY_MS, failure.retryAfterMs ?? 0));
  if (action === 'cooldown') {
    return { ...stop, action: canSwitch ? 'switch' : 'return', cooldownMs: Math.max(COOLDOWN_DEFAULT_MS, retryAfter) };
  }
  if (action === 'retry' && canRetry) {
    return { ...stop, action: 'retry', delayMs: retryDelay(policy, retryIndex, retryAfter) };
  }
  if (action !== 'return' && canSwitch) return { ...stop, action: 'switch' };
  return stop;
}
