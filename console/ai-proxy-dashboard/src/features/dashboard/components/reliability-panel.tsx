import { useEffect, useEffectEvent, useMemo, useState } from "react"
import { ChevronRight, RefreshCw } from "lucide-react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
import { DateRangePicker } from "@/components/patterns"
import type { DateRangeValue } from "../types"
import {
  RankBar,
  ReliabilityCard,
  ReliabilityCharts,
} from "./reliability-charts"
import { errorLabel } from "./reliability-labels"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { fetchReliability } from "../api"
import type { ReliabilityPayload, ReliabilityRow } from "../types"
import { formatCount, formatDuration, formatPercent } from "../utils"

function timeQuery(
  value: DateRangeValue | { preset: "5m" }
): Record<string, string> {
  const { preset } = value
  if (preset === "custom")
    return {
      range: preset,
      from: String(value.from ?? 0),
      to: String(value.to ?? Date.now()),
    }
  if (preset === "today" || preset === "yesterday" || preset === "this_month") {
    const start = new Date()
    start.setHours(0, 0, 0, 0)
    let to = Date.now()
    if (preset === "yesterday") {
      to = +start - 1
      start.setDate(start.getDate() - 1)
    }
    if (preset === "this_month") start.setDate(1)
    return { range: "custom", from: String(+start), to: String(to) }
  }
  return { range: preset }
}

function rate(row: ReliabilityRow) {
  return row.total ? (row.success / row.total) * 100 : null
}

function score(row: ReliabilityRow, sort: string) {
  switch (sort) {
    case "errors":
      return row.errors
    case "rate":
      return rate(row)
    case "avg":
      return row.avgMs
    case "p95":
      return row.p95Ms
    default:
      return row.total
  }
}
function comparator(sort: string) {
  return (a: ReliabilityRow, b: ReliabilityRow) =>
    ((score(b, sort) ?? -1) - (score(a, sort) ?? -1)) *
    (sort === "rate" ? -1 : 1)
}

function groupRows(rows: ReliabilityRow[], sort: string) {
  const totals: ReliabilityRow[] = []
  const models = new Map<string, ReliabilityRow[]>()
  for (const row of rows) {
    if (row.model === null) totals.push(row)
    else {
      const list = models.get(row.channel) ?? []
      list.push(row)
      models.set(row.channel, list)
    }
  }
  const compare = comparator(sort)
  return totals.sort(compare).map((row) => ({
    row,
    models: (models.get(row.channel) ?? []).sort(compare),
  }))
}

function duration(ms: number | null) {
  return ms == null ? "—" : formatDuration(ms)
}

