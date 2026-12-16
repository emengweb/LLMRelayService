import { type ReactNode, useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  ArrowDownWideNarrow,
  ListRestart,
  Loader2,
  RefreshCw,
  Trash2,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type { ModelAlias, ProviderInfo } from "../types"
import {
  defaultRule,
  getDynamic,
  previewDynamic,
  saveDynamic,
  type DynamicRule,
  type DynamicView,
} from "./price-client"
import {
  previewRouteDraft,
  ruleBounds,
  ruleField,
  snapshotTargets,
  type RuleField,
} from "./route-chain-model"
import { ModelAvailability, PriceHelp, TargetPrice } from "./route-editor-tools"
import { findProvider, getAliasTargets, type Target } from "./route-helper"
import { InfoHint, RouteInfo } from "./route-info"
import { RankingFields } from "./route-ranking-fields"

type Props = {
  alias: ModelAlias | null
  targets: Target[]
  providers: ProviderInfo[]
  disabled: boolean
  onApply: (targets: Target[]) => void
  onUnauthorized: () => void
}

function useText() {
  const { i18n } = useTranslation()
  return (zh: string, en: string) => (i18n.language.startsWith("en") ? en : zh)
}

function Ranking({
  view,
  existing,
}: {
  view: DynamicView
  existing?: Set<string>
}) {
  const text = useText()
  const { rows, rule } = view
  if (!rule) return null
  const { cost, reliability, latency, priority } = rule.weights
  const reasons = {
    cost: text(
      "用量估算成本越低越优先，未知价格排后。",
      "Lower estimated cost ranks first; unknown prices come last."
    ),
    reliability: text(
      "成功率按样本量平滑后评分，无样本排后。",
      "Ranks by smoothed success rate, with no samples last."
    ),
    latency: text(
      "P95 耗时越短越优先，未知耗时排后。",
      "Lower P95 latency ranks first, with missing data last."
    ),
    priority: text(
      "渠道优先级越高越优先。",
      "Higher channel priority ranks first."
    ),
    value: text(
      "成本 60% + 可靠性 40%，未知价格排后。",
      "60% cost + 40% reliability. Unknown prices come last."
    ),
    balanced: text(
      `权重：成本 ${cost} · 可靠性 ${reliability} · 耗时 ${latency} · 优先级 ${priority}`,
      `Weights: cost ${cost} · reliability ${reliability} · latency ${latency} · priority ${priority}`
    ),
  }
  const label = text("排序依据", "Ranking criteria")
  return (
    <div className="grid min-w-0 gap-2 wrap-anywhere">
      <div>
        <div className="flex flex-wrap items-center gap-1">
          <h4 className="font-semibold">{label}</h4>
          <InfoHint
            label={label}
            description={text(
              "同协议、同模型的可用渠道按条件过滤后评分。按成本、耗时或优先级比较时，在候选内换算为 0–100 分；可靠性以（成功数 + 1）/（样本数 + 2）计算。同分按优先级、渠道名排序。",
              "Only eligible exact matches in one protocol are scored. Cost, latency and priority are scaled to 0–100 across candidates. Reliability uses (successes + 1) / (samples + 2). Ties use priority then channel name."
            )}
          />
          <span className="ml-auto text-muted-foreground">
            {rule.windowMin} min · {rows.length} {text("个目标", "targets")}
          </span>
          <PriceHelp />
        </div>
        <p className="text-muted-foreground">{reasons[rule.strategy]}</p>
        {rule.pin && !rows.some((row) => row.uuid === rule.pin) && (
          <p className="text-lrs-warn">
            {text(
              "固定首选未通过筛选，改用排序结果。",
              "The pinned channel did not qualify; using ranked results."
            )}
          </p>
        )}
      </div>
      {rows.length ? (
        <ol className="min-w-0 divide-y border-t">
          {rows.map((row, index) => (
            <li
              key={row.uuid}
              className="grid min-w-0 gap-1 py-2.5 tabular-nums"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="font-mono text-muted-foreground">
                  {index + 1}.
                </span>
                <span className="min-w-0 font-semibold">{row.channel}</span>
                {row.uuid === rule.pin && (
                  <Badge variant="secondary">
                    {text("固定首选", "Pinned")}
                  </Badge>
                )}
                {existing?.has(row.uuid) && (
                  <Badge variant="outline">
                    {text("草稿已有", "In draft")}
                  </Badge>
                )}
                <span className="ml-auto font-semibold text-primary">
                  {text("评分", "Score")} {row.score.toFixed(2)}
                </span>
              </div>
              <div className="flex flex-wrap gap-x-3">
                <span>
                  {text("估算", "Estimate")}{" "}
                  {row.cost == null
                    ? "—"
                    : `$${Number(row.cost.toPrecision(6))}`}{" "}
                  / {text("次", "request")}
                </span>
                <span>
                  {text("优先级", "Priority")} {row.priority}
                </span>
              </div>
              <ModelAvailability row={row} />
              <TargetPrice row={row} />
            </li>
          ))}
        </ol>
      ) : (
        <p role="status" className="border-t py-3 text-muted-foreground">
          {text(
            "没有符合条件的渠道，请检查模型名、协议和筛选条件。",
            "No eligible channels. Check the exact model, protocol and filters."
          )}
        </p>
      )}
    </div>
  )
}

function Snapshot({
  view,
  alias,
  providers,
}: {
  view: DynamicView
  alias: ModelAlias
  providers: ProviderInfo[]
}) {
  const { t, i18n } = useTranslation()
  const text = useText()
  const { active, retained } = snapshotTargets(
    view,
    providers,
    getAliasTargets(alias)
  )
  const { rule, updatedAt } = view
  return (
    <div className="grid gap-3 wrap-anywhere">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={rule?.enabled ? "default" : "secondary"}>
          {rule?.enabled ? t("common.enabled") : t("common.disabled")}
        </Badge>
        {rule && (
          <strong className="font-mono">
            {rule.type} · {rule.model}
          </strong>
        )}
        <span className="text-muted-foreground">
          {updatedAt
            ? new Date(updatedAt).toLocaleString(i18n.language)
            : text("暂无快照", "No snapshot yet")}
        </span>
      </div>
      {!alias.enabled && (
        <p className="font-medium text-lrs-warn">
          {text(
            "别名已停用，不会应用动态组。",
            "This alias is disabled. Its dynamic group is not in use."
          )}
        </p>
      )}
      {active.length ? (
        <>
          <p className="text-muted-foreground">
            {text(
              "以下顺序只替换同协议的静态目标。固定首选、保持时间和最低分差可能使当前快照与预览不同。",
              "Only this protocol’s static targets are overridden. Pinning, the primary hold and the score margin may change the order from the preview."
            )}
          </p>
          <Ranking view={{ ...view, rows: active }} />
        </>
      ) : (
        <p className="text-muted-foreground">
          {!rule?.enabled
            ? text(
                "动态组未启用，保留静态路由。",
                "Dynamic routing is off. Static targets are unchanged."
              )
            : text(
                "当前没有有效动态目标，回到已保存的静态路由。",
                "No eligible snapshot targets. Using the saved static route."
              )}
        </p>
      )}
      {retained.length > 0 && (
        <section className="space-y-1 border-t pt-3">
          <h4 className="font-semibold">
            {active.length
              ? text("保留的其他协议目标", "Other protocols kept")
              : text("静态目标", "Static targets")}
          </h4>
          {retained.map((target, index) => {
            const channel = findProvider(providers, target.provider)
            return (
              <p key={index} className="font-mono text-muted-foreground">
                {channel?.type} · {channel?.channelName ?? target.provider}:
                {target.model}{" "}
                {!channel?.enabled && text("（不可用）", "(unavailable)")}
              </p>
            )
          })}
        </section>
      )}
    </div>
  )
}

// Compare the request identity as well as cancelling the timer: an older response must never become applicable.
function useRankingPreview(
  rule: DynamicRule,
  enabled: boolean,
  onUnauthorized: () => void
) {
  const [revision, setRevision] = useState(0)
  const [response, setResponse] = useState<{
    rule: DynamicRule
    revision: number
    view: DynamicView | null
  } | null>(null)
  useEffect(() => {
    if (!enabled) return
    let live = true
    const timer = window.setTimeout(() => {
      previewDynamic({ ...rule, model: rule.model.trim() })
        .then((view) => {
          if (live) setResponse({ rule, revision, view })
        })
        .catch((err) => {
          if (!live) return
          if (err instanceof Error && err.message === "unauthorized")
            return onUnauthorized()
          setResponse({ rule, revision, view: null })
        })
    }, 350)
    return () => {
      live = false
      window.clearTimeout(timer)
    }
  }, [rule, revision, enabled, onUnauthorized])
  const result =
    enabled && response?.rule === rule && response.revision === revision
      ? response.view
      : undefined
  return { result, retry: () => setRevision((value) => value + 1) }
}

type DialogProps = Props & {
  view?: DynamicView
  publish: (view: DynamicView) => void
  close: () => void
  restoreFocus: () => void
}

function RankingDialog({
  alias,
  providers,
  targets,
  onApply,
  disabled,
  onUnauthorized,
  view,
  publish,
  close,
  restoreFocus,
}: DialogProps) {
  const text = useText()
  const dynamic = !!view && !!alias
  const source = dynamic ? getAliasTargets(alias) : targets
  const [rule, setRule] = useState(() => {
    const first = source[0]
    const channel = first && findProvider(providers, first.provider)
    const protocol = channel?.type ?? providers.find(
      (p) => p.enabled && p.routingVisibility !== "explicit_only"
    )?.type
    return view?.rule ?? defaultRule(first?.model || "", protocol ?? "openai")
  })
  const [tab, setTab] = useState("setup")
  const previewSection = useRef<HTMLElement>(null)
  const [saving, setSaving] = useState(false)
  const [loadingUsage, setLoadingUsage] = useState(false)
  const busy = saving || loadingUsage
  const [message, setMessage] = useState("")
  const [error, setError] = useState("")
  const [dirty, setDirty] = useState(false)
  const [mode, setMode] = useState<"append" | "replace">("append")
  const snapshot = dynamic && tab === "snapshot"
  const validNumbers =
    (Object.keys(ruleBounds) as RuleField[]).every(
      (name) => ruleField(rule, name).valid
    ) && Object.values(rule.weights).some((n) => n > 0)
  const valid = !!rule.model.trim() && validNumbers
  const { result, retry } = useRankingPreview(
    rule,
    valid && !snapshot,
    onUnauthorized
  )
  const ranked =
    result?.rows.map((row) => ({ provider: row.uuid, model: row.model })) ?? []
  const preview = previewRouteDraft(providers, targets, ranked, mode)
  const existing = new Set(
    targets.filter((t) => t.model === rule.model.trim()).map((t) => t.provider)
  )
  const title = dynamic
    ? text("动态组", "Dynamic group")
    : text("智能编排", "Smart ordering")
  const previewTitle = text("排序预览", "Ranking preview")

  function change(patch: Partial<DynamicRule>) {
    setRule((current) => ({ ...current, ...patch }))
    setDirty(true)
    setError("")
    setMessage("")
  }
  function leave() {
    if (
      !saving &&
      (!dynamic ||
        !dirty ||
        window.confirm(
          text(
            "放弃动态组的未保存更改？",
            "Discard unsaved dynamic group changes?"
          )
        ))
    )
      close()
  }
  async function update(action: "save" | "delete" | "reload") {
    if (!dynamic || busy) return
    if (
      action === "delete" &&
      !window.confirm(
        text(
          "删除动态组设置？路由将只使用已保存的静态目标。",
          "Remove this dynamic group? The saved static targets will remain."
        )
      )
    )
      return
    if (
      action === "reload" &&
      dirty &&
      !window.confirm(
        text(
          "重新读取并放弃动态组的未保存更改？",
          "Reload and discard unsaved group changes?"
        )
      )
    )
      return
    setSaving(true)
    setError("")
    setMessage("")
    try {
      const next =
        action === "reload"
          ? await getDynamic(alias.id)
          : await saveDynamic(
              alias.id,
              action === "delete" ? null : { ...rule, model: rule.model.trim() }
            )
      publish(next)
      setDirty(false)
      if (!next.rule) {
        close()
        return
      }
      setRule(next.rule)
      setTab("snapshot")
      setMessage(
        action === "reload"
          ? text("已读取当前快照。", "Snapshot reloaded.")
          : text(
              "动态组已保存，静态目标未修改。",
              "Group saved. Static targets were not changed."
            )
      )
    } catch (err) {
      if (err instanceof Error && err.message === "unauthorized")
        return onUnauthorized()
      setError(
        action === "reload"
          ? text(
              "快照读取失败，请重试。",
              "Could not reload the snapshot. Try again."
            )
          : text(
              "未能保存动态组，请检查设置或刷新路由后重试。",
              "Could not save the group. Check the settings or reload the route and try again."
            )
      )
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) leave()
      }}
    >
      <DialogContent
        className="max-h-[92dvh] grid-cols-1 grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-3xl lg:max-w-4xl"
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          restoreFocus()
        }}
      >
        <DialogHeader className="min-w-0 pr-9">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2">
            <DialogTitle className="min-w-0 wrap-anywhere">
              {title}
              {dynamic ? ` · ${alias.alias}` : ""}
            </DialogTitle>
            {!snapshot && (
              <Button
                type="button"
                size="xs"
                variant="link"
                className="md:hidden"
                onClick={() => {
                  previewSection.current?.scrollIntoView({ block: "start" })
                  previewSection.current?.focus({ preventScroll: true })
                }}
              >
                {text("查看预览", "View preview")}
              </Button>
            )}
          </div>
          <DialogDescription>
            {dynamic
              ? text(
                  "仅影响同协议的请求。没有可用快照时使用已保存的静态目标。此处独立保存，不会保存路由草稿。",
                  "Only matching protocol requests are affected. Without an eligible snapshot, saved static targets apply. Saving here does not save your route draft."
                )
              : text(
                  "只选同协议、模型名完全一致的自动路由渠道。应用仅更新草稿，保存路由后生效。",
                  "Only exact model and protocol matches eligible for automatic routing. Apply to the draft, then save the route to take effect."
                )}
          </DialogDescription>
          {dynamic && (
            <Tabs className="mt-1" value={tab} onValueChange={setTab}>
              <TabsList>
                <TabsTrigger value="setup" disabled={busy}>
                  {text("设置与预览", "Setup & preview")}
                </TabsTrigger>
                <TabsTrigger value="snapshot" disabled={busy}>
                  {text("当前快照", "Current snapshot")}
                </TabsTrigger>
              </TabsList>
            </Tabs>
          )}
        </DialogHeader>
        {snapshot ? (
          <div className="min-h-0 min-w-0 overflow-y-auto overscroll-contain p-1">
            <Snapshot view={view} alias={alias} providers={providers} />
          </div>
        ) : (
          <div className="grid min-h-0 min-w-0 grid-cols-1 gap-4 overflow-y-auto overscroll-contain md:grid-cols-2 md:grid-rows-[minmax(0,1fr)] md:overflow-hidden">
            {/* Only the scroll container is RTL, so the controls retain their reading order. */}
            <div className="min-h-0 min-w-0 md:overflow-x-hidden md:overflow-y-auto md:overscroll-contain md:[direction:rtl]">
              <fieldset dir="ltr" className="min-w-0 p-1 md:pl-2" disabled={busy}>
                <RankingFields
                  rule={rule}
                  change={change}
                  providers={providers}
                  dynamic={dynamic}
                  onUnauthorized={onUnauthorized}
                  setBusy={setLoadingUsage}
                />
              </fieldset>
            </div>
              <section
                aria-label={previewTitle}
                ref={previewSection}
                tabIndex={-1}
                className="min-w-0 space-y-2 border-t pt-3 focus-visible:ring-2 focus-visible:ring-ring p-1 md:min-h-0 md:overflow-y-auto md:overscroll-contain md:border-t-0 md:border-l md:pl-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <h3 className="text-sm font-semibold">{previewTitle}</h3>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={busy || !valid || result === undefined}
                    onClick={retry}
                  >
                    {valid && result === undefined ? (
                      <Loader2 className="animate-spin" />
                    ) : (
                      <RefreshCw />
                    )}
                    {text("重新预览", "Refresh preview")}
                  </Button>
                </div>
                {!valid ? (
                  <p role="status" className="text-muted-foreground">
                    {!rule.model.trim()
                      ? text(
                          "请输入真实模型名。",
                          "Enter an upstream model name."
                        )
                      : text(
                          "请修正标出的数值。",
                          "Correct the highlighted values."
                        )}
                  </p>
                ) : result === undefined ? (
                  <p role="status" className="text-muted-foreground">
                    {text("正在计算…", "Ranking…")}
                  </p>
                ) : result === null ? (
                  <p role="alert" className="text-destructive">
                    {text(
                      "预览读取失败，请检查设置后重试。",
                      "Preview failed. Check your settings and try again."
                    )}
                  </p>
                ) : (
                  <>
                    <Ranking
                      view={result}
                      existing={dynamic ? undefined : existing}
                    />
                    {dynamic && (
                      <p className="text-muted-foreground">
                        {text(
                          "预览不沿用上次首选。实际顺序还取决于保持时间和最低分差。",
                          "Preview starts without a previous primary. Hold and margin can affect the current order."
                        )}
                      </p>
                    )}
                    {!dynamic && preview.blocked && (
                      <p role="alert" className="text-destructive">
                        {text(
                          "渠道或模型已变更，请刷新路由后重试。",
                          "The channel or model has changed. Reload routes and try again."
                        )}
                      </p>
                    )}
                  </>
                )}
              </section>
          </div>
        )}
        <div className="grid min-w-0 gap-2 border-t pt-3">
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
          {message && (
            <p role="status" className="text-muted-foreground">
              {message}
            </p>
          )}
          {dynamic ? (
            <DialogFooter className="flex-row flex-wrap items-center justify-end">
              {snapshot ? (
                <>
                  {view.rule && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="mr-auto text-destructive"
                      disabled={busy}
                      onClick={() => update("delete")}
                    >
                      <Trash2 />
                      {text("删除动态组", "Remove group")}
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => update("reload")}
                  >
                    <RefreshCw className={busy ? "animate-spin" : undefined} />
                    {text("刷新快照", "Reload snapshot")}
                  </Button>
                </>
              ) : (
                <>
                  <label className="mr-auto flex min-h-8 cursor-pointer items-center gap-2 font-medium max-lg:min-h-11">
                    <Switch
                      checked={rule.enabled}
                      disabled={busy}
                      onCheckedChange={(enabled) => change({ enabled })}
                    />
                    {text("启用动态组", "Enable group")}
                  </label>
                  <Button
                    type="button"
                    size="sm"
                    disabled={
                      disabled || busy || !valid || (rule.enabled && !result)
                    }
                    onClick={() => update("save")}
                  >
                    {busy && <Loader2 className="animate-spin" />}
                    {rule.enabled
                      ? text("保存并启用", "Save and enable")
                      : view.rule?.enabled
                        ? text("保存并停用", "Save and disable")
                        : text("保存动态组", "Save group")}
                  </Button>
                </>
              )}
            </DialogFooter>
          ) : (
            <DialogFooter className="flex-row flex-wrap items-center justify-end">
              <Tabs
                value={mode}
                onValueChange={(value) => setMode(value as typeof mode)}
                className="mr-auto"
              >
                <TabsList>
                  <TabsTrigger value="append">
                    {text("追加", "Append")}
                  </TabsTrigger>
                  <TabsTrigger value="replace">
                    {text("替换", "Replace")}
                  </TabsTrigger>
                </TabsList>
              </Tabs>
              <span role="status" className="text-muted-foreground">
                {mode === "append"
                  ? text(
                      `保留 ${targets.length}，新增 ${preview.additions.length}`,
                      `Keep ${targets.length}, add ${preview.additions.length}`
                    )
                  : text(
                      `替换全部 ${targets.length} → ${preview.additions.length}`,
                      `Replace all ${targets.length} → ${preview.additions.length}`
                    )}
              </span>
              <Button
                type="button"
                size="sm"
                disabled={
                  disabled ||
                  busy ||
                  !result ||
                  preview.blocked ||
                  !preview.additions.length
                }
                onClick={() => {
                  onApply(preview.result)
                  close()
                }}
              >
                {mode === "append"
                  ? text("追加到草稿", "Append to draft")
                  : text("替换草稿目标", "Replace draft targets")}
              </Button>
            </DialogFooter>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

// Keyed by saved alias ID in the editor: an old request can never populate a different alias.
export function RouteRankingTools({ children, tools, ...props }: Props & {
  children: ReactNode
  tools: ReactNode
}) {
  const { t } = useTranslation()
  const [selected, setSelected] = useState<string>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const text = useText()
  const { alias, disabled, onUnauthorized } = props
  const [mode, setMode] = useState<"static" | "dynamic" | null>(null)
  const staticTrigger = useRef<HTMLButtonElement>(null)
  const dynamicTrigger = useRef<HTMLButtonElement>(null)
  const [view, setView] = useState<DynamicView | null>()
  const [revision, setRevision] = useState(0)
  const id = alias?.id
  useEffect(() => {
    if (id === undefined) return
    let live = true
    getDynamic(id)
      .then((data) => {
        if (live) setView(data)
      })
      .catch((err) => {
        if (!live) return
        if (err instanceof Error && err.message === "unauthorized")
          return onUnauthorized()
        setView(null)
      })
    return () => {
      live = false
    }
  }, [id, revision, onUnauthorized])
  const title = text("动态组", "Dynamic group")
  const tab = selected ?? (view?.rule?.enabled ? "dynamic" : "static")
  const busy = disabled || saving

  async function toggle(enabled: boolean) {
    if (!alias || !view?.rule || busy) return
    setSaving(true)
    setError("")
    try {
      const fresh = await getDynamic(alias.id)
      if (!fresh.rule || JSON.stringify(fresh.rule) !== JSON.stringify(view.rule)) {
        setView(fresh)
        setError(text("配置已变化，请核对后重试。", "Settings changed. Review them and retry."))
        return
      }
      setView(await saveDynamic(alias.id, { ...fresh.rule, enabled }))
      setSelected("dynamic")
    } catch (err) {
      if (err instanceof Error && err.message === "unauthorized") return onUnauthorized()
      setError(text("切换失败，请刷新后重试。", "Could not switch the group. Reload and retry."))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Tabs className="min-w-0" value={tab} onValueChange={setSelected}>
      <div className="flex flex-wrap items-center justify-between gap-1">
        <div className="flex items-center gap-1 text-sm font-medium">
          {t("routes.routeTargetsLabel")}
          <RouteInfo topic="targets" label={t("routes.routeTargetsLabel")} />
        </div>
        <div className="flex items-center gap-1">
          <TabsList aria-label={t("routes.routeTargetsLabel")}>
            <TabsTrigger value="static">{text("静态组", "Static group")}</TabsTrigger>
            <TabsTrigger value="dynamic">
              {title}
              {alias && view === undefined && <Loader2 className="animate-spin" />}
              {view?.rule?.enabled && <span className="size-1.5 rounded-full bg-primary"><span className="sr-only">{t("common.enabled")}</span></span>}
            </TabsTrigger>
          </TabsList>
          <InfoHint label={title} description={text(
            "切换标签仅查看。启停动态组会立即生效，不保存静态草稿。仅覆盖同协议目标，无可用候选时使用已保存的静态目标。执行链和地图仍显示静态配置。",
            "Tabs only change the view. Switching the group takes effect immediately without saving the draft. Only matching protocols are overridden. Empty groups fall back to saved targets. Chain and map show static settings."
          )} />
        </div>
      </div>
      <TabsContent value="static" className="min-w-0">
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-1.5 bg-card py-1 sm:sticky sm:top-0 sm:z-20 [&_button]:max-lg:min-h-11">
            <Button ref={staticTrigger} type="button" size="xs" variant="outline" aria-haspopup="dialog"
              disabled={busy} onClick={() => { setSelected("static"); setMode("static") }}>
              <ArrowDownWideNarrow />
              {text("智能编排", "Smart ordering")}
            </Button>
            {tools}
          </div>
          {children}
        </div>
      </TabsContent>
      <TabsContent value="dynamic" className="min-w-0">
        {!alias ? (
          <p className="text-muted-foreground">{text("请先保存静态路由，再设置动态组。", "Save the route before setting up a dynamic group.")}</p>
        ) : view === undefined ? (
          <p role="status">{t("common.loading")}</p>
        ) : view === null ? (
          <Button type="button" variant="outline" size="sm" onClick={() => { setView(undefined); setRevision(n => n + 1) }}>
            <RefreshCw />{text("读取失败，重试", "Load failed, retry")}
          </Button>
        ) : (
          <div className="flex min-w-0 flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex min-h-8 items-center gap-2 font-medium max-lg:min-h-11">
                <Switch disabled={busy || !view.rule} checked={!!view.rule?.enabled} onCheckedChange={toggle} />
                {text("启用动态组", "Enable group")}
                {saving && <Loader2 className="size-3 animate-spin" />}
              </label>
              <Button ref={dynamicTrigger} type="button" variant="outline" size="sm" aria-haspopup="dialog"
                disabled={busy} onClick={() => { setError(""); setMode("dynamic") }}>
                <ListRestart />
                {view.rule ? text("修改动态组", "Edit group") : text("配置动态组", "Configure group")}
              </Button>
            </div>
            {error && <p role="alert" className="text-destructive">{error}</p>}
            {view.rule ? <Snapshot view={view} alias={alias} providers={props.providers} /> : (
              <p className="text-muted-foreground">{text("尚未配置动态组，当前使用静态目标。", "No group configured. Using static targets.")}</p>
            )}
          </div>
        )}
      </TabsContent>
      {mode && (
        <RankingDialog
          {...props}
          view={mode === "dynamic" ? (view ?? undefined) : undefined}
          publish={(next) => {
            setView(next)
            setSelected(next.rule ? "dynamic" : "static")
          }}
          close={() => setMode(null)}
          restoreFocus={() =>
            (mode === "dynamic"
              ? dynamicTrigger
              : staticTrigger
            ).current?.focus()
          }
        />
      )}
    </Tabs>
  )
}
