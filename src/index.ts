import { isMediaEndpoint, mediaHeaders, nativeContentModel, uploadBody } from './image-relay';
/**
 * LLM Gateway - Bun + Hono
 * 统一域名，按路径前缀透传到不同 AI 后端
 */

import { Hono } from 'hono';
import { proxy } from 'hono/proxy';
import { DEFAULT_OPENAI_RESPONSES_MODE, ensureProviderConfigsLoaded, getModels, resolveRoute, resolveRoutesByModel, resolveRoutesForAnyModelFallback, resolveRoutesForFallbackModels, type RouteResult } from './config';
import { trackPendingConsoleRequestWrite } from './console-log-tasks';
import { saveConsoleRequest, type ForwardHeadersSummary, type PayloadSummaryForConsole } from './console-store';
import { registerConsoleRoutes } from './console-ui';
import { registerOpenApiRoutes } from './openapi-routes';
import { buildForwardHeadersForProvider, prepareRequestForProvider, type UpstreamType, type UsageData, parseUsageForProvider, summarizePayloadForProvider, detectRequestKindForProvider } from './providers';
import { finalizeProxyResponse } from './response-observer';
import { authenticateManagedApiKey, type AuthenticatedApiKeyInfo } from './api-keys';
import { isModelAllowed } from './api-key-model-filter';
import { recordRequestPerfSample, trackRequestStart, trackRequestEnd } from './perf-monitor';
import { elapsedPerfMs, getMaxPerfPhase, nowPerfMs, roundPerfMs, shouldLogRequestPerf } from './perf-detail';
import { PAYLOAD_LOG_LIMIT_BYTES } from './logging-constants';
import { ensureModelCatalogLoaded, lookupModelContext, lookupModelReasoning } from './model-catalog';
import { initializeTokenEstimator } from './token-estimator';
import { applyCorsHeaders, createCorsPreflightResponse, withCorsHeaders } from './cors';
import { getGatewayTimeoutSettings, selectUpstreamFirstByteTimeoutMs } from './gateway-timeouts';
import { usesRequestBudget } from './relay-resilience-errors';
import { CODE_DEFAULT_GATEWAY_FAILOVER_POLICY, getCustomModelFallbackModels, getGatewayFailoverPolicy } from './gateway-failover';
import { orderFallbackRoutes } from './route-order';
import { upstreamAttempts } from './reliability';
import { decideFailure, inspectResponse, cooldownRemaining, withRetrySlot, noteCooldown, waitForDelay, type RelayDecision, type RelayFailure } from './relay-resilience';
import { recordRenewalOutcome, renewalChannelKey } from './renewal';
import {
  convertResponsesRequestToChatCompletions,
  createResponsesChatCompatErrorResponse,
  isOpenAiResponsesEndpointPath,
  rewriteResponsesTargetUrlToChatCompletions,
  transformChatCompletionsResponseToResponses,
} from './openai-responses-chat-compat';

const SYNTHETIC_MODEL_CREATED = 0;
const SYNTHETIC_ANTHROPIC_MODEL_CREATED_AT = '1970-01-01T00:00:00Z';

interface AnalyticsDataPoint {
  indexes: string[];
  blobs: string[];
  doubles: number[];
}

interface AnalyticsDataset {
  writeDataPoint(dataPoint: AnalyticsDataPoint): void;
}

export interface Env {
  LLM_STATUS?: AnalyticsDataset;
}

interface GatewayCredentialCandidate {
  header: 'x-api-key' | 'authorization';
  credential: string;
}

function buildGatewayErrorResponse(
  upstreamType: UpstreamType,
  status: number,
  message: string,
  details?: string,
): Response {
  if (upstreamType === 'openai') {
    return Response.json({
      error: {
        message: details ? `${message}: ${details}` : message,
        type: status === 401 ? 'authentication_error' : status === 429 ? 'rate_limit_error' : 'api_error',
        code: status === 429 ? 'insufficient_quota' : null,
        param: null,
      },
    }, { status });
  }

  return Response.json({
    error: message,
    ...(details ? { details } : {}),
  }, { status });
}

function readGatewayCredentials(headers: Headers): GatewayCredentialCandidate[] {
  const candidates: GatewayCredentialCandidate[] = [];
  const seen = new Set<string>();

  const xApiKey = headers.get('x-api-key')?.trim();
  if (xApiKey) {
    candidates.push({ header: 'x-api-key', credential: xApiKey });
    seen.add(xApiKey);
  }

  const authorization = headers.get('authorization') ?? '';
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  const bearerToken = match?.[1]?.trim();
  if (bearerToken && !seen.has(bearerToken)) {
    candidates.push({ header: 'authorization', credential: bearerToken });
  }

  return candidates;
}

async function authenticateGateway(headers: Headers, upstreamType: UpstreamType): Promise<{ ok: true; apiKeyInfo: AuthenticatedApiKeyInfo | null } | { ok: false; response: Response }> {
  const adminGatewayKey = process.env.GATEWAY_API_KEY;
  const providedCredentials = readGatewayCredentials(headers);

  if (providedCredentials.length === 0) {
    return {
      ok: false,
      response: buildGatewayErrorResponse(
        upstreamType,
        401,
        '缺少 x-api-key 或 Authorization: Bearer token',
      ),
    };
  }

  if (adminGatewayKey && providedCredentials.some(({ credential }) => credential === adminGatewayKey)) {
    return { ok: true, apiKeyInfo: null };
  }

  for (const { credential } of providedCredentials) {
    const managedApiKey = await authenticateManagedApiKey(credential);
    if (managedApiKey) {
      return { ok: true, apiKeyInfo: managedApiKey };
    }
  }

  if (!adminGatewayKey) {
    return {
      ok: false,
      response: buildGatewayErrorResponse(upstreamType, 503, '网关未配置管理员 key，且提供的凭证无效'),
    };
  }

  return {
    ok: false,
    response: buildGatewayErrorResponse(upstreamType, 401, '网关认证失败'),
  };
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

interface TruncatedPayloadForLog {
  payload: string;
  originalBytes: number;
  loggedBytes: number;
  truncated: boolean;
  truncationReason?: string;
}

type PayloadSummaryForLog = PayloadSummaryForConsole;

function truncatePayloadForLog(rawPayload: string, maxBytes = PAYLOAD_LOG_LIMIT_BYTES): TruncatedPayloadForLog {
  const bytes = utf8Encoder.encode(rawPayload);
  if (bytes.length <= maxBytes) {
    return {
      payload: rawPayload,
      originalBytes: bytes.length,
      loggedBytes: bytes.length,
      truncated: false,
    };
  }

  const truncatedBytes = bytes.slice(0, maxBytes);
  return {
    payload: utf8Decoder.decode(truncatedBytes),
    originalBytes: bytes.length,
    loggedBytes: maxBytes,
    truncated: true,
    truncationReason: 'body too large',
  };
}

function summarizeHeadersForLog(headers: Headers): ForwardHeadersSummary {
  return {
    authorization: headers.has('authorization') ? 'present' : 'missing',
    user_agent: headers.get('user-agent') ?? '',
    x_app: headers.get('x-app') ?? '',
    anthropic_beta: headers.get('anthropic-beta') ?? '',
    anthropic_version: headers.get('anthropic-version') ?? '',
    anthropic_dangerous_direct_browser_access: headers.get('anthropic-dangerous-direct-browser-access') ?? '',
    x_stainless_arch: headers.get('x-stainless-arch') ?? '',
    x_stainless_lang: headers.get('x-stainless-lang') ?? '',
    x_stainless_package_version: headers.get('x-stainless-package-version') ?? '',
  };
}

function captureOriginalHeaders(headers: Headers): Record<string, string> {
  const sensitiveKeys = new Set(['authorization', 'x-api-key', 'x-goog-api-key', 'cookie']);
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    result[key] = sensitiveKeys.has(key.toLowerCase()) ? `[redacted, length=${value.length}]` : value;
  });
  return result;
}

