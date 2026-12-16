import { useEffect, useId, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Loader2 } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Check, Choice } from "./route-tools"
import type { ProviderInfo } from "../types"
import { averageUsage, type DynamicRule, type Strategy } from "./price-client"
import { ruleField, type RuleField } from "./route-chain-model"
import { findProvider } from "./route-helper"
import { InfoHint } from "./route-info"

type FieldsProps = {
  rule: DynamicRule
  change: (patch: Partial<DynamicRule>) => void
}

function useText() {
  const { i18n } = useTranslation()
  return (zh: string, en: string) => (i18n.language.startsWith("en") ? en : zh)
}

function NumberField({
  rule,
  change,
  name,
  label,
}: FieldsProps & { name: RuleField; label: string }) {
  const id = useId()
  const text = useText()
  const { value, min, max, step, inherit, valid } = ruleField(rule, name)
  const range = (inherit ? text("0 或 ", "0 or ") : "") + `${min}–${max}`
  return (
    <div className="grid min-w-0 content-start gap-1">
      <label htmlFor={id} className="font-medium">
        {label}
      </label>
      <Input
        id={id}
        type="number"
        inputMode={step === 1 ? "numeric" : "decimal"}
        value={Number.isNaN(value) ? "" : value}
        required
        min={inherit ? 0 : min}
        max={max}
        step={step}
        className="min-w-0 tabular-nums max-lg:min-h-11 max-sm:text-base"
        aria-invalid={!valid}
        aria-describedby={!valid ? `${id}-error` : undefined}
        onChange={(event) => {
          const number = event.currentTarget.valueAsNumber
          change(
            name in rule.weights
              ? { weights: { ...rule.weights, [name]: number } }
              : { [name]: number }
          )
        }}
      />
      {!valid && (
        <span id={`${id}-error`} className="text-destructive">
          {step === 1 && text("整数：", "Integer: ")}
          {range}
        </span>
      )}
    </div>
  )
}

type UsageProps = {
  onUnauthorized: () => void
  setBusy: (busy: boolean) => void
}

function UsageInputs({
  rule,
  change,
  onUnauthorized,
  setBusy,
}: FieldsProps & UsageProps) {
  const text = useText()
  const [status, setStatus] = useState<number | "pending" | "error" | null>(
    null
  )
  const live = useRef(false)
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])
  const label = text("估算用量", "Estimated usage")
  async function fill() {
    setStatus("pending")
    setBusy(true)
    try {
      const { total, input, output, cachePct } = await averageUsage(
        rule.model.trim()
      )
      if (!live.current) return
      if (total) change({ input, output, cachePct })
      setStatus(total)
    } catch (err) {
      if (!live.current) return
      if (err instanceof Error && err.message === "unauthorized")
        return onUnauthorized()
      setStatus("error")
    } finally {
      if (live.current) setBusy(false)
    }
  }
  return (
    <section className="grid gap-2 border-t pt-3">
      <div className="flex flex-wrap items-center gap-1">
        <h3 className="font-semibold">{label}</h3>
        <InfoHint
          label={label}
          description={text(
            "按单次请求的输入、输出 token 和输入缓存命中率估算，按次计费的模型采用单次价格。可填入近 7 天该请求模型的成功样本均值。",
            "Estimates one request from input and output tokens and the cached share of input. A per-request price takes precedence. Use the last seven days of successful requests for this model to fill in averages."
          )}
        />
        <Button
          type="button"
          size="xs"
          className="ml-auto"
          variant="outline"
          onClick={fill}
          disabled={!rule.model.trim() || status === "pending"}
        >
          {status === "pending" && <Loader2 className="animate-spin" />}
          {text("使用 7 天均值", "Use 7-day average")}
        </Button>
      </div>
      <fieldset
        disabled={status === "pending"}
        className="grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-3"
      >
        <NumberField
          rule={rule}
          change={change}
          name="input"
          label={text("输入 token", "Input tokens")}
        />
        <NumberField
          rule={rule}
          change={change}
          name="output"
          label={text("输出 token", "Output tokens")}
        />
        <NumberField
          rule={rule}
          change={change}
          name="cachePct"
          label={text("缓存命中率 %", "Cache hit %")}
        />
      </fieldset>
      {status === "error" && (
        <p role="alert" className="text-destructive">
          {text(
            "读取失败，已保留输入值。",
            "Could not load usage. Your values were kept."
          )}
        </p>
      )}
      {typeof status === "number" && (
        <p role="status" className="text-muted-foreground">
          {status
            ? text(
                `已填入 ${status} 个样本的均值。`,
                `Filled from ${status} samples.`
              )
            : text(
                "没有可用样本，已保留输入值。",
                "No samples. Your values were kept."
              )}
        </p>
      )}
    </section>
  )
}

