import { orderFallbackRoutes, sortProvidersByRoutingPriority, uniqueInOrder } from "../../../../../../src/route-order"
import type { GatewayFailoverPolicy, ModelAlias, ProviderInfo } from "../types"
import type { DynamicRule, DynamicView, PriceData } from "./price-client"
import { findProvider, splitTarget, type Target } from "./route-helper"
import { draftTargets, previewTargets, targetKey } from "./route-import"

// [minimum, maximum, step]; price freshness/refresh also accept zero to inherit the global value.
export const ruleBounds = {
  limit: [1, 100, 1], windowMin: [5, 1440, 1], minSamples: [0, 20000, 1],
  minSuccess: [0, 100, "any"], maxRate: [0, 10000, "any"],
  input: [0, 1e9, 1], output: [0, 1e9, 1], cachePct: [0, 100, "any"],
  refreshMin: [1, 1440, 1], priceRefreshMin: [5, 43200, 1], freshMin: [5, 43200, 1],
  holdMin: [0, 1440, 1], margin: [0, 100, "any"],
  cost: [0, 100, "any"], reliability: [0, 100, "any"], latency: [0, 100, "any"], priority: [0, 100, "any"],
} as const
export type RuleField = keyof typeof ruleBounds
export function ruleField(rule: DynamicRule, field: RuleField) {
  const value = { ...rule, ...rule.weights }[field]
  const [min, max, step] = ruleBounds[field]
  const inherit = field === "priceRefreshMin" || field === "freshMin"
  const valid = (inherit && value === 0) || (value >= min && value <= max && (step === "any" || Number.isInteger(value)))
  return { value, min, max, step, inherit, valid }
}

export function routePriceIndex({ channels, rows }: PriceData) {
  return {
    channels: new Map(channels.map(channel => [channel.uuid, channel])),
    models: new Map(rows.map(row => [targetKey({ provider: row.uuid, model: row.model }), row])),
  }
}

// Model comparisons and ranked previews use the same UUID normalization and duplicate rules as imports.
export function previewRouteDraft(providers: ProviderInfo[], targets: Target[], source: Target[], mode: "append" | "replace") {
  return previewTargets(providers, draftTargets(targets, providers), source, mode, "", "", new Map(), new Set())
}

export function snapshotTargets(view: DynamicView, providers: ProviderInfo[], saved: Target[]) {
  const { rule } = view
  const active = rule?.enabled ? view.rows.filter(row => {
    const provider = findProvider(providers, row.uuid)
    return row.enabled && row.type === rule.type && row.model === rule.model &&
      provider?.enabled && provider.type === rule.type && provider.routingVisibility !== "explicit_only" && hasModel(provider, row.model)
  }) : []
  // A dynamic group replaces only its protocol, and never writes into the saved fallback list.
  const retained = active.length ? saved.filter(t => findProvider(providers, t.provider)?.type !== rule?.type) : saved
  return { active, retained }
}

type RouteSource = "alias" | "model" | "custom" | "any_model"
type ExclusionReason = "no_target" | "unknown_provider" | "disabled_provider" | "incompatible" | "unknown_model"
  | "disabled_alias" | "unknown_alias" | "duplicate" | "explicit_only" | "alias_override"
  | "no_primary" | "failover_disabled" | "switch_budget"
type RouteReference = { source: RouteSource; provider?: string; model?: string; via?: string }
type RouteCandidate = RouteReference & {
  key: string
  provider: string
  model: string
  type: ProviderInfo["type"]
  modelKnown: boolean
}

function hasModel(provider: ProviderInfo, model: string) {
  return provider.models.some((entry) => entry.model === model)
}

function aliasTargets(alias: ModelAlias) {
  return alias.targets ?? [{ provider: alias.provider, model: alias.model }]
}