function createRelayTimeout(timeoutMs: number, message: string) {
  const controller = new AbortController();
  const deadline = nowPerfMs() + timeoutMs;
  const expire = () => controller.abort(new DOMException(message, 'TimeoutError'));
  const timer = setTimeout(expire, timeoutMs);
  if (typeof timer === 'object' && 'unref' in timer) {
    (timer as NodeJS.Timeout).unref();
  }

  return {
    signal: controller.signal,
    enforce: () => {
      if (nowPerfMs() >= deadline) expire();
      controller.signal.throwIfAborted();
    },
    clear: () => clearTimeout(timer),
  };
}

function buildUpstreamSearch(url: URL): string {
  const searchParams = new URLSearchParams(url.search);

  const search = searchParams.toString();
  return search ? `?${search}` : '';
}

function isEventStreamRequestBody(rawPayload: string | null): boolean {
  if (rawPayload == null) return false;
  try {
    const json = JSON.parse(rawPayload) as Record<string, unknown>;
    return json.stream === true;
  } catch {
    return false;
  }
}

function extractModelFromRequestBody(rawPayload: string | null): string | null {
  if (rawPayload == null) return null;

  try {
    const json = JSON.parse(rawPayload) as Record<string, unknown>;
    return typeof json.model === 'string' && json.model.length > 0 ? json.model : null;
  } catch {
    return null;
  }
}

function addPerfPhase(phases: Record<string, number>, name: string, durationMs: number): void {
  phases[name] = roundPerfMs((phases[name] ?? 0) + durationMs);
}

const app = new Hono<{ Bindings: Env }>();

app.use('*', async (c, next) => {
  if (c.req.method === 'OPTIONS') {
    return createCorsPreflightResponse(c.req.raw);
  }

  await next();
  c.res = withCorsHeaders(c.res, c.req.raw);
  applyCorsHeaders(c.res.headers, c.req.raw);
});

export function parseResponseUsage(body: string, upstreamType: UpstreamType = 'anthropic'): UsageData {
  return parseUsageForProvider(body, upstreamType);
}

function buildOpenAiModelsPayload(type?: UpstreamType) {
  const models = type == null
    ? getModels()
    : getModels().filter((model) => model.type === type);
  return {
    object: 'list',
    data: models.map((model) => {
      const contextWindow = model.context ?? lookupModelContext(model.id);
      const reasoningInfo = lookupModelReasoning(model.id);
      const isReasoning = model.reasoning ?? reasoningInfo.reasoning;
      const reasoningLevels = model.reasoningLevels ?? reasoningInfo.levels;
      return {
        id: model.id,
        object: 'model',
        created: SYNTHETIC_MODEL_CREATED,
        owned_by: 'ai-proxy',
        reasoning: isReasoning,
        capabilities: {
          reasoning: isReasoning,
          ...(reasoningLevels && reasoningLevels.length > 0
            ? { reasoning_levels: reasoningLevels }
            : {}),
        },
        ...(contextWindow !== undefined ? { context_window: contextWindow } : {}),
      };
    }),
  };
}

function buildAnthropicModelsPayload(type?: UpstreamType) {
  const models = type == null
    ? getModels()
    : getModels().filter((model) => model.type === type);

  const data = models
    .map((model) => ({
      type: 'model' as const,
      id: model.id,
      display_name: model.id,
      created_at: SYNTHETIC_ANTHROPIC_MODEL_CREATED_AT,
    }));

  return {
    data,
    has_more: false,
    first_id: data[0]?.id ?? null,
    last_id: data[data.length - 1]?.id ?? null,
  };
}

app.get('/v1/models', async (c) => {
  await ensureProviderConfigsLoaded();
  await ensureModelCatalogLoaded();
  return c.json(buildOpenAiModelsPayload());
});

app.get('/openai/v1/models', async (c) => {
  await ensureProviderConfigsLoaded();
  await ensureModelCatalogLoaded();
  return c.json(buildOpenAiModelsPayload('openai'));
});

app.get('/anthropic/v1/models', async (c) => {
  await ensureProviderConfigsLoaded();
  await ensureModelCatalogLoaded();
  return c.json(buildAnthropicModelsPayload('anthropic'));
});

registerOpenApiRoutes(app);
registerConsoleRoutes(app);

app.all('*', async (c) => {
  trackRequestStart();
  try {
    return await handleProxyRequest(c);
  } finally {
    trackRequestEnd();
  }
});

/**
 * 检测 /openai/* 和 /anthropic/* 类型强制前缀
 * 返回剥离前缀后的路径和对应的 provider 类型，否则返回 null
 */
function parseTypeForcedPrefix(pathname: string): { strippedPath: string; type: UpstreamType } | null {
  if (pathname.startsWith('/openai/')) {
    return { strippedPath: pathname.slice('/openai'.length), type: 'openai' };
  }
  if (pathname.startsWith('/anthropic/')) {
    return { strippedPath: pathname.slice('/anthropic'.length), type: 'anthropic' };
  }
  return null;
}

