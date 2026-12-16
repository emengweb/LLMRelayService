import { useId, useRef, useState } from "react"
import { Check, FileJson, Link2, Loader2, RefreshCw, Search, Unlink, Upload } from "lucide-react"
import { useTranslation } from "react-i18next"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { toast } from "@/components/ui/toast"
import { cn } from "@/lib/utils"
import { previewSource, saveBinding, syncPrice } from "./price-client"
import type { Binding, ChannelPrice, PriceKind, PriceRow, PriceSettings, Quote, SourcePreview } from "./price-client"
import { InfoHint } from "./route-info"

function ToggleRow({
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  label: string
  hint: string
  checked: boolean
  disabled: boolean
  onChange: (checked: boolean) => void
}) {
  const id = useId()
  return (
    <div className="flex min-w-0 items-center justify-between gap-2">
      <div className="flex min-w-0 items-center gap-1">
        <label htmlFor={id} className="cursor-pointer text-[13px] font-semibold">
          {label}
        </label>
        <InfoHint label={label} description={hint} />
      </div>
      <Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onChange} />
    </div>
  )
}

export function PriceSyncFields({
  settings,
  onChange,
  disabled,
}: {
  settings: PriceSettings
  onChange: (value: PriceSettings) => void
  disabled: boolean
}) {
  const { i18n } = useTranslation()
  const en = i18n.language.startsWith("en")
  const min = en ? "min" : "分钟"
  const fields: [Exclude<keyof PriceSettings, "enabled">, string, string, number, number, string][] = [
    [
      "intervalMin",
      en ? "Default sync interval" : "默认同步周期",
      en
        ? "Used by channels that allow scheduled sync and inherit the system interval."
        : "已授权周期同步的渠道，在未指定独立周期时使用此值。",
      5,
      43200,
      min,
    ],
    [
      "freshMin",
      en ? "Price freshness" : "价格新鲜度",
      en
        ? "Prices older than this are marked stale. Dynamic rules can require fresh prices."
        : "超过此时长的报价标为过期。动态规则可要求只用新鲜报价。",
      5,
      43200,
      min,
    ],
    [
      "timeoutMs",
      en ? "Fetch timeout" : "请求超时",
      en
        ? "Maximum wait for a price source to respond, in milliseconds."
        : "单次请求价格源的最长等待时间，单位为毫秒。",
      1000,
      30000,
      "ms",
    ],
    [
      "concurrency",
      en ? "Concurrency" : "同步并发数",
      en ? "Limits the number of simultaneous price syncs." : "限制同时进行的价格同步任务数。",
      1,
      8,
      "",
    ],
    [
      "minGapMin",
      en ? "Minimum refresh gap" : "最短刷新间隔",
      en ? "Limits how frequently the same channel can be refreshed." : "限制同一渠道连续刷新价格的频率。",
      1,
      1440,
      min,
    ],
    [
      "maxChangePct",
      en ? "Price change threshold" : "异常涨跌阈值",
      en
        ? "When a change exceeds this percentage in either direction, review and confirm the new prices in the channel editor."
        : "涨价或降价幅度超过阈值时，需到渠道编辑中重新检测、核对并确认新价。",
      1,
      1000,
      "%",
    ],
  ]
  return (
    <div className="mt-4 grid min-w-0 gap-3.5 md:grid-cols-2">
      <div className="rounded-xl border bg-muted/30 p-4 md:col-span-2">
        <ToggleRow
          label={en ? "Automatic price sync" : "自动同步价格"}
          hint={
            en
              ? "This global switch does not grant permission to individual channels. Enable scheduled sync and dynamic refresh separately in each channel."
              : "总开关不会自动授权渠道。周期同步、动态刷新分别在各渠道的「价格与倍率」中授权。"
          }
          checked={settings.enabled}
          onChange={(enabled) => onChange({ ...settings, enabled })}
          disabled={disabled}
        />
        <p className="mt-1 text-[11.5px] text-muted-foreground">
          {en
            ? "Only channels with a bound online source and the corresponding permission can refresh automatically."
            : "只有绑定了在线价格源并授予相应权限的渠道才会自动刷新。"}
        </p>
      </div>
      {fields.map(([key, label, hint, low, high, unit]) => {
        const value = settings[key]
        const decimal = key === "maxChangePct"
        const invalid =
          !Number.isFinite(value) || (!decimal && !Number.isInteger(value)) || value < low || value > high
        const id = `price-${key}`
        return (
          <div key={key} className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-xl border p-4">
            <div className="min-w-0">
              <div className="flex items-center gap-1">
                <label htmlFor={id} className="text-[13.5px] font-semibold">
                  {label}
                </label>
                <InfoHint label={label} description={hint} />
              </div>
              <span
                id={`${id}-range`}
                className={cn("text-[11.5px] text-muted-foreground", invalid && "text-destructive")}
              >
                {decimal ? (en ? "Range" : "范围") : en ? "Whole number" : "整数"} · {low} – {high} {unit}
              </span>
            </div>
            <div className="relative w-full sm:w-[132px]">
              <Input
                id={id}
                type="number"
                inputMode={decimal ? "decimal" : "numeric"}
                min={low}
                max={high}
                step={decimal ? "any" : 1}
                required
                aria-invalid={invalid}
                aria-describedby={`${id}-range`}
                disabled={disabled}
                className={cn("font-mono tabular-nums", unit && "pr-11")}
                value={Number.isFinite(value) ? value : ""}
                onChange={(event) =>
                  onChange({
                    ...settings,
                    [key]: event.currentTarget.valueAsNumber,
                  })
                }
              />
              <span className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-xs text-muted-foreground">
                {unit}
              </span>
            </div>
          </div>
        )
      })}
    </div>
  )
}

