import type { ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { Bar, CartesianGrid, ComposedChart, Line, XAxis, YAxis } from "recharts"

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
} from "@/components/ui/chart"
import type { ReliabilityPayload } from "../types"
import { errorLabel } from "./reliability-labels"

type Props = {
  data: ReliabilityPayload
  onError: (key: string) => void
  onBucket: (start: number, end: number) => void
}

const latencyKeys = ["avgMs", "p95Ms", "ttftMs"] as const
const axis = { tickLine: false, axisLine: false, tickMargin: 6 }
export function ReliabilityCard({
  title,
  extra,
  children,
}: {
  title: string
  extra: ReactNode
  children: ReactNode
}) {
  return (
    <Card className="min-w-0 gap-3 rounded-none border border-border/60 bg-card">
      <CardHeader className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60">
        <CardTitle className="text-base">{title}</CardTitle>
        <div className="flex min-w-0 flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {extra}
        </div>
      </CardHeader>
      <CardContent className="min-w-0">{children}</CardContent>
    </Card>
  )
}

export function RankBar({
  name,
  value,
  ratio,
  color,
  onClick,
}: {
  name: string
  value: ReactNode
  ratio: number
  color: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="block w-full min-w-0 px-1 py-2 text-left text-xs hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    >
      <span className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
        <span className="min-w-0 font-medium wrap-anywhere">{name}</span>
        <span className="ml-auto font-mono wrap-anywhere tabular-nums">
          {value}
        </span>
      </span>
      <span className="mt-1.5 block h-1.5 bg-muted" aria-hidden="true">
        <span
          className={`block h-full ${color}`}
          style={{ width: `${ratio * 100}%` }}
        />
      </span>
    </button>
  )
}

function Empty({ children }: { children: string }) {
  return (
    <div className="grid h-64 place-items-center border border-dashed border-border/70 bg-muted/10 px-2 text-center text-xs text-muted-foreground">
      {children}
    </div>
  )
}

