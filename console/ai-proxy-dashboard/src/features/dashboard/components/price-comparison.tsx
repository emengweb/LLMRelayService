import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react"
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, History, RefreshCw, Route } from "lucide-react"
import { useTranslation } from "react-i18next"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Combobox } from "@/components/ui/combobox"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { TabsContent } from "@/components/ui/tabs"
import { fetchModelAliases } from "@/features/dashboard/api"
import { cn } from "@/lib/utils"
import {
  averageUsage,
  getPrices,
  openRouteDraft,
  syncPrice,
  type ChannelPrice,
  type PriceData,
  type PriceRow,
} from "./price-client"
import { InfoHint } from "./route-info"

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 10 })
function money(value?: number | null) {
  if (value == null) return "—"
  return value > 0 && value < 1e-10 ? `$${value.toExponential(2)}` : usd.format(value)
}

function time(value: number, en: boolean) {
  return value ? new Date(value).toLocaleString(en ? "en-US" : "zh-CN", { dateStyle: "short", timeStyle: "short" }) : "—"
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function Choice<K extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
}: {
  label: string
  value: K
  options: readonly (readonly [K, string])[]
  onChange: (value: K) => void
  disabled?: boolean
}) {
  const id = useId()
  return (
    <div className="min-w-0 space-y-1.5">
      <Label htmlFor={id} className="text-muted-foreground">
        {label}
      </Label>
      <Select value={value} onValueChange={(v) => onChange(v as K)} disabled={disabled}>
        <SelectTrigger id={id} className="w-full *:data-[slot=select-value]:truncate">
          <SelectValue />
        </SelectTrigger>
        <SelectContent position="popper" className="max-w-[calc(100vw-2rem)]">
          {options.map(([key, name]) => (
            <SelectItem key={key} value={key} className="break-all">
              {name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}

function Numeric({
  label,
  value,
  onChange,
  max,
  disabled,
  fractional = false,
}: {
  label: string
  value: string
  onChange: (value: string) => void
  max?: number
  disabled?: boolean
  fractional?: boolean
}) {
  const id = useId()
  return (
    <div className="min-w-0 space-y-1.5">
      <Label htmlFor={id} className="text-muted-foreground">
        {label}
      </Label>
      <Input
        id={id}
        type="number"
        inputMode={fractional ? "decimal" : "numeric"}
        min={0}
        max={max}
        step={fractional ? "any" : 1}
        placeholder="—"
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        className="tabular-nums invalid:border-destructive"
      />
    </div>
  )
}

// The API has already applied the channel's single effective rate. A zero quote is not a missing quote.
type Workload = { input: string; output: string; cachePct: string }
const initialUsage: Workload = { input: "10000", output: "2000", cachePct: "0" }
function parseUsage(draft: Workload) {
  const input = Number(draft.input),
    output = Number(draft.output),
    cachePct = Number(draft.cachePct)
  if (
    !draft.input ||
    !draft.output ||
    !draft.cachePct ||
    ![input, output].every((value) => Number.isSafeInteger(value) && value >= 0) ||
    !Number.isFinite(cachePct) ||
    cachePct < 0 ||
    cachePct > 100
  )
    return null
  return { input, output, cached: (input * cachePct) / 100 }
}

function estimate(row: PriceRow, usage: ReturnType<typeof parseUsage>) {
  const price = row.price
  if (!price || row.source === "unknown" || !usage) return null
  if (price.perRequest != null) return price.perRequest
  return (
    ((usage.input - usage.cached) * price.input +
      usage.cached * (price.cache_read ?? price.input) +
      usage.output * price.output) /
    1e6
  )
}

const initialFilters = {
  query: "",
  model: "",
  channel: "all",
  type: "all",
  source: "all",
  status: "all",
  samples: "",
  success: "",
  rate: "",
  view: "all",
}
type Filters = typeof initialFilters
type PickKind = "low" | "stable" | "balanced"
type Offer = PriceRow & { key: string; cost: number | null; availability: number | null; picks: PickKind[] }

// Compare like for like. A channel without successful samples cannot win a stability badge.
function recommend(group: Offer[]) {
  const usable = group.filter((r) => r.enabled && !r.renewal && !r.stale && r.cost != null)
  if (!usable.length) return
  const tie = (a: Offer, b: Offer) => b.priority - a.priority || a.channel.localeCompare(b.channel)
  const cheaper = (a: Offer, b: Offer) => a.cost! - b.cost! || tie(a, b)
  usable.sort(cheaper)[0].picks.push("low")
  const sampled = usable.filter((r) => r.total > 0 && r.success > 0)
  if (!sampled.length) return
  const reliability = (r: Offer) => (r.success + 1) / (r.total + 2)
  sampled.sort((a, b) => reliability(b) - reliability(a) || b.total - a.total || cheaper(a, b))[0].picks.push("stable")
  const low = usable[0].cost!,
    high = usable[usable.length - 1].cost!
  const score = (r: Offer) => 0.6 * (high === low ? 1 : (high - r.cost!) / (high - low)) + 0.4 * reliability(r)
  sampled.sort((a, b) => score(b) - score(a) || cheaper(a, b))[0].picks.push("balanced")
}

function filterOffers(rows: PriceRow[], filters: Filters, usage: ReturnType<typeof parseUsage>) {
  const q = filters.query.trim().toLowerCase()
  const groups = new Map<string, Offer[]>()
  for (const row of rows) {
    if (q && !row.model.toLowerCase().includes(q) && !row.channel.toLowerCase().includes(q)) continue
    if (filters.model && row.model !== filters.model) continue
    if (filters.channel !== "all" && `channel:${row.uuid}` !== filters.channel) continue
    if (filters.type !== "all" && row.type !== filters.type) continue
    if (filters.source === "stale" ? !row.stale : filters.source !== "all" && row.source !== filters.source) continue
    if (filters.status === "active" && (!row.enabled || row.renewal)) continue
    if (filters.status === "disabled" && row.enabled) continue
    if (filters.status === "renewal" && !row.renewal) continue
    if (filters.status === "explicit" && !row.explicitOnly) continue
    if (filters.rate && row.rate > Number(filters.rate)) continue
    if (row.total < Number(filters.samples)) continue
    const availability = row.total ? (100 * row.success) / row.total : null
    if (filters.success && (availability == null || availability < Number(filters.success))) continue
    const modelKey = JSON.stringify([row.type, row.model])
    const group = groups.get(modelKey) ?? []
    group.push({ ...row, key: JSON.stringify([row.uuid, row.model]), availability, cost: estimate(row, usage), picks: [] })
    groups.set(modelKey, group)
  }
  const result: Offer[] = []
  for (const group of groups.values()) {
    recommend(group)
    for (const row of group) {
      if (filters.view === "all" || row.picks.some((pick) => pick === filters.view)) result.push(row)
    }
  }
  return result
}

type SortKey =
  | "cost"
  | "input"
  | "output"
  | "cache_read"
  | "cache_write"
  | "availability"
  | "total"
  | "avgMs"
  | "p95Ms"
  | "rate"
  | "priority"
  | "updatedAt"
  | "channel"
  | "model"
type Order = { by: SortKey; desc: boolean }
function sortValue(row: Offer, key: SortKey) {
  switch (key) {
    case "input":
    case "output":
    case "cache_read":
    case "cache_write":
      return row.price?.perRequest != null ? null : row.price?.[key]
    case "updatedAt":
      return row.updatedAt || null
    default:
      return row[key]
  }
}
function compare(a: Offer, b: Offer, { by, desc }: Order) {
  const x = sortValue(a, by),
    y = sortValue(b, by)
  // Missing prices and missing samples sort last in either direction.
  if (x == null || y == null) return Number(x == null) - Number(y == null)
  const delta = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y))
  return desc ? -delta : delta
}

function SortChoice({
  en,
  label,
  order,
  onChange,
}: {
  en: boolean
  label: string
  order: Order
  onChange: (value: Order) => void
}) {
  const names: Record<SortKey, string> = {
    cost: en ? "Estimated cost" : "模拟成本",
    rate: en ? "Channel rate" : "渠道倍率",
    input: en ? "Input" : "输入价",
    output: en ? "Output" : "输出价",
    cache_read: en ? "Cache read" : "缓存读价",
    cache_write: en ? "Cache write" : "缓存写价",
    availability: en ? "Success rate" : "成功率",
    total: en ? "Samples" : "样本数",
    avgMs: en ? "Avg latency" : "平均耗时",
    p95Ms: en ? "P95 latency" : "P95 耗时",
    priority: en ? "Priority" : "优先级",
    updatedAt: en ? "Updated" : "更新时间",
    channel: en ? "Channel" : "渠道",
    model: en ? "Model" : "模型",
  }
  const direction = order.desc ? (en ? "Descending" : "降序") : en ? "Ascending" : "升序"
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-end gap-1">
      <Choice<SortKey>
        label={label}
        value={order.by}
        options={(Object.keys(names) as SortKey[]).map((k) => [k, names[k]])}
        onChange={(by) => onChange({ by, desc: ["availability", "total", "priority", "updatedAt"].includes(by) })}
      />
      <Button
        type="button"
        size="icon"
        variant="outline"
        aria-label={`${label} · ${direction}`}
        title={direction}
        onClick={() => onChange({ ...order, desc: !order.desc })}
      >
        {order.desc ? <ArrowDown /> : <ArrowUp />}
      </Button>
    </div>
  )
}

function Simulator({
  en,
  model,
  usage,
  onChange,
  onUnauthorized,
}: {
  en: boolean
  model: string
  usage: Workload
  onChange: (next: Workload) => void
  onUnauthorized: () => void
}) {
  const [loading, setLoading] = useState(false)
  const [samples, setSamples] = useState<number | null>(null)
  const [error, setError] = useState("")
  const active = useRef(true)
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  async function applyHistory() {
    setLoading(true)
    setError("")
    setSamples(null)
    try {
      const result = await averageUsage(model)
      if (!active.current) return
      setSamples(result.total)
      if (result.total)
        onChange({ input: String(result.input), output: String(result.output), cachePct: String(result.cachePct) })
    } catch (err) {
      if (message(err) === "unauthorized") onUnauthorized()
      else setError(message(err))
    } finally {
      setLoading(false)
    }
  }
  function edit(key: keyof Workload, value: string) {
    setSamples(null)
    setError("")
    onChange({ ...usage, [key]: value })
  }
  const title = en ? "Cost simulator" : "成本模拟"
  return (
    <div className="space-y-2 border-t pt-3">
      <div className="flex flex-wrap items-center gap-1">
        <span className="font-semibold">{title}</span>
        <InfoHint
          label={title}
          description={
            en
              ? "Estimated USD per call. Input includes cache hits. Missing cache-read rates use the input rate; cache writes are not simulated. Flat fees ignore tokens. History uses up to 5,000 successful requests for the exact model over the last 7 days."
              : "模拟单次请求的美元成本。输入含缓存命中，缺少缓存读价时按输入价估算，不模拟缓存写入。按次价与 Token 无关。历史平均取该请求模型近 7 天最多 5,000 条成功请求。"
          }
        />
        <span className="min-w-0 break-all text-muted-foreground" role="status">
          {!model
            ? en
              ? "Choose one model to use its history."
              : "选定一个模型后可使用历史平均值。"
            : samples === 0
              ? en
                ? "No usage samples. Inputs unchanged."
                : "暂无用量样本，保留当前输入。"
              : samples != null
                ? `${model} · ${en ? `7-day average · ${samples} samples` : `近 7 天平均 · ${samples} 个样本`}`
                : model}
        </span>
      </div>
      <div className="grid grid-cols-2 items-end gap-3 sm:grid-cols-4">
        <Numeric
          label={en ? "Input tokens" : "输入 Token"}
          value={usage.input}
          onChange={(v) => edit("input", v)}
          disabled={loading}
        />
        <Numeric
          label={en ? "Output tokens" : "输出 Token"}
          value={usage.output}
          onChange={(v) => edit("output", v)}
          disabled={loading}
        />
        <Numeric
          label={en ? "Cache hit %" : "缓存命中率 %"}
          value={usage.cachePct}
          onChange={(v) => edit("cachePct", v)}
          max={100}
          fractional
          disabled={loading}
        />
        <Button type="button" variant="outline" disabled={!model || loading} onClick={() => void applyHistory()}>
          <History className={loading ? "motion-safe:animate-spin" : ""} />
          {en ? "Use average" : "历史平均"}
        </Button>
      </div>
      {!parseUsage(usage) && (
        <p role="alert" className="text-destructive">
          {en
            ? "Enter non-negative whole token counts and a cache hit rate of 0–100%."
            : "Token 数须为非负整数，缓存命中率须在 0–100% 之间。"}
        </p>
      )}
      {error && (
        <p role="alert" className="break-all text-destructive">
          {error}
        </p>
      )}
    </div>
  )
}

function RoutePreview({
  en,
  rows,
  onClose,
  onUnauthorized,
}: {
  en: boolean
  rows: Offer[]
  onClose: () => void
  onUnauthorized: () => void
}) {
  const [aliases, setAliases] = useState<string[] | null>(null)
  const [alias, setAlias] = useState("")
  const [error, setError] = useState("")
  useEffect(() => {
    let active = true
    fetchModelAliases()
      .then((data) => {
        if (active) setAliases(data.aliases.map((item) => item.alias))
      })
      .catch((err) => {
        if (!active) return
        if (message(err) === "unauthorized") onUnauthorized()
        else setError(message(err))
      })
    return () => {
      active = false
    }
  }, [onUnauthorized])
  const existing = aliases?.find((name) => name === alias)
  function open() {
    try {
      openRouteDraft({
        targets: rows.map((row) => ({ provider: row.uuid, model: row.model })),
        ...(existing ? { alias: existing } : {}),
      })
    } catch (err) {
      setError(message(err))
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(value) => {
        if (!value) onClose()
      }}
    >
      <DialogContent className="min-w-0 sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{en ? "Route draft" : "路由草稿"}</DialogTitle>
          <DialogDescription>
            {en
              ? "Targets follow the current sort order. A new route starts with the first target. Appending keeps existing targets first. Review and save in Routes."
              : "目标按当前排序带入。新建时首项优先，追加时原目标在前。跳转到路由页检查并保存才会生效。"}
          </DialogDescription>
        </DialogHeader>
        <div className="min-w-0 space-y-1.5">
          <span className="text-muted-foreground">{en ? "Destination" : "目标路由"}</span>
          <Combobox
            value={alias}
            options={(aliases ?? []).map((name) => ({ value: name, label: name }))}
            onChange={setAlias}
            placeholder={en ? "New route" : "新建路由"}
            searchPlaceholder={en ? "Find a route to append to" : "搜索要追加的已有路由"}
            emptyText={aliases ? (en ? "No matching routes" : "没有匹配路由") : en ? "Loading…" : "加载中…"}
          />
          {alias && (
            <Button type="button" variant="link" size="xs" onClick={() => setAlias("")}>
              {en ? "Create a new route instead" : "改为新建路由"}
            </Button>
          )}
        </div>
        <ol className="max-h-[40dvh] min-w-0 list-decimal space-y-2 overflow-y-auto rounded-lg border py-3 pr-3 pl-9 tabular-nums">
          {rows.map((row) => (
            <li key={row.key} className="break-all">
              <span className="font-medium">{row.channel}</span> / <span className="font-mono">{row.model}</span>
              <span className="ml-2 text-muted-foreground">
                {protocol(row)} · {money(row.cost)}
              </span>
              {row.renewal && <Badge variant="destructive">{en ? "Renewal needed" : "需续费"}</Badge>}
              {row.stale && <Badge variant="destructive">{en ? "Stale" : "过期"}</Badge>}
            </li>
          ))}
        </ol>
        {error && (
          <p role="alert" className="break-all text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            {en ? "Cancel" : "取消"}
          </Button>
          <Button type="button" onClick={open}>
            {existing ? (en ? "Append to draft" : "追加到路由草稿") : en ? "Create draft" : "新建路由草稿"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

type PanelProps = {
  en: boolean
  data: PriceData
  busy: boolean
  refresh: () => void
  onUnauthorized: () => void
}

function ComparePanel({
  en,
  data,
  busy,
  refresh,
  onUnauthorized,
  windowMin,
  changeWindow,
}: PanelProps & {
  windowMin: number
  changeWindow: (minutes: number) => void
}) {
  const [filters, setFilters] = useState(initialFilters)
  const [usage, setUsage] = useState(initialUsage)
  const [primary, setPrimary] = useState<Order>({ by: "cost", desc: false })
  const [secondary, setSecondary] = useState<Order>({ by: "availability", desc: true })
  const [selected, setSelected] = useState(new Set<string>())
  const [preview, setPreview] = useState<Offer[] | null>(null)
  function filter(change: Partial<Filters>) {
    setFilters({ ...filters, ...change })
    setSelected(new Set())
  }
  const models = useMemo(
    () => [...new Set(data.rows.map((r) => r.model))].sort().map((model) => ({ value: model, label: model })),
    [data.rows]
  )
  const offers = useMemo(() => {
    const rows = filterOffers(data.rows, filters, parseUsage(usage))
    return rows.sort(
      (a, b) =>
        compare(a, b, primary) ||
        compare(a, b, secondary) ||
        a.model.localeCompare(b.model) ||
        a.channel.localeCompare(b.channel)
    )
  }, [data.rows, filters, usage, primary, secondary])
  const chosen = offers.filter((row) => selected.has(row.key) && row.enabled)
  const historicalModel =
    filters.model || (offers.length && offers.every((r) => r.model === offers[0].model) ? offers[0].model : "")
  const source = sourceLabels(en)
  const all = en ? "All" : "全部"
  const title = en ? "Compare prices" : "价格比较"
  const recommendation = en ? "Recommendations" : "推荐规则"
  const availability = en ? "Availability" : "可用性"
  const invalid =
    Number(filters.samples) < 0 ||
    !Number.isInteger(Number(filters.samples)) ||
    Number(filters.success) < 0 ||
    Number(filters.success) > 100 ||
    Number(filters.rate) < 0
  return (
    <Card className="min-w-0 pt-0">
      <CardHeader>
        <div className="flex flex-wrap items-center gap-1">
          <CardTitle>{title}</CardTitle>
          <InfoHint
            label={title}
            description={
              en
                ? "These USD quotes include any applicable group multiplier, even for a reference price with a rate override. Manual prices are final. Stale prices are the last known values; unknown is not free."
                : "美元报价已含适用的分组倍率，单独覆盖倍率时参考价也会计入。手动价即最终价，不再乘倍率。过期价仅代表上次取值，未知不等于免费。"
            }
          />
          <Button type="button" variant="outline" size="sm" className="ml-auto" disabled={busy} onClick={refresh}>
            <RefreshCw />
            {en ? "Refresh" : "刷新"}
          </Button>
        </div>
        <CardDescription>
          {en
            ? "USD per million tokens unless billed per call. Compare the same workload across channels."
            : "除按次计价外，单价均为美元 / 百万 Token。使用同一组用量比较渠道成本。"}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-2 items-end gap-3 md:grid-cols-3 xl:grid-cols-6">
          <div className="min-w-0 space-y-1.5">
            <Label htmlFor="price-search" className="text-muted-foreground">
              {en ? "Search" : "搜索"}
            </Label>
            <Input
              type="search"
              id="price-search"
              value={filters.query}
              placeholder={en ? "Model or channel" : "模型或渠道"}
              onChange={(e) => filter({ query: e.target.value })}
            />
          </div>
          <div className="min-w-0 space-y-1.5">
            <span className="block leading-none text-muted-foreground">{en ? "Model" : "模型"}</span>
            <Combobox
              options={models}
              value={filters.model}
              onChange={(model) => filter({ model })}
              placeholder={en ? "All models" : "全部模型"}
              searchPlaceholder={en ? "Search models" : "搜索模型"}
              emptyText={en ? "No models" : "无匹配模型"}
            />
          </div>
          <Choice
            label={en ? "Channel" : "渠道"}
            value={filters.channel}
            onChange={(channel) => filter({ channel })}
            options={[["all", all], ...data.channels.map((c) => [`channel:${c.uuid}`, c.channel] as const)]}
          />
          <Choice
            label={en ? "Protocol" : "协议"}
            value={filters.type}
            onChange={(type) => filter({ type })}
            options={[
              ["all", all],
              ["openai", "OpenAI"],
              ["anthropic", "Anthropic"],
            ]}
          />
          <Choice
            label={en ? "Price source" : "价格来源"}
            value={filters.source}
            onChange={(source) => filter({ source })}
            options={[["all", all], ...Object.entries(source)]}
          />
          <Choice
            label={en ? "Channel status" : "渠道状态"}
            value={filters.status}
            onChange={(status) => filter({ status })}
            options={[
              ["all", all],
              ["active", en ? "Enabled, no renewal" : "启用且无需续费"],
              ["disabled", en ? "Disabled" : "已禁用"],
              ["renewal", en ? "Renewal needed" : "需续费"],
              ["explicit", en ? "Explicit only" : "仅显式路由"],
            ]}
          />
          <Choice
            label={en ? "Sample window" : "样本窗口"}
            disabled={busy}
            value={String(windowMin)}
            onChange={(v) => changeWindow(Number(v))}
            options={[
              ["5", en ? "5 min" : "5 分钟"],
              ["15", en ? "15 min" : "15 分钟"],
              ["60", en ? "1 hour" : "1 小时"],
              ["360", en ? "6 hours" : "6 小时"],
              ["1440", en ? "24 hours" : "24 小时"],
            ]}
          />
          <Numeric
            label={en ? "Min. samples" : "最少样本数"}
            value={filters.samples}
            onChange={(samples) => filter({ samples })}
          />
          <Numeric
            label={en ? "Min. success %" : "最低成功率 %"}
            fractional
            max={100}
            value={filters.success}
            onChange={(success) => filter({ success })}
          />
          <Numeric
            label={en ? "Max. channel rate" : "最高渠道倍率"}
            fractional
            value={filters.rate}
            onChange={(rate) => filter({ rate })}
          />
          <div className="col-span-2 flex flex-wrap items-center justify-end gap-2">
            <div className="flex items-center text-muted-foreground">
              {availability}
              <InfoHint
                label={availability}
                description={
                  en
                    ? "Successes / requests and latency for this channel and model during the selected period. No samples means unknown, not zero success. A blank threshold does not filter."
                    : "按所选时间窗口展示该渠道与模型的成功次数 / 请求数和耗时。无样本不等于成功率为零。阈值留空表示不限制。"
                }
              />
            </div>
            <Button variant="ghost" type="button" onClick={() => filter(initialFilters)}>
              {en ? "Reset filters" : "重置筛选"}
            </Button>
          </div>
        </div>
        {invalid && (
          <p role="alert" className="text-destructive">
            {en
              ? "Use whole sample counts, 0–100% success and a non-negative multiplier."
              : "样本数须为非负整数，成功率为 0–100%，倍率不可为负。"}
          </p>
        )}
        <Simulator
          key={historicalModel}
          en={en}
          model={historicalModel}
          usage={usage}
          onChange={setUsage}
          onUnauthorized={onUnauthorized}
        />
        <div className="grid grid-cols-2 items-end gap-3 border-t pt-3 md:grid-cols-3 xl:grid-cols-[1fr_1fr_1.2fr_auto]">
          <SortChoice
            label={en ? "Sort by" : "主要排序"}
            en={en}
            order={primary}
            onChange={(next) => {
              if (next.by === secondary.by) setSecondary(primary)
              setPrimary(next)
            }}
          />
          <SortChoice
            label={en ? "Then by" : "次要排序"}
            en={en}
            order={secondary}
            onChange={(next) => {
              if (next.by === primary.by) setPrimary(secondary)
              setSecondary(next)
            }}
          />
          <div className="col-span-2 grid grid-cols-[minmax(0,1fr)_auto] items-end gap-1 md:col-span-1">
            <Choice
              label={en ? "Per model" : "按模型推荐"}
              value={filters.view}
              onChange={(view) => filter({ view })}
              options={[
                ["all", en ? "All offers" : "全部报价"],
                ["low", en ? "Lowest cost per model" : "每个模型最低价"],
                ["stable", en ? "Most stable" : "稳定推荐"],
                ["balanced", en ? "Balanced" : "综合推荐"],
              ]}
            />
            <InfoHint
              label={recommendation}
              description={
                en
                  ? "Within each filtered protocol and model, exclude disabled channels, pending renewals, stale or missing quotes. Low cost uses the simulation. Stability uses (successes + 1) / (samples + 2). Balanced combines relative savings (60%) with stability (40%). Both require a successful sample."
                  : "在筛选结果中按协议和模型分别比较，排除禁用、需续费、过期及无价渠道。低价取模拟成本最低者；稳定度为（成功数 + 1）/（样本数 + 2）；综合按相对低价 60%、稳定度 40% 评分。后两项须有成功样本。"
              }
            />
          </div>
          <div className="col-span-2 flex flex-wrap items-center justify-end gap-2 md:col-span-3 xl:col-span-1">
            <span className="mr-auto text-muted-foreground tabular-nums" role="status">
              {offers.length} {en ? "offers" : "条报价"}
            </span>
            {!!chosen.length && (
              <Button variant="ghost" onClick={() => setSelected(new Set())}>
                {en ? "Clear" : "清空"}
              </Button>
            )}
            <Button disabled={!chosen.length || busy || invalid} onClick={() => setPreview(chosen)}>
              <Route />
              {en ? "Route draft" : "路由草稿"} ({chosen.length})
            </Button>
          </div>
        </div>
      </CardContent>
      {!invalid && (
        <Quotes
          key={JSON.stringify([filters, primary, secondary, windowMin])}
          en={en}
          offers={offers}
          cached={Number(usage.cachePct) > 0 && Number(usage.input) > 0}
          selected={selected}
          setSelected={setSelected}
          preview={setPreview}
        />
      )}
      {preview && <RoutePreview en={en} rows={preview} onClose={() => setPreview(null)} onUnauthorized={onUnauthorized} />}
    </Card>
  )
}

function canSync(channel: ChannelPrice) {
  return channel.enabled && !!channel.binding?.url && !!channel.binding.groupId
}

function needsSync(channel: ChannelPrice) {
  return canSync(channel) && (channel.stale || !!channel.error || !channel.checkedAt)
}

type Progress = { state: "waiting" | "running" | "checked" | "updated" | "skipped" | "failed"; error?: string }
function syncMessage(error: string, en: boolean) {
  if (en) return error
  switch (error) {
    case "Group or price changed. Preview and confirm.":
      return "分组或价格变化较大，请在渠道页重新预览并确认。"
    case "Sync failed. Previous prices retained.":
      return "同步失败，已保留上次价格。"
    case "Upstream changed; confirm the price group again.":
      return "上游地址已变化，请在渠道页重新确认分组。"
    case "Select an enabled channel with a confirmed source":
      return "请选择已启用且已确认价格源的渠道。"
    default:
      return error
  }
}

function SyncPanel({
  en,
  data,
  busy,
  refresh,
  onUnauthorized,
  setSyncing,
  onSynced,
}: PanelProps & {
  setSyncing: (value: boolean) => void
  onSynced: () => void
}) {
  const { channels, settings } = data
  const [query, setQuery] = useState("")
  const [scope, setScope] = useState("all")
  const [selection, setSelection] = useState(new Set<string>())
  const [progress, setProgress] = useState(new Map<string, Progress>())
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const visible = channels.filter((c) => {
    if (!`${c.channel} ${c.groupName}`.toLowerCase().includes(query.trim().toLowerCase())) return false
    if (scope === "due") return needsSync(c)
    if (scope === "failed") return c.error || progress.get(c.uuid)?.state === "failed"
    if (scope === "bound") return !!c.binding?.groupId
    if (scope === "unbound") return !c.binding?.groupId
    if (scope === "renewal") return c.renewal
    return true
  })
  const eligible = visible.filter(canSync)
  const due = eligible.filter(needsSync)
  const selected = eligible.filter((c) => selection.has(c.uuid))
  const results = [...progress.values()]
  const pending = results.filter((r) => r.state === "running" || r.state === "waiting").length
  const failed = results.filter((r) => r.state === "failed").length
  const skipped = results.filter((r) => r.state === "skipped").length
  async function run(targets: ChannelPrice[]) {
    if (busy || !targets.length) return
    const queue = [...targets]
    setSyncing(true)
    setProgress(new Map(targets.map((c) => [c.uuid, { state: "waiting" }])))
    let unauthorized = false
    async function worker() {
      while (mounted.current && !unauthorized) {
        const c = queue.shift()
        if (!c) break
        const update = (result: Progress) => setProgress((current) => new Map(current).set(c.uuid, result))
        update({ state: "running" })
        try {
          const result = await syncPrice(c.channel)
          // A successful HTTP response can carry a protection error or a cooldown no-op.
          if (result.error) update({ state: "failed", error: result.error })
          else if (result.checkedAt === c.checkedAt) update({ state: "skipped" })
          else update({ state: result.updatedAt === c.updatedAt ? "checked" : "updated" })
        } catch (err) {
          if (message(err) === "unauthorized") {
            if (!unauthorized) onUnauthorized()
            unauthorized = true
            return
          }
          update({ state: "failed", error: message(err) })
        }
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(targets.length, settings.concurrency) }, worker))
      if (mounted.current && !unauthorized) {
        refresh()
        onSynced()
      }
    } finally {
      if (mounted.current) setSyncing(false)
    }
  }
  const status = {
    waiting: en ? "Queued" : "排队中",
    running: en ? "Syncing" : "同步中",
    checked: en ? "No change" : "已检查，无变化",
    updated: en ? "Updated" : "已更新",
    skipped: en ? "Skipped · cooldown" : "间隔保护，已跳过",
    failed: en ? "Failed" : "失败",
  }
  const title = en ? "Price sync" : "价格同步列表"
  const source = en ? "Source / group" : "来源 / 分组"
  const coverage = en ? "Matched / total" : "匹配 / 模型总数"
  const mode = en ? "Schedule" : "同步方式"
  const last = en ? "Checked / updated" : "上次检查 / 更新"
  const result = en ? "Status" : "状态"
  const selectAll = (
    <Label className="gap-2">
      <Checkbox
        disabled={!eligible.length || busy}
        checked={selected.length ? selected.length === eligible.length || "indeterminate" : false}
        onCheckedChange={(value) => setSelection(new Set(value ? eligible.map((c) => c.uuid) : []))}
      />
      {en ? "Select eligible" : "全选可同步"} ({eligible.length})
    </Label>
  )
  return (
    <Card className="min-w-0 pt-0">
      <CardHeader>
        <div className="flex flex-wrap items-center gap-1">
          <CardTitle>{title}</CardTitle>
          <InfoHint
            label={title}
            description={
              en
                ? `Manual sync checks confirmed remote sources only. Sync due checks enabled channels with missing, stale or failed checks. The minimum interval is ${settings.minGapMin} min. On failure, the previous prices remain in use.`
                : `手动同步仅适用于已确认的远程价格源。按需同步只检查启用且未检查、已过期或上次失败的渠道。最短间隔 ${settings.minGapMin} 分钟。失败时保留上次价格。`
            }
          />
          <Button type="button" variant="outline" size="sm" className="ml-auto" onClick={refresh} disabled={busy}>
            <RefreshCw />
            {en ? "Refresh" : "刷新"}
          </Button>
        </div>
        <CardDescription>
          {en
            ? "First select and confirm a price group in Channels. Refresh only reads status and never triggers a sync."
            : "首次同步请先在渠道页选择并确认价格分组。刷新只读取状态，不会触发同步。"}
        </CardDescription>
        <CardDescription>
          {en
            ? `Automatic sync ${settings.enabled ? "on" : "off"} · Freshness ${settings.freshMin} min · Min. interval ${settings.minGapMin} min`
            : `自动同步${settings.enabled ? "已开启" : "已关闭"} · 有效期 ${settings.freshMin} 分钟 · 最短间隔 ${settings.minGapMin} 分钟`}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-0 flex-1 basis-40 space-y-1.5">
            <Label htmlFor="price-sync-search" className="text-muted-foreground">
              {en ? "Channel or group" : "渠道或分组"}
            </Label>
            <Input
              id="price-sync-search"
              type="search"
              disabled={!!pending}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value)
                setSelection(new Set())
              }}
            />
          </div>
          <Choice
            label={result}
            value={scope}
            disabled={!!pending}
            onChange={(v) => {
              setScope(v)
              setSelection(new Set())
            }}
            options={[
              ["all", en ? "All channels" : "全部渠道"],
              ["due", en ? "Due" : "待同步"],
              ["failed", en ? "Errors" : "异常"],
              ["bound", en ? "Bound" : "已绑定"],
              ["unbound", en ? "No group" : "未绑定"],
              ["renewal", en ? "Renewal needed" : "需续费"],
            ]}
          />
          <div className="flex min-h-8 flex-wrap items-center gap-3">{selectAll}</div>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" disabled={busy || !due.length} onClick={() => void run(due)}>
              {en ? "Sync due" : "按需同步"} ({due.length})
            </Button>
            <Button disabled={busy || !selected.length} onClick={() => void run(selected)}>
              <RefreshCw className={pending ? "motion-safe:animate-spin" : ""} />
              {en ? "Sync selected" : "批量同步"} ({selected.length})
            </Button>
          </div>
        </div>
        {!!results.length && (
          <p role="status" className="tabular-nums">
            {en
              ? `Last batch: ${results.length - pending}/${results.length} processed · ${failed} failed · ${skipped} skipped`
              : `本次同步：已处理 ${results.length - pending}/${results.length} · 失败 ${failed} · 跳过 ${skipped}`}
          </p>
        )}
      </CardContent>
      {!visible.length ? (
        <p className="py-8 text-center text-muted-foreground">{en ? "No matching channels." : "暂无匹配渠道。"}</p>
      ) : (
        <Table className="tabular-nums max-md:block">
          <TableHeader className="max-md:sr-only">
            <TableRow>
              <TableHead className="pl-4">{en ? "Channel" : "渠道"}</TableHead>
              <TableHead>{source}</TableHead>
              <TableHead>{coverage}</TableHead>
              <TableHead>{mode}</TableHead>
              <TableHead>{last}</TableHead>
              <TableHead>{result}</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody className="max-md:block">
            {visible.map((c) => {
              const entry = progress.get(c.uuid)
              const binding = c.binding
              const err = entry?.error || c.error
              const configured = binding?.groupId
              const scheduled = settings.enabled && canSync(c)
              return (
                <TableRow key={c.uuid} className="max-md:grid max-md:grid-cols-2 max-md:gap-3 max-md:px-2 max-md:py-4">
                  <TableCell className="pl-4 whitespace-normal max-md:col-span-2 max-md:p-0 md:max-w-52">
                    <div className="flex flex-wrap items-center gap-2">
                      <Label className="min-w-0 font-semibold break-all">
                        <Checkbox
                          checked={selection.has(c.uuid) && canSync(c)}
                          disabled={!canSync(c) || busy}
                          onCheckedChange={(value) => {
                            const next = new Set(selection)
                            if (value) next.add(c.uuid)
                            else next.delete(c.uuid)
                            setSelection(next)
                          }}
                        />
                        {c.channel}
                      </Label>
                      {!c.enabled && <Badge variant="outline">{en ? "Disabled" : "已禁用"}</Badge>}
                      {c.renewal && <Badge variant="destructive">{en ? "Renewal needed" : "需续费"}</Badge>}
                    </div>
                  </TableCell>
                  <PriceCell label={source} className="break-all md:max-w-48">
                    <div>
                      {configured ? `${binding.kind} · ${c.groupName || configured}` : en ? "No group" : "未绑定分组"}
                    </div>
                    <div className="text-muted-foreground">
                      ×{c.rate}
                      {binding?.rateOverride != null && (en ? " · Override" : " · 已覆盖")}
                    </div>
                  </PriceCell>
                  <PriceCell label={coverage}>
                    <span>
                      {c.matched} / {c.total}
                    </span>
                  </PriceCell>
                  <PriceCell label={mode}>
                    {scheduled && binding?.auto && (
                      <div>
                        {en ? "Auto" : "自动"} · {binding.intervalMin || settings.intervalMin} min
                      </div>
                    )}
                    {scheduled && binding?.dynamic && <div>{en ? "Dynamic demand" : "动态按需"}</div>}
                    {(!scheduled || (!binding?.auto && !binding?.dynamic)) && (
                      <div>
                        {!c.enabled
                          ? "—"
                          : canSync(c)
                            ? en
                              ? "Manual"
                              : "手动"
                            : configured
                              ? en
                                ? "Local import"
                                : "本地导入"
                              : "—"}
                      </div>
                    )}
                  </PriceCell>
                  <PriceCell label={last}>
                    <div>{time(c.checkedAt, en)}</div>
                    <div className="text-muted-foreground">{time(c.updatedAt, en)}</div>
                  </PriceCell>
                  <PriceCell label={result} className="break-words max-md:col-span-2 md:max-w-60">
                    <div className="flex flex-wrap gap-1">
                      {entry && (
                        <Badge variant={entry.state === "failed" ? "destructive" : "secondary"}>{status[entry.state]}</Badge>
                      )}
                      {c.stale && <Badge variant="destructive">{en ? "Stale" : "过期"}</Badge>}
                      {!entry && !err && !c.stale && (
                        <span>{configured ? (en ? "Current" : "有效") : en ? "Not configured" : "未配置"}</span>
                      )}
                    </div>
                    {err && <div className="text-destructive">{syncMessage(err, en)}</div>}
                  </PriceCell>
                  <TableCell className="text-right max-md:col-span-2 max-md:p-0">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      aria-label={`${en ? "Sync" : "同步"} ${c.channel}`}
                      disabled={busy || !canSync(c)}
                      onClick={() => void run([c])}
                    >
                      <RefreshCw className={entry?.state === "running" ? "motion-safe:animate-spin" : ""} />
                      {en ? "Sync now" : "手动同步"}
                    </Button>
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      )}
    </Card>
  )
}

// Both tabs share a single snapshot. Keep mounted panels hidden via the Radix state so
// a tab change does not lose a selection or interrupt a batch that is still running.
export function PriceComparison({
  revision,
  onSynced,
  onUnauthorized,
}: {
  revision: number
  onSynced: () => void
  onUnauthorized: () => void
}) {
  const { i18n, t } = useTranslation()
  const en = i18n.language.startsWith("en")
  const [request, setRequest] = useState({ minutes: 1440, sequence: 0 })
  const [snapshot, setSnapshot] = useState<{
    data?: PriceData
    error?: string
    request: typeof request
    revision: number
  } | null>(null)
  const [syncing, setSyncing] = useState(false)
  const loading = snapshot?.request !== request || snapshot.revision !== revision
  const refresh = (minutes = request.minutes) => setRequest((current) => ({ minutes, sequence: current.sequence + 1 }))
  useEffect(() => {
    let active = true
    getPrices(request.minutes)
      .then((data) => {
        if (active) setSnapshot({ data, request, revision })
      })
      .catch((err) => {
        if (!active) return
        if (message(err) === "unauthorized") onUnauthorized()
        else setSnapshot({ error: message(err), request, revision })
      })
    return () => {
      active = false
    }
  }, [request, revision, onUnauthorized])
  const shared = { en, busy: loading || syncing, onUnauthorized, refresh: () => refresh() }
  const notice = loading ? (
    <div className="space-y-2 px-4" role="status">
      <span className="sr-only">{en ? "Loading prices" : "正在加载价格"}</span>
      <Skeleton className="h-8 w-full" />
      <Skeleton className="h-16 w-full" />
    </div>
  ) : snapshot?.error ? (
    <Alert variant="destructive">
      <AlertTitle>{t("common.loadFailed")}</AlertTitle>
      <AlertDescription className="flex flex-wrap items-center gap-2 break-all">
        {snapshot.error}
        <Button type="button" variant="outline" disabled={syncing} onClick={() => refresh()}>
          {t("common.refresh")}
        </Button>
      </AlertDescription>
    </Alert>
  ) : null
  return (
    <>
      <TabsContent value="compare" forceMount className="min-w-0 data-[state=inactive]:hidden" aria-busy={loading}>
        {notice}
        {snapshot?.data && (
          <div hidden={loading}>
            <ComparePanel {...shared} data={snapshot.data} windowMin={request.minutes} changeWindow={refresh} />
          </div>
        )}
      </TabsContent>
      <TabsContent value="sync" forceMount className="min-w-0 data-[state=inactive]:hidden" aria-busy={loading}>
        {notice}
        {snapshot?.data && (
          <div hidden={loading}>
            <SyncPanel {...shared} data={snapshot.data} onSynced={onSynced} setSyncing={setSyncing} />
          </div>
        )}
      </TabsContent>
    </>
  )
}

function protocol(row: PriceRow) {
  return row.type === "openai" ? "OpenAI" : "Anthropic"
}
function sourceLabels(en: boolean) {
  return {
    catalog: en ? "Reference" : "参考",
    manual: en ? "Manual" : "手动",
    synced: en ? "Synced" : "同步",
    unknown: en ? "Unknown" : "未知",
    stale: en ? "Stale" : "过期",
  }
}

export function PriceSource({ source, en, stale }: { source: PriceRow["source"]; en: boolean; stale?: boolean }) {
  const labels = sourceLabels(en)
  return (
    <>
      <Badge variant="secondary">{labels[source]}</Badge>
      {stale && <Badge variant="destructive">{labels.stale}</Badge>}
    </>
  )
}

export function PriceAmount({ value }: { value?: number }) {
  return money(value)
}

function PriceCell({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <TableCell className={cn("space-y-1 whitespace-normal max-md:p-0", className)}>
      <div className="text-muted-foreground md:hidden">{label}</div>
      {children}
    </TableCell>
  )
}

function Quotes({
  en,
  offers,
  cached,
  selected,
  setSelected,
  preview,
}: {
  en: boolean
  offers: Offer[]
  cached: boolean
  selected: Set<string>
  setSelected: (ids: Set<string>) => void
  preview: (rows: Offer[]) => void
}) {
  const [page, setPage] = useState(0)
  const limit = 30
  const pages = Math.ceil(offers.length / limit)
  const current = Math.min(page, Math.max(0, pages - 1))
  const shown = offers.slice(current * limit, (current + 1) * limit)
  const selectable = shown.filter((r) => r.enabled)
  const checked = selectable.filter((r) => selected.has(r.key)).length
  function toggle(rows: Offer[], value: boolean) {
    const next = new Set(selected)
    rows.forEach((r) => {
      if (value) next.add(r.key)
      else next.delete(r.key)
    })
    setSelected(next)
  }
  const picks = { low: en ? "Low cost" : "低价", stable: en ? "Stable" : "稳定", balanced: en ? "Balanced" : "综合" }
  const price = en ? "Cost / call" : "单次成本"
  const source = en ? "Source / rate" : "来源 / 渠道倍率"
  const tokens = en ? "Input / output" : "输入 / 输出"
  const cache = en ? "Cache read / write" : "缓存读 / 写"
  const health = en ? "Success / samples" : "成功率 / 样本"
  const latency = en ? "Avg / P95 (ms)" : "平均 / P95 (ms)"
  if (!offers.length)
    return (
      <p className="py-8 text-center text-muted-foreground" role="status">
        {en ? "No matching quotes. Try another filter or recommendation." : "无匹配结果，请调整筛选条件或推荐范围。"}
      </p>
    )
  return (
    <>
      <Table className="tabular-nums max-md:block">
        <TableHeader className="max-md:sr-only">
          <TableRow>
            <TableHead className="w-9 pl-3">
              <Checkbox
                aria-label={en ? "Select page" : "全选本页"}
                checked={checked ? checked === selectable.length || "indeterminate" : false}
                disabled={!selectable.length}
                onCheckedChange={(value) => toggle(selectable, value === true)}
              />
            </TableHead>
            <TableHead>{en ? "Model / channel" : "模型 / 渠道"}</TableHead>
            <TableHead>{price}</TableHead>
            <TableHead>{source}</TableHead>
            <TableHead>{tokens}</TableHead>
            <TableHead>{cache}</TableHead>
            <TableHead>{health}</TableHead>
            <TableHead>{latency}</TableHead>
            <TableHead>
              <span className="sr-only">{en ? "Route draft" : "路由草稿"}</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody className="max-md:block">
          {shown.map((row) => {
            const quote = row.price
            const flat = quote?.perRequest != null
            const active = selected.has(row.key)
            const approx = cached && quote && !flat && quote.cache_read == null
            return (
              <TableRow
                key={row.key}
                data-state={active ? "selected" : undefined}
                className="max-md:grid max-md:grid-cols-2 max-md:gap-3 max-md:px-2 max-md:py-4"
              >
                <TableCell className="pl-3 max-md:col-span-2 max-md:flex max-md:items-center max-md:gap-3 max-md:p-0">
                  <Checkbox
                    aria-label={`${en ? "Select" : "选择"} ${row.channel} / ${row.model}`}
                    disabled={!row.enabled}
                    checked={active}
                    onCheckedChange={(value) => toggle([row], value === true)}
                  />
                  <span className="text-muted-foreground md:hidden">
                    {protocol(row)} · {row.priority}
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    className="ml-auto md:hidden"
                    disabled={!row.enabled}
                    onClick={() => preview([row])}
                  >
                    <Route />
                    {en ? "Draft" : "路由草稿"}
                  </Button>
                </TableCell>
                <TableCell className="space-y-1 break-all whitespace-normal max-md:col-span-2 max-md:p-0 md:max-w-60">
                  <div className="font-mono font-medium">{row.model}</div>
                  <div>
                    {row.channel}{" "}
                    <span className="text-muted-foreground max-md:hidden">
                      · {protocol(row)} · {en ? "Priority" : "优先级"} {row.priority}
                    </span>
                  </div>
                  {(!row.enabled || row.renewal || row.explicitOnly) && (
                    <div className="flex flex-wrap gap-1">
                      {!row.enabled && <Badge variant="outline">{en ? "Disabled" : "已禁用"}</Badge>}
                      {row.renewal && <Badge variant="destructive">{en ? "Renewal needed" : "需续费"}</Badge>}
                      {row.explicitOnly && <Badge variant="outline">{en ? "Explicit only" : "仅显式路由"}</Badge>}
                    </div>
                  )}
                </TableCell>
                <PriceCell label={price}>
                  <div className="font-semibold break-all">{money(row.cost)}</div>
                  {approx && <div className="text-muted-foreground">{en ? "Cache at input rate" : "缓存按输入价估算"}</div>}
                  {row.picks.length > 0 && (
                    <div className="font-medium text-primary">{row.picks.map((id) => picks[id]).join(" · ")}</div>
                  )}
                </PriceCell>
                <PriceCell label={source} className="break-all md:max-w-44">
                  <div className="flex flex-wrap items-center gap-1">
                    <PriceSource en={en} source={row.source} stale={row.stale} />
                    <span>×{row.rate}</span>
                  </div>
                  <div className="text-muted-foreground">
                    {row.source === "manual" ? (en ? "Final price" : "最终价") : row.groupName}
                  </div>
                  {row.updatedAt > 0 && <div className="text-muted-foreground">{time(row.updatedAt, en)}</div>}
                </PriceCell>
                <PriceCell label={tokens}>
                  {flat ? (
                    <>
                      <div>{money(quote.perRequest)}</div>
                      <div className="text-muted-foreground">{en ? "Per call" : "按次计价"}</div>
                    </>
                  ) : (
                    <>
                      <div>{money(quote?.input)}</div>
                      <div>{money(quote?.output)}</div>
                    </>
                  )}
                </PriceCell>
                <PriceCell label={cache}>
                  <div>{money(flat ? null : quote?.cache_read)}</div>
                  <div>{money(flat ? null : quote?.cache_write)}</div>
                </PriceCell>
                <PriceCell label={health}>
                  <div>{row.availability == null ? (en ? "No samples" : "无样本") : `${row.availability.toFixed(2)}%`}</div>
                  <div className="text-muted-foreground">
                    {row.success} / {row.total}
                  </div>
                </PriceCell>
                <PriceCell label={latency}>
                  <div>{row.avgMs == null ? "—" : Math.round(row.avgMs)}</div>
                  <div>{row.p95Ms == null ? "—" : Math.round(row.p95Ms)}</div>
                </PriceCell>
                <TableCell className="text-right max-md:hidden">
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    onClick={() => preview([row])}
                    disabled={!row.enabled}
                    title={en ? "Route draft" : "路由草稿"}
                    aria-label={`${en ? "Draft route for" : "路由草稿"} ${row.channel} / ${row.model}`}
                  >
                    <Route />
                  </Button>
                </TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
      {pages > 1 && (
        <div className="flex items-center justify-end gap-3 px-4 pt-3 tabular-nums">
          <Button
            variant="outline"
            size="icon-sm"
            aria-label={en ? "Previous" : "上一页"}
            disabled={current === 0}
            onClick={() => setPage(current - 1)}
          >
            <ChevronLeft />
          </Button>
          <span>
            {current + 1} / {pages}
          </span>
          <Button
            variant="outline"
            size="icon-sm"
            aria-label={en ? "Next" : "下一页"}
            disabled={current + 1 === pages}
            onClick={() => setPage(current + 1)}
          >
            <ChevronRight />
          </Button>
        </div>
      )}
    </>
  )
}