const emptyBinding: Binding = {
  kind: "auto",
  url: "",
  groupId: "",
  rateOverride: null,
  auto: false,
  dynamic: false,
  intervalMin: 0,
  useForCost: false,
  useForQuota: false,
}
const maxJsonSize = 4 * 1024 * 1024
const priceErrors = new Map([
  ["No price groups", "没有识别到价格分组，请检查格式与来源。"],
  ["Invalid URL", "请输入有效的 HTTPS 价格源地址。"],
  [
    "Use an HTTPS price address without credentials or query parameters",
    "请使用不含凭据、查询参数和锚点的 HTTPS 地址。",
  ],
  ["No matching model for this group", "此分组没有可匹配的渠道模型，请改选分组。"],
  ["Group or price changed. Preview and confirm.", "分组或价格发生异常变化，请重新预览并确认。"],
  ["Sync failed. Previous prices retained.", "同步失败，已保留上次价格。"],
  ["Preview this channel and select its group first", "预览已失效，请重新预览并确认分组。"],
  ["Upstream changed; confirm the price group again.", "上游连接已变更，请重新检测并绑定分组。"],
  ["Select an enabled channel with a confirmed source", "请先启用渠道并确认价格源。"],
])
const priceUnits = [
  ["input", "输入", "Input"],
  ["output", "输出", "Output"],
  ["cache_read", "缓存读取", "Cache read"],
  ["cache_write", "缓存写入", "Cache write"],
  ["perRequest", "每次请求", "Per request"],
] as const

function amount(quote: Quote | null | undefined, key: (typeof priceUnits)[number][0], rate = 1) {
  if (!quote || (quote.perRequest !== undefined && key !== "perRequest")) return null
  const value = quote[key]
  return value === undefined ? null : `$${Number((value * rate).toPrecision(12))}`
}

