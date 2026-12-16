import { GeekBadge } from "./geek-badge"
import React, { useCallback, useEffect, useMemo, useState } from "react"
import { ArrowRight, GitFork, Loader2, MapIcon, Plus, RefreshCw, RotateCcw, Save, Trash2, TriangleAlert, X } from "lucide-react"
import { useTranslation } from "react-i18next"

import { cn } from "@/lib/utils"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { StatusBadge, TestStatusButton } from "@/components/patterns"

import { Checkbox } from "@/components/ui/checkbox"

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty"
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import {
  createModelAlias,
  deleteModelAlias,
  fetchGatewayFailoverPolicy,
  fetchModelAliases,
  fetchUsageStats,
  fetchProviders,
  testProvider,
  toggleModelAlias,
  updateGatewayFailoverPolicy,
  updateModelAlias,
} from "@/features/dashboard/api"
import type { GatewayFailoverPolicyPayload, ModelAlias, ModelFallbackMode, ProviderInfo } from "@/features/dashboard/types"
import type { TestProviderResult } from "@/features/dashboard/api"
import type { RouteTab } from "@/features/dashboard/hooks/use-hash-route"

import { attachMenu, format, issues, findProvider, getAliasTargets, type Target } from "./route-helper"
import { getPrices, takeRouteDraft } from "./price-client"
import { draftTargets, targetKey } from "./route-import"
import { RouteRankingTools } from "./route-ranking"
import { attemptBudget } from "./attempt-budget"
import { parseRetryDraft, retryDraft, type RetryDraft } from "./smart-retry-fields"
import { RelaySettings } from "./relay-settings"
import { RouteDiagnostics } from "./route-diagnostics"
import { RouteTools } from "./route-tools"
import { RouteInfo } from "./route-info"
import { buildRoutePlan, previewRouteDraft, routePriceIndex } from "./route-chain-model"
import { RouteChain } from "./route-chain"
import { moveTarget, updateRule } from "./route-draft"
import { BatchTargets, ChannelStats, InlineFallback, ModelAvailability, PriceHelp, RowActions, TargetPrice } from "./route-editor-tools"
import type { ConsoleStatsBucket } from "../types"
import type { GatewayFailoverPolicy } from "../types"

const EMPTY_FORM = {
  alias: "",
  targets: [] as RouteTargetDraft[],
  description: "",
  visible: true,
  returnRealModel: false,
}

type RouteTargetDraft = {
  id: string
  provider: string
  model: string
}