function ChannelFilters({
  providers,
  rule,
  change,
}: FieldsProps & { providers: ProviderInfo[] }) {
  const text = useText()
  const matching = providers.filter(
    (p) =>
      p.type === rule.type &&
      p.enabled &&
      p.routingVisibility !== "explicit_only" &&
      p.models.some((m) => m.model === rule.model.trim())
  )
  const options = matching.map((p) => p.providerUuid || p.channelName)
  const channels = [
    ...new Set([...options, ...rule.exclude, ...(rule.pin ? [rule.pin] : [])]),
  ]
  const name = (uuid: string) => {
    const provider = findProvider(providers, uuid)
    if (!provider) return uuid
    return provider.remark ? `${provider.channelName} · ${provider.remark}` : provider.channelName
  }
  const pinLabel = text("固定首选", "Pin primary")
  return (
    <section className="grid gap-2 border-t pt-3">
      <div className="flex items-center gap-1">
        <h3 className="font-semibold">{pinLabel}</h3>
        <InfoHint
          label={pinLabel}
          description={text(
            "只列出协议与模型名完全相同、已启用且允许自动路由的渠道。固定渠道仍须通过筛选；未通过时使用排序结果。",
            "Only enabled, automatically routable channels with the exact model and protocol match. A pinned channel still has to pass filters. Otherwise the ranked order applies."
          )}
        />
      </div>
      <Choice
        label={pinLabel}
        value={rule.pin || "auto"}
        change={(v) => change({ pin: v === "auto" ? "" : v })}
        options={[
          ["auto", text("不固定，按评分选择", "Automatic by score")],
          ...channels
            .filter((uuid) => !rule.exclude.includes(uuid))
            .map((uuid): [string, string] => [uuid, name(uuid)]),
        ]}
      />
      <details className="min-w-0">
        <summary className="cursor-pointer py-1 font-medium max-lg:py-3">
          {text("排除渠道", "Exclude channels")} ({rule.exclude.length})
        </summary>
        {channels.length ? (
          <div className="grid max-h-48 gap-1 overflow-y-auto py-1">
            {channels.map((uuid) => (
              <Check
                key={uuid}
                checked={rule.exclude.includes(uuid)}
                change={(checked) =>
                  change({
                    exclude: checked
                      ? [...rule.exclude, uuid]
                      : rule.exclude.filter((id) => id !== uuid),
                    pin: checked && rule.pin === uuid ? "" : rule.pin,
                  })
                }
              >
                <span className="min-w-0 wrap-anywhere">
                  {name(uuid)}{" "}
                  {!options.includes(uuid) &&
                    text("（当前不匹配）", "(not currently eligible)")}
                </span>
              </Check>
            ))}
          </div>
        ) : (
          <p className="text-muted-foreground">
            {text(
              "无同协议的精确匹配渠道。",
              "No channels match this model and protocol."
            )}
          </p>
        )}
      </details>
    </section>
  )
}