export function ReliabilityPanel({
  onUnauthorized,
}: {
  onUnauthorized: () => void
}) {
  const { i18n } = useTranslation()
  const locale = i18n.resolvedLanguage || i18n.language
  const text = (zh: string, en: string) => (locale.startsWith("zh") ? zh : en)
  const [mode, setMode] = useState<ReliabilityPayload["mode"]>("history")
  const en = !locale.startsWith("zh")
  const [range, setRange] = useState<DateRangeValue | { preset: "5m" }>({
    preset: "24h",
  })
  const [error, setError] = useState("")
  const [outcome, setOutcome] = useState("")
  function zoom(from: number, end: number) {
    setRange({ preset: "custom", from, to: end - 1 })
  }
  function reset() {
    setChannel("")
    setModel("")
    setError("")
    setOutcome("")
    setRange({ preset: "24h" })
  }
  const [channel, setChannel] = useState("")
  const [model, setModel] = useState("")
  const [sort, setSort] = useState("total")
  const [refresh, setRefresh] = useState(0)
  const [result, setResult] = useState<{
    key: string
    data: ReliabilityPayload | null
  }>()
  const query = useMemo(() => {
    const params = new URLSearchParams({
      mode,
      channel,
      model,
      error,
      outcome,
      ...timeQuery(range),
    })
    params.set("refresh", String(refresh))
    return params.toString()
  }, [mode, range, channel, model, error, outcome, refresh])
  const loading = result?.key !== query
  const data = loading ? null : result?.data
  const unauthorized = useEffectEvent(onUnauthorized)
  useEffect(() => {
    let active = true
    fetchReliability(query).then(
      (payload) => {
        if (active) setResult({ key: query, data: payload })
      },
      (error) => {
        if (!active) return
        setResult({ key: query, data: null })
        if (error instanceof Error && error.message === "unauthorized")
          unauthorized()
      }
    )
    return () => {
      active = false
    }
  }, [query])

  const groups = useMemo(() => groupRows(data?.rows ?? [], sort), [data, sort])
  const history = mode === "history"
  const ttft = history && data?.rows.some((row) => row.ttftMs != null)
  const samples = text("样本量", "Samples")
  const errors = text("错误数", "Errors")
  const success = text("成功率", "Success rate")
  const avg = text("平均耗时", "Mean latency")
  const sortLabels: Record<string, string> = {
    total: samples,
    errors,
    rate: success,
    avg,
    p95: "P95",
  }
  const labels = [
    samples,
    errors,
    success,
    avg,
    "P95",
    ...(ttft ? ["TTFT"] : []),
  ]
  const date = (time: number) =>
    new Date(time).toLocaleString(locale, { hour12: false })

  function selectError(v: string) {
    setOutcome("")
    setError(v)
  }
  function filter(
    label: string,
    value: string,
    values: string[] | undefined,
    change: (v: string) => void,
    render = (v: string) => v
  ) {
    return (
      <select
        aria-label={label}
        className="h-8 max-w-full min-w-0 truncate rounded-none border bg-background px-2 text-xs @sm:max-w-52"
        value={value}
        onChange={(e) => change(e.target.value)}
      >
        <option value="">{label}</option>
        {Array.from(new Set([value, ...(values ?? [])]))
          .filter(Boolean)
          .map((v) => (
            <option key={v} value={v}>
              {render(v)}
            </option>
          ))}
      </select>
    )
  }
  function ranking(
    title: string,
    rows: ReliabilityRow[],
    choose: (name: string) => void
  ) {
    const top = [...rows].sort(comparator(sort)).slice(0, 10)
    const max =
      sort === "rate"
        ? 100
        : Math.max(1, ...top.map((r) => score(r, sort) ?? 0))
    return (
      <ReliabilityCard
        title={title}
        extra={
          <>
            {sortLabels[sort]} {sort === "rate" ? "↑" : "↓"}
          </>
        }
      >
        {top.map((r) => {
          const name = r.model ?? r.channel
          const value = score(r, sort)
          return (
            <RankBar
              key={name}
              name={name}
              onClick={() => choose(name)}
              ratio={(value ?? 0) / max}
              color={
                sort === "errors"
                  ? "bg-chart-5"
                  : sort === "rate"
                    ? "bg-chart-1"
                    : sort === "avg" || sort === "p95"
                      ? "bg-chart-2"
                      : "bg-chart-3"
              }
              value={
                value == null
                  ? "—"
                  : sort === "rate"
                    ? formatPercent(value)
                    : sort === "avg" || sort === "p95"
                      ? duration(value)
                      : formatCount(value)
              }
            />
          )
        })}
      </ReliabilityCard>
    )
  }
  const bands = useMemo(
    () =>
      new Map(
        data?.bands.map((b) => [
          b.channel,
          new Map(b.cells.map((c) => [c[0], c])),
        ])
      ),
    [data]
  )
  const [limit, setLimit] = useState(12)
  const colors = [
    "bg-muted",
    "bg-chart-2",
    "bg-lrs-warn/80",
    "bg-lrs-danger/90",
  ]
  function metrics(row: ReliabilityRow) {
    const percent = rate(row)
    const values = [
      formatCount(row.total),
      formatCount(row.errors),
      percent == null ? "—" : formatPercent(percent),
      duration(row.avgMs),
      duration(row.p95Ms),
      duration(row.ttftMs),
    ]
    return (
      <span className="grid min-w-0 flex-1 grid-cols-2 gap-3 text-xs wrap-anywhere tabular-nums @sm:grid-cols-3 @3xl:auto-cols-fr @3xl:grid-flow-col @3xl:grid-cols-none @3xl:text-right">
        {labels.map((label, i) => (
          <span key={label}>
            <span className="block text-muted-foreground">{label}</span>
            <span
              className={
                i === 1 && row.errors
                  ? "font-mono font-medium text-lrs-danger"
                  : "font-mono font-medium"
              }
            >
              {values[i]}
            </span>
          </span>
        ))}
      </span>
    )
  }

  function breakdown(row: ReliabilityRow) {
    const counts = Object.entries(row.errorTypes).sort((a, b) => b[1] - a[1])
    if (!counts.length) return null
    return (
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {text("错误类型 / HTTP 状态", "Error type / HTTP status")}
        {counts.map(([type, count]) => (
          <span
            className="rounded-md border bg-background px-2 py-1 wrap-anywhere"
            key={type}
          >
            {errorLabel(type, en)} × {formatCount(count)}
          </span>
        ))}
      </div>
    )
  }

  return (
    <section
      className="@container min-w-0 space-y-4 px-4 py-5 sm:px-7"
      aria-label={text("渠道可靠性", "Channel reliability")}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Select
          value={mode}
          onValueChange={(value) => {
            const next = value === "history" ? "history" : "attempts"
            setMode(next)
            reset()
          }}
        >
          <SelectTrigger aria-label={text("统计口径", "Source")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="history">
              {text("历史请求", "Final requests")}
            </SelectItem>
            <SelectItem value="attempts">
              {text("上游尝试", "Upstream attempts")}
            </SelectItem>
          </SelectContent>
        </Select>
        {history && range.preset !== "5m" ? (
          <DateRangePicker
            className="max-w-full min-w-0"
            value={range}
            onChange={setRange}
          />
        ) : (
          <select
            className="h-8 max-w-full min-w-0 rounded-none border bg-background px-2 text-xs"
            aria-label={text("时间范围", "Window")}
            value={range.preset}
            onChange={(e) =>
              setRange({ preset: e.target.value as "5m" | "1h" | "24h" })
            }
          >
            {range.preset === "custom" && (
              <option value="custom">{text("选中时段", "Zoomed")}</option>
            )}
            {["5m", "1h", "24h"].map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
        )}
        {filter(
          text("全部渠道", "All channels"),
          channel,
          data?.options.channels,
          (v) => {
            setChannel(v)
            setModel("")
            setError("")
          }
        )}
        {filter(
          text("全部模型", "All models"),
          model,
          data?.options.models,
          (v) => {
            setModel(v)
            setError("")
          }
        )}
        {filter(
          text("全部结果", "All outcomes"),
          outcome,
          ["success", "error"],
          (v) => {
            setOutcome(v)
            setError("")
          },
          (v) =>
            v === "success"
              ? text("仅成功", "Successful")
              : text("仅失败", "Failed")
        )}
        {filter(
          text("全部错误类型", "All error types"),
          error,
          data?.options.errors,
          selectError,
          (v) => errorLabel(v, en)
        )}
        <Button variant="ghost" onClick={reset}>
          {text("重置", "Reset")}
        </Button>
        <Select value={sort} onValueChange={setSort}>
          <SelectTrigger aria-label={text("排序", "Sort by")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {Object.entries(sortLabels).map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label} {value === "rate" ? "↑" : "↓"}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          variant="outline"
          disabled={loading}
          onClick={() => setRefresh((n) => n + 1)}
        >
          <RefreshCw className={loading ? "motion-safe:animate-spin" : ""} />
          {text("刷新", "Refresh")}
        </Button>
      </div>
      <div className="space-y-1 text-xs leading-relaxed text-muted-foreground">
        <p>
          {history
            ? text(
                "按现有日志中的最终渠道和转发模型统计，HTTP 2xx 计成功。耗时包含回退等待，TTFT 为首个 Token 耗时。最多读取最近 5 万条已完成记录。",
                "Final HTTP results from logs; 2xx means success. Latency covers successful requests end to end, including fallback waits. Time to first token (TTFT) appears when recorded."
              )
            : text(
                "按每次上游调用统计，包含重试和切换前的失败。耗时截止到响应开始或智能判定完成，不代表完整生成时间。仅保留本进程最近 2 万次，重启清空。",
                "Actual upstream attempts in this process, including retries and attempts before failover. Latency ends at response start or smart verdict. Restarting clears these samples."
              )}
        </p>
        <p>
          {text(
            "耗时仅统计成功样本，均值按有效样本加权，P95 为第 95 百分位耗时。展开渠道查看模型和错误详情。",
            "Latency uses successful samples only. Means are weighted by timed samples. P95 is the 95th percentile. Expand a channel for models and errors."
          )}
        </p>
        {(error || outcome) && (
          <p className="text-foreground">
            {text(
              "已按结果筛选，成功率仅代表选中样本，不代表整体可靠性。",
              "Success rate reflects the selected outcomes only."
            )}
          </p>
        )}
        {data && (
          <p>
            {text("查询时段", "Query window")} · {date(data.since)} –{" "}
            {date(data.asOf)}
          </p>
        )}
        {data?.truncated && (
          <p className="text-destructive" role="alert">
            {text(
              "样本已截断，统计仅覆盖保留的记录。",
              "Samples were truncated. Metrics cover retained records only."
            )}
          </p>
        )}
      </div>
      {data && groups.length > 0 && (
        <>
          <div className="border border-border/60 bg-muted/10 p-4 [&_span.font-medium]:text-base @sm:[&_span.font-medium]:text-lg">
            {metrics(data.overall)}
          </div>
          <ReliabilityCard
            title={`${text("渠道状态", "Channel status")} · ${groups.length}`}
            extra={
              <>
                {[
                  text("无样本", "No data"),
                  text("全部成功", "Healthy"),
                  text("部分失败", "Mixed"),
                  text("全部失败", "Failed"),
                ].map((label, i) => (
                  <span key={label}>
                    <i
                      className={`mr-1.5 inline-block size-2 rounded-full ${colors[i]}`}
                    />
                    {label}
                  </span>
                ))}
              </>
            }
          >
            <div className="space-y-3">
              {groups.slice(0, limit).map(({ row }) => (
                <div
                  key={row.channel}
                  className="group/row grid min-w-0 grid-cols-1 items-center gap-1 rounded-lg px-2 py-1.5 transition-colors hover:bg-muted/35 @2xl:grid-cols-[13rem_minmax(0,1fr)] @2xl:gap-5"
                >
                  <button
                    onClick={() => setChannel(row.channel)}
                    className="flex min-w-0 items-center justify-between gap-2 text-left text-xs font-medium hover:text-primary"
                  >
                    <span className="min-w-0">
                      <span
                        className="block truncate text-[13px]"
                        title={row.channel}
                      >
                        {row.channel}
                      </span>
                      <span className="mt-0.5 block text-[11px] font-normal text-muted-foreground tabular-nums">
                        {formatCount(row.total)} {samples} ·{" "}
                        {formatCount(row.errors)} {errors}
                      </span>
                    </span>
                    <span className="shrink-0 font-semibold tabular-nums">
                      {formatPercent(rate(row))}
                    </span>
                  </button>
                  <div className="flex min-w-0 items-center @2xl:gap-px">
                    {data.timeline.map(({ start, end }, i) => {
                      const [, n, e] = bands.get(row.channel)?.get(i) ?? [
                        i,
                        0,
                        0,
                      ]
                      const label = `${row.channel} · ${date(start)} – ${date(end - 1)} · ${samples} ${n} · ${errors} ${e}`
                      return (
                        <button
                          key={start}
                          title={label}
                          aria-label={label}
                          disabled={!n}
                          onClick={() => {
                            setChannel(row.channel)
                            zoom(start, end)
                          }}
                          className="group/segment flex h-10 min-w-0 flex-1 items-center rounded px-[0.65px] focus-visible:outline-2 focus-visible:outline-ring enabled:cursor-pointer @2xl:px-px"
                        >
                          <span
                            className={`block h-6 w-full rounded-[2px] transition-[height,filter] group-hover/segment:h-8 group-hover/segment:brightness-95 group-focus-visible/segment:h-8 motion-reduce:transition-none @2xl:rounded-[3.5px] ${colors[!n ? 0 : !e ? 1 : e < n ? 2 : 3]}`}
                          />
                        </button>
                      )
                    })}
                  </div>
                </div>
              ))}
              <div className="flex flex-wrap justify-between gap-1 text-xs text-muted-foreground">
                <span>{date(data.since)}</span>
                <span>
                  {text("点击色块查看该渠道时段", "Select a segment to zoom")}
                </span>
                <span>{date(data.asOf)}</span>
              </div>
              {limit < groups.length && (
                <Button variant="ghost" onClick={() => setLimit(limit + 12)}>
                  {text("更多渠道", "More channels")}
                </Button>
              )}
            </div>
          </ReliabilityCard>
          <ReliabilityCharts
            data={data}
            onBucket={zoom}
            onError={selectError}
          />
          <div className="grid grid-cols-1 gap-4 @2xl:grid-cols-2">
            {ranking(
              text("渠道排行", "Channels"),
              groups.map((g) => g.row),
              setChannel
            )}
            {ranking(text("模型排行", "Models"), data.models, setModel)}
          </div>
        </>
      )}
      {!groups.length ? (
        <div
          role={!loading && !data ? "alert" : "status"}
          className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground"
        >
          {loading
            ? text("正在加载…", "Loading…")
            : !data
              ? text(
                  "加载失败，请刷新重试。",
                  "Failed to load. Refresh to retry."
                )
              : data.rows.length
                ? text(
                    "没有匹配的渠道或模型。",
                    "No matching channels or models."
                  )
                : text("该时段暂无样本。", "No samples in this window.")}
        </div>
      ) : (
        <div className="divide-y border bg-card text-sm">
          {groups.map(({ row, models }) => (
            <details key={row.channel} className="group">
              <summary className="flex cursor-pointer list-none flex-col gap-3 p-4 hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring @4xl:flex-row @4xl:items-center [&::-webkit-details-marker]:hidden">
                <span className="flex min-w-0 items-center gap-2 font-medium wrap-anywhere @4xl:w-1/4">
                  <ChevronRight className="size-4 shrink-0 group-open:rotate-90" />
                  {row.channel}
                </span>
                {metrics(row)}
              </summary>
              <div className="space-y-3 border-t bg-muted/40 p-4">
                {breakdown(row)}
                <h3 className="text-xs font-medium text-muted-foreground">
                  {text("模型明细", "Models")} ({models.length})
                </h3>
                {models.map((item) => (
                  <div key={item.model} className="space-y-2 border-t pt-3">
                    <div className="flex flex-col gap-3 @4xl:flex-row @4xl:items-center">
                      <span className="min-w-0 wrap-anywhere @4xl:w-1/4">
                        {item.model || "—"}
                      </span>
                      {metrics(item)}
                    </div>
                    {breakdown(item)}
                  </div>
                ))}
              </div>
            </details>
          ))}
        </div>
      )}
    </section>
  )
}