async function handleProxyRequest(c: any): Promise<Response> {
  const requestPerfStart = nowPerfMs();
  const requestPerfPhases: Record<string, number> = {};
  const configStart = nowPerfMs();
  await ensureProviderConfigsLoaded();
  addPerfPhase(requestPerfPhases, 'ensure_provider_configs_ms', elapsedPerfMs(configStart));
  const url = new URL(c.req.url);
  const nativeModel = nativeContentModel(url.pathname);
  const media = isMediaEndpoint(url.pathname);
  if (nativeModel && c.req.method !== 'POST') return c.json({error:'generateContent requires POST'},405);
  if (media && url.searchParams.has('key')) return c.json({ error: 'Pass the gateway key in a header, not the URL' }, 400);
  const upstreamSearch = buildUpstreamSearch(url);
  let upload: FormData | undefined;
  let nativeBody: string | undefined;
  const requestId = crypto.randomUUID().slice(0, 8);
  const requestCreatedPerfAt = nowPerfMs();
  const requestCreatedAt = Date.now();
  let lastForwardedPayloadChars = 0;

  const emitRequestPerf = (status: number): void => {
    const totalMs = elapsedPerfMs(requestPerfStart);
    const slowestPhase = getMaxPerfPhase(requestPerfPhases);
    recordRequestPerfSample({
      request_id: requestId,
      path: url.pathname + url.search,
      total_ms: totalMs,
      status,
      slowest_phase: slowestPhase.name,
      slowest_phase_ms: slowestPhase.ms,
    });
    if (!shouldLogRequestPerf(totalMs)) return;
    console.log(`[REQ_PERF] ${c.req.method} ${url.pathname + url.search} | status=${status} | total=${totalMs}ms`);
  };

  let rawPayloadForLog: string | null = null;
  let originalPayloadForStore: string | null = null;
  let originalSummaryForLog: PayloadSummaryForLog | null = null;
  let originalRequestModel = 'unknown';

  if (c.req.method === 'POST') {
    const readBodyStart = nowPerfMs();
    try {
      let requestBodyText: string;
      if (media && !nativeModel && c.req.raw.headers.get('content-type')?.toLowerCase().startsWith('multipart/form-data')) {
        upload = await (c.req.raw as Request).clone().formData();
        const model = upload.get('model');
        if (typeof model !== 'string' || !model.trim() || upload.getAll('model').length !== 1) {
          return c.json({ error: 'Provide exactly one model field' }, 400);
        }
        requestBodyText = JSON.stringify({model: model.trim()});
      } else if (nativeModel) {
        nativeBody = await (c.req.raw as Request).clone().text();
        const parsed = JSON.parse(nativeBody);
        if (!Array.isArray(parsed?.contents) || parsed.model != null) return c.json({ error: 'Invalid generateContent body' }, 400);
        requestBodyText = JSON.stringify({model: nativeModel});
      } else {
        requestBodyText = await c.req.raw.clone().text();
      }
      rawPayloadForLog = requestBodyText;
      originalPayloadForStore = media ? JSON.stringify({ model: extractModelFromRequestBody(requestBodyText), media_omitted: true }) : requestBodyText;
      const payloadForLog = truncatePayloadForLog(requestBodyText);
      const logOriginalPayloadStart = nowPerfMs();
      console.log('[REQ_PAYLOAD_ORIG]', {
        request_id: requestId,
        method: c.req.method,
        path: url.pathname + url.search,
        original_bytes: payloadForLog.originalBytes,
        logged_bytes: payloadForLog.loggedBytes,
        truncated: payloadForLog.truncated,
        truncation_reason: payloadForLog.truncationReason,
      });
      addPerfPhase(requestPerfPhases, 'log_req_payload_orig_ms', elapsedPerfMs(logOriginalPayloadStart));
    } catch (e) {
      if (media) return c.json({error:'Invalid image request body'},400);
      console.warn('[REQ_PAYLOAD_READ_ERR]', { request_id: requestId, path: url.pathname + url.search, error: e });
    }
    addPerfPhase(requestPerfPhases, 'read_body_ms', elapsedPerfMs(readBodyStart));
  }

  const routeLookupStart = nowPerfMs();
  // 检测 /openai/* 和 /anthropic/* 类型强制前缀
  const typeForced = parseTypeForcedPrefix(url.pathname);
  const incomingPath = typeForced?.strippedPath ?? url.pathname;
  const lookupPathname = nativeModel ? incomingPath.replace('/v1beta/models/', '/v1/models/') : incomingPath;
  const requestedModel = extractModelFromRequestBody(rawPayloadForLog) ?? '';
  const explicitRoute = resolveRoute(lookupPathname, upstreamSearch);
  const routeCandidates = explicitRoute
    ? []
    : resolveRoutesByModel(lookupPathname, upstreamSearch, requestedModel, typeForced?.type);
  const initialRoute = explicitRoute ?? routeCandidates[0];
  addPerfPhase(requestPerfPhases, 'route_lookup_ms', elapsedPerfMs(routeLookupStart));

  if (!initialRoute) {
    const errorMessage = requestedModel
      ? `模型 '${requestedModel}' 未配置或不可用`
      : '未找到有效的服务配置';
    const badRequestResponse = c.json({ error: errorMessage }, 400);
    emitRequestPerf(badRequestResponse.status);
    return badRequestResponse;
  }

  if (rawPayloadForLog != null) {
    const summarizeOriginalStart = nowPerfMs();
    const payloadSummary = summarizePayloadForProvider(originalPayloadForStore ?? rawPayloadForLog, initialRoute.type);
    originalSummaryForLog = payloadSummary;
    if (payloadSummary?.model) originalRequestModel = payloadSummary.model;
    addPerfPhase(requestPerfPhases, 'summarize_original_ms', elapsedPerfMs(summarizeOriginalStart));
    if (payloadSummary) {
      const logOriginalSummaryStart = nowPerfMs();
      console.log('[REQ_PAYLOAD_ORIG_SUMMARY]', {
        request_id: requestId,
        path: url.pathname + url.search,
        ...payloadSummary,
      });
      addPerfPhase(requestPerfPhases, 'log_req_payload_orig_summary_ms', elapsedPerfMs(logOriginalSummaryStart));
    }
  }

  const authStart = nowPerfMs();
  const clientHeaders = new Headers(c.req.raw.headers);
  if (nativeModel && clientHeaders.has('x-goog-api-key') && !clientHeaders.has('x-api-key')) {
    clientHeaders.set('x-api-key', clientHeaders.get('x-goog-api-key')!);
  }
  const gatewayAuth = await authenticateGateway(clientHeaders, initialRoute.type);
  addPerfPhase(requestPerfPhases, 'auth_ms', elapsedPerfMs(authStart));
  if (!gatewayAuth.ok) {
    applyCorsHeaders(gatewayAuth.response.headers);
    emitRequestPerf(gatewayAuth.response.status);
    return gatewayAuth.response;
  }
  const matchedApiKey = gatewayAuth.apiKeyInfo;

  if (matchedApiKey?.quota_exhausted) {
    const quota = matchedApiKey.cost_quota ?? 0;
    const quotaResponse = buildGatewayErrorResponse(
      initialRoute.type,
      429,
      '此 API key 的费用额度已用完',
      `已用 $${matchedApiKey.cost_used.toFixed(6)} / 额度 $${quota.toFixed(6)}`,
    );
    applyCorsHeaders(quotaResponse.headers);
    emitRequestPerf(quotaResponse.status);
    return quotaResponse;
  }

  // Enforce per-key model restrictions against the client-requested model name.
  // This intentionally checks the pre-resolution model/alias, not route.resolvedModel,
  // so admins can allow public aliases (e.g. "fast") while preventing direct access
  // to the underlying model (e.g. "gpt-4o").
  if (matchedApiKey && matchedApiKey.allowed_models.length > 0) {
    const clientRequestedModel = originalRequestModel;

    if (clientRequestedModel === 'unknown') {
      const restrictedResponse = buildGatewayErrorResponse(
        initialRoute.type,
        403,
        '无法确定请求模型，此 API key 配置了模型限制',
      );
      applyCorsHeaders(restrictedResponse.headers);
      emitRequestPerf(restrictedResponse.status);
      return restrictedResponse;
    }

    if (!isModelAllowed(clientRequestedModel, matchedApiKey.allowed_models)) {
      const restrictedResponse = buildGatewayErrorResponse(
        initialRoute.type,
        403,
        `模型 '${clientRequestedModel}' 不在此 API key 的允许列表中`,
      );
      applyCorsHeaders(restrictedResponse.headers);
      emitRequestPerf(restrictedResponse.status);
      return restrictedResponse;
    }
  }

  const timeoutSettings = await getGatewayTimeoutSettings();
  const failoverPolicy = await getGatewayFailoverPolicy();
  const smartFailover = failoverPolicy.enabled && failoverPolicy.smartFailover;
  const retryableStreamRequest = isEventStreamRequestBody(rawPayloadForLog);
  const clientSignal: AbortSignal = c.req.raw.signal;
  // In ordinary mode an opted-in pool still needs a deadline, but must not
  // inherit hidden smart retry settings. Keep existing pool limits for legacy policies.
  const ordinaryPool = !smartFailover && failoverPolicy.smartBudgetMode === 'request';
  const totalTimeoutMs = ordinaryPool ? CODE_DEFAULT_GATEWAY_FAILOVER_POLICY.totalTimeoutMs : failoverPolicy.totalTimeoutMs;
  const maxTotalAttempts = ordinaryPool
    ? (1 + failoverPolicy.maxFallbackAttempts) * (1 + Math.max(1, failoverPolicy.retryAttempts))
    : failoverPolicy.maxTotalAttempts;
  // Only actual same-target retries spend a channel's allowance. All dispatches
  // (including the first call to another model) spend the request budget.
  const channelRetries = smartFailover && usesRequestBudget(failoverPolicy) ? new Map<string, number>() : null;
  const fallbackLimit = channelRetries ? maxTotalAttempts - 1 : failoverPolicy.maxFallbackAttempts;
  const relayStartedAt = nowPerfMs();
  const accountPoolRetryEnabled = (route: RouteResult): boolean => failoverPolicy.enabled && route.accountPoolRetry === true;
  const failedRouteChain: string[] = [];
  let failoverReason: string | null = null;
  let sourceRequestType = 'unknown';

  const routeKey = (route: RouteResult): string => JSON.stringify([route.channelName, route.resolvedModel ?? requestedModel]);
  const describeRoute = (route: RouteResult): string => route.resolvedModel
    ? `${route.channelName}:${route.resolvedModel}`
    : route.channelName;
  const isFallbackRoute = (route: RouteResult): boolean => route !== initialRoute;
  /** alias 路由默认隐藏上游真实模型名，把响应里出现的真实模型名改回 alias 名。 */
  const buildModelRewriteForRoute = (route: RouteResult): { from: string; to: string } | undefined => {
    if (!route.virtualModel || !route.resolvedModel) return undefined;
    if (route.returnRealModel === true) return undefined;
    if (route.virtualModel === route.resolvedModel) return undefined;
    return { from: route.resolvedModel, to: route.virtualModel };
  };

  const buildFallbackRoutes = (): RouteResult[] => {
    if (explicitRoute || !failoverPolicy.enabled || fallbackLimit <= 0) return [];

    const virtualRouteFallbackCandidates = initialRoute.virtualModel ? routeCandidates.slice(1) : [];
    const customFallbackModels = getCustomModelFallbackModels(failoverPolicy, requestedModel);
    const customRoutes = resolveRoutesForFallbackModels(lookupPathname, upstreamSearch, customFallbackModels, typeForced?.type);
    // Images cannot be replayed against arbitrary text models. Keep explicit backups.
    const sitePolicyRoutes = failoverPolicy.modelFallbackMode === 'any_model' && !media
      ? resolveRoutesForAnyModelFallback(lookupPathname, upstreamSearch, typeForced?.type)
      : failoverPolicy.modelFallbackMode !== 'disabled'
        ? routeCandidates
        : [];
    return orderFallbackRoutes(initialRoute, virtualRouteFallbackCandidates, customRoutes, sitePolicyRoutes, routeKey);
  };

  const saveRequestLogForAttempt = (attempt: {
    route: RouteResult;
    upstreamTargetUrl: string;
    requestModel: string;
    forwardedPayloadForStore: string | null;
    forwardedSummaryForLog: PayloadSummaryForLog | null;
    headersSummary: ForwardHeadersSummary;
    failoverFrom: string | null;
    failoverChain: string[];
    failoverReason: string | null;
    retryAttempt: number;
  }): void => {
    const detectRequestTypeStart = nowPerfMs();
    sourceRequestType = detectRequestKindForProvider(
      originalPayloadForStore,
      attempt.route.type,
      c.req.raw.headers,
    );
    addPerfPhase(requestPerfPhases, 'detect_request_type_ms', elapsedPerfMs(detectRequestTypeStart));

    const queueConsoleWriteStart = nowPerfMs();
    const originalPayloadForRecord = originalPayloadForStore == null
      ? null
      : truncatePayloadForLog(originalPayloadForStore);
    const forwardedPayloadForRecord = attempt.forwardedPayloadForStore == null
      ? null
      : truncatePayloadForLog(attempt.forwardedPayloadForStore);
    trackPendingConsoleRequestWrite(requestId, () => saveConsoleRequest({
      request_id: requestId,
      created_at: requestCreatedAt,
      route_prefix: attempt.route.channelName,
      upstream_type: attempt.route.type,
      method: c.req.method,
      path: url.pathname + url.search,
      target_url: attempt.upstreamTargetUrl,
      request_model: attempt.requestModel,
      api_key_id: matchedApiKey?.id ?? null,
      api_key_name: matchedApiKey?.name ?? null,
      original_payload: originalPayloadForRecord?.payload ?? null,
      original_payload_truncated: originalPayloadForRecord?.truncated ?? false,
      original_summary: originalSummaryForLog,
      forwarded_payload: forwardedPayloadForRecord?.payload ?? null,
      forwarded_payload_truncated: forwardedPayloadForRecord?.truncated ?? false,
      forwarded_summary: attempt.forwardedSummaryForLog,
      original_headers: captureOriginalHeaders(c.req.raw.headers),
      forward_headers: attempt.headersSummary,
      failover_from: attempt.failoverFrom,
      failover_chain: attempt.failoverChain,
      original_route_prefix: attempt.failoverFrom,
      original_request_model: attempt.failoverFrom ? originalRequestModel : null,
      failover_reason: attempt.failoverReason,
      retry_attempt: attempt.retryAttempt,
      source_request_type: sourceRequestType as any,
    }));
    addPerfPhase(requestPerfPhases, 'queue_console_request_ms', elapsedPerfMs(queueConsoleWriteStart));
  };

  const buildAttempt = (route: RouteResult): {
    route: RouteResult;
    body: BodyInit | null | undefined;
    requestModel: string;
    forwardedPayload: string | null;
    forwardedPayloadForStore: string | null;
    forwardedSummaryForLog: PayloadSummaryForLog | null;
    forwardHeaders: Headers;
    headersSummary: ForwardHeadersSummary;
    upstreamTargetUrl: string;
    adaptResponsesToChatCompletions: boolean;
  } | { localResponse: Response; logTag: string; logDetails: Record<string, unknown>; route: RouteResult; upstreamTargetUrl: string; headersSummary: ForwardHeadersSummary; requestModel: string } => {
    const routeTargetPathname = (() => {
      try {
        return new URL(route.targetUrl).pathname;
      } catch {
        return '';
      }
    })();
    const isOpenAiResponsesRequest = c.req.method === 'POST'
      && route.type === 'openai'
      && (isOpenAiResponsesEndpointPath(lookupPathname) || routeTargetPathname.endsWith('/responses'));
    const responsesMode = route.type === 'openai'
      ? (route.responsesMode ?? DEFAULT_OPENAI_RESPONSES_MODE)
      : DEFAULT_OPENAI_RESPONSES_MODE;
    const adaptResponsesToChatCompletions = isOpenAiResponsesRequest && responsesMode === 'chat_compat';
    const responsesDisabled = isOpenAiResponsesRequest && responsesMode === 'disabled';
    let upstreamTargetUrl = adaptResponsesToChatCompletions
      ? rewriteResponsesTargetUrlToChatCompletions(route.targetUrl)
      : route.targetUrl;

    const buildHeadersStart = nowPerfMs();
    const forwardHeaders = buildForwardHeadersForProvider(
      c.req.raw.headers,
      route.type,
      route.auth,
    );
    if (media) mediaHeaders(forwardHeaders, route, !!nativeModel);
    addPerfPhase(requestPerfPhases, 'build_forward_headers_ms', elapsedPerfMs(buildHeadersStart));

    const summarizeHeadersStart = nowPerfMs();
    const headersSummary = summarizeHeadersForLog(forwardHeaders);
    addPerfPhase(requestPerfPhases, 'summarize_headers_ms', elapsedPerfMs(summarizeHeadersStart));

    let body: BodyInit | null | undefined;
    let requestModel = originalRequestModel;
    let forwardedPayload: string | null = null;
    let forwardedPayloadForStore: string | null = null;
    let forwardedSummaryForLog: PayloadSummaryForLog | null = null;

    if (responsesDisabled) {
      const disabledResponse = createResponsesChatCompatErrorResponse({
        status: 400,
        message: 'Responses endpoint is disabled for this provider.',
        code: 'responses_disabled',
        param: null,
      });
      applyCorsHeaders(disabledResponse.headers);
      return {
        localResponse: disabledResponse,
        logTag: '[REQ_RESPONSES_DISABLED]',
        logDetails: { responses_mode: responsesMode },
        route,
        upstreamTargetUrl,
        headersSummary,
        requestModel,
      };
    }

    if (nativeModel || upload) {
      requestModel = route.resolvedModel ?? requestedModel;
      if (nativeModel) {
        upstreamTargetUrl = route.targetUrl.replace(`/models/${nativeModel}:generateContent`, () => `/models/${encodeURIComponent(requestModel)}:generateContent`);
        body = nativeBody;
      } else if (upload) {
        forwardHeaders.delete('content-type');
        body = uploadBody(upload, requestModel);
      }
    } else if (c.req.method === 'POST' && rawPayloadForLog != null) {
      const prepareStart = nowPerfMs();
      const prepared = prepareRequestForProvider({
        upstreamType: route.type,
        method: c.req.method,
        rawBodyText: rawPayloadForLog,
        rawHeaders: c.req.raw.headers,
        routePrefix: route.channelName,
        routeSystem: route.systemPrompt,
        claudeCodeCompat: route.claudeCodeCompat === true,
      });
      addPerfPhase(requestPerfPhases, 'prepare_request_ms', elapsedPerfMs(prepareStart));

      if (prepared.body != null) {
        body = prepared.body;
        requestModel = prepared.requestModel;
        if (adaptResponsesToChatCompletions) {
          const converted = convertResponsesRequestToChatCompletions(body as string, {
            targetUrl: upstreamTargetUrl,
          });
          if (!converted.ok) {
            const compatibilityErrorResponse = createResponsesChatCompatErrorResponse(converted.error);
            applyCorsHeaders(compatibilityErrorResponse.headers);
            return {
              localResponse: compatibilityErrorResponse,
              logTag: '[REQ_COMPAT_ERR]',
              logDetails: {
                message: converted.error.message,
                param: converted.error.param ?? null,
                code: converted.error.code ?? null,
              },
              route,
              upstreamTargetUrl,
              headersSummary,
              requestModel,
            };
          }
          body = converted.body;
          requestModel = converted.requestModel;
        }
        if (route.resolvedModel && requestModel !== route.resolvedModel) {
          try {
            const parsed = JSON.parse(body as string) as Record<string, unknown>;
            parsed.model = route.resolvedModel;
            body = JSON.stringify(parsed);
            requestModel = route.resolvedModel;
          } catch {}
        }
      } else if (originalSummaryForLog?.model) {
        requestModel = originalSummaryForLog.model;
      }
    }

    if (c.req.method === 'POST') {
      forwardedPayload = media ? JSON.stringify({model: requestModel, media_omitted: true}) : typeof body === 'string' ? body : rawPayloadForLog;
      if (forwardedPayload != null) {
        forwardedPayloadForStore = forwardedPayload;
        lastForwardedPayloadChars = forwardedPayload.length;
        const payloadForLog = truncatePayloadForLog(forwardedPayload);
        const logForwardedPayloadStart = nowPerfMs();
        console.log('[REQ_PAYLOAD_FWD]', {
          request_id: requestId,
          method: c.req.method,
          path: url.pathname + url.search,
          target_url: upstreamTargetUrl,
          original_bytes: payloadForLog.originalBytes,
          logged_bytes: payloadForLog.loggedBytes,
          truncated: payloadForLog.truncated,
          truncation_reason: payloadForLog.truncationReason,
        });
        addPerfPhase(requestPerfPhases, 'log_req_payload_fwd_ms', elapsedPerfMs(logForwardedPayloadStart));

        const summarizeForwardedStart = nowPerfMs();
        const payloadSummary = summarizePayloadForProvider(forwardedPayload, route.type);
        forwardedSummaryForLog = payloadSummary;
        addPerfPhase(requestPerfPhases, 'summarize_forwarded_ms', elapsedPerfMs(summarizeForwardedStart));
        if (payloadSummary) {
          const logForwardedSummaryStart = nowPerfMs();
          console.log('[REQ_PAYLOAD_FWD_SUMMARY]', {
            request_id: requestId,
            path: url.pathname + url.search,
            target_url: upstreamTargetUrl,
            ...payloadSummary,
          });
          addPerfPhase(requestPerfPhases, 'log_req_payload_fwd_summary_ms', elapsedPerfMs(logForwardedSummaryStart));
        }
      }
    }

    return {
      route,
      body,
      requestModel,
      forwardedPayload,
      forwardedPayloadForStore,
      forwardedSummaryForLog,
      forwardHeaders,
      headersSummary,
      upstreamTargetUrl,
      adaptResponsesToChatCompletions,
    };
  };

  let totalTimeout: ReturnType<typeof createRelayTimeout> | undefined;
  let relaySignal = clientSignal;
  let boundedRelay = false;
  const enableRelayBudget = (): void => {
    if (boundedRelay) return;
    boundedRelay = true;
    if (totalTimeoutMs > 0) {
      totalTimeout = createRelayTimeout(Math.max(0, totalTimeoutMs - elapsedPerfMs(relayStartedAt)), 'Total upstream timeout');
      relaySignal = AbortSignal.any([clientSignal, totalTimeout.signal]);
    }
  };
  if (smartFailover || accountPoolRetryEnabled(initialRoute)) enableRelayBudget();
  const checkRelayAbort = (): void => {
    clientSignal.throwIfAborted();
    totalTimeout?.enforce();
  };
  let fallbackRoutes: RouteResult[] | undefined;
  let fallbackAttempts = 0;
  let totalAttempts = 0;
  let previousAttemptRoute: RouteResult | undefined;
  let retryIndexForRoute = 0;
  let didAccountPoolRetry = false;
  let lastAttempt: ReturnType<typeof buildAttempt> | undefined;
  let pendingResponse: Response | undefined;
  let terminalReason: string | null = null;
  // Only publish one result per client request and channel, after any same-channel retries.
  const renewalOutcomes = new Map<string, boolean>();

  const discardPendingResponse = (): void => {
    // A discarded response must not keep the relay waiting on upstream cancellation.
    void pendingResponse?.body?.cancel().catch(() => undefined);
    pendingResponse = undefined;
  };

  const routeCooldown = (route: RouteResult): number => smartFailover || accountPoolRetryEnabled(route)
    ? cooldownRemaining(routeKey(route)) : 0;
  const attemptBudgetExhausted = (route: RouteResult): boolean => (
    (boundedRelay || accountPoolRetryEnabled(route)) && totalAttempts >= maxTotalAttempts
  );

  const nextFallback = (): { route?: RouteResult; retryAfterMs?: number } => {
    if (fallbackAttempts >= fallbackLimit) return {};
    fallbackRoutes ??= buildFallbackRoutes();
    let retryAfterMs: number | undefined;
    for (let index = 0; index < fallbackRoutes.length; index += 1) {
      const route = fallbackRoutes[index]!;
      if (attemptBudgetExhausted(route)) continue;
      const cooldown = routeCooldown(route);
      if (cooldown === 0) {
        fallbackRoutes.splice(index, 1);
        return { route };
      }
      retryAfterMs = Math.min(retryAfterMs ?? Infinity, cooldown);
    }
    return { retryAfterMs };
  };

  const cooledResponse = (route: RouteResult, retryAfterMs: number): Response => {
    const response = buildGatewayErrorResponse(route.type, 503, 'All eligible upstream routes are cooling down');
    response.headers.set('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
    return response;
  };

  const buildFailureResponse = (route: RouteResult, err: unknown, timeoutMs: number, timedOut: boolean): Response => {
    if (timedOut) {
      const perAttemptTimeoutSeconds = Math.round(timeoutMs / 1000);
      const attemptsOnRoute = retryIndexForRoute + 1;
      const timeoutDetail = attemptsOnRoute > 1
        ? `No first byte received within ${perAttemptTimeoutSeconds}s per attempt (${attemptsOnRoute} attempts, ~${perAttemptTimeoutSeconds * attemptsOnRoute}s total)`
        : `No first byte received within ${perAttemptTimeoutSeconds}s`;
      return buildGatewayErrorResponse(route.type, 504, 'Upstream timeout', timeoutDetail);
    }
    return buildGatewayErrorResponse(route.type, 502, 'Upstream request failed', err instanceof Error ? err.message : String(err));
  };

  const finalizeAttempt = (upstreamResponse: Response, attempt: ReturnType<typeof buildAttempt>, fromUpstream = false): Response => {
    const { route } = attempt;
    const isLocal = 'localResponse' in attempt;
    if (fromUpstream && !isLocal && attempt.adaptResponsesToChatCompletions) {
      upstreamResponse = transformChatCompletionsResponseToResponses(upstreamResponse);
    }
    saveRequestLogForAttempt({
      route,
      upstreamTargetUrl: attempt.upstreamTargetUrl,
      requestModel: attempt.requestModel,
      forwardedPayloadForStore: isLocal ? null : attempt.forwardedPayloadForStore,
      forwardedSummaryForLog: isLocal ? null : attempt.forwardedSummaryForLog,
      headersSummary: attempt.headersSummary,
      failoverFrom: isFallbackRoute(route) ? describeRoute(initialRoute) : null,
      failoverChain: [...failedRouteChain],
      failoverReason: terminalReason ?? failoverReason,
      retryAttempt: retryIndexForRoute,
    });
    if (!clientSignal.aborted) {
      for (const [channelKey, quota] of renewalOutcomes) recordRenewalOutcome(channelKey, quota);
    }
    console.log('[RES]', { request_id: requestId, status: upstreamResponse.status, status_text: upstreamResponse.statusText });
    const finalizeStart = nowPerfMs();
    const response = finalizeProxyResponse({
      response: upstreamResponse,
      requestId,
      path: url.pathname + url.search,
      shouldLog: isLocal || c.req.method === 'POST',
      createdAt: requestCreatedAt,
      createdAtPerf: requestCreatedPerfAt,
      upstreamType: route.type,
      truncatePayloadForLog,
      requestBody: (isLocal ? rawPayloadForLog : attempt.forwardedPayload) ?? undefined,
      bodyIdleTimeoutMs: fromUpstream ? timeoutSettings.responseIdleTimeoutMs : undefined,
      rewriteModel: fromUpstream && !media ? buildModelRewriteForRoute(route) : undefined,
    });
    addPerfPhase(requestPerfPhases, 'finalize_response_ms', elapsedPerfMs(finalizeStart));
    if (fromUpstream) {
      const analyticsStart = nowPerfMs();
      try {
        c.env?.LLM_STATUS?.writeDataPoint({
          indexes: [route.channelName],
          blobs: [attempt.requestModel, url.pathname, '', String(response.status)],
          doubles: [0, 0, 0, 0, 0, 0, response.status],
        });
      } catch (e) {
        console.error('[AE write error]', e);
      }
      addPerfPhase(requestPerfPhases, 'analytics_write_ms', elapsedPerfMs(analyticsStart));
    }
    emitRequestPerf(response.status);
    return response;
  };

  const runAttempt = async (route: RouteResult): Promise<{
    response: Response;
    decision?: RelayDecision;
    failure?: RelayFailure;
    fromUpstream: boolean;
  }> => {
    const accountPoolRetry = accountPoolRetryEnabled(route);
    if (accountPoolRetry) enableRelayBudget();
    checkRelayAbort();
    const attempt = buildAttempt(route);
    checkRelayAbort();
    discardPendingResponse();
    lastAttempt = attempt;
    if (route !== previousAttemptRoute) {
      retryIndexForRoute = 0;
      didAccountPoolRetry = false;
    }
    if ('localResponse' in attempt) {
      console.warn(attempt.logTag, {
        request_id: requestId,
        path: url.pathname + url.search,
        target_url: attempt.upstreamTargetUrl,
        ...attempt.logDetails,
      });
      console.log('[REQ_HEADERS_FWD]', {
        request_id: requestId,
        path: url.pathname + url.search,
        target_url: attempt.upstreamTargetUrl,
        headers: attempt.headersSummary,
      });
      return { response: attempt.localResponse, fromUpstream: false };
    }

    if (previousAttemptRoute === route) {
      retryIndexForRoute += 1;
      channelRetries?.set(route.channelName, (channelRetries.get(route.channelName) ?? 0) + 1);
    } else if (route !== initialRoute) fallbackAttempts += 1;
    previousAttemptRoute = route;
    totalAttempts += 1;
    console.log('[REQ_HEADERS_FWD]', {
      request_id: requestId,
      path: url.pathname + url.search,
      target_url: attempt.upstreamTargetUrl,
      headers: attempt.headersSummary,
    });
    console.log('[REQ]', { request_id: requestId, method: c.req.method, path: url.pathname + url.search, target_url: attempt.upstreamTargetUrl, ...(retryIndexForRoute > 0 ? { retry_attempt: retryIndexForRoute } : {}) });

    const upstreamTimeoutMs = selectUpstreamFirstByteTimeoutMs(
      url.pathname,
      attempt.upstreamTargetUrl,
      timeoutSettings,
      retryableStreamRequest,
    );
    const progressMs = smartFailover && retryableStreamRequest ? failoverPolicy.firstProgressTimeoutMs : 0;
    const headerLimit = progressMs > 0 ? Math.min(upstreamTimeoutMs, progressMs) : upstreamTimeoutMs;
    const firstByteTimeout = createRelayTimeout(headerLimit, 'Upstream response start timeout');
    const attemptSignal = AbortSignal.any([relaySignal, firstByteTimeout.signal]);
    const renewalKey = renewalChannelKey(route.channelName);
    const proxyStart = nowPerfMs();
    const observeAttempt = (status: number, reason?: string) => {
      upstreamAttempts.add({
        channel: route.channelName, model: route.resolvedModel ?? attempt.requestModel,
        at: Date.now(), ms: elapsedPerfMs(proxyStart), status, reason,
      });
    };
    let upstreamResponse: Response | undefined;
    let failure: RelayFailure | undefined;
    let fromUpstream = true;
    try {
      try {
        upstreamResponse = await proxy(attempt.upstreamTargetUrl, {
          raw: c.req.raw.clone(),
          headers: attempt.forwardHeaders,
          body: attempt.body,
          signal: attemptSignal,
        });
      } finally {
        firstByteTimeout.clear();
        addPerfPhase(requestPerfPhases, 'proxy_ms', elapsedPerfMs(proxyStart));
      }
      checkRelayAbort();
      firstByteTimeout.enforce();
      // The progress budget starts at dispatch, not after receiving headers.
      const inspectionPolicy = progressMs > 0
        ? { ...failoverPolicy, firstProgressTimeoutMs: Math.max(1, progressMs - elapsedPerfMs(proxyStart)) }
        : failoverPolicy;
      const inspected = await inspectResponse(upstreamResponse, inspectionPolicy, relaySignal, accountPoolRetry);
      upstreamResponse = inspected.response;
      checkRelayAbort();
      failure = inspected.failure;
      const observed = inspected.observedFailure ?? failure;
      if (upstreamResponse.status !== 499 && observed?.status !== 499) {
        if (observed?.kind === 'quota') renewalOutcomes.set(renewalKey, true);
        else if (upstreamResponse.ok && !observed) renewalOutcomes.set(renewalKey, false);
      }
    } catch (error) {
      void upstreamResponse?.body?.cancel().catch(() => undefined);
      if (!clientSignal.aborted && totalTimeout?.signal.aborted) observeAttempt(0, 'total_timeout');
      checkRelayAbort();
      const timedOut = firstByteTimeout.signal.aborted || (error instanceof Error && error.name === 'TimeoutError');
      const progressExpired = firstByteTimeout.signal.aborted && headerLimit < upstreamTimeoutMs;
      upstreamResponse = progressExpired
        ? buildGatewayErrorResponse(route.type, 504, 'No upstream progress before the deadline')
        : buildFailureResponse(route, error, headerLimit, timedOut);
      failure = { kind: progressExpired ? 'first_progress_timeout' : timedOut ? 'timeout' : 'network_error' };
      fromUpstream = false;
    }
    observeAttempt(fromUpstream ? upstreamResponse.status : 0, failure?.kind);
    const decision = failure
      ? decideFailure(failoverPolicy, failure, channelRetries?.get(route.channelName) ?? retryIndexForRoute, accountPoolRetry, didAccountPoolRetry)
      : undefined;
    // Publish terminal cooldowns before releasing a retry slot, but let the pool retry go first.
    if (decision && !decision.accountPoolRetry && (smartFailover || accountPoolRetry)) {
      noteCooldown(routeKey(route), decision.cooldownMs);
    }
    return { response: upstreamResponse, decision, failure, fromUpstream };
  };

  try {
    checkRelayAbort();
    let route = initialRoute;
    const initialCooldown = routeCooldown(route);
    if (initialCooldown > 0) {
      const next = nextFallback();
      if (!next.route) {
        const response = cooledResponse(route, Math.min(initialCooldown, next.retryAfterMs ?? Infinity));
        emitRequestPerf(response.status);
        return response;
      }
      failoverReason = 'cooldown';
      route = next.route;
    }

    let result = await runAttempt(route);
    while (true) {
      pendingResponse = result.response;
      checkRelayAbort();
      const { decision, failure } = result;
      if (!decision) break;

      const key = routeKey(route);
      terminalReason = !result.fromUpstream && !failoverReason ? decision.reason : null;
      if (decision.action === 'return' || attemptBudgetExhausted(route)) {
        if (decision.accountPoolRetry) noteCooldown(key, decision.cooldownMs);
        break;
      }

      const markFailover = (action: 'retry' | 'switch'): void => {
        terminalReason = null;
        failoverReason = decision.reason;
        const attemptedRoute = describeRoute(route);
        if (!failedRouteChain.includes(attemptedRoute)) failedRouteChain.push(attemptedRoute);
        console.warn(failure?.kind === 'status' ? '[REQ_FAILOVER_STATUS]' : '[REQ_FAILOVER_RETRY]', {
          request_id: requestId,
          route: attemptedRoute,
          target_url: lastAttempt?.upstreamTargetUrl,
          reason: decision.reason,
          status: failure?.status,
          retry_attempt: retryIndexForRoute,
          action,
        });
      };

      if (decision.action === 'retry' && routeCooldown(route) === 0) {
        const retry = (): ReturnType<typeof runAttempt> | Promise<undefined> => {
          checkRelayAbort();
          if (routeCooldown(route) > 0) return Promise.resolve(undefined);
          markFailover('retry');
          didAccountPoolRetry = decision.accountPoolRetry === true;
          return runAttempt(route);
        };
        try {
          await waitForDelay(decision.delayMs, relaySignal);
          const retried = smartFailover || accountPoolRetryEnabled(route)
            ? await withRetrySlot(key, relaySignal, retry) : await retry();
          if (retried) {
            result = retried;
            continue;
          }
        } catch (error) {
          if (decision.accountPoolRetry && relaySignal.aborted && routeCooldown(route) === 0) {
            noteCooldown(key, decision.cooldownMs);
          }
          checkRelayAbort();
          if (!(error instanceof Error) || error.name !== 'RetryQueueFullError') throw error;
        }
      }

      if (decision.accountPoolRetry && routeCooldown(route) === 0) noteCooldown(key, decision.cooldownMs);
      const next = nextFallback();
      if (!next.route) {
        if (next.retryAfterMs != null) {
          discardPendingResponse();
          terminalReason = 'cooldown';
          return finalizeAttempt(cooledResponse(route, next.retryAfterMs), lastAttempt!);
        }
        break;
      }
      markFailover('switch');
      route = next.route;
      result = await runAttempt(route);
    }

    return finalizeAttempt(result.response, lastAttempt!, result.fromUpstream);
  } catch (error) {
    discardPendingResponse();
    if (!relaySignal.aborted) throw error;
    const canceled = clientSignal.aborted;
    terminalReason = canceled ? 'client_canceled' : 'total_timeout';
    const status = canceled ? 499 : 504;
    const response = buildGatewayErrorResponse(
      lastAttempt?.route.type ?? initialRoute.type,
      status,
      canceled ? 'Client closed request' : 'Upstream timeout',
      canceled ? undefined : `Total upstream time budget of ${totalTimeoutMs}ms exceeded`,
    );
    if (lastAttempt) return finalizeAttempt(response, lastAttempt);
    emitRequestPerf(status);
    return response;
  } finally {
    // The overall deadline only governs failover before handing off the response body.
    totalTimeout?.clear();
  }
}

export default app;