export function RankingFields({
  providers,
  rule,
  change,
  dynamic,
  onUnauthorized,
  setBusy,
}: FieldsProps &
  UsageProps & {
    providers: ProviderInfo[]
    dynamic: boolean
  }) {
  const text = useText()
  const id = useId()
  const models = useMemo(
    () =>
      [
        ...new Set(
          providers
            .filter(
              (p) =>
                p.enabled &&
                p.routingVisibility !== "explicit_only" &&
                p.type === rule.type
            )
            .flatMap((p) => p.models.map((m) => m.model))
        ),
      ].sort(),
    [providers, rule.type]
  )
  const kindLabel = text("模型类型", "Model type")
  const protocol = text("协议", "Protocol")
  const strategy = text("排序方式", "Rank by")
  const filters = text("筛选条件", "Filters")
  const refresh = text("刷新与防抖", "Refresh and stability")
  const weights = text("组合权重", "Scoring weights")
  function number(name: RuleField, label: string) {
    return <NumberField rule={rule} change={change} name={name} label={label} />
  }
  return (
    <div className="grid min-w-0 gap-3">
      <div className="grid min-w-0 grid-cols-2 gap-2">
        <div className="col-span-2 grid min-w-0 gap-1">
          <label className="font-medium" htmlFor={id}>
            {text("真实模型名 · 精确匹配", "Upstream model · exact match")}
          </label>
          <Input
            id={id}
            list={`${id}-models`}
            value={rule.model}
            spellCheck={false}
            autoComplete="off"
            maxLength={256}
            className="font-mono max-lg:min-h-11 max-sm:text-base"
            placeholder={text("输入或选择模型", "Type or choose a model")}
            onChange={(event) => change({ model: event.target.value, pin: "" })}
          />
          <datalist id={`${id}-models`}>
            {models.map((model) => (
              <option key={model} value={model} />
            ))}
          </datalist>
        </div>
        <div className="grid min-w-0 gap-1">
          <span className="font-medium">{protocol}</span>
          <Choice
            label={protocol}
            value={rule.type}
            change={(v) => change({ type: v as DynamicRule["type"], pin: "" })}
            options={[
              ["openai", "OpenAI"],
              ["anthropic", "Anthropic"],
            ]}
          />
        </div>
        <div className="grid min-w-0 gap-1">
          <span className="font-medium">{strategy}</span>
          <Choice
            label={strategy}
            value={rule.strategy}
            change={(v) => change({ strategy: v as Strategy })}
            options={[
              ["value", text("性价比", "Value")],
              ["cost", text("成本最低", "Lowest cost")],
              ["reliability", text("可靠性最高", "Reliability")],
              ["latency", text("P95 耗时最短", "Lowest P95")],
              ["priority", text("优先级最高", "Priority")],
              ["balanced", text("组合评分", "Weighted score")],
            ]}
          />
        </div>
        <div className="col-span-2 grid min-w-0 gap-1">
          <span className="font-medium">{kindLabel}</span>
          <Choice
            label={kindLabel}
            value={rule.modelKind ?? "all"}
            change={(value) => change({ modelKind: value === "all" ? undefined : value as DynamicRule["modelKind"], pin: "" })}
            options={[
              ["all", text("不限类型", "All types")],
              ["image", text("图片生成", "Image generation")],
              ["text", text("非生图", "Non-image")],
            ]}
          />
          {rule.modelKind === "image" && (
            <p className="text-xs text-muted-foreground">{text(
              "仅匹配模型目录中同名、同协议的生图模型。请分开配置 OpenAI 图片和 Gemini 原生接口。",
              "Matches image generators with the same ID and protocol in the catalog. Keep OpenAI Images and native Gemini endpoints separate."
            )}</p>
          )}
        </div>
        {number("limit", text("最多目标数", "Max targets"))}
        {number("windowMin", text("统计窗口（分钟）", "Window (min)"))}
      </div>
      {(rule.strategy === "balanced" ||
        !Object.values(rule.weights).some((n) => n > 0) ||
        Object.values(rule.weights).some(
          (n) => !Number.isFinite(n) || n < 0 || n > 100
        )) && (
        <section className="grid gap-2 border-t pt-3">
          <div className="flex items-center gap-1">
            <h3 className="font-semibold">{weights}</h3>
            <InfoHint
              label={weights}
              description={text(
                "各项填 0–100，按总权重折算，不要求总和为 100。0 表示不计入。",
                "Set each weight to 0–100. Scores are normalized by total weight. Zero omits a factor."
              )}
            />
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {number("cost", text("成本", "Cost"))}
            {number("reliability", text("可靠性", "Reliability"))}
            {number("latency", text("延迟", "Latency"))}
            {number("priority", text("优先级", "Priority"))}
          </div>
          {!Object.values(rule.weights).some((n) => n > 0) && (
            <p role="alert" className="text-destructive">
              {text(
                "至少一个权重须大于 0。",
                "At least one weight must be positive."
              )}
            </p>
          )}
        </section>
      )}
      <section className="grid gap-2 border-t pt-3">
        <div className="flex flex-wrap items-center gap-1">
          <h3 className="font-semibold">{filters}</h3>
          <InfoHint
            label={filters}
            description={text(
              "按渠道与模型在统计窗口内的样本数、成功率和实际倍率筛选，同时满足所有条件。有效新价要求手动价或未过期的同步价，目录价不算。",
              "All filters must pass for this channel and model. Fresh pricing requires a manual or non-stale synced price; catalog estimates do not count."
            )}
          />
          <span className="text-muted-foreground">
            {text("0 表示不限", "0 = no limit")}
          </span>
        </div>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {number("minSamples", text("最少样本", "Min samples"))}
          {number("minSuccess", text("最低成功率 %", "Min success %"))}
          {number("maxRate", text("最高倍率", "Max rate"))}
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          <Check
            checked={rule.requirePrice}
            change={(requirePrice) => change({ requirePrice })}
          >
            {text("仅有报价", "Priced only")}
          </Check>
          <Check
            checked={rule.requireFresh}
            change={(requireFresh) => change({ requireFresh })}
          >
            {text("仅有效新价", "Fresh prices only")}
          </Check>
          <Check
            checked={rule.excludeRenewal}
            change={(excludeRenewal) => change({ excludeRenewal })}
          >
            {text("排除待续费", "Skip renewal alerts")}
          </Check>
        </div>
      </section>
      <ChannelFilters rule={rule} providers={providers} change={change} />
      <UsageInputs
        key={rule.model}
        rule={rule}
        change={change}
        onUnauthorized={onUnauthorized}
        setBusy={setBusy}
      />
      {dynamic && (
        <section className="grid gap-2 border-t pt-3">
          <div className="flex items-center gap-1">
            <h3 className="font-semibold">{refresh}</h3>
            <InfoHint
              label={refresh}
              description={text(
                "重排不等于同步价格。价格同步还需全局及渠道授权。首选仍符合条件时，在保持期内或分差不足时尽量保留它；固定首选优先。",
                "Reranking is independent of price sync, which also needs global and channel permission. An eligible primary is normally kept during the hold or when the score gain is too small. A valid pin takes precedence."
              )}
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            {number("refreshMin", text("重排间隔（分钟）", "Rerank (min)"))}
            {number(
              "priceRefreshMin",
              text("价格刷新（分钟）", "Price refresh (min)")
            )}
            {number("freshMin", text("价格有效期（分钟）", "Freshness (min)"))}
            {number("holdMin", text("首选保持（分钟）", "Primary hold (min)"))}
            {number("margin", text("换首选最低分差", "Min score gain"))}
          </div>
          <p className="text-muted-foreground">
            {text(
              "价格刷新和有效期填 0 继承全局设置；保持时间和最低分差填 0 关闭对应限制。",
              "Set price refresh and freshness to 0 to inherit global settings. Set hold or minimum gain to 0 to disable that restriction."
            )}
          </p>
        </section>
      )}
    </div>
  )
}