export function buildRoutePlan({
  requestModel, requestType, providers, aliases, policy, draftTargets, fallbacks,
}: {
  requestModel: string
  requestType: ProviderInfo["type"]
  providers: ProviderInfo[]
  aliases: ModelAlias[]
  policy?: GatewayFailoverPolicy | null
  draftTargets?: Target[]
  fallbacks?: string[]
}) {
  const excluded: Array<RouteReference & { reason: ExclusionReason }> = []
  const reject = (route: RouteReference, reason: ExclusionReason) => { excluded.push({ ...route, reason }) }
  const duplicate = (route: RouteReference) => reject(route, "duplicate")
  const keyOf = (route: RouteCandidate) => route.key
  function candidate(provider: ProviderInfo, model: string, source: RouteSource, via?: string): RouteCandidate {
    return {
      key: JSON.stringify([provider.channelName, model]), provider: provider.channelName, type: provider.type,
      model, source, via, modelKnown: hasModel(provider, model),
    }
  }
  function resolveTarget(target: Target, source: RouteSource, via?: string, requireListedModel = false) {
    const provider = findProvider(providers, target.provider)
    const ref = { source, provider: provider?.channelName ?? target.provider, model: target.model, via }
    if (!target.provider || !target.model) return reject(ref, "no_target")
    if (!provider) return reject(ref, "unknown_provider")
    if (!provider.enabled) return reject(ref, "disabled_provider")
    if (provider.type !== requestType) return reject(ref, "incompatible")
    const route = candidate(provider, target.model, source, via)
    if (requireListedModel && !route.modelKnown) return reject(ref, "unknown_model")
    return route
  }
  function resolveAlias(targets: Target[], source: "alias" | "custom", via?: string) {
    if (!targets.length) reject({ source, via }, "no_target")
    // Alias targets may use unlisted models; channel:model fallbacks must be listed.
    return uniqueInOrder(targets.flatMap((target) => {
      const route = resolveTarget(target, source, via)
      return route ? [route] : []
    }), keyOf, duplicate)
  }

  const savedAlias = aliases.find((alias) => alias.alias === requestModel)
  const targets = savedAlias?.enabled === false ? undefined : draftTargets?.map(({ provider, model }) => ({
    provider: provider.trim(), model: model.trim(),
  })) ?? (savedAlias ? aliasTargets(savedAlias) : undefined)
  if (savedAlias?.enabled === false) reject({ source: "alias", via: requestModel }, "disabled_alias")

  const orderedProviders = sortProvidersByRoutingPriority(providers)
  const directRoutes = orderedProviders.filter((provider) => hasModel(provider, requestModel)).flatMap((provider) => {
    const route = candidate(provider, requestModel, "model")
    if (provider.type !== requestType) return []
    if (!provider.enabled) reject(route, "disabled_provider")
    else if (provider.routingVisibility === "explicit_only") reject(route, "explicit_only")
    else return [route]
    return []
  })
  const coveredRoutes = targets ? directRoutes : []
  coveredRoutes.forEach((route) => reject(route, "alias_override"))
  const [primary, ...remaining] = targets ? resolveAlias(targets, "alias") : directRoutes

  const customFallbacks = fallbacks ?? policy?.customModelFallbacks.find((rule) => rule.model === requestModel.trim())?.fallbacks ?? []
  const customRoutes = uniqueInOrder(customFallbacks, (value) => value, (via) => duplicate({ source: "custom", via }))
    .flatMap((token) => {
      const alias = token === requestModel ? savedAlias : aliases.find((entry) => entry.alias === token)
      const fallbackTargets = token === requestModel ? targets : alias?.enabled ? aliasTargets(alias) : undefined
      if (fallbackTargets) {
        const routes = resolveAlias(fallbackTargets, "custom", token)
        if (routes.length) return routes
      }

      const explicit = splitTarget(token)
      if (!explicit) {
        if (alias?.enabled === false) reject({ source: "custom", via: token }, "disabled_alias")
        else if (!fallbackTargets) reject({ source: "custom", via: token }, token.includes(":") ? "no_target" : "unknown_alias")
        return []
      }
      const listed = resolveTarget(explicit, "custom", token, true)
      // The gateway first validates the listed model, then resolves the channel name again as an explicit target.
      const route = listed && resolveTarget(listed, "custom", token)
      return route ? [route] : []
    })

  const requestMode = !!policy?.enabled && policy.smartFailover && policy.smartBudgetMode === "request"
  const switchBudget = requestMode ? policy.maxTotalAttempts - 1 : policy?.enabled ? policy.maxFallbackAttempts : 0
  const aliasBackups = targets ? remaining : []
  let fallbackCandidates: RouteCandidate[] = []
  if (primary && policy?.enabled && switchBudget > 0) {
    const siteRoutes = policy.modelFallbackMode === "any_model"
      ? orderedProviders.filter((provider) => provider.enabled && provider.type === requestType && provider.routingVisibility !== "explicit_only")
        .flatMap((provider) => provider.models.map(({ model }) => candidate(provider, model, "any_model")))
      // In same_model mode the alias group is already covered by primary and aliasBackups.
      : policy.modelFallbackMode === "same_model" && !targets ? remaining : []
    fallbackCandidates = orderFallbackRoutes(primary, aliasBackups, customRoutes, siteRoutes, keyOf, duplicate)
  } else {
    const reason = !primary ? "no_primary" : !policy?.enabled ? "failover_disabled" : "switch_budget"
    for (const route of [...remaining, ...customRoutes]) reject(route, reason)
  }

  const switchLimit = Math.min(fallbackCandidates.length, switchBudget)
  const maxTotalAttempts = policy?.enabled && policy.smartFailover ? policy.maxTotalAttempts : undefined
  const maxSwitches = maxTotalAttempts === undefined ? switchLimit : Math.min(switchLimit, Math.max(0, maxTotalAttempts - 1))
  const channelLimit = requestMode ? policy.smartChannelRetries ?? policy.retryAttempts : policy?.enabled ? policy.retryAttempts : 0
  const attemptsNeeded = primary ? (switchLimit + 1) * (1 + channelLimit) : 0
  return { primary, fallbackCandidates, coveredRoutes, excluded, switchBudget, maxSwitches, maxTotalAttempts, attemptsNeeded, requestMode, channelLimit }
}