function GroupQuotePreview({
  group,
  rate,
  rows,
}: {
  group: SourcePreview["groups"][number]
  rate: number
  rows: PriceRow[]
}) {
  const { i18n } = useTranslation()
  const en = i18n.language.startsWith("en")
  const [query, setQuery] = useState("")
  const [limit, setLimit] = useState(8)
  const current = new Map(rows.map((row) => [row.model, row]))
  const models = [...new Set([...Object.keys(group.prices), ...current.keys()])]
  const filtered = models.filter((model) => model.toLowerCase().includes(query.trim().toLowerCase()))
  const matched = rows.filter((row) => Object.hasOwn(group.prices, row.model)).length
  return (
    <section className="min-w-0 space-y-2" aria-label={en ? "Price preview" : "价格预览"}>
      <div className="flex flex-wrap items-center justify-between gap-1 text-xs">
        <span className="font-semibold" role="status">
          {en
            ? `Preview · ${matched}/${rows.length} channel models matched`
            : `预览 · 匹配 ${matched}/${rows.length} 个渠道模型`}
        </span>
        <span className="font-mono text-[11px] text-muted-foreground">
          USD / 1M tokens · {en ? "or per request" : "或按次"}
        </span>
      </div>
      {models.length > 8 && (
        <Input
          aria-label={en ? "Filter models" : "筛选模型"}
          placeholder={en ? "Filter models" : "筛选模型"}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            setLimit(8)
          }}
        />
      )}
      <div className="max-h-80 overflow-auto overscroll-contain rounded-[10px] border">
        <table className="w-full table-fixed text-right text-xs">
          <thead className="sticky top-0 bg-muted text-muted-foreground">
            <tr>
              <th className="p-2 text-left font-medium">{en ? "Unit" : "计价项"}</th>
              <th className="p-2 font-medium">{en ? "Current" : "当前价"}</th>
              <th className="p-2 font-semibold text-accent-foreground">
                {en ? "Group" : "分组新价"} ×{rate}
              </th>
            </tr>
          </thead>
          {filtered.slice(0, limit).map((model) => {
            const row = current.get(model)
            const old = row?.price
            const next: Quote | undefined = Object.hasOwn(group.prices, model) ? group.prices[model] : undefined
            return (
              <tbody key={model} className="border-t">
                <tr>
                  <th colSpan={3} scope="rowgroup" className="bg-muted/30 px-2 py-1.5 text-left font-medium">
                    <span className="font-mono break-all">{model}</span>
                    {row?.source === "manual" && (
                      <span className="ml-2 text-lrs-warn">
                        {en ? "Manual price takes precedence" : "手动价优先"}
                      </span>
                    )}
                    {!row && (
                      <span className="ml-2 text-muted-foreground">{en ? "Not on channel" : "未配置此模型"}</span>
                    )}
                    {!next && (
                      <span className="ml-2 text-muted-foreground">{en ? "No group quote" : "分组未报价"}</span>
                    )}
                  </th>
                </tr>
                {priceUnits.map(([key, zh, english]) => {
                  const before = amount(old, key)
                  const after = amount(next, key, rate)
                  if (!before && !after) return null
                  return (
                    <tr key={key}>
                      <th scope="row" className="px-2 py-1 text-left font-normal text-muted-foreground">
                        {en ? english : zh}
                      </th>
                      <td className="px-2 py-1 font-mono break-all tabular-nums">{before ?? "—"}</td>
                      <td className="px-2 py-1 font-mono break-all text-accent-foreground tabular-nums">
                        {after ?? "—"}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            )
          })}
        </table>
        {!filtered.length && (
          <p className="p-3 text-center text-muted-foreground">{en ? "No matching models" : "没有匹配的模型"}</p>
        )}
        {filtered.length > limit && (
          <Button type="button" variant="ghost" className="w-full" onClick={() => setLimit(limit + 8)}>
            {en ? "Show more" : "查看更多"} ({filtered.length - limit})
          </Button>
        )}
      </div>
    </section>
  )
}

export function ChannelPriceSettings({
  current,
  rows,
  settings,
  onChange,
  onUnauthorized,
}: {
  current: ChannelPrice
  rows: PriceRow[]
  settings: PriceSettings
  onChange: (next: ChannelPrice) => Promise<void>
  onUnauthorized: () => void
}) {
  const { t, i18n } = useTranslation()
  const en = i18n.language.startsWith("en")
  const saved = current.binding ?? emptyBinding
  const imported = Boolean(saved.groupId && !saved.url)
  const [isJson, setIsJson] = useState(imported)
  const [kind, setKind] = useState<PriceKind>(saved.kind)
  const [url, setUrl] = useState(saved.url)
  const [json, setJson] = useState("")
  const fileInput = useRef<HTMLInputElement>(null)
  const [preview, setPreview] = useState<SourcePreview | null>(null)
  const [groupId, setGroupId] = useState("")
  const [override, setOverride] = useState<string | null>(saved.rateOverride?.toString() ?? null)
  const [interval, setIntervalText] = useState(String(saved.intervalMin))
  const [options, setOptions] = useState(saved)
  const [busy, setBusy] = useState<"file" | "preview" | "sync" | "save" | "remove" | null>(null)
  const [removing, setRemoving] = useState(false)
  const [sourceError, setSourceError] = useState("")
  const [error, setError] = useState("")
  const group = preview?.groups.find((item) => item.id === groupId)
  const sourceChanged =
    isJson !== imported || kind !== saved.kind || (isJson ? Boolean(json.trim()) : url.trim() !== saved.url)
  const needsPreview = sourceChanged || Boolean(preview)
  const online = !isJson && Boolean(group ? preview?.url : saved.url && !sourceChanged)
  const rate = override === null ? (group?.rate ?? current.groupRate) : Number(override)
  const badRate = override === "" || !Number.isFinite(rate) || rate < 0 || rate > 10000
  const minutes = Number(interval)
  const badInterval =
    online && (interval === "" || !Number.isInteger(minutes) || (minutes !== 0 && (minutes < 5 || minutes > 43200)))
  const optionsChanged =
    options.auto !== saved.auto ||
    options.dynamic !== saved.dynamic ||
    options.useForCost !== saved.useForCost ||
    options.useForQuota !== saved.useForQuota
  const dirty =
    needsPreview ||
    override !== (saved.rateOverride?.toString() ?? null) ||
    minutes !== saved.intervalMin ||
    optionsChanged
  const busyNow = busy !== null
  const noMatches = group && !Object.keys(group.prices).length
  const canSave =
    dirty && !busyNow && !badInterval && !badRate && !noMatches && (!needsPreview || Boolean(group && preview?.token))
  const formats: Record<PriceKind, string> = {
    auto: en ? "Auto-detect" : "自动识别",
    sub2api: "Sub2API",
    newapi: "New API",
    litellm: "LiteLLM",
    custom: en ? "Custom" : "自定义",
  }

  function clearPreview() {
    setPreview(null)
    setGroupId("")
    setSourceError("")
    setError("")
    setRemoving(false)
  }

  function reset(next: Binding) {
    clearPreview()
    setIsJson(Boolean(next.groupId && !next.url))
    setJson("")
    setUrl(next.url)
    setKind(next.kind)
    setOptions(next)
    setIntervalText(String(next.intervalMin))
    setOverride(next.rateOverride?.toString() ?? null)
  }

  function report(err: unknown, showError: (message: string) => void) {
    const message = err instanceof Error ? err.message : String(err)
    if (message === "unauthorized") onUnauthorized()
    else showError(en ? message : (priceErrors.get(message) ?? message))
  }

  const tooLarge = en ? "JSON must be 4 MiB or smaller." : "JSON 不能超过 4 MiB。"
  async function readFile(file: File) {
    clearPreview()
    setJson("")
    if (file.size > maxJsonSize) {
      setSourceError(tooLarge)
      return
    }
    setBusy("file")
    try {
      setJson(await file.text())
    } catch {
      setSourceError(en ? "Cannot read this file. Try pasting its JSON instead." : "无法读取文件，请直接粘贴 JSON。")
    } finally {
      setBusy(null)
    }
  }

  async function detect() {
    clearPreview()
    let raw: unknown
    if (isJson) {
      if (new Blob([json]).size > maxJsonSize) {
        setSourceError(tooLarge)
        return
      }
      try {
        raw = JSON.parse(json)
        if (raw === null || typeof raw !== "object") throw new Error()
      } catch {
        setSourceError(en ? "Enter a valid JSON object or array of prices." : "请输入有效的价格 JSON 对象或数组。")
        return
      }
    }
    setBusy("preview")
    try {
      const result = await previewSource(current.channel, kind, isJson ? "" : url.trim(), raw)
      if (!result.groups.length) {
        setSourceError(en ? "No groups found. Check the source and format." : "未找到分组，请检查价格源与格式。")
        return
      }
      setPreview(result)
      // A first binding, a different source, and an import always require an explicit choice.
      if (
        !isJson &&
        saved.groupId &&
        result.url === saved.url &&
        kind === saved.kind &&
        result.groups.some((item) => item.id === saved.groupId)
      ) {
        setGroupId(saved.groupId)
      }
    } catch (err) {
      report(err, setSourceError)
    } finally {
      setBusy(null)
    }
  }

  async function apply(action: "sync" | "save" | "remove") {
    if (busyNow || (action === "save" && !canSave)) return
    setError("")
    setBusy(action)
    try {
      const binding: Binding = {
        ...options,
        kind,
        url: preview?.url ?? saved.url,
        groupId: group?.id ?? saved.groupId,
        rateOverride: override === null ? null : rate,
        auto: online && options.auto,
        dynamic: online && options.dynamic,
        intervalMin: online ? minutes : 0,
      }
      const next =
        action === "sync"
          ? await syncPrice(current.channel)
          : action === "remove"
            ? await saveBinding(current.channel, null)
            : await saveBinding(current.channel, binding, preview?.token)
      reset(next.binding ?? emptyBinding)
      await onChange(next)
      if (action === "sync") {
        if (next.error) return
        if (next.checkedAt === current.checkedAt) {
          toast(
            en
              ? `No new check. The minimum gap is ${settings.minGapMin} min.`
              : `未触发新检查，最短刷新间隔为 ${settings.minGapMin} 分钟。`
          )
          return
        }
      }
      toast.success(
        action === "sync" ? (en ? "Prices synced" : "价格已同步") : en ? "Price settings saved" : "价格设置已保存"
      )
    } catch (err) {
      report(err, setError)
    } finally {
      setBusy(null)
    }
  }

  const groupLabel = en ? "Price group" : "价格分组"
  const sourceLabel = en ? "Price source" : "价格源"
  const rateLabel = en ? "Group multiplier" : "分组倍率"
  const intervalLabel = en ? "Sync interval (min)" : "同步周期（分钟）"
  const switches = [
    [
      "auto",
      en ? "Scheduled sync" : "允许周期同步",
      en ? "Let the system refresh this channel on a schedule." : "允许系统按指定周期自动获取本渠道价格。",
    ],
    [
      "dynamic",
      en ? "Dynamic refresh" : "允许动态刷新",
      en
        ? "Allow dynamic routing rules to request a price refresh for this channel."
        : "允许动态路由规则按需触发此渠道的价格刷新，与周期同步互不依赖。",
    ],
    [
      "useForCost",
      en ? "Cost tracking" : "用于成本统计",
      en
        ? "Use channel prices to calculate costs. This does not enable key quota deductions."
        : "用渠道价格计算请求成本。此项不会同时开启密钥额度扣减。",
    ],
    [
      "useForQuota",
      en ? "Key quota" : "用于密钥额度",
      en
        ? "Use channel prices for API key quota deductions, independently of cost tracking."
        : "按渠道价格扣减密钥额度，与成本统计开关相互独立。",
    ],
  ] as const

  return (
    <div className="@container flex min-w-0 flex-col gap-5 text-xs leading-relaxed" aria-busy={busyNow}>
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-muted/30 p-3.5">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[13.5px] font-bold break-all">
                {saved.groupId ? current.groupName || saved.groupId : en ? "No price group bound" : "未绑定价格分组"}
              </span>
              <span className="rounded-md bg-accent px-2 py-0.5 font-mono font-semibold text-accent-foreground">
                {en ? "Active" : "生效"} ×{current.rate}
              </span>
              {saved.groupId && current.stale && (
                <span className="rounded-md bg-lrs-warn-bg px-2 py-0.5 text-lrs-warn">{en ? "Stale" : "已过期"}</span>
              )}
            </div>
            <p className="text-[11.5px] text-muted-foreground">
              {saved.groupId
                ? `${imported ? "JSON" : formats[saved.kind]} · ${en ? "Matched" : "已匹配"} ${current.matched}/${current.total}`
                : en
                  ? "Set a multiplier on its own or preview a source below."
                  : "可单独设置倍率，也可先检测并绑定价格源。"}
              {current.updatedAt > 0 &&
                ` · ${en ? "Updated" : "更新于"} ${new Date(current.updatedAt).toLocaleString(i18n.language)}`}
              {current.checkedAt > 0 && current.checkedAt !== current.updatedAt && (
                <span className="block">
                  {en ? "Last checked" : "上次检查"} {new Date(current.checkedAt).toLocaleString(i18n.language)}
                </span>
              )}
            </p>
          </div>
          {saved.url && saved.groupId && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busyNow || dirty || removing || !current.enabled}
              onClick={() => void apply("sync")}
            >
              <RefreshCw data-icon="inline-start" className={busy === "sync" ? "motion-safe:animate-spin" : ""} />
              {en ? "Sync now" : "手动同步"}
            </Button>
          )}
        </div>
        {saved.url && !current.enabled && (
          <p className="text-muted-foreground">
            {en ? "Enable the channel to sync its prices." : "启用渠道后才可同步价格。"}
          </p>
        )}
        {current.error && (
          <Alert variant="destructive">
            <AlertTitle>{en ? "Check the price source" : "请检查价格源"}</AlertTitle>
            <AlertDescription className="break-all">
              {en ? current.error : (priceErrors.get(current.error) ?? current.error)}
            </AlertDescription>
          </Alert>
        )}
      </div>

      <section className="min-w-0 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            <h3 className="text-[13.5px] font-bold">{sourceLabel}</h3>
            <InfoHint
              label={sourceLabel}
              description={
                en
                  ? "Detection only previews prices for the saved channel. Select a group and confirm to apply. JSON imports are snapshots, not live sources."
                  : "检测只会预览已保存渠道的报价，选组并确认后才生效。导入的 JSON 是一次性快照，不会联网更新。"
              }
            />
          </div>
          <div className="flex gap-1 rounded-[10px] bg-muted p-1" role="group" aria-label={sourceLabel}>
            {[false, true].map((local) => (
              <Button
                key={String(local)}
                type="button"
                size="xs"
                variant={isJson === local ? "outline" : "ghost"}
                aria-pressed={isJson === local}
                disabled={busyNow}
                onClick={() => {
                  if (local !== isJson) {
                    clearPreview()
                    setIsJson(local)
                  }
                }}
              >
                {local ? <FileJson /> : <Link2 />}
                {local ? "JSON" : en ? "Online" : "在线检测"}
              </Button>
            ))}
          </div>
        </div>
        <div className="grid min-w-0 items-end gap-2.5 @md:grid-cols-[8rem_minmax(0,1fr)]">
          <div className="space-y-1.5">
            <label htmlFor="price-kind" className="font-medium">
              {en ? "Source format" : "来源格式"}
            </label>
            <Select
              value={kind}
              disabled={busyNow}
              onValueChange={(value) => {
                clearPreview()
                setKind(value as PriceKind)
              }}
            >
              <SelectTrigger id="price-kind" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(formats).map(([id, name]) => (
                  <SelectItem key={id} value={id}>
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {isJson ? (
            <div className="flex flex-wrap items-center gap-2 @md:justify-end">
              <span className="text-muted-foreground">{en ? "Max 4 MiB" : "最大 4 MiB"}</span>
              <input
                ref={fileInput}
                hidden
                type="file"
                accept=".json,application/json"
                onChange={(event) => {
                  const file = event.target.files?.[0]
                  event.target.value = ""
                  if (file) void readFile(file)
                }}
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busyNow}
                onClick={() => fileInput.current?.click()}
              >
                <Upload data-icon="inline-start" />
                {en ? "Import JSON" : "导入 JSON"}
              </Button>
            </div>
          ) : (
            <div className="min-w-0 space-y-1.5">
              <div className="flex items-center gap-1">
                <label htmlFor="price-url" className="font-medium">
                  {en ? "Price source URL" : "价格源地址"}
                </label>
                <InfoHint
                  label={en ? "Price source URL" : "价格源地址"}
                  description={
                    en
                      ? "Leave blank to check the saved channel for Sub2API or New API, or enter a public HTTPS URL without credentials, query parameters or a fragment."
                      : "留空可从已保存渠道检测 Sub2API 或 New API。也可填写公开的 HTTPS 价格地址，不要包含凭据、查询参数或锚点。"
                  }
                />
              </div>
              <Input
                id="price-url"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                disabled={busyNow}
                value={url}
                onChange={(event) => {
                  clearPreview()
                  setUrl(event.target.value)
                }}
                placeholder={en ? "Leave blank to detect from channel" : "留空从渠道地址检测"}
              />
            </div>
          )}
        </div>
        {isJson && (
          <div className="space-y-1.5">
            <label htmlFor="price-json" className="font-medium">
              {en ? "Paste price JSON" : "粘贴价格 JSON"}
            </label>
            <Textarea
              id="price-json"
              value={json}
              disabled={busyNow}
              onChange={(event) => {
                clearPreview()
                setJson(event.target.value)
              }}
              spellCheck={false}
              className="[field-sizing:fixed] h-28 resize-y overflow-auto font-mono text-xs"
              placeholder={en ? "Paste JSON or choose a file above" : "粘贴 JSON 或选择上方文件"}
            />
            <p className="text-muted-foreground">
              {en
                ? "A snapshot cannot refresh automatically. Import a new file to update prices."
                : "JSON 快照不支持联网刷新。更新时请重新导入。"}
            </p>
          </div>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[11.5px] text-muted-foreground">
            {en ? "Previewing does not change active prices." : "检测与预览不会修改已生效的价格。"}
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busyNow || (isJson && !json.trim())}
            onClick={() => void detect()}
          >
            {busy === "preview" ? <Loader2 className="motion-safe:animate-spin" /> : <Search />}
            {isJson ? (en ? "Preview JSON" : "预览 JSON") : en ? "Detect price source" : "检测价格源"}
          </Button>
        </div>
        {sourceError && (
          <p role="alert" className="break-words text-destructive">
            {sourceError}
          </p>
        )}
        {preview && (
          <div className="space-y-2 rounded-[10px] border border-primary/25 bg-accent/40 p-3">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <label htmlFor="price-group" className="font-semibold">
                {groupLabel} · {preview.groups.length}
              </label>
              <span className="text-[11.5px] text-muted-foreground">
                {en ? "Select a group to compare" : "手动选组后对比新旧价"}
              </span>
            </div>
            {!isJson && preview.url && (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="min-w-0 font-mono text-[11px] break-all text-muted-foreground">{preview.url}</span>
                <Button
                  type="button"
                  variant="link"
                  size="xs"
                  className="px-0"
                  disabled={busyNow || url === preview.url}
                  onClick={() => setUrl(preview.url)}
                >
                  {url === preview.url ? (
                    <><Check data-icon="inline-start" />{en ? "URL added" : "已添加"}</>
                  ) : (
                    <><Link2 data-icon="inline-start" />{en ? "Use as price source URL" : "添加到价格源地址"}</>
                  )}
                </Button>
              </div>
            )}
            <Select
              value={groupId}
              disabled={busyNow}
              onValueChange={(value) => {
                setGroupId(value)
                setError("")
              }}
            >
              <SelectTrigger
                id="price-group"
                className="w-full min-w-0 bg-card [&_[data-slot=select-value]]:truncate"
              >
                <SelectValue placeholder={en ? "Choose a price group" : "请选择分组"} />
              </SelectTrigger>
              <SelectContent position="popper" className="max-w-[var(--radix-select-trigger-width)]">
                {preview.groups.map((item) => (
                  <SelectItem key={item.id} value={item.id} className="break-all">
                    {item.name || item.id} · ×{item.rate} · {Object.keys(item.prices).length}{" "}
                    {en ? "models" : "个模型"}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
      </section>

      <section className="space-y-3 border-t pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            <h3 className="text-[13.5px] font-bold">{rateLabel}</h3>
            <InfoHint
              label={rateLabel}
              description={
                en
                  ? "The channel multiplier is the group multiplier. By default it follows the source, or 1× without a group. A manual multiplier replaces it. Manually set model prices are final."
                  : "渠道倍率就是分组倍率。默认跟随来源，未绑定时为 1 倍。手动倍率替代来源倍率。模型手动价为最终价，不再乘倍率。"
              }
            />
          </div>
          <span className="font-mono text-xs text-accent-foreground">
            {en ? "Source" : "来源"} ×{group?.rate ?? current.groupRate} → {en ? "Effective" : "实际"}{" "}
            {badRate ? "—" : `×${rate}`}
          </span>
        </div>
        <div className="flex flex-wrap gap-2">
          <Select
            value={override === null ? "follow" : "override"}
            disabled={busyNow}
            onValueChange={(mode) => setOverride(mode === "follow" ? null : String(group?.rate ?? current.groupRate))}
          >
            <SelectTrigger className="min-w-0 flex-1 basis-40" aria-label={rateLabel}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="follow">{en ? "Follow group (default)" : "跟随分组（默认）"}</SelectItem>
              <SelectItem value="override">{en ? "Manual override" : "手动覆盖"}</SelectItem>
            </SelectContent>
          </Select>
          {override !== null && (
            <Input
              type="number"
              inputMode="decimal"
              min={0}
              max={10000}
              step="any"
              disabled={busyNow}
              aria-label={en ? "Manual multiplier" : "手动倍率"}
              aria-invalid={badRate}
              value={override}
              className="w-28 flex-1 basis-24 font-mono tabular-nums"
              onChange={(event) => setOverride(event.target.value)}
            />
          )}
        </div>
        {badRate && (
          <p role="alert" className="text-destructive">
            {en ? "Enter a multiplier from 0 to 10000." : "请输入 0 至 10000 之间的倍率。"}
          </p>
        )}
        <p className="rounded-[10px] bg-muted/40 px-3 py-2 text-[11.5px] text-muted-foreground">
          {en
            ? "Example: $2/M at 1.5× costs $3/M. Override with 0.8× to pay $1.60/M. Multipliers do not stack. Manual model prices are final."
            : "示例：原价 $2/M，跟随分组 1.5 倍为 $3/M；覆盖为 0.8 倍后是 $1.60/M。两者不相乘，模型手动价不再乘倍率。"}
        </p>
        {noMatches ? (
          <p role="alert" className="text-destructive">
            {en
              ? "No channel models match this group. Choose another group or check the saved model names."
              : "此分组没有匹配的渠道模型，请改选分组或检查已保存的模型名称。"}
          </p>
        ) : (
          group && !badRate && <GroupQuotePreview key={group.id} group={group} rate={rate} rows={rows} />
        )}
      </section>

      <section className="space-y-3 border-t pt-4">
        <h3 className="text-[13.5px] font-bold">{en ? "Refresh permissions & usage" : "刷新授权与价格用途"}</h3>
        <div className="grid gap-2.5 @md:grid-cols-2">
          {switches.map(([key, label, hint]) => (
            <div key={key} className="rounded-[10px] border px-3 py-2.5">
              <ToggleRow
                label={label}
                hint={hint}
                disabled={busyNow || ((key === "auto" || key === "dynamic") && !online)}
                checked={key === "auto" || key === "dynamic" ? online && options[key] : options[key]}
                onChange={(checked) => setOptions((prev) => ({ ...prev, [key]: checked }))}
              />
            </div>
          ))}
        </div>
        {!online ? (
          <p className="text-muted-foreground">
            {en
              ? "Select an online group to allow scheduled or dynamic refresh."
              : "选定在线价格分组后可授权周期同步或动态刷新。"}
          </p>
        ) : (
          !settings.enabled && (
            <p className="text-lrs-warn">
              {en
                ? "Automatic sync is off in system settings. Permissions can still be saved."
                : "系统设置中的自动同步已关闭，仍可保存渠道授权。"}
            </p>
          )
        )}
        {online && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="flex items-center gap-1">
                <label htmlFor="channel-price-interval" className="font-medium">
                  {intervalLabel}
                </label>
                <InfoHint
                  label={intervalLabel}
                  description={
                    en
                      ? "Only applies to scheduled sync. Use 0 to follow the system interval, or enter 5–43200 minutes."
                      : "仅用于周期同步。填 0 跟随系统设置，或指定 5 至 43200 分钟。"
                  }
                />
              </div>
              <p className={badInterval ? "text-destructive" : "text-muted-foreground"}>
                {en
                  ? `0 = system (${settings.intervalMin} min), or 5–43200`
                  : `0 跟随系统（${settings.intervalMin} 分钟），或填写 5–43200`}
              </p>
            </div>
            <Input
              id="channel-price-interval"
              className="w-28 font-mono"
              type="number"
              inputMode="numeric"
              min={0}
              max={43200}
              step={1}
              value={interval}
              disabled={busyNow}
              aria-invalid={badInterval}
              onChange={(event) => setIntervalText(event.target.value)}
            />
          </div>
        )}
      </section>

      {error && (
        <Alert variant="destructive">
          <AlertTitle>{t("common.errorOccurred")}</AlertTitle>
          <AlertDescription className="break-all">{error}</AlertDescription>
        </Alert>
      )}
      {needsPreview && !group && (
        <p role="status" className="text-accent-foreground">
          {preview
            ? en
              ? "Select a group before confirming."
              : "请选择分组，再确认绑定。"
            : en
              ? "Preview the new source before saving."
              : "请先预览新的价格源，再保存。"}
        </p>
      )}
      {removing ? (
        <div className="space-y-3 rounded-xl border border-destructive/25 p-3">
          <p>
            {en
              ? "Remove this channel’s price binding, multiplier and refresh permissions?"
              : "确认移除此渠道的价格绑定、倍率和刷新授权？"}
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" size="sm" variant="outline" disabled={busyNow} onClick={() => setRemoving(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={busyNow}
              onClick={() => void apply("remove")}
            >
              {en ? "Confirm removal" : "确认移除"}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2 border-t pt-4">
          {current.binding && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="text-destructive"
              disabled={busyNow}
              onClick={() => setRemoving(true)}
            >
              <Unlink data-icon="inline-start" />
              {en ? "Remove settings" : "移除价格设置"}
            </Button>
          )}
          <div className="ml-auto flex flex-wrap justify-end gap-2">
            {dirty && (
              <Button type="button" size="sm" variant="outline" disabled={busyNow} onClick={() => reset(saved)}>
                {t("common.cancel")}
              </Button>
            )}
            <Button type="button" size="sm" disabled={!canSave} onClick={() => void apply("save")}>
              {busy === "save" ? <Loader2 className="motion-safe:animate-spin" /> : <Check />}
              {preview ? (en ? "Confirm binding" : "确认绑定") : en ? "Save price settings" : "保存价格设置"}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