export function ReliabilityCharts({ data, onError, onBucket }: Props) {
  const { i18n } = useTranslation()
  const locale = i18n.resolvedLanguage || i18n.language
  const en = !locale.startsWith("zh")
  const attempts = data.mode === "attempts"
  const first = data.timeline[0]
  const duration = first ? first.end - first.start : 0
  const daily = duration >= 86400000
  const date = new Intl.DateTimeFormat(locale, {
    month: "2-digit",
    day: "2-digit",
  })
  const clock = new Intl.DateTimeFormat(locale, {
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
    second: duration < 60000 ? "2-digit" : undefined,
  })
  const compact = new Intl.NumberFormat(locale, {
    notation: "compact",
    maximumFractionDigits: 1,
  })
  const percent = new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 2,
  })
  const points = data.timeline.map((bucket) => {
    const { start, end, total, success } = bucket
    const endDate =
      date.format(start) === date.format(end) ? "" : `${date.format(end)} `
    return {
      ...bucket,
      rate: total > 0 ? (success / total) * 100 : null,
      bucket_label: `${date.format(start)} ${clock.format(start)} – ${endDate}${clock.format(end)}`,
    }
  })
  const hasTraffic = points.some((p) => p.total > 0)
  const latencySeries = latencyKeys.filter((key) =>
    points.some((p) => p[key] != null)
  )
  const errors = Object.entries(data.overall.errorTypes)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1])
  const errorTotal = errors.reduce((sum, [, n]) => sum + n, 0)
  const config = {
    success: { label: en ? "Success" : "成功", color: "var(--color-chart-3)" },
    errors: { label: en ? "Errors" : "错误", color: "var(--color-chart-5)" },
    rate: {
      label: en ? "Success rate" : "成功率",
      color: "var(--color-chart-1)",
    },
    avgMs: { label: en ? "Mean" : "平均", color: "var(--color-chart-2)" },
    p95Ms: { label: "P95", color: "var(--color-chart-1)" },
    ttftMs: { label: en ? "TTFT" : "首字延迟", color: "var(--color-chart-3)" },
  }
  const volumeTitle = attempts
    ? en
      ? "Upstream attempts"
      : "上游尝试量"
    : en
      ? "Requests"
      : "请求量"
  const drill = (index: number) => {
    const point = points[index]
    if (point) onBucket(point.start, point.end)
  }

  function trend(latency: boolean) {
    const title = latency
      ? en
        ? "Latency (ms)"
        : "延迟趋势 (ms)"
      : volumeTitle
    const keys = latency
      ? latencySeries
      : (["success", "errors", "rate"] as const)
    const available = latency ? latencySeries.length > 0 : hasTraffic
    const hint = en
      ? "Select a time interval to drill down"
      : "选择时间段查看明细"
    return (
      <ReliabilityCard
        title={title}
        extra={
          <>
            {keys.map((key) => (
              <span key={key} className="flex items-center gap-1.5">
                <span
                  className={latency || key === "rate" ? "h-0.5 w-3" : "size-2"}
                  style={{ backgroundColor: config[key].color }}
                />
                {config[key].label}
              </span>
            ))}
          </>
        }
      >
        {!available ? (
          <Empty>
            {latency
              ? en
                ? "No latency samples"
                : "暂无延迟样本"
              : en
                ? "No traffic"
                : "暂无流量"}
          </Empty>
        ) : (
          <div className="@container/plot relative">
            <select
              aria-label={`${title} · ${hint}`}
              className="sr-only focus:not-sr-only focus:absolute focus:z-10 focus:max-w-full focus:bg-background"
              value=""
              onChange={(event) => drill(Number(event.target.value))}
            >
              <option value="" disabled>
                {hint}
              </option>
              {points.map((point, index) => (
                <option key={point.start} value={index}>
                  {point.bucket_label}
                </option>
              ))}
            </select>
            <ChartContainer
              config={config}
              className="aspect-auto h-64 w-full cursor-pointer focus-within:ring-1 focus-within:ring-ring"
            >
              <ComposedChart
                data={points}
                title={title}
                margin={{
                  top: 10,
                  right: latency ? 12 : 0,
                  bottom: 0,
                  left: 0,
                }}
                onClick={({ activeTooltipIndex }) => {
                  if (activeTooltipIndex != null)
                    drill(Number(activeTooltipIndex))
                }}
              >
                <CartesianGrid vertical={false} />
                <XAxis
                  {...axis}
                  dataKey="start"
                  minTickGap={18}
                  tickFormatter={(value) =>
                    (daily ? date : clock).format(value)
                  }
                />
                <YAxis
                  {...axis}
                  width={46}
                  allowDecimals={latency}
                  tickFormatter={compact.format}
                />
                {!latency && (
                  <YAxis
                    {...axis}
                    yAxisId="percent"
                    orientation="right"
                    width={44}
                    domain={[0, 100]}
                    ticks={[0, 25, 50, 75, 100]}
                    unit="%"
                  />
                )}
                <ChartTooltip
                  filterNull={false}
                  isAnimationActive={false}
                  content={
                    <ChartTooltipContent
                      className="max-w-[min(225px,90cqw)] min-w-0 wrap-anywhere tabular-nums"
                      formatter={(value, key) => {
                        if (value == null) return "—"
                        if (key === "rate")
                          return percent.format(Number(value) / 100)
                        const formatted = Number(value).toLocaleString(locale, {
                          maximumFractionDigits: 2,
                        })
                        return latency ? `${formatted} ms` : formatted
                      }}
                    />
                  }
                />
                {!latency &&
                  (["success", "errors"] as const).map((key) => (
                    <Bar
                      key={key}
                      dataKey={key}
                      stackId="traffic"
                      fill={`var(--color-${key})`}
                      radius={[0, 0, 0, 0]}
                      maxBarSize={32}
                      isAnimationActive={false}
                    />
                  ))}
                {(latency ? latencySeries : (["rate"] as const)).map((key) => (
                  <Line
                    key={key}
                    dataKey={key}
                    yAxisId={latency ? 0 : "percent"}
                    stroke={`var(--color-${key})`}
                    type="monotone"
                    strokeWidth={2}
                    strokeDasharray={key === "ttftMs" ? "4 3" : undefined}
                    connectNulls={false}
                    dot={{
                      r: points.length > 24 ? 1 : 2,
                      fill: `var(--color-${key})`,
                      strokeWidth: 0,
                    }}
                    activeDot={{ r: 3 }}
                    isAnimationActive={false}
                  />
                ))}
              </ComposedChart>
            </ChartContainer>
          </div>
        )}
      </ReliabilityCard>
    )
  }

  return (
    <div className="@container min-w-0">
      <div className="grid grid-cols-1 gap-4 @3xl:grid-cols-2 @6xl:grid-cols-[1fr_1fr_0.7fr]">
        {trend(false)}
        {trend(true)}
        <div className="grid min-w-0 grid-cols-1 @3xl:col-span-2 @6xl:col-span-1">
          <ReliabilityCard
            title={en ? "Errors by type" : "错误类型分布"}
            extra={errors.length ? (en ? "Click to filter" : "点击筛选") : null}
          >
            {errors.length ? (
              <div className="max-h-64 overflow-y-auto">
                {errors.map(([key, count]) => (
                  <RankBar
                    key={key}
                    name={errorLabel(key, en)}
                    value={
                      <>
                        {count.toLocaleString(locale)}{" "}
                        <span className="text-muted-foreground">
                          {percent.format(count / errorTotal)}
                        </span>
                      </>
                    }
                    ratio={count / errorTotal}
                    color="bg-chart-3"
                    onClick={() => onError(key)}
                  />
                ))}
              </div>
            ) : (
              <Empty>
                {data.overall.errors > 0
                  ? en
                    ? "No error breakdown"
                    : "暂无错误分类"
                  : en
                    ? "No errors"
                    : "暂无错误"}
              </Empty>
            )}
          </ReliabilityCard>
        </div>
      </div>
    </div>
  )
}