function createTargetDraft(provider = "", model = ""): RouteTargetDraft {
  return {
    id: typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`,
    provider,
    model,
  }
}

type FailoverFormState = {
  recovery: GatewayFailoverPolicy
  retryDraft: RetryDraft
  enabled: boolean
  retryAttempts: string
  modelFallbackMode: ModelFallbackMode
  maxFallbackAttempts: string
  customModelFallbacks: Array<{ model: string; fallbacksText: string }>
  retryOnTimeout: boolean
  retryOnNetworkError: boolean
  retryOn429: boolean
  retryOn5xx: boolean
}

type RouteMapRoute = {
  key: string
  provider: string
  type: ProviderInfo["type"]
  model: string
  source: "alias" | "model" | "custom" | "any_model"
  modelKnown: boolean
}

type RouteMapEntry = {
  requestModel: string
  requestType: ProviderInfo["type"]
  kind: "alias" | "model" | "alias_override"
  primaryRoutes: RouteMapRoute[]
  fallbackRoutes: RouteMapRoute[]
  hiddenRoutes: RouteMapRoute[]
}

function getProviderRef(provider: ProviderInfo): string {
  return provider.providerUuid || provider.channelName
}

function aliasDraft(alias: ModelAlias | null, targets: Target[]) {
  return {
    alias: alias?.alias ?? "",
    targets: targets.map(target => createTargetDraft(target.provider, target.model)),
    description: alias?.description ?? "",
    visible: alias?.visible ?? true,
    returnRealModel: alias?.returnRealModel === true,
  }
}

type RoutePrices = ReturnType<typeof routePriceIndex> | "loading" | "error"

function buildRouteMapEntries(
  aliases: ModelAlias[],
  providers: ProviderInfo[],
  policy: GatewayFailoverPolicyPayload | null,
): RouteMapEntry[] {
  const allRequestModels = new Map<string, { model: string; type: ProviderInfo["type"] }>()
  for (const p of providers) {
    if (!p.enabled || p.routingVisibility !== "direct") continue
    for (const m of p.models) allRequestModels.set(`${p.type}:${m.model}`, { model: m.model, type: p.type })
  }
  for (const alias of aliases) {
    if (!alias.enabled) continue
    for (const target of getAliasTargets(alias)) {
      const p = findProvider(providers, target.provider)
      if (p?.enabled) allRequestModels.set(`${p.type}:${alias.alias}`, { model: alias.alias, type: p.type })
    }
  }

  return Array.from(allRequestModels.values()).sort((a, b) => {
    const modelSort = a.model.localeCompare(b.model)
    return modelSort !== 0 ? modelSort : a.type.localeCompare(b.type)
  }).map(({ model: requestModel, type: requestType }) => {
    const plan = buildRoutePlan({ requestModel, requestType, aliases, providers, policy })
    const isAlias = aliases.some(a => a.enabled && a.alias === requestModel)
    return {
      requestModel, requestType,
      kind: isAlias ? (plan.coveredRoutes.length ? "alias_override" : "alias") : "model",
      primaryRoutes: plan.primary ? [plan.primary] : [],
      fallbackRoutes: plan.fallbackCandidates.slice(0, plan.maxSwitches),
      hiddenRoutes: plan.coveredRoutes,
    }
  })
}

function toFailoverForm(policy: GatewayFailoverPolicyPayload): FailoverFormState {
  return {
    retryDraft: retryDraft(policy),
    recovery: {
      smartBudgetMode: policy.smartBudgetMode ?? "legacy",
      smartChannelRetries: policy.smartChannelRetries ?? null,
      retryInitialMs: policy.retryInitialMs ?? 1000, retryMaxMs: policy.retryMaxMs ?? 15000,
      enabled: policy.enabled, retryAttempts: policy.retryAttempts, maxFallbackAttempts: policy.maxFallbackAttempts,
      modelFallbackMode: policy.modelFallbackMode, customModelFallbacks: policy.customModelFallbacks,
      retryOnTimeout: policy.retryOnTimeout, retryOnNetworkError: policy.retryOnNetworkError,
      retryOnStatusCodes: policy.retryOnStatusCodes, retryOnStatusRanges: policy.retryOnStatusRanges,
      smartFailover: policy.smartFailover ?? false, maxTotalAttempts: policy.maxTotalAttempts ?? 8,
      firstProgressTimeoutMs: policy.firstProgressTimeoutMs ?? 45000, totalTimeoutMs: policy.totalTimeoutMs ?? 120000,
      defaultErrorAction: policy.defaultErrorAction ?? "system",
      errorActions: policy.errorActions ?? {}, customErrorRules: policy.customErrorRules ?? [],
    },
    enabled: policy.enabled,
    retryAttempts: String(policy.retryAttempts),
    modelFallbackMode: policy.modelFallbackMode,
    maxFallbackAttempts: String(policy.maxFallbackAttempts),
    customModelFallbacks: policy.customModelFallbacks.map((rule) => ({
      model: rule.model,
      fallbacksText: rule.fallbacks.join("\n"),
    })),
    retryOnTimeout: policy.retryOnTimeout,
    retryOnNetworkError: policy.retryOnNetworkError,
    retryOn429: policy.retryOnStatusCodes.includes(429),
    retryOn5xx: policy.retryOnStatusRanges.includes("5xx"),
  }
}

function parseBoundedInteger(value: string, label: string, limit: { min: number; max: number }, t: (key: string, options?: Record<string, unknown>) => string): number {
  const trimmed = value.trim()
  if (!trimmed) throw new Error(t("routes.failoverValidationRequired", { label }))
  const parsed = Number(trimmed)
  if (!Number.isInteger(parsed)) throw new Error(t("routes.failoverValidationNumber", { label }))
  if (parsed < limit.min || parsed > limit.max) {
    throw new Error(t("routes.failoverValidationRange", { label, min: limit.min, max: limit.max }))
  }
  return parsed
}

function parseCustomModelFallbacks(
  rules: FailoverFormState["customModelFallbacks"],
  limits: GatewayFailoverPolicyPayload["limits"],
  t: (key: string, options?: Record<string, unknown>) => string,
) {
  const normalized = rules
    .map((rule) => ({
      model: rule.model.trim(),
      fallbacks: rule.fallbacksText
        .split(/[\n,]/)
        .map((item) => item.trim())
        .filter(Boolean),
    }))
    .filter((rule) => rule.model || rule.fallbacks.length > 0)

  if (normalized.length > limits.customModelFallbackRules.max) {
    throw new Error(t("routes.failoverCustomValidationRuleCount", { max: limits.customModelFallbackRules.max }))
  }

  return normalized.map((rule, index) => {
    if (!rule.model) {
      throw new Error(t("routes.failoverCustomValidationModelRequired", { index: index + 1 }))
    }
    const fallbacks = Array.from(new Set(rule.fallbacks))
    if (fallbacks.length < limits.customModelFallbacksPerRule.min) {
      throw new Error(t("routes.failoverCustomValidationFallbackRequired", { model: rule.model }))
    }
    if (fallbacks.length > limits.customModelFallbacksPerRule.max) {
      throw new Error(t("routes.failoverCustomValidationFallbackCount", { model: rule.model, max: limits.customModelFallbacksPerRule.max }))
    }
    return { model: rule.model, fallbacks }
  })
}

function FailoverTriggerCheckbox({
  id,
  label,
  checked,
  onChange,
}: {
  id: string
  label: string
  checked: boolean
  onChange: (checked: boolean) => void
}) {
  return (
    <label htmlFor={id} className="flex items-center gap-2 text-sm text-foreground">
      <Checkbox id={id} checked={checked} onCheckedChange={(value) => onChange(value === true)} />
      {label}
    </label>
  )
}

function AliasForm({
  draft,
  providers,
  stats, prices, reloadPrices, copy, onChange, ranking, tools,
}: {
  draft: typeof EMPTY_FORM
  providers: ProviderInfo[]
  ranking: Omit<React.ComponentProps<typeof RouteRankingTools>, "children" | "tools" | "targets" | "providers">
  tools: React.ReactNode
  stats: Map<string, ConsoleStatsBucket>
  prices: RoutePrices
  reloadPrices: () => void
  copy: (targets: Target[]) => void
  onChange: (patch: Partial<typeof EMPTY_FORM>) => void
}) {
  const { t, i18n } = useTranslation()
  const en = i18n.language.startsWith("en")
  const targets = draft.targets.length > 0 ? draft.targets : [createTargetDraft()]
  const updateTarget = (id: string, patch: Partial<RouteTargetDraft>) => {
    onChange({
      targets: targets.map((target) => target.id === id ? { ...target, ...patch } : target),
    })
  }
  const removeTarget = (id: string) => {
    if (targets.length <= 1) return
    onChange({ targets: targets.filter((target) => target.id !== id) })
  }

  return (
    <FieldGroup className="gap-4">
      <Field>
        <FieldLabel>{t("routes.aliasLabel")}</FieldLabel>
        <FieldDescription>
          {t("routes.aliasHint")}
        </FieldDescription>
        <Input
          placeholder="Auto"
          value={draft.alias}
          onChange={(e) => onChange({ alias: e.target.value })}
        />
      </Field>
      <RouteRankingTools key={ranking.alias?.id ?? 'new'} {...ranking} providers={providers}
        targets={draftTargets(targets, providers)} tools={tools}>
        <div className="flex items-center justify-between gap-2">
          <p className="text-[11px] leading-4 text-muted-foreground">{t("routes.routeTargetsHint")}</p>
          <Button type="button" variant="outline" size="xs" onClick={() => onChange({ targets: [...targets, createTargetDraft()] })}>
            <Plus data-icon="inline-start" />
            {t("routes.routeTargetAdd")}
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-x-2 text-[11px] text-muted-foreground">
          <span className="inline-flex items-center">{en ? 'Channel · 24h success / mean time' : '渠道 · 近 24 小时成功率 / 平均耗时'}<RouteInfo topic="metrics" label={en ? 'Channel statistics' : '渠道统计'} /></span>
          <span className="inline-flex items-center">{en ? 'Effective price' : '实际价格'}<PriceHelp /></span>
          <Button type="button" variant="ghost" size="xs" disabled={prices === "loading"} onClick={reloadPrices}>
            <RefreshCw className={prices === "loading" ? "animate-spin" : undefined} />
            {prices === "loading" ? (en ? "Loading prices…" : "正在读取价格…") : (en ? "Reload prices" : "重读价格")}
          </Button>
        </div>
        {prices === "error" && <p role="alert" className="text-xs text-destructive">{en ? 'Could not load prices. You can still edit static targets.' : '价格读取失败，仍可编辑静态目标。'}</p>}
        <div data-target-list className="grid min-w-0 gap-2">
          {targets.map((target, index) => {
            const selectedProvider = findProvider(providers, target.provider)
            const availableModels = selectedProvider?.models ?? []
            const uuid = selectedProvider?.providerUuid || target.provider
            const modelPrice = typeof prices !== 'string' ? prices.models.get(targetKey({ provider: uuid, model: target.model })) : undefined

            return (
              <div key={target.id} data-target-row className="relative min-w-0 rounded-lg data-[drop]:ring-2 data-[drop]:ring-primary/50">
                <div className="rounded-lg border border-border/70 bg-card px-2.5 pb-2 data-[dragging]:relative data-[dragging]:z-10 data-[dragging]:shadow-lg data-[dragging]:ring-1 data-[dragging]:ring-primary/40">
                <div className="flex items-center gap-1">
                  <RowActions index={index} count={targets.length} copy={() => copy([target])} remove={() => removeTarget(target.id)} move={to => onChange({ targets: moveTarget(targets, index, to) })} />
                </div>
                <div className="grid min-w-0 gap-2 sm:grid-cols-2 [&_[data-slot=select-trigger]]:w-full [&_[data-slot=select-trigger]]:min-w-0 [&_[data-slot=select-value]]:truncate">
                <Select value={selectedProvider ? getProviderRef(selectedProvider) : target.provider} onValueChange={(value) => updateTarget(target.id, { provider: value, model: "" })}>
                  <SelectTrigger>
                    <SelectValue placeholder={t("routes.selectProvider")}>{selectedProvider?.channelName}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {providers.map((p) => (
                        <SelectItem key={getProviderRef(p)} value={getProviderRef(p)} textValue={p.channelName}>
                          <span className="grid min-w-0 max-w-[min(24rem,75vw)] gap-0.5">
                          <span className="flex flex-wrap items-center gap-2 wrap-anywhere">
                            {p.channelName}
                            <Badge variant={p.routingVisibility === "explicit_only" ? "outline" : "secondary"} className="text-xs">
                              {p.routingVisibility === "explicit_only" ? t("routes.providerExplicitOnly") : t("routes.providerDirect")}
                            </Badge>
                            {!p.enabled && <Badge variant="secondary" className="text-xs">{t("common.disabled")}</Badge>}
                          </span>
                          {p.remark && <span className="text-xs whitespace-pre-line wrap-anywhere text-muted-foreground">{p.remark}</span>}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
                <Select value={target.model} onValueChange={(value) => updateTarget(target.id, { model: value })} disabled={!target.provider || availableModels.length === 0}>
                  <SelectTrigger>
                    <SelectValue placeholder={!target.provider ? t("routes.selectFirstProvider") : availableModels.length === 0 ? t("routes.noProviderModels") : t("routes.selectTargetModel")} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {availableModels.map((m) => (
                        <SelectItem key={m.model} value={m.model}>{m.model}</SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
                </div>
                {selectedProvider && <div className="mt-1.5 flex flex-wrap items-center gap-x-3 text-[11px] leading-4 text-muted-foreground [&_span]:text-[length:inherit] [&_span]:leading-[inherit]">
                  {selectedProvider.remark && <span className="w-full truncate" title={selectedProvider.remark}>{selectedProvider.remark}</span>}
                  <span className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                    {selectedProvider.type === 'openai' ? 'OpenAI' : 'Anthropic'}
                    <ChannelStats provider={selectedProvider} stats={stats.get(selectedProvider.channelName)} />
                  </span>
                  {modelPrice && <ModelAvailability row={modelPrice} />}
                  {typeof prices !== 'string' && <TargetPrice channel={prices.channels.get(uuid)} row={modelPrice} />}
                </div>}
                {target.provider && !selectedProvider && <p className="text-xs text-destructive">{en ? 'Missing channel' : '渠道不存在'} · {target.provider}</p>}
                {target.model && selectedProvider && !availableModels.some(m => m.model === target.model) && <p className="text-xs text-destructive">{en ? 'Unlisted model' : '未声明模型'} · {target.model}</p>}
                </div>
              </div>
            )
          })}
        </div>
      </RouteRankingTools>
      <Field>
        <label className="flex items-center gap-2 text-sm text-foreground">
          <Checkbox checked={draft.visible} onCheckedChange={(value) => onChange({ visible: value === true })} />
          {t("routes.visibleToClients")}
        </label>
        <FieldDescription>{t("routes.visibleToClientsHint")}</FieldDescription>
      </Field>
      <Field>
        <label className="flex items-center gap-2 text-sm text-foreground">
          <Checkbox checked={draft.returnRealModel} onCheckedChange={(value) => onChange({ returnRealModel: value === true })} />
          {t("routes.returnRealModel")}
        </label>
        <FieldDescription>{t("routes.returnRealModelHint")}</FieldDescription>
      </Field>
      <Field>
        <FieldLabel>{t("routes.notesLabel")}</FieldLabel>
        <Input
          placeholder={t("routes.notesPlaceholder")}
          value={draft.description}
          onChange={(e) => onChange({ description: e.target.value })}
        />
      </Field>
    </FieldGroup>
  )
}

function AliasStatus({
  alias,
  providers,
}: {
  alias: ModelAlias
  providers: ProviderInfo[]
}) {
  const { t } = useTranslation()
  const targets = alias.targets?.length ? alias.targets : [{ provider: alias.provider, model: alias.model }]
  const missingProvider = targets.find((target) => !(providers.find((p) => p.providerUuid === target.provider) ?? providers.find((p) => p.channelName === target.provider)))
  const providerLabel = missingProvider?.provider ?? alias.provider
  if (missingProvider) {
    return (
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <Badge variant="destructive" className="gap-1 text-xs">
              <TriangleAlert className="h-3 w-3" />
              {t("providers.providerNotExist")}
            </Badge>
          </TooltipTrigger>
          <TooltipContent>
            {t("providers.providerDeletedHint", { name: providerLabel })}
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    )
  }
  const missingModel = targets.find((target) => {
    const provider = providers.find((p) => p.providerUuid === target.provider) ?? providers.find((p) => p.channelName === target.provider)
    return provider && !provider.models.some((m) => m.model === target.model)
  })
  if (missingModel) {
    const provider = providers.find((p) => p.providerUuid === missingModel.provider) ?? providers.find((p) => p.channelName === missingModel.provider)
    return (
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <Badge variant="outline" className="gap-1 border-yellow-500 text-xs text-yellow-600 dark:text-yellow-400">
              <TriangleAlert className="h-3 w-3" />
              {t("providers.modelRemoved")}
            </Badge>
          </TooltipTrigger>
          <TooltipContent>
            {t("providers.modelRemovedHint", { model: missingModel.model, provider: provider?.channelName ?? missingModel.provider })}
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    )
  }
  const disabledProvider = targets.map((target) => providers.find((p) => p.providerUuid === target.provider) ?? providers.find((p) => p.channelName === target.provider)).find((provider) => provider && !provider.enabled)
  if (disabledProvider) {
    return (
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <Badge variant="secondary" className="text-xs">{t("providers.providerDisabled")}</Badge>
          </TooltipTrigger>
          <TooltipContent>{t("providers.providerDisabledHint", { name: disabledProvider.channelName })}</TooltipContent>
        </Tooltip>
      </TooltipProvider>
    )
  }
  return null
}

function RouteMapRouteList({ routes, emptyLabel }: { routes: RouteMapRoute[]; emptyLabel: string }) {
  const { t } = useTranslation()

  if (routes.length === 0) {
    return <span className="text-xs text-muted-foreground">{emptyLabel}</span>
  }

  return (
    <div className="flex flex-wrap gap-1.5">
      {routes.map((route, index) => (
        <Badge key={`${route.key}:${index}`} variant="outline" className="gap-1.5 font-normal">
          <span className="font-mono text-xs font-medium text-foreground">{route.provider}</span>
          <span className="text-muted-foreground">/</span>
          <span className="font-mono text-xs text-foreground">{route.model}</span>
          <span className="text-muted-foreground">·</span>
          <span className="text-muted-foreground">{route.type}</span>
          <span className="text-muted-foreground">·</span>
          <span className="text-muted-foreground">
            {route.source === "alias"
              ? t("routes.routeMapSourceAlias")
              : route.source === "custom"
                ? t("routes.routeMapSourceCustom")
                : route.source === "any_model"
                  ? t("routes.routeMapSourceAnyModel")
                  : t("routes.routeMapSourceModel")}
          </span>
          {!route.modelKnown ? <span className="text-amber-600 dark:text-amber-300">· {t("routes.routeMapModelNotListed")}</span> : null}
        </Badge>
      ))}
    </div>
  )
}

function GlobalFailoverEditor({
  hasPool,
  failoverForm,
  failoverPolicy,
  setFailoverForm,
  savingFailover,
  handleFailoverSave,
  failoverError,
  failoverFeedback,
  failoverModeLabel,
}: {
  hasPool: boolean
  failoverForm: FailoverFormState
  failoverPolicy: GatewayFailoverPolicyPayload
  setFailoverForm: (fn: (prev: FailoverFormState | null) => FailoverFormState | null) => void
  savingFailover: boolean
  handleFailoverSave: () => Promise<void>
  failoverError: string
  failoverFeedback: string
  failoverModeLabel: string
  i18nLanguage: string
}) {
  const { t, i18n } = useTranslation()
  const requestMode = failoverForm.recovery.smartFailover && failoverForm.recovery.smartBudgetMode === "request"
  return (
    <>
      <div className="flex flex-wrap items-center gap-2.5 border-b border-border px-4 sm:px-7 py-4">
        <span className="text-[15px] font-extrabold">{t("routes.failoverGlobalTitle")}</span><RouteInfo topic="global" label={t("routes.failoverGlobalTitle")} />
        <span className="rounded-md bg-accent px-2 py-0.5 text-[10.5px] font-semibold text-accent-foreground">
          {t("routes.failoverGlobalChip")}
        </span>
        <span
          className="ml-auto text-[12px] font-semibold"
          style={{ color: failoverForm.enabled ? "var(--lrs-success)" : "var(--lrs-faint)" }}
        >
          {failoverForm.enabled ? t("common.enabled") : t("common.disabled")}
        </span>
      </div>

      <div className="flex-1 overflow-auto px-4 sm:px-7 py-6">
        {/* 匹配顺序说明 */}
        <div className="mb-6 rounded-lg border border-border/60 bg-accent/20 p-4">
          <div className="mb-3 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            {t("routes.failoverMatchOrderTitle")}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent text-[11px] font-bold text-muted-foreground">
              1
            </div>
            <span className="text-[13px]">{t("routes.failoverMatchOrderStep1")}</span>
            <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground/60" />
            <div
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[11px] font-bold text-white"
              style={{ background: "var(--primary)" }}
            >
              2
            </div>
            <span className="text-[13px] font-semibold">{t("routes.failoverMatchOrderStep2")}</span>
          </div>
          <p className="mt-3 text-[12px] text-muted-foreground">{t("routes.failoverMatchOrderHint")}</p>
        </div>

        <FieldGroup className="gap-5">
          <Field>
            <div className="flex items-center gap-3">
              <Switch
                checked={failoverForm.enabled}
                onCheckedChange={(checked) => setFailoverForm((c) => c ? { ...c, enabled: checked } : c)}
              />
              <FieldLabel className="!mb-0">{t("routes.failoverEnabled")}</FieldLabel>
            </div>
            <FieldDescription>{t("routes.failoverEnabledHint")}</FieldDescription>
          </Field>

          <Field>
            <div className="flex items-center gap-1"><FieldLabel>{t("routes.failoverMode")}</FieldLabel><RouteInfo topic="mode" label={t("routes.failoverMode")} /></div>
            <FieldDescription>
              {t("routes.failoverCurrentMode")}: <span className="font-semibold text-foreground">{failoverModeLabel}</span>
            </FieldDescription>
            <Select
              value={failoverForm.modelFallbackMode}
              onValueChange={(v) => setFailoverForm((c) => c ? { ...c, modelFallbackMode: v as ModelFallbackMode } : c)}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value="disabled">{t("routes.failoverModeDisabled")}</SelectItem>
                  <SelectItem value="same_model">{t("routes.failoverModeSameModel")}</SelectItem>
                  <SelectItem value="any_model">{t("routes.failoverModeAnyModel")}</SelectItem>
                </SelectGroup>
              </SelectContent>
            </Select>
          </Field>

          <Field>
            {!requestMode && <FieldLabel>{t("routes.failoverRetryRow")}</FieldLabel>}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <div className="mb-1 flex items-center text-[12px] text-muted-foreground">{t("routes.failoverRetryAttempts")}<RouteInfo topic="retry" label={t("routes.failoverRetryAttempts")} /></div>
                <Input
                  type="number"
                  className="font-mono"
                  aria-label={t("routes.failoverRetryAttempts")}
                  min={failoverPolicy.limits.retryAttempts.min}
                  max={failoverPolicy.limits.retryAttempts.max}
                  value={failoverForm.retryAttempts}
                  onChange={(e) => setFailoverForm((c) => c ? { ...c, retryAttempts: e.target.value } : c)}
                />
                <div className="mt-1 text-[11px] text-muted-foreground">
                  {t("routes.failoverRangeHint", { min: failoverPolicy.limits.retryAttempts.min, max: failoverPolicy.limits.retryAttempts.max })}
                </div>
              </div>
              {requestMode ? (
                <p className="self-center text-xs text-muted-foreground">
                  {failoverForm.retryDraft.channel === null
                    ? (i18n.language.startsWith("en") ? "Inherited by smart retries." : "智能模式正在继承此值。")
                    : (i18n.language.startsWith("en") ? "Overridden by smart retries below." : "智能模式使用下方单渠道设置。")}
                </p>
              ) : <div>
                <div className="mb-1 flex items-center text-[12px] text-muted-foreground">{t("routes.failoverMaxFallbackAttempts")}<RouteInfo topic="switches" label={t("routes.failoverMaxFallbackAttempts")} /></div>
                <Input
                  type="number"
                  className="font-mono"
                  aria-label={t("routes.failoverMaxFallbackAttempts")}
                  min={failoverPolicy.limits.maxFallbackAttempts.min}
                  max={failoverPolicy.limits.maxFallbackAttempts.max}
                  value={failoverForm.maxFallbackAttempts}
                  onChange={(e) => setFailoverForm((c) => c ? { ...c, maxFallbackAttempts: e.target.value } : c)}
                />
                <div className="mt-1 text-[11px] text-muted-foreground">
                  {t("routes.failoverRangeHint", { min: failoverPolicy.limits.maxFallbackAttempts.min, max: failoverPolicy.limits.maxFallbackAttempts.max })}
                </div>
              </div>}
            </div>
          </Field>

          <Field>
            <div className="flex items-center gap-1"><FieldLabel>{t("routes.failoverTriggers")}</FieldLabel><RouteInfo topic="triggers" label={t("routes.failoverTriggers")} /></div>
            <FieldDescription>{t("routes.failoverTriggersHint")}</FieldDescription>
            <div className="grid grid-cols-2 gap-y-2.5">
              <FailoverTriggerCheckbox
                id="g-retryOnTimeout"
                label={t("routes.failoverTriggerTimeout")}
                checked={failoverForm.retryOnTimeout}
                onChange={(v) => setFailoverForm((c) => c ? { ...c, retryOnTimeout: v } : c)}
              />
              <FailoverTriggerCheckbox
                id="g-retryOnNetworkError"
                label={t("routes.failoverTriggerNetwork")}
                checked={failoverForm.retryOnNetworkError}
                onChange={(v) => setFailoverForm((c) => c ? { ...c, retryOnNetworkError: v } : c)}
              />
              <FailoverTriggerCheckbox
                id="g-retryOn429"
                label={t("routes.failoverTrigger429")}
                checked={failoverForm.retryOn429}
                onChange={(v) => setFailoverForm((c) => c ? { ...c, retryOn429: v } : c)}
              />
              <FailoverTriggerCheckbox
                id="g-retryOn5xx"
                label={t("routes.failoverTrigger5xx")}
                checked={failoverForm.retryOn5xx}
                onChange={(v) => setFailoverForm((c) => c ? { ...c, retryOn5xx: v } : c)}
              />
            </div>
          </Field>
        </FieldGroup>

        <RelaySettings
          policy={{ ...failoverForm.recovery, enabled: failoverForm.enabled }}
          inherited={failoverForm.retryAttempts} hasPool={hasPool}
          draft={failoverForm.retryDraft}
          changeDraft={patch => setFailoverForm(prev => prev ? { ...prev, retryDraft: { ...prev.retryDraft, ...patch } } : prev)}
          budget={attemptBudget(failoverForm.retryAttempts, failoverForm.maxFallbackAttempts, failoverPolicy.limits, hasPool)}
          onChange={(patch) => setFailoverForm((prev) => {
            if (!prev) return prev
            const recovery = { ...prev.recovery, ...patch }
            if (patch.smartFailover && failoverPolicy.updatedAt === null) recovery.smartBudgetMode = "request"
            if (requestMode && (patch.smartBudgetMode === "legacy" || patch.smartFailover === false)) {
              Object.assign(recovery, parseRetryDraft(prev.retryDraft) ?? {})
            }
            return { ...prev, recovery, retryDraft: patch.maxTotalAttempts === undefined ? prev.retryDraft : { ...prev.retryDraft, total: String(patch.maxTotalAttempts - 1) } }
          })} />

        {/* 两种写法 hint */}
        <div className="mt-6 rounded-lg border border-border/60 bg-muted/30 p-4">
          <div className="mb-2.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            {t("routes.failoverChainSyntaxTitle")}
          </div>
          <div className="space-y-1.5">
            <div className="flex items-baseline gap-2.5">
              <code className="rounded bg-accent px-2 py-0.5 font-mono text-[12px] text-foreground">mini</code>
              <span className="text-[12px] text-muted-foreground">{t("routes.failoverChainSyntaxAliasHint")}</span>
            </div>
            <div className="flex items-baseline gap-2.5">
              <code className="rounded bg-accent px-2 py-0.5 font-mono text-[12px] text-foreground">backup:gpt-4o-mini</code>
              <span className="text-[12px] text-muted-foreground">{t("routes.failoverChainSyntaxChannelHint")}</span>
            </div>
          </div>
        </div>
      </div>

      <div className="sticky bottom-0 z-10 flex flex-wrap items-center gap-3 border-t border-border bg-card px-4 sm:px-7 py-3">
        {failoverError ? <p className="text-sm text-destructive">{failoverError}</p> : null}
        {failoverFeedback ? <span className="text-[12px] text-muted-foreground">{failoverFeedback}</span> : null}
        <Button
          type="button"
          className="ml-auto"
          size="sm"
          onClick={handleFailoverSave}
          disabled={savingFailover}
        >
          {savingFailover ? <Loader2 data-icon="inline-start" className="animate-spin" /> : <Save data-icon="inline-start" />}
          {savingFailover ? t("common.saving") : t("routes.failoverSaveGlobal")}
        </Button>
      </div>
    </>
  )
}

function CustomFallbackEditor({
  aliases,
  providers,
  index,
  rule,
  updateCustomFallbackRule,
  removeCustomFallbackRule,
  savingFailover,
  handleFailoverSave,
  failoverError,
  failoverFeedback,
}: {
  aliases: ModelAlias[]
  providers: ProviderInfo[]
  index: number
  rule: { model: string; fallbacksText: string } | undefined
  updateCustomFallbackRule: (index: number, patch: Partial<{ model: string; fallbacksText: string }>) => void
  removeCustomFallbackRule: (idx: number) => void
  savingFailover: boolean
  handleFailoverSave: () => Promise<void>
  failoverError: string
  failoverFeedback: string
}) {
  const { t, i18n } = useTranslation()
  const english = i18n.language.startsWith("en")
  const textarea = React.useRef<HTMLTextAreaElement>(null)
  const insert = React.useEffectEvent((fallbacksText: string) => updateCustomFallbackRule(index, { fallbacksText }))
  useEffect(() => {
    if (textarea.current) return attachMenu(textarea.current, providers, (value) => insert(value), english, aliases, rule?.model)
  }, [providers, aliases, index, english, rule?.model])
  if (!rule) return null
  return (
    <>
      <div className="flex flex-wrap items-center gap-2.5 border-b border-border px-4 sm:px-7 py-4">
        <span className="text-[15px] font-extrabold">{t("routes.failoverCustomRuleTitle")}</span><RouteInfo topic="custom" label={t("routes.failoverCustomRuleTitle")} />
        <span className="font-mono text-[11px] text-muted-foreground">{rule.model || `${english ? "Rule" : "规则"} ${index + 1}`}</span>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="ml-auto text-destructive hover:text-destructive"
          onClick={() => removeCustomFallbackRule(index)}
        >
          <Trash2 data-icon="inline-start" />
          {t("routes.failoverDeleteRule")}
        </Button>
      </div>

      <div className="flex-1 overflow-auto px-4 sm:px-7 py-6">
        <FieldGroup className="gap-5">
          <Field>
            <FieldLabel>{t("routes.failoverCustomRequestModel")}</FieldLabel>
            <FieldDescription>{t("routes.failoverHelpCustomBody")}</FieldDescription>
            <Input
              className="font-mono"
              placeholder="gpt-4o"
              value={rule.model}
              onChange={(e) => updateCustomFallbackRule(index, { model: e.target.value })}
            />
          </Field>
          <Field>
            <div className="flex items-center gap-1"><FieldLabel>{t("routes.failoverCustomFallbackModels")}</FieldLabel><RouteInfo topic="custom" label={t("routes.failoverCustomFallbackModels")} /></div>
            <FieldDescription>{t("routes.failoverCustomFallbackHint")}</FieldDescription>
            {issues(rule.fallbacksText, providers, english) && <small role="status">{issues(rule.fallbacksText, providers, english)}</small>}
            <Textarea ref={textarea}
              className="font-mono text-sm"
              placeholder={t("routes.failoverCustomFallbackPlaceholder")}
              rows={5}
              value={rule.fallbacksText}
              onChange={(e) => updateCustomFallbackRule(index, { fallbacksText: e.target.value })}
            />
          </Field>
        </FieldGroup>
      </div>

      <div className="sticky bottom-0 z-10 flex flex-wrap items-center gap-3 border-t border-border bg-card px-4 sm:px-7 py-3">
        {failoverError ? <p className="text-sm text-destructive">{failoverError}</p> : null}
        {failoverFeedback ? <span className="text-[12px] text-muted-foreground">{failoverFeedback}</span> : null}
        <Button
          type="button"
          className="ml-auto"
          size="sm"
          onClick={handleFailoverSave}
          disabled={savingFailover}
        >
          {savingFailover ? <Loader2 data-icon="inline-start" className="animate-spin" /> : <Save data-icon="inline-start" />}
          {savingFailover ? t("common.saving") : t("routes.failoverSaveRule")}
        </Button>
      </div>
    </>
  )
}

export function RoutesPage({
  activeTab = "map",
  onTabChange,
  onUnauthorized,
}: {
  activeTab?: RouteTab
  onTabChange?: (tab: RouteTab) => void
  onUnauthorized: () => void
}) {
  const { t, i18n } = useTranslation()
  const [aliases, setAliases] = useState<ModelAlias[] | null>(null)
  const [providers, setProviders] = useState<ProviderInfo[]>([])
  const [failoverPolicy, setFailoverPolicy] = useState<GatewayFailoverPolicyPayload | null>(null)
  const [undo, setUndo] = useState<{ before: FailoverFormState; after: FailoverFormState } | null>(null)
  const [copyStatus, setCopyStatus] = useState("")
  const [stats, setStats] = useState(new Map<string, ConsoleStatsBucket>())
  const [prices, setPrices] = useState<RoutePrices>("loading")
  const [priceRevision, setPriceRevision] = useState(0)
  const readModelDraft = React.useRef(false)
  const loadRevision = React.useRef<symbol | null>(null)
  const [search, setSearch] = useState("")
  const [failoverForm, setFailoverForm] = useState<FailoverFormState | null>(null)
  const [error, setError] = useState("")
  const [failoverError, setFailoverError] = useState("")
  const [failoverFeedback, setFailoverFeedback] = useState("")
  const [loading, setLoading] = useState(false)
  const [savingFailover, setSavingFailover] = useState(false)

  const [dialogOpen, setDialogOpen] = useState(false)
  const [editTarget, setEditTarget] = useState<ModelAlias | null>(null)
  const [creatingAlias, setCreatingAlias] = useState(false)
  const [draft, setDraft] = useState(EMPTY_FORM)
  const [previousTargets, setPreviousTargets] = useState<RouteTargetDraft[] | null>(null)
  const [localRule, setLocalRule] = useState<{model: string; text: string} | null>(null)
  const [ruleMessage, setRuleMessage] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState("")
  const [aliasFeedback, setAliasFeedback] = useState("")
  const [imported, setImported] = useState<{ added: number; skipped: number } | null>(null)

  const [showRule, setShowRule] = useState(false)
  const english = i18n.language.startsWith("en")
  const [selectedRuleIndex, setSelectedRuleIndex] = useState<number | null>(null)

  const [deletingId, setDeletingId] = useState<number | null>(null)
  const [togglingId, setTogglingId] = useState<number | null>(null)
  const [testResults, setTestResults] = useState<Map<number, TestProviderResult | "loading">>(new Map())

  const handleUnauth = useCallback(
    (message: string) => {
      if (message === "unauthorized") {
        onUnauthorized()
        return true
      }
      return false
    },
    [onUnauthorized],
  )

  const load = useCallback(async () => {
    const revision = Symbol()
    loadRevision.current = revision
    try {
      setLoading(true)
      const [aliasData, providerData, failoverData] = await Promise.all([
        fetchModelAliases(),
        fetchProviders(),
        fetchGatewayFailoverPolicy(),
      ])
      if (revision !== loadRevision.current) return
      // Validate the entire snapshot before publishing any part of it to the view.
      if (!Array.isArray(aliasData?.aliases) || !Array.isArray(providerData?.providers)
        || !Array.isArray(failoverData?.customModelFallbacks)
        || !Array.isArray(failoverData.retryOnStatusCodes) || !Array.isArray(failoverData.retryOnStatusRanges)
        || !failoverData.limits?.customModelFallbackRules || !failoverData.limits.customModelFallbacksPerRule
        || !failoverData.limits.retryAttempts || !failoverData.limits.maxFallbackAttempts) {
        throw new Error(i18n.language.startsWith("en")
          ? "Invalid routing data. Check the console API and reload."
          : "路由配置数据不完整，请检查控制台接口后刷新。")
      }
      const form = toFailoverForm(failoverData)
      setAliases(aliasData.aliases)
      setProviders(providerData.providers)
      setFailoverPolicy(failoverData)
      setFailoverForm(form)
      setError("")
      setFailoverError("")
    } catch (err) {
      if (revision !== loadRevision.current) return
      const message = err instanceof Error ? err.message : String(err)
      if (handleUnauth(message)) return
      setError(message)
    } finally {
      if (revision === loadRevision.current) setLoading(false)
    }
  }, [handleUnauth, i18n])

  useEffect(() => {
    void load()
    return () => { loadRevision.current = null }
  }, [load])

  // Consume only after a successful load, never in a double-invoked Strict Mode initializer.
  const receiveDraft = React.useEffectEvent((saved: ModelAlias[]) => {
    try {
      const incoming = takeRouteDraft()
      if (!incoming) return
      const alias = saved.find(a => a.alias === incoming.alias) ?? null
      if (incoming.alias && !alias) {
        setError(english ? 'The selected alias no longer exists. Choose a route again in Models.' : '所选别名已不存在，请回到模型页重新选择。')
        return
      }
      const current = alias ? getAliasTargets(alias) : []
      const preview = previewRouteDraft(providers, current, incoming.targets, 'append')
      if (preview.blocked || !incoming.targets.length) {
        setError(english ? 'The selected channels or models changed. Check the selection in Models.' : '所选渠道或模型已变更，请回到模型页检查。')
        return
      }
      setEditTarget(alias)
      setCreatingAlias(!alias)
      setDraft(aliasDraft(alias, preview.additions.length ? preview.result : current))
      if (alias && preview.additions.length) setPreviousTargets(aliasDraft(alias, current).targets)
      setImported({ added: preview.additions.length, skipped: incoming.targets.length - preview.additions.length })
    } catch {
      setError(english ? 'Could not read the draft from Models.' : '无法读取模型页生成的草稿。')
    }
  })
  useEffect(() => {
    if (activeTab !== 'aliases' || !aliases || readModelDraft.current) return
    readModelDraft.current = true
    receiveDraft(aliases)
  }, [activeTab, aliases])

  const showPrices = activeTab === 'aliases' && aliases !== null
  useEffect(() => {
    if (!showPrices) return
    let live = true
    getPrices().then(data => {
      if (live) setPrices(routePriceIndex(data))
    }).catch(err => {
      if (live && !handleUnauth(err instanceof Error ? err.message : String(err))) setPrices('error')
    })
    return () => { live = false }
  }, [showPrices, providers, priceRevision, handleUnauth])
  function reloadPrices() {
    setPrices('loading')
    setPriceRevision(n => n + 1)
  }
  useEffect(() => {
    if (!providers.length) return
    let live = true
    fetchUsageStats(new URLSearchParams({range: "24h"})).then(data => {
      if (live) setStats(new Map(data.stats.routes.map(row => [row.key, row])))
    }).catch(() => { if (live) setStats(new Map()) })
    return () => { live = false }
  }, [providers])

  const targetChanged = !!editTarget && JSON.stringify(getAliasTargets(editTarget).map(t => [t.provider,t.model])) !== JSON.stringify(draft.targets.map(t => [t.provider,t.model]))
  const filteredAliases = (aliases ?? []).filter(a => {
    const term = search.trim().toLowerCase()
    return !term || a.alias.toLowerCase().includes(term) || getAliasTargets(a).some(target =>
      `${findProvider(providers, target.provider)?.channelName ?? target.provider}:${target.model}`.toLowerCase().includes(term))
  })
  const modelName = draft.alias.trim()
  const savedText = failoverPolicy?.customModelFallbacks.find(r => r.model === modelName)?.fallbacks.join("\n") ?? ""
  const ruleText = localRule?.text ?? savedText
  const previewAliases = (aliases ?? []).map(row => row.id === editTarget?.id ? { ...row, alias: modelName, targets: draft.targets } : row)
  const ruleDirty = !!localRule && (localRule.text !== savedText || localRule.model !== modelName)
  const sameAlias = !!editTarget && editTarget.alias === modelName
  const sharedDirty = !!failoverForm && !!failoverPolicy && JSON.stringify(failoverForm) !== JSON.stringify(toFailoverForm(failoverPolicy))
  const edited = editTarget ? targetChanged || !sameAlias || draft.description !== (editTarget.description ?? "") || draft.visible !== editTarget.visible || draft.returnRealModel !== !!editTarget.returnRealModel : creatingAlias && (!!draft.alias || draft.targets.some(t => t.provider || t.model))
  const confirmDiscard = () => !submitting && !savingFailover && (!(ruleDirty || edited) || window.confirm(english ? "Discard unsaved edits?" : "放弃当前未保存的更改？"))
  function resetEditor() {
    setPreviousTargets(null); setLocalRule(null); setRuleMessage(""); setImported(null)
  }
  function changeTargets(rows: Target[]) {
    setPreviousTargets(draft.targets)
    setDraft({ ...draft, targets: rows.map(row => createTargetDraft(row.provider, row.model)) })
  }
  function cloneRoute(name: string, rows: Target[], settings: boolean, copyRule: boolean) {
    if (!confirmDiscard()) return
    if (copyRule && failoverPolicy?.customModelFallbacks.some(r => r.model === name)) {
      setSubmitError(english ? "A rule already exists for this name." : "新名称已有回退规则，未覆盖。")
      return
    }
    resetEditor()
    setEditTarget(null); setCreatingAlias(true); setSubmitError("")
    setDraft({ ...(settings ? draft : EMPTY_FORM), alias: name, targets: rows.map(row => createTargetDraft(row.provider, row.model)) })
    if (copyRule && ruleText) setLocalRule({ model: name, text: ruleText })
  }
  async function saveInlineRule() {
    if (!sameAlias || (localRule?.model && localRule.model !== modelName) || targetChanged || !failoverPolicy || !ruleDirty || savingFailover || sharedDirty) return
    if (!ruleText.trim() && !window.confirm(english ? "Remove this rule?" : "确认删除这条自定义回退规则？")) return
    try {
      setSavingFailover(true); setRuleMessage("")
      const latest = await fetchGatewayFailoverPolicy()
      if (latest.updatedAt !== failoverPolicy.updatedAt) throw Error(english ? "Rules changed. Refresh before saving." : "策略已被修改，请刷新后再保存。")
      const form = toFailoverForm(latest)
      const rules = updateRule(form.customModelFallbacks, modelName, ruleText)
      const customModelFallbacks = parseCustomModelFallbacks(rules, latest.limits, t)
      const next = await updateGatewayFailoverPolicy({ ...form.recovery, customModelFallbacks })
      setFailoverPolicy(next); setFailoverForm(toFailoverForm(next)); setLocalRule(null); setUndo(null)
      setSelectedRuleIndex(null); setRuleMessage(t("routes.failoverSaved"))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (!handleUnauth(message)) setRuleMessage(message)
    } finally { setSavingFailover(false) }
  }

  const openCreate = () => {
    if (!confirmDiscard() || savingFailover) return
    resetEditor()
    setEditTarget(null)
    setCreatingAlias(true)
    setDraft({ ...EMPTY_FORM, targets: [createTargetDraft()] })
    setSubmitError("")
    setDialogOpen(false)
  }

  const openEdit = (alias: ModelAlias) => {
    if (editTarget?.id === alias.id || !confirmDiscard() || savingFailover) return
    resetEditor()
    setEditTarget(alias)
    setCreatingAlias(false)
    setDraft(aliasDraft(alias, getAliasTargets(alias)))
    setSubmitError("")
    setDialogOpen(false)
  }

  const closeAliasPane = () => {
    if (!confirmDiscard() || savingFailover) return
    resetEditor()
    setEditTarget(null)
    setCreatingAlias(false)
    setSubmitError("")
  }

  const handleSubmit = async () => {
    const trimmed = {
      alias: draft.alias.trim(),
      targets: draft.targets.map((target) => ({ provider: target.provider.trim(), model: target.model.trim() })),
      description: draft.description.trim() || null,
      visible: draft.visible,
      returnRealModel: draft.returnRealModel,
    }
    if (ruleDirty && localRule?.model && localRule.model !== trimmed.alias) {
      setSubmitError(english ? "Restore the original name or reset the rule draft before renaming." : "请先还原回退草稿，或恢复原名称后保存规则，再修改别名。")
      return
    }
    if (!trimmed.alias || trimmed.targets.length === 0 || trimmed.targets.some((target) => !target.provider || !target.model)) {
      setSubmitError(t("routes.requiredFieldsError"))
      return
    }
    try {
      setSubmitting(true)
      setSubmitError("")
      if (editTarget) {
        const updated = await updateModelAlias(editTarget.id, trimmed)
        setAliases((cur) => cur?.map((a) => (a.id === updated.id ? updated : a)) ?? null)
        setEditTarget(updated)
      } else {
        const created = await createModelAlias(trimmed)
        setAliases((cur) => [...(cur ?? []), created])
        setEditTarget(created)
        setCreatingAlias(false)
      }
      setPreviousTargets(null)
      setImported(null)
      setAliasFeedback(t("routes.aliasSavedToast"))
      window.setTimeout(() => setAliasFeedback(""), 1800)
      setDialogOpen(false)
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleToggle = async (alias: ModelAlias, enabled: boolean) => {
    try {
      setTogglingId(alias.id)
      const updated = await toggleModelAlias(alias.id, enabled)
      setAliases((cur) => cur?.map((a) => (a.id === updated.id ? updated : a)) ?? null)
      setEditTarget(cur => cur?.id === updated.id ? { ...cur, enabled: updated.enabled } : cur)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (handleUnauth(message)) return
      setError(message)
    } finally {
      setTogglingId(null)
    }
  }

  const handleDelete = async (id: number) => {
    try {
      setDeletingId(id)
      await deleteModelAlias(id)
      setAliases((cur) => cur?.filter((a) => a.id !== id) ?? null)
      setTestResults((cur) => { const next = new Map(cur); next.delete(id); return next })
      if (editTarget?.id === id) { resetEditor(); setEditTarget(null); setCreatingAlias(false) }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (handleUnauth(message)) return
      setError(message)
    } finally {
      setDeletingId(null)
    }
  }

  const handleTest = async (alias: ModelAlias) => {
    setTestResults((cur) => new Map(cur).set(alias.id, "loading"))
    try {
      const firstTarget = getAliasTargets(alias)[0]!
      const resolvedChannelName = providers.find((p) => p.providerUuid === firstTarget.provider)?.channelName ?? firstTarget.provider
      const result = await testProvider(resolvedChannelName, firstTarget.model)
      setTestResults((cur) => new Map(cur).set(alias.id, result))
    } catch (err) {
      setTestResults((cur) => new Map(cur).set(alias.id, {
        status: "error",
        statusCode: 0,
        message: err instanceof Error ? err.message : String(err),
      }))
    }
  }

  const hasAliases = useMemo(() => (aliases?.length ?? 0) > 0, [aliases])
  const routeMapEntries = useMemo(
    () => buildRouteMapEntries(aliases ?? [], providers, failoverPolicy),
    [aliases, providers, failoverPolicy],
  )

  const handleFailoverSave = async () => {
    if (!failoverPolicy || !failoverForm) return
    if (ruleDirty) {
      setFailoverError(english ? "Finish or reset the rule draft in Routes first." : "请先在路由策略中保存或还原回退草稿。")
      return
    }
    try {
      setSavingFailover(true)
      setFailoverError("")
      const retryAttempts = parseBoundedInteger(
        failoverForm.retryAttempts,
        t("routes.failoverRetryAttempts"),
        failoverPolicy.limits.retryAttempts,
        t,
      )
      const requestMode = failoverForm.recovery.smartFailover && failoverForm.recovery.smartBudgetMode === "request"
      const advanced = requestMode ? parseRetryDraft(failoverForm.retryDraft) : undefined
      if (advanced === null) throw Error(english ? "Check retry counts and backoff delays." : "请检查智能重试次数和退避间隔。")
      const maxFallbackAttempts = requestMode ? failoverPolicy.maxFallbackAttempts : parseBoundedInteger(
        failoverForm.maxFallbackAttempts,
        t("routes.failoverMaxFallbackAttempts"),
        failoverPolicy.limits.maxFallbackAttempts,
        t,
      )
      const customModelFallbacks = parseCustomModelFallbacks(
        failoverForm.customModelFallbacks,
        failoverPolicy.limits,
        t,
      )
      if ((await fetchGatewayFailoverPolicy()).updatedAt !== failoverPolicy.updatedAt) {
        throw Error(english ? "Rules changed. Refresh before saving." : "策略已变更，请刷新后再保存。")
      }
      const next = await updateGatewayFailoverPolicy({
        ...failoverForm.recovery,
        ...advanced,
        enabled: failoverForm.enabled,
        retryAttempts,
        modelFallbackMode: failoverForm.modelFallbackMode,
        maxFallbackAttempts,
        customModelFallbacks,
        retryOnTimeout: failoverForm.retryOnTimeout,
        retryOnNetworkError: failoverForm.retryOnNetworkError,
        retryOnStatusCodes: [...failoverForm.recovery.retryOnStatusCodes.filter(code => code !== 429), ...(failoverForm.retryOn429 ? [429] : [])],
        retryOnStatusRanges: failoverForm.retryOn5xx ? ["5xx"] : [],
      })
      setFailoverPolicy(next)
      setFailoverForm(toFailoverForm(next))
      setFailoverError("")
      setFailoverFeedback(t("routes.failoverSaved"))
      window.setTimeout(() => setFailoverFeedback(""), 1800)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (handleUnauth(message)) return
      setFailoverError(message)
    } finally {
      setSavingFailover(false)
    }
  }

  const addCustomFallbackRule = () => {
    setFailoverForm((current) => current
      ? {
          ...current,
          customModelFallbacks: [...current.customModelFallbacks, { model: "", fallbacksText: "" }],
        }
      : current)
  }

  const updateCustomFallbackRule = (index: number, patch: Partial<{ model: string; fallbacksText: string }>) => {
    setFailoverForm((current) => {
      if (!current) return current
      return {
        ...current,
        customModelFallbacks: current.customModelFallbacks.map((rule, ruleIndex) => (
          ruleIndex === index ? { ...rule, ...patch } : rule
        )),
      }
    })
  }

  const removeCustomFallbackRule = (index: number) => {
    setFailoverForm((current) => current
      ? {
          ...current,
          customModelFallbacks: current.customModelFallbacks.filter((_, ruleIndex) => ruleIndex !== index),
        }
      : current)
  }

  async function copyTargets(targets: Target[]) {
    try {
      const text = format(targets, providers, english)
      try {
        await navigator.clipboard.writeText(text)
        setCopyStatus(english ? `Copied ${targets.length} targets` : `已复制 ${targets.length} 条`)
        window.setTimeout(() => setCopyStatus(""), 2200)
      } catch {
        window.prompt(english ? "Copy manually" : "请手动复制", text)
      }
    } catch (err) {
      window.alert(String(err))
    }
  }

  const diagnose = failoverForm && <RouteDiagnostics aliases={aliases ?? []} providers={providers}
    rules={failoverForm.customModelFallbacks} disabled={savingFailover || ruleDirty}
    onApply={customModelFallbacks => {
      const after = { ...failoverForm, customModelFallbacks }
      setUndo({ before: failoverForm, after }); setFailoverForm(after); setSelectedRuleIndex(null)
      setShowRule(true); setFailoverFeedback(english ? "Draft only. Save to apply." : "仅更新草稿，保存后生效。")
      onTabChange?.("failover")
    }} />

  const failoverModeLabel = failoverForm?.modelFallbackMode === "any_model"
    ? t("routes.failoverModeAnyModel")
    : failoverForm?.modelFallbackMode === "same_model"
      ? t("routes.failoverModeSameModel")
      : t("routes.failoverModeDisabled")

  return (
    <div className="flex flex-1 flex-col gap-4">
      {/* Tabs + actions */}
      <Tabs data-native-route-helper="true" value={activeTab} onValueChange={(value) => onTabChange?.(value as RouteTab)} className="flex flex-1 flex-col gap-4">
        <div className="flex items-center justify-between border-b border-border">
          <TabsList
            variant="line"
            className="!h-auto min-w-0 w-auto flex-1 gap-0 justify-start overflow-x-auto border-none bg-transparent px-0 sm:px-8 py-0"
          >
            {(
              [
                ["aliases", t("routes.tabAliases")],
                ["failover", t("routes.tabFailover")],
                ["map", t("routes.tabRouteMap")],
              ] as const
            ).map(([value, label]) => (
              <div key={value} className="mr-1 flex shrink-0 items-center last:mr-0 sm:mr-5">
              <TabsTrigger

                value={value}
                className={cn(
                  "h-auto flex-none px-0.5 py-[13px] text-[13px] font-medium text-muted-foreground after:bottom-0 data-[state=active]:font-bold data-[state=active]:text-foreground",
                  "max-sm:text-xs",
                )}
                style={{ "--tabs-line-color": "var(--primary)", "--tabs-line-bottom": "0px" } as React.CSSProperties}
              >
                {label}
              </TabsTrigger>
              <RouteInfo topic={value} label={label} />
              {value === "map" && <span className="hidden sm:inline-flex"><GeekBadge /></span>}
              </div>
            ))}
          </TabsList>
          <div className="flex items-center gap-2 pr-1 sm:pr-4">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                if ((sharedDirty || ruleDirty || editTarget || creatingAlias) && !window.confirm(english ? "Refresh and discard drafts?" : "确定刷新并放弃当前草稿？")) return
                resetEditor(); setEditTarget(null); setCreatingAlias(false); setSelectedRuleIndex(null); setUndo(null); void load()
              }}
              disabled={loading || savingFailover || submitting}
            >
              <RefreshCw className={loading ? "animate-spin" : ""} />
              <span className="max-sm:sr-only">{t("common.refresh")}</span>
            </Button>
          </div>
        </div>

        {error ? <p className="text-sm text-destructive">{error}</p> : null}

        <TabsContent value="failover" className="mt-0 min-w-0 flex-1">
          {!failoverForm || !failoverPolicy ? (
            <div className="space-y-2 p-6">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : (
            <div className="grid min-w-0 min-h-[calc(100dvh-12rem)] flex-1 grid-cols-1 overflow-hidden lg:grid-cols-[1fr_1.15fr]">
              {/* Rule list */}
              <div className={cn("flex min-h-0 min-w-0 flex-col border-b border-border lg:border-b-0 lg:border-r [overflow-wrap:anywhere]", (showRule) && "max-lg:hidden")}>
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-3 sm:px-5">
                  <span className="text-[13px] text-muted-foreground">
                    {t("routes.failoverSidebarCount", { count: failoverForm.customModelFallbacks.length })}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => {setFailoverForm(toFailoverForm(failoverPolicy)); setSelectedRuleIndex(null); setUndo(null)}}
                      disabled={savingFailover}
                    >
                      <RotateCcw data-icon="inline-start" />
                      {t("routes.failoverReset")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => {
                        addCustomFallbackRule()
                        setSelectedRuleIndex(failoverForm.customModelFallbacks.length)
                        setShowRule(true)
                      }}
                      disabled={failoverForm.customModelFallbacks.length >= failoverPolicy.limits.customModelFallbackRules.max}
                    >
                      <Plus data-icon="inline-start" />
                      {t("routes.failoverNewRule")}
                    </Button>
                  </div>
                </div>
                <div className="flex flex-1 flex-col overflow-auto">
                  {/* Global rule card */}
                  <button
                    type="button"
                    onClick={() => { setSelectedRuleIndex(null); setShowRule(true) }}
                    className={cn(
                      "block w-full border-b border-l-[3px] border-border/60 px-5 py-4 text-left transition-colors",
                      selectedRuleIndex === null ? "border-l-primary bg-accent/50" : "border-l-transparent hover:bg-accent/30",
                    )}
                  >
                    <div className="flex items-center gap-2.5">
                      <span className="text-[14px] font-extrabold">{t("routes.failoverGlobalTitle")}</span>
                      <span className="rounded-md bg-accent px-2 py-0.5 text-[10.5px] font-semibold text-accent-foreground">
                        {t("routes.failoverGlobalChip")}
                      </span>
                      <span className="ml-auto text-[11px] font-semibold" style={{ color: failoverForm.enabled ? "var(--lrs-success)" : "var(--lrs-faint)" }}>
                        {failoverForm.enabled ? t("common.enabled") : t("common.disabled")}
                      </span>
                    </div>
                    <div className="mt-2 text-[11.5px] text-muted-foreground">
                      {t("routes.failoverGlobalSubtitle")} ·{" "}
                      <span className="font-mono text-foreground/80">{failoverModeLabel}</span>
                    </div>
                  </button>

                  {/* Per-model rules */}
                  <div className="px-5 pb-1 pt-4 text-[11px] font-semibold uppercase tracking-[0.04em] text-muted-foreground/70">
                    {t("routes.failoverModelRulesHeader")}<RouteInfo topic="custom" label={t("routes.failoverCustomTitle")} /> · {failoverForm.customModelFallbacks.length}
                  </div>
                  {failoverForm.customModelFallbacks.length === 0 ? (
                    <div className="px-5 py-6 text-[12px] text-muted-foreground/70">
                      {t("routes.failoverModelRulesEmpty")}
                    </div>
                  ) : (
                    failoverForm.customModelFallbacks.map((rule, index) => {
                      const selected = selectedRuleIndex === index
                      const fallbacks = rule.fallbacksText
                        .split(/[\n,]/)
                        .map((s) => s.trim())
                        .filter(Boolean)
                      return (
                        <button
                          type="button"
                          key={index}
                          onClick={() => { setSelectedRuleIndex(index); setShowRule(true) }}
                          className={cn(
                            "block w-full border-b border-l-[3px] border-border/60 px-5 py-4 text-left transition-colors",
                            selected ? "border-l-primary bg-accent/50" : "border-l-transparent hover:bg-accent/30",
                          )}
                        >
                          <div className="flex items-center gap-2.5">
                            <span className="font-mono text-[13.5px] font-bold">
                              {rule.model || `${english ? "Rule" : "规则"} ${index + 1}`}
                            </span>
                            <span className="rounded-md bg-muted px-2 py-0.5 text-[10.5px] font-semibold text-muted-foreground">
                              {t("routes.failoverCustomTitle")}
                            </span>
                          </div>
                          {fallbacks.length > 0 ? (
                            <div className="mt-2 flex flex-wrap items-center gap-1.5">
                              {fallbacks.slice(0, 3).map((target, i) => (
                                <span
                                  key={`${target}-${i}`}
                                  className="rounded-md border border-border bg-muted/40 px-2 py-0.5 font-mono text-[11px] text-foreground/80"
                                >
                                  {target}
                                </span>
                              ))}
                              {fallbacks.length > 3 ? (
                                <span className="text-[11px] text-muted-foreground">+{fallbacks.length - 3}</span>
                              ) : null}
                            </div>
                          ) : null}
                        </button>
                      )
                    })
                  )}
                </div>
              </div>

              {/* Editor pane */}
              <div className={cn("flex min-h-0 min-w-0 flex-col overflow-auto [overflow-wrap:anywhere]", !showRule && "max-lg:hidden")}>
                <Button variant="ghost" className="h-11 justify-start lg:hidden" onClick={() => setShowRule(false)}>← {english ? "All rules" : "全部规则"}</Button>
                {selectedRuleIndex === null ? (
                  <>

                  <div className="flex flex-wrap items-center justify-end gap-2 px-4 py-2">{diagnose}</div>
                  {undo && undo.after === failoverForm && <Button variant="outline" onClick={() => {setFailoverForm(undo.before);setUndo(null)}}>{i18n.language.startsWith("en") ? "Undo draft change" : "撤销草稿更改"}</Button>}
                  <GlobalFailoverEditor
                    hasPool={providers.some(p => p.enabled && p.accountPoolRetry)}
                    failoverForm={failoverForm}
                    failoverPolicy={failoverPolicy}
                    setFailoverForm={setFailoverForm}
                    savingFailover={savingFailover}
                    handleFailoverSave={handleFailoverSave}
                    failoverError={failoverError}
                    failoverFeedback={failoverFeedback}
                    failoverModeLabel={failoverModeLabel}
                    i18nLanguage={i18n.language}
                  />
                  </>
                ) : (
                  <>

                  <CustomFallbackEditor
                    aliases={aliases ?? []}
                    providers={providers}
                    key={selectedRuleIndex}
                    index={selectedRuleIndex}
                    rule={failoverForm.customModelFallbacks[selectedRuleIndex]}
                    updateCustomFallbackRule={updateCustomFallbackRule}
                    removeCustomFallbackRule={(idx) => {
                      removeCustomFallbackRule(idx)
                      setSelectedRuleIndex(null)
                    }}
                    savingFailover={savingFailover}
                    handleFailoverSave={handleFailoverSave}
                    failoverError={failoverError}
                    failoverFeedback={failoverFeedback}
                  />
                  </>
                )}
              </div>
            </div>
          )}
        </TabsContent>

        <TabsContent value="map" className="mt-0 min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2.5 border-b border-border px-5 py-3">
            <MapIcon className="h-4 w-4 text-muted-foreground" />
            <span className="text-[13px] font-semibold">{t("routes.routeMapTitle")}</span><span className="inline-flex sm:hidden"><GeekBadge /></span>
            <span className="text-[13px] text-muted-foreground">—</span>
            <span className="text-[13px] text-muted-foreground">{t("routes.routeMapDesc")}</span>
            <p className="w-full text-xs text-muted-foreground">{english ? 'Saved static routes only. Open a route’s dynamic group for the current snapshot.' : '此处仅展示已保存的静态路由，当前动态快照请在对应路由的「动态组」中查看。'}</p>
          </div>
          {aliases === null ? (
            <div className="space-y-2 p-6">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : routeMapEntries.length === 0 ? (
            <Empty>
              <EmptyHeader>
                <MapIcon className="h-8 w-8 text-muted-foreground" />
              </EmptyHeader>
              <EmptyContent>
                <EmptyTitle>{t("routes.routeMapEmptyTitle")}</EmptyTitle>
                <EmptyDescription>{t("routes.routeMapEmptyDesc")}</EmptyDescription>
              </EmptyContent>
            </Empty>
          ) : (
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className="w-52 border-b border-border py-2 text-[10.5px] font-semibold uppercase tracking-wide text-muted-foreground">
                    {t("routes.routeMapRequestModel")}
                  </TableHead>
                  <TableHead className="min-w-72 border-b border-border py-2 text-[10.5px] font-semibold uppercase tracking-wide text-muted-foreground">
                    {t("routes.routeMapPrimaryRoute")}
                  </TableHead>
                  <TableHead className="min-w-72 border-b border-border py-2 text-[10.5px] font-semibold uppercase tracking-wide text-muted-foreground">
                    {t("routes.routeMapFallbackRoutes")}
                  </TableHead>
                  <TableHead className="min-w-72 border-b border-border py-2 text-[10.5px] font-semibold uppercase tracking-wide text-muted-foreground">
                    {t("routes.routeMapCoveredRoutes")}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {routeMapEntries.map((entry) => (
                  <TableRow key={`${entry.requestType}:${entry.requestModel}`} className="hover:bg-accent/30">
                    <TableCell className="align-top">
                      <div className="font-mono text-xs font-medium">{entry.requestModel}</div>
                      <div className="mt-2 flex flex-wrap gap-1">
                        <span className="rounded-md bg-accent px-2 py-0.5 text-[10.5px] font-semibold text-accent-foreground">
                          {entry.requestType}
                        </span>
                        <span className="rounded-md bg-muted px-2 py-0.5 text-[10.5px] font-semibold text-muted-foreground">
                          {entry.kind === "alias_override"
                            ? t("routes.routeMapAliasOverride")
                            : entry.kind === "alias"
                              ? t("routes.routeMapAlias")
                              : t("routes.routeMapModel")}
                        </span>
                      </div>
                    </TableCell>
                    <TableCell className="align-top">
                      <RouteMapRouteList routes={entry.primaryRoutes} emptyLabel={t("routes.routeMapNoRoute")} />
                    </TableCell>
                    <TableCell className="align-top">
                      <RouteMapRouteList routes={entry.fallbackRoutes} emptyLabel={t("routes.routeMapNoFallback")} />
                    </TableCell>
                    <TableCell className="align-top">
                      <RouteMapRouteList routes={entry.hiddenRoutes} emptyLabel={t("routes.routeMapNoCoveredRoute")} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </TabsContent>

        {copyStatus && <div role="status" className="fixed bottom-5 left-1/2 z-50 rounded-md bg-primary px-4 py-2 text-primary-foreground">{copyStatus}</div>}
        <TabsContent value="aliases" className="mt-0 min-w-0 flex-1">
          {aliases === null ? (
            <div className="space-y-2 p-6">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : (
            <div className="grid min-w-0 min-h-[calc(100dvh-12rem)] flex-1 grid-cols-1 overflow-hidden lg:grid-cols-[1fr_1.05fr]">
              {/* Alias list */}
              <div className={cn("flex min-h-0 min-w-0 flex-col border-b border-border lg:border-b-0 lg:border-r [overflow-wrap:anywhere]", (editTarget || creatingAlias) && "max-lg:hidden")}>
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-3 sm:px-5">
                  <span className="mr-auto text-[13px] text-muted-foreground">
                    {hasAliases
                      ? t("routes.aliasSidebarCount", { count: aliases.length })
                      : t("routes.emptyTitle")}
                  </span>
                  {diagnose}
                  <Button type="button" size="sm" onClick={openCreate}>
                    <Plus data-icon="inline-start" />
                    {t("routes.newAlias")}
                  </Button>
                </div>
                <div className="px-4 py-2"><Input type="search" aria-label={english ? "Search routes" : "搜索路由"} placeholder={english ? "Search alias, channel or model" : "搜索别名、渠道或模型"} value={search} onChange={e => setSearch(e.target.value)} /></div>
                <div className="flex flex-1 flex-col overflow-auto">
                  {hasAliases && !filteredAliases.length && <p className="p-5 text-sm text-muted-foreground">{english ? "No matches" : "没有匹配的路由"}</p>}
                  {!hasAliases ? (
                    <div className="flex h-full min-h-[200px] flex-col items-center justify-center gap-1 px-6 text-center text-xs text-muted-foreground">
                      <GitFork className="h-8 w-8 text-muted-foreground/60" />
                      <div className="mt-2 text-sm text-foreground">{t("routes.emptyTitle")}</div>
                      <div>{t("routes.emptyDescription")}</div>
                    </div>
                  ) : (
                    filteredAliases.map((alias) => {
                      const selected = editTarget?.id === alias.id
                      const targets = getAliasTargets(alias).map(target => ({ ...target, provider: findProvider(providers, target.provider)?.channelName ?? target.provider }))
                      const primary = targets[0]
                      const fallbacks = targets.slice(1)
                      const testResult = testResults.get(alias.id)
                      const okTest = testResult && testResult !== "loading" ? testResult : null
                      return (
                        <div key={alias.id} className="group relative max-lg:[&>button:first-child]:pr-20">
                        <button
                          type="button"
                          onClick={() => openEdit(alias)}
                          className={cn(
                            "block w-full border-b border-l-[3px] border-border/60 px-5 py-4 text-left transition-colors",
                            selected ? "border-l-primary bg-accent/50" : "border-l-transparent hover:bg-accent/30",
                            !alias.enabled && "opacity-60",
                          )}
                        >
                          <div className="flex items-center gap-2.5">
                            <StatusBadge mode="dot" variant={alias.enabled ? "success" : "muted"} />
                            <span className="text-[14px] font-bold">{alias.alias}</span>
                            <span className="rounded-md bg-accent px-2 py-0.5 text-[10.5px] font-semibold text-accent-foreground">
                              alias
                            </span>
                            {alias.returnRealModel ? (
                              <span className="rounded-md bg-muted px-2 py-0.5 text-[10.5px] font-semibold text-muted-foreground">
                                {t("routes.returnRealModelBadge")}
                              </span>
                            ) : null}
                            {okTest ? (
                              <span
                                className="ml-auto h-1.5 w-1.5 rounded-full"
                                title={okTest.message}
                                style={{ background: okTest.status === "ok" ? "var(--lrs-success)" : "var(--lrs-danger)" }}
                              />
                            ) : null}
                          </div>
                          {primary ? (
                            <div className="mt-2 font-mono text-[11.5px] text-muted-foreground">
                              <ArrowRight className="mr-1 inline h-3 w-3 align-[-2px]" />
                              {primary.provider}
                              <span className="text-muted-foreground/60"> : </span>
                              {primary.model}
                            </div>
                          ) : null}
                          <div className="mt-1.5 text-[11px] text-muted-foreground">
                            {fallbacks.length > 0 ? (
                              <>
                                <span>{t("routes.aliasSummaryFallback")} </span>
                                <span className="font-mono text-foreground/80">
                                  {fallbacks.map((f) => `${f.provider}:${f.model}`).join(" → ")}
                                </span>
                              </>
                            ) : (
                              <span className="text-muted-foreground/60">{t("routes.aliasSummaryNoFallback")}</span>
                            )}
                          </div>
                          <div className="mt-2 inline-flex items-center gap-1.5">
                            <AliasStatus alias={alias} providers={providers} />
                          </div>
                        </button>
                        <Button type="button" size="xs" variant="outline" className="absolute right-2 top-2 lg:opacity-0 group-hover:opacity-100 focus:opacity-100 max-lg:min-h-10" onClick={() => copyTargets(targets)}>{english ? "Copy" : "复制"}</Button>
                        </div>
                      )
                    })
                  )}
                </div>
              </div>

              {/* Edit pane */}
              <div className={cn("flex min-h-0 min-w-0 flex-col overflow-auto [overflow-wrap:anywhere]", !editTarget && !creatingAlias && "max-lg:hidden")}>
                <Button variant="ghost" className="h-11 justify-start lg:hidden" onClick={closeAliasPane}>← {english ? "All aliases" : "全部路由"}</Button>
                {!editTarget && !creatingAlias ? (
                  <div className="flex h-full flex-col items-center justify-center gap-3 px-8 py-12 text-center">
                    <GitFork className="h-10 w-10 text-muted-foreground/40" />
                    <div className="text-sm font-semibold text-foreground">{t("routes.aliasNoSelection")}</div>
                    <p className="max-w-sm text-xs text-muted-foreground">{t("routes.aliasNoSelectionHint")}</p>
                    <Button type="button" variant="outline" size="sm" onClick={openCreate}>
                      <Plus data-icon="inline-start" />
                      {t("routes.newAlias")}
                    </Button>
                  </div>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center gap-2.5 border-b border-border px-4 sm:px-7 py-4">
                      <span className="text-[15px] font-extrabold">
                        {editTarget ? t("routes.aliasEditTitle") : t("routes.aliasCreateTitle")}
                      </span>
                      {editTarget ? (
                        <span className="font-mono text-[11px] text-muted-foreground">{editTarget.alias}</span>
                      ) : null}
                      <div className="ml-auto flex items-center gap-1.5">
                        {editTarget ? (
                          <>
                            <TestStatusButton
                              result={testResults.get(editTarget.id)}
                              onTest={() => handleTest(editTarget)}
                            />
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              className="text-destructive hover:text-destructive"
                              disabled={deletingId === editTarget.id}
                              onClick={() => handleDelete(editTarget.id)}
                            >
                              <Trash2 data-icon="inline-start" />
                              {t("common.delete")}
                            </Button>
                          </>
                        ) : null}
                        <Button type="button" variant="ghost" size="xs" onClick={closeAliasPane}>
                          <X data-icon="inline-start" />
                          {t("common.cancel")}
                        </Button>
                      </div>
                    </div>
                    <div data-route-scroll className="flex-1 overflow-auto px-4 sm:px-7 py-6">
                      {imported && <p role="status" className="mb-3 rounded-md bg-accent/50 px-3 py-2 text-xs leading-relaxed">
                        {english ? `From Models: ${imported.added} added, ${imported.skipped} duplicates skipped. No changes saved.` : `已从模型页添加 ${imported.added} 项，跳过 ${imported.skipped} 个重复目标。尚未保存。`}
                      </p>}
                      <fieldset disabled={submitting || savingFailover} className="min-w-0">
                        <AliasForm
                          ranking={{ alias: editTarget, disabled: submitting || savingFailover || deletingId !== null, onApply: changeTargets, onUnauthorized }}
                          tools={<>
                            <Button size="xs" variant="outline" onClick={() => copyTargets(draft.targets)}>{english ? "Copy targets" : "复制配置"}</Button>
                            <RouteTools targets={draft.targets} alias={draft.alias} providers={providers} aliases={aliases ?? []}
                              prices={typeof prices === 'string' ? undefined : prices}
                              onApply={changeTargets} onClone={cloneRoute} disabled={submitting || savingFailover} />
                            <BatchTargets targets={draft.targets} providers={providers} apply={changeTargets} />
                            {failoverPolicy && <RouteChain alias={modelName} targets={draft.targets} providers={providers} aliases={previewAliases} fallbacksText={ruleText} policy={failoverPolicy} />}
                            {previousTargets && <Button variant="ghost" size="xs" onClick={() => {setDraft({ ...draft, targets: previousTargets }); setPreviousTargets(null); setImported(null)}}><RotateCcw/>{english ? "Undo targets" : "撤销目标修改"}</Button>}
                          </>}
                          draft={draft} stats={stats} copy={copyTargets} providers={providers} prices={prices} reloadPrices={reloadPrices}
                          onChange={patch => {
                            if (patch.targets && patch.targets !== draft.targets) setPreviousTargets(draft.targets)
                            if (patch.alias !== undefined && !ruleDirty) setLocalRule(null)
                            setDraft(d => ({ ...d, ...patch }))
                          }}
                        />
                        {failoverPolicy && <InlineFallback key={`${editTarget?.id ?? 'new'}-${creatingAlias}`} alias={modelName} providers={providers} targets={draft.targets} aliases={aliases ?? []}
                          text={ruleText} saved={savedText} change={text => {setLocalRule(text === savedText ? null : {model:localRule?.model || modelName, text});setRuleMessage("")}}
                          save={saveInlineRule} stale={!sameAlias || targetChanged} busy={submitting || savingFailover || sharedDirty}
                          message={sharedDirty ? (english ? "Save or reset the changes under Fallback first." : "请先保存或还原回退策略页的更改。") : ruleMessage} />}
                        {failoverPolicy && <p className="mt-3 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                          {t("routes.failoverGlobalTitle")} · {failoverPolicy.enabled ? failoverPolicy.smartFailover && failoverPolicy.smartBudgetMode === "request"
                            ? (english ? `Per channel: ${failoverPolicy.smartChannelRetries ?? failoverPolicy.retryAttempts} retries · Total: ${failoverPolicy.maxTotalAttempts - 1} retries` : `单渠道重试 ${failoverPolicy.smartChannelRetries ?? failoverPolicy.retryAttempts} 次 · 请求总重试 ${failoverPolicy.maxTotalAttempts - 1} 次`)
                            : `${t("routes.failoverRetryAttempts")} ${failoverPolicy.retryAttempts} · ${t("routes.failoverMaxFallbackAttempts")} ${failoverPolicy.maxFallbackAttempts}` : t("common.disabled")}
                          <RouteInfo topic="global" label={t("routes.failoverGlobalTitle")} />
                        </p>}
                      </fieldset>
                      {submitError ? (
                        <p className="mt-4 text-sm text-destructive">{submitError}</p>
                      ) : null}
                    </div>
                    <div className="sticky bottom-0 z-10 flex flex-wrap items-center gap-3 border-t border-border bg-card px-4 sm:px-7 py-3">
                      {editTarget ? (
                        <div className="flex items-center gap-2.5">
                          <Switch
                            checked={editTarget.enabled}
                            disabled={togglingId === editTarget.id}
                            onCheckedChange={(checked) => handleToggle(editTarget, checked)}
                          />
                          <span className="text-[13px] text-muted-foreground">
                            {editTarget.enabled ? t("common.enabled") : t("common.disabled")}
                          </span>
                        </div>
                      ) : null}
                      {aliasFeedback ? (
                        <span className="text-[12px] text-muted-foreground">{aliasFeedback}</span>
                      ) : null}
                      <Button
                        type="button"
                        className="ml-auto"
                        size="sm"
                        onClick={handleSubmit}
                        disabled={submitting || savingFailover}
                      >
                        {submitting ? <Loader2 data-icon="inline-start" className="animate-spin" /> : <Save data-icon="inline-start" />}
                        {submitting ? t("common.saving") : (english ? "Save route" : "保存路由")}
                      </Button>
                    </div>
                  </>
                )}
              </div>
            </div>
          )}
        </TabsContent>
      </Tabs>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("routes.editDialogTitle")}</DialogTitle>
            <DialogDescription>{t("routes.editDialogDesc")}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setDialogOpen(false)}>
              {t("common.cancel")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
