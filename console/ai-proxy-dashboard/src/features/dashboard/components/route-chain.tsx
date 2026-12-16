import { useState } from "react"
import { useTranslation } from "react-i18next"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import type { GatewayFailoverPolicy, ModelAlias, ProviderInfo } from "../types"
import { buildRoutePlan } from "./route-chain-model"
import { tokens, type Target } from "./route-helper"

type RouteChainProps = {
  alias: string
  targets: Target[]
  providers: ProviderInfo[]
  aliases: ModelAlias[]
  fallbacksText: string
  policy: GatewayFailoverPolicy
}

const sources = {
  alias: "routes.routeMapSourceAlias",
  model: "routes.routeMapSourceModel",
  custom: "routes.routeMapSourceCustom",
  any_model: "routes.routeMapSourceAnyModel",
} as const

const reasons = {
  no_target: ["No target", "无目标"],
  unknown_provider: ["Unknown provider", "未知渠道"],
  disabled_provider: ["Provider disabled", "渠道已禁用"],
  incompatible: ["Incompatible protocol", "协议不兼容"],
  unknown_model: ["Unknown model (not listed)", "未知模型（未列出）"],
  disabled_alias: ["Alias disabled", "别名已禁用"],
  unknown_alias: ["Unknown fallback alias", "未知回退别名"],
  duplicate: ["Duplicate (earlier entry kept)", "重复（保留首项）"],
  explicit_only: ["Explicit-only provider", "渠道仅允许显式引用"],
  alias_override: ["Overridden by alias", "被同名别名覆盖"],
  no_primary: ["No eligible primary route", "无可用首选路由"],
  failover_disabled: ["Failover disabled", "故障转移已禁用"],
  switch_budget: ["Beyond the switch budget", "超出切换预算"],
  attempt_budget: ["Beyond the smart attempt budget in this order", "按此顺序超出智能总尝试预算"],
} as const

function ProtocolChain({ name, plan }: { name: string; plan: ReturnType<typeof buildRoutePlan> }) {
  const { t, i18n } = useTranslation()
  const english = i18n.language.startsWith("en")
  const locale = english ? 0 : 1
  const routes = plan.primary ? [plan.primary, ...plan.fallbackCandidates] : []
  const max = plan.maxTotalAttempts

  return (
    <section className="min-w-0 space-y-2 rounded-lg border p-3 [overflow-wrap:anywhere]">
      <h3 className="text-sm font-semibold">{name}</h3>
      <p className="text-muted-foreground">
        {plan.requestMode && max !== undefined ? (english
          ? `Per channel: ${plan.channelLimit} retries. Request: ${max - 1} retries including switches. Up to ${plan.maxSwitches} switches if no retries are spent in place.`
          : `单渠道最多重试 ${plan.channelLimit} 次，请求总重试 ${max - 1} 次（含换路）。不原地重试时最多切换 ${plan.maxSwitches} 次。`)
          : (english ? `Switch budget: ${plan.switchBudget}; up to ${plan.maxSwitches} in this plan.` : `切换预算：${plan.switchBudget} 次；此计划最多切换 ${plan.maxSwitches} 次。`)}
        {!plan.requestMode && max !== undefined && (english ? ` Smart attempt limit: ${max} (including retries).` : ` 智能总尝试上限：${max} 次（含重试）。`)}
      </p>
      {!plan.requestMode && max !== undefined && plan.attemptsNeeded > max && (
        <p className="text-destructive">
          {english ? `Smart attempt budget is insufficient to use all retries: up to ${plan.attemptsNeeded} attempts are needed.`
            : `智能总尝试预算不足以用完重试次数：最多需要 ${plan.attemptsNeeded} 次尝试。`}
        </p>
      )}
      {routes.length ? (
        <ol className="list-decimal space-y-1 pl-5">
          {routes.map((route, index) => (
            <li key={route.key} className="pl-1">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="min-w-0 font-mono">{route.provider}:{route.model}</span>
                <Badge variant={index === 0 ? "default" : "secondary"}>{t(sources[route.source])}</Badge>
                {route.via && route.via !== `${route.provider}:${route.model}` && <span className="text-muted-foreground">({route.via})</span>}
                {!route.modelKnown && <span className="text-muted-foreground">{t("routes.routeMapModelNotListed")}</span>}
                {index > plan.maxSwitches && (
                  <span className="text-muted-foreground">{reasons[!plan.requestMode && index > plan.switchBudget ? "switch_budget" : "attempt_budget"][locale]}</span>
                )}
              </div>
            </li>
          ))}
        </ol>
      ) : <p className="text-muted-foreground">{t("routes.routeMapNoRoute")}</p>}
      {plan.excluded.length > 0 && (
        <details className="border-t pt-2 text-muted-foreground">
          <summary className="flex min-h-10 cursor-pointer items-center font-medium sm:min-h-6 [&::-webkit-details-marker]:hidden">
            {english ? `Excluded entries (${plan.excluded.length})` : `排除项（${plan.excluded.length}）`}
          </summary>
          <ul className="space-y-1">
            {plan.excluded.map((route, index) => {
              const target = [route.provider, route.model].filter(Boolean).join(":")
              return (
                <li key={index}>
                  <span className="font-mono text-foreground">{target || route.via}</span>
                  {target && route.via && target !== route.via && <span> ({route.via})</span>}
                  {" "}{t(sources[route.source])}{" · "}{reasons[route.reason][locale]}
                </li>
              )
            })}
          </ul>
        </details>
      )}
    </section>
  )
}

export function RouteChain({ alias, targets, providers, aliases, fallbacksText, policy }: RouteChainProps) {
  const { t, i18n } = useTranslation()
  const [open, setOpen] = useState(false)
  const english = i18n.language.startsWith("en")
  const title = english ? "View execution chain" : "查看执行链"
  const requestModel = alias.trim()
  const fallbacks = open ? tokens(fallbacksText) : []

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="xs" className="max-lg:min-h-11">{title}</Button>
      </DialogTrigger>
      <DialogContent showCloseButton={false} className="flex max-h-[calc(100dvh-2rem)] flex-col sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {english ? "Static preview of the current draft. No requests are sent. Errors, timeouts and cooldowns can change actual execution."
              : "静态预览当前草稿，不发送请求。实际执行受错误、超时和冷却状态影响。"}
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 space-y-3 overflow-y-auto">
          {open && (requestModel ? (["openai", "anthropic"] as const).map((requestType) => (
            <ProtocolChain key={requestType} name={requestType === "openai" ? "OpenAI" : "Anthropic"} plan={buildRoutePlan({
              requestModel, requestType, providers, aliases, policy, draftTargets: targets, fallbacks,
            })} />
          )) : <p className="text-muted-foreground">{english ? "Enter an alias first" : "请先填写别名"}</p>)}
        </div>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" className="max-lg:min-h-11">{t("common.close")}</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
