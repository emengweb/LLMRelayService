import { useId, useRef, useState } from "react"
import { Plus, Trash2 } from "lucide-react"
import { useTranslation } from "react-i18next"

import type { attemptBudget } from "./attempt-budget"
import { SmartRetryFields, type RetryDraft } from "./smart-retry-fields"
import { GeekBadge } from "./geek-badge"
import { InfoHint } from "./route-info"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"

import type {
  GatewayFailoverPolicy,
  RelayErrorAction,
  RelayErrorRule,
} from "../types"

const categories = [
  ["timeout", "超时", "Timeout"],
  ["network_error", "网络错误", "Network error"],
  ["status_429", "HTTP 429", "HTTP 429"],
  ["status_5xx", "HTTP 5xx", "HTTP 5xx"],
  ["quota", "额度不足", "Quota exhausted"],
  ["capacity", "容量不足", "Capacity unavailable"],
  ["model_unavailable", "模型不可用", "Model unavailable"],
  ["upstream_auth", "上游认证错误", "Upstream authentication"],
  ["stream_error", "流式响应错误", "Stream error"],
  ["first_progress_timeout", "首个进展超时", "First progress timeout"],
  ["invalid_response", "无效响应", "Invalid response"],
] as const

const actions: RelayErrorAction[] = ["return", "retry", "switch", "cooldown"]

type RuleDraft = {
  field: RelayErrorRule["field"]
  keyword: string
  action: RelayErrorAction
  statuses: string
}

const emptyRule = (): RuleDraft => ({
  field: "code",
  keyword: "",
  action: "retry",
  statuses: "",
})

function parseStatuses(value: string, min: number): number[] | null {
  const trimmed = value.trim()
  if (!trimmed) return []
  const parts = trimmed.split(/[,，\s]+/)
  if (parts.some((part) => !/^\d{3}$/.test(part))) return null
  const numbers = parts.map(Number)
  if (numbers.some((status) => status < min || status > 599)) return null
  return [...new Set(numbers)]
}

function numberInRange(value: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(value)) return null
  const number = Number(value)
  return Number.isSafeInteger(number) && number >= min && number <= max
    ? number
    : null
}

type Budget = ReturnType<typeof attemptBudget>

function BudgetInput({
  budget,
  id,
  label,
  value,
  min,
  max,
  help,
  invalidText,
  onChange,
}: {
  id: string
  label: string
  value: number
  min: number
  max: number
  help: string
  invalidText: string
  budget?: Budget
  onChange: (value: number) => void
}) {
  const [draft, setDraft] = useState(String(value))
  const [reverted, setReverted] = useState(false)
  const parsed = numberInRange(draft, min, max)
  const invalid = parsed === null
  const zh = useTranslation().i18n.language.startsWith("zh")
  const short = budget && parsed !== null && parsed < budget.total

  return (
    <div className="min-w-0 space-y-2">
      <div className="flex items-center gap-1">
        <Label htmlFor={id}>{label}</Label>
        {budget !== undefined && <InfoHint label={label} description={zh
          ? "一次请求共用一个上限，首发、重试和切换后的请求都计数。建议值 =（1 + 最大模型回退次数）×（1 + 单路由重试次数）。账号池重试不叠加；普通重试为 0 时，按每个目标都可能换号一次预留。错误动作、冷却和超时可能让请求提前结束。"
          : "One cap covers the initial request, retries and fallbacks. Recommended: (1 + max fallbacks) × (1 + retries per target). Pool retries do not stack. With zero retries, allow one retry per target if pools are enabled. Actions, cooldowns or timeouts can end a request sooner."} />}
      </div>
      <Input
        id={id}
        type="text"
        inputMode="numeric"
        value={draft}
        aria-invalid={invalid}
        aria-describedby={budget === undefined ? `${id}-help` : `${id}-help ${id}-recommendation`}
        onChange={(event) => {
          setDraft(event.target.value)
          setReverted(false)
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault()
            event.currentTarget.blur()
          }
        }}
        onBlur={() => {
          if (parsed === null) {
            setDraft(String(value))
            setReverted(true)
          } else {
            setDraft(String(parsed))
            onChange(parsed)
            setReverted(false)
          }
        }}
      />
      <p
        id={`${id}-help`}
        className={
          invalid || reverted
            ? "text-xs text-destructive"
            : "text-xs text-muted-foreground"
        }
        aria-live="polite"
      >
        {invalid || reverted ? invalidText : help}
      </p>
      {budget !== undefined && (
        <p id={`${id}-recommendation`} role="status" className={short ? "text-xs text-lrs-warn" : "text-xs text-muted-foreground"}>
          {budget ? <>
            <strong>{zh ? `建议至少 ${budget.total} 次` : `Recommended minimum: ${budget.total}`}</strong>
            {zh ? `（${budget.targets} 个目标 × 每个 ${budget.perTarget} 次）` : ` (${budget.targets} targets × ${budget.perTarget} each)`}
            {budget.pool && (zh ? "，已预留账号池重试。" : ", including pool retries.")}
            {short && <span className="block">{zh ? "当前上限偏低，可能提前停止重试或回退。" : "This cap may cut retries or fallbacks short."}</span>}
          </> : (zh ? "请先填写范围内的重试和回退整数。" : "Enter valid retry and fallback counts first.")}
        </p>
      )}
    </div>
  )
}

function normalizedField(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : ""
}

function errorFields(
  value: unknown
): Record<RelayErrorRule["field"], string> | null {
  if (typeof value === "string")
    return { code: "", type: "", message: normalizedField(value) }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const root = value as Record<string, unknown>
  const error = root.error
  if (typeof error === "string")
    return { code: "", type: "", message: normalizedField(error) }
  if (error != null && (typeof error !== "object" || Array.isArray(error)))
    return { code: "", type: "", message: "" }
  const source = error == null ? root : (error as Record<string, unknown>)
  return {
    code: normalizedField(source.code ?? source.reason),
    type: normalizedField(source.type),
    message: normalizedField(source.message),
  }
}

export function RelaySettings({
  draft, changeDraft, inherited, hasPool,
  budget,
  policy,
  onChange,
}: {
  policy: GatewayFailoverPolicy
  budget: Budget
  draft: RetryDraft
  changeDraft: (patch: Partial<RetryDraft>) => void
  inherited: string
  hasPool: boolean
  onChange: (patch: Partial<GatewayFailoverPolicy>) => void
}) {
  const { i18n } = useTranslation()
  const zh = (i18n.resolvedLanguage || i18n.language || "en")
    .toLowerCase()
    .startsWith("zh")
  const id = useId()
  const requestMode = policy.smartBudgetMode === "request"
  const waitHint = zh
    ? "负载过高和临时限流按退避间隔重试；余额不足、模型不可用或认证失败按系统策略换路。账号池渠道仍优先补试一次。"
    : "Back off on overload and rate limits. Quota, unavailable models and authentication errors use system switching rules. Pool retry still applies first."
  const keywordRef = useRef<HTMLInputElement>(null)
  const [newStatus, setNewStatus] = useState("")
  const [statusError, setStatusError] = useState<"range" | "duplicate" | null>(
    null
  )
  const [ruleDraft, setRuleDraft] = useState<RuleDraft>(emptyRule)
  const [editingRule, setEditingRule] = useState<number | null>(null)
  const [testJson, setTestJson] = useState("")
  const [testStatus, setTestStatus] = useState("400")
  const [testResult, setTestResult] = useState<
    | { type: "error"; reason: "json" | "shape" | "status" }
    | { type: "match"; index: number; action: RelayErrorAction; rules: string }
    | { type: "none"; rules: string }
    | null
  >(null)

  const text = zh
    ? {
        section: "补充故障切换设置",
        statusTitle: "HTTP 状态码",
        statusHelp:
          "408 单独控制；其他状态码为额外的明确触发条件。超时、网络错误、429 和 5xx 范围仍由现有开关控制。",
        status408: "HTTP 408 请求超时",
        additional: "额外状态码",
        statusPlaceholder: "例如 425",
        add: "添加",
        noStatuses: "没有额外状态码。",
        statusRange: "请输入 400–599 的整数，408 和 429 请使用各自的开关。",
        statusDuplicate: "该状态码已经添加。",
        explicit5xx: "明确添加的 5xx 状态码即使关闭 5xx 范围开关也仍可触发。",
        removeStatus: "移除状态码",
        smartTitle: "智能故障切换",
        smartHelp: "默认关闭。开启后可按错误类型和自定义规则选择处理动作。",
        parentDisabled:
          "总故障切换当前已关闭；设置可提前编辑，启用总开关后才会生效。",
        budgetHelp: "输入整数后移出输入框以应用。",
        timeoutBudgetHelp: "0 表示不设置该超时；输入后移出输入框以应用。",
        maxAttempts: "总尝试次数上限",
        firstProgress: "首个进展超时（毫秒）",
        totalTimeout: "总超时（毫秒）",
        invalidBudget: "请输入范围内的整数；无效值不会应用，失焦后恢复原值。",
        actionTitle: "错误类型动作",
        actionHelp:
          "各类型默认跟随上方设置。选择「继承系统策略」可跳过统一设置。触发开关和匹配的自定义规则优先。",
        defaultAction: "继承智能故障默认处理",
        smartDefault: "智能故障默认处理",
        system: "继承系统策略",
        systemHint:
          "系统策略：超时、网络错误、HTTP 5xx、首个进展超时、流式错误和无效响应先重试；HTTP 429、额度不足、容量不足和模型不可用先冷却再切换；上游认证错误直接切换。重试受次数和时间限制，耗尽后尝试备用目标。",
        defaultHint:
          "统一设置只影响跟随默认处理的类型，不会覆盖单独指定的动作。",
        return: "直接返回错误",
        retry: "重试",
        switch: "切换目标",
        cooldown: "冷却并切换目标",
        ruleTitle: "自定义错误规则",
        ruleHelp:
          "最多 32 条，按顺序使用首条匹配规则。关键词不区分大小写；状态码留空表示不限。",
        noRules: "尚未添加自定义规则。",
        rule: "规则",
        field: "匹配字段",
        keyword: "关键词",
        action: "处理动作",
        statuses: "HTTP 状态码（可选）",
        statusesHelp: "100–599，多个状态码用逗号或空格分隔；留空匹配任意状态。",
        allStatuses: "任意状态码",
        invalidKeyword: "关键词必须为 1–128 个字符，不能只包含空格。",
        invalidStatuses: "请输入 100–599 的 HTTP 状态码。",
        addRule: "添加规则",
        updateRule: "更新规则",
        cancelEdit: "取消编辑",
        editRule: "编辑",
        removeRule: "删除",
        limit: "已达到 32 条规则上限。",
        testTitle: "本地试匹配",
        testHelp:
          "粘贴 JSON 错误对象或包含 error 的响应体，仅在本地检查第一条匹配的自定义规则，不会发送或保存内容。实际执行仍受总开关、触发条件和重试预算约束。",
        testJson: "错误 JSON",
        testStatus: "HTTP 状态码",
        test: "试匹配",
        invalidJson: "JSON 格式无效。",
        invalidShape: "请输入 JSON 错误对象或 JSON 字符串。",
        invalidTestStatus: "请输入 100–599 的 HTTP 状态码。",
        noMatch: "没有匹配的自定义规则。",
        matched: "匹配规则",
        testStale: "规则变更后请重新试匹配。",
      }
    : {
        section: "Additional failover settings",
        statusTitle: "HTTP status codes",
        statusHelp:
          "Control 408 separately and add explicit trigger codes. Timeout, network errors, 429, and the 5xx range remain controlled by the existing switches.",
        status408: "HTTP 408 request timeout",
        additional: "Additional status codes",
        statusPlaceholder: "For example, 425",
        add: "Add",
        noStatuses: "No additional status codes.",
        statusRange:
          "Enter an integer from 400–599. Use the separate switches for 408 and 429.",
        statusDuplicate: "This status code has already been added.",
        explicit5xx:
          "An explicitly added 5xx code can trigger failover even when the 5xx range switch is off.",
        removeStatus: "Remove status code",
        smartTitle: "Smart failover",
        smartHelp:
          "Off by default. When enabled, choose actions by error type and custom rules.",
        parentDisabled:
          "The main failover switch is off. These settings take effect when it is enabled.",
        budgetHelp: "Enter a whole number and leave the field to apply it.",
        timeoutBudgetHelp:
          "0 disables this timeout. Leave the field to apply the value.",
        maxAttempts: "Maximum total attempts",
        firstProgress: "First progress timeout (ms)",
        totalTimeout: "Total timeout (ms)",
        invalidBudget:
          "Enter a whole number within the range; invalid values are not applied and revert on blur.",
        actionTitle: "Error actions",
        actionHelp:
          "Categories follow the smart default unless overridden. System policy bypasses that default. Triggers and matching custom rules take priority.",
        defaultAction: "Inherit smart default",
        smartDefault: "Default smart failover action",
        system: "Inherit system policy",
        systemHint:
          "System policy retries timeouts, network errors, HTTP 5xx, early stream errors, missing first progress and invalid responses. HTTP 429, exhausted quota, capacity and unavailable models cool down and switch. Upstream authentication errors switch immediately. Retries are bounded; backups are tried when retries run out.",
        defaultHint:
          "Only categories inheriting this default are affected. Explicit choices are preserved.",
        return: "Return the error",
        retry: "Retry",
        switch: "Switch target",
        cooldown: "Cool down and switch target",
        ruleTitle: "Custom error rules",
        ruleHelp:
          "Up to 32 rules; the first matching rule wins. Keywords are case-insensitive; an empty status list matches any status.",
        noRules: "No custom rules yet.",
        rule: "Rule",
        field: "Field",
        keyword: "Keyword",
        action: "Action",
        statuses: "HTTP status codes (optional)",
        statusesHelp:
          "100–599; separate codes with commas or spaces. Leave empty to match any status.",
        allStatuses: "Any status",
        invalidKeyword:
          "The keyword must contain 1–128 characters and cannot be only whitespace.",
        invalidStatuses: "Enter HTTP status codes from 100–599.",
        addRule: "Add rule",
        updateRule: "Update rule",
        cancelEdit: "Cancel editing",
        editRule: "Edit",
        removeRule: "Remove",
        limit: "The limit of 32 rules has been reached.",
        testTitle: "Test locally",
        testHelp:
          "Paste a JSON error object or a response containing error. Only the first matching custom rule is checked locally; nothing is sent or saved. Actual behavior still depends on the main switch, triggers, and retry limits.",
        testJson: "Error JSON",
        testStatus: "HTTP status code",
        test: "Test match",
        invalidJson: "Invalid JSON.",
        invalidShape: "Enter a JSON error object or JSON string.",
        invalidTestStatus: "Enter an HTTP status code from 100–599.",
        noMatch: "No custom rule matched.",
        matched: "Matched rule",
        testStale: "Test again after changing the rules.",
      }

  const rules = policy.customErrorRules ?? []
  const statusCodes = policy.retryOnStatusCodes ?? []
  const extraCodes = statusCodes.filter(
    (status) => status !== 408 && status !== 429
  )
  const keyword = ruleDraft.keyword.trim()
  const statuses = parseStatuses(ruleDraft.statuses, 100)
  const keywordValid = keyword.length >= 1 && keyword.length <= 128
  const ruleValid = keywordValid && statuses !== null
  const isAtLimit = rules.length >= 32
  const resultStale =
    testResult !== null &&
    "rules" in testResult &&
    testResult.rules !== JSON.stringify(rules)

  function addStatus() {
    const status = numberInRange(newStatus.trim(), 400, 599)
    if (status === null || status === 408 || status === 429) {
      setStatusError("range")
      return
    }
    if (statusCodes.includes(status)) {
      setStatusError("duplicate")
      return
    }
    onChange({ retryOnStatusCodes: [...statusCodes, status] })
    setNewStatus("")
    setStatusError(null)
  }

  function clearRuleEditor() {
    setRuleDraft(emptyRule())
    setEditingRule(null)
  }

  function applyRule() {
    if (!ruleValid || statuses === null || (editingRule === null && isAtLimit))
      return
    const rule: RelayErrorRule = {
      field: ruleDraft.field,
      keyword,
      statuses,
      action: ruleDraft.action,
    }
    const next = [...rules]
    if (editingRule === null) next.push(rule)
    else if (editingRule < next.length) next[editingRule] = rule
    else return
    onChange({ customErrorRules: next })
    setTestResult(null)
    clearRuleEditor()
  }

  function editRule(index: number) {
    const rule = rules[index]
    setRuleDraft({ ...rule, statuses: rule.statuses.join(", ") })
    setEditingRule(index)
    keywordRef.current?.focus()
  }

  function removeRule(index: number) {
    onChange({
      customErrorRules: rules.filter((_, ruleIndex) => ruleIndex !== index),
    })
    if (editingRule === index) clearRuleEditor()
    else if (editingRule !== null && editingRule > index)
      setEditingRule(editingRule - 1)
    setTestResult(null)
    keywordRef.current?.focus()
  }

  function testRules() {
    const status = numberInRange(testStatus.trim(), 100, 599)
    if (status === null) {
      setTestResult({ type: "error", reason: "status" })
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(testJson)
    } catch {
      setTestResult({ type: "error", reason: "json" })
      return
    }
    const fields = errorFields(parsed)
    if (!fields) {
      setTestResult({ type: "error", reason: "shape" })
      return
    }
    const index = rules.findIndex(
      (rule) =>
        rule.keyword &&
        (rule.statuses.length === 0 || rule.statuses.includes(status)) &&
        fields[rule.field].includes(rule.keyword.toLowerCase())
    )
    const fingerprint = JSON.stringify(rules)
    setTestResult(
      index < 0
        ? { type: "none", rules: fingerprint }
        : {
            type: "match",
            index,
            action: rules[index].action,
            rules: fingerprint,
          }
    )
  }

  return (
    <section aria-label={text.section} className="mt-6 flex flex-col gap-6">
      <div className="space-y-4 rounded-xl border border-border p-4">
        <div className="space-y-1">
          <h3 className="text-sm font-semibold">{text.statusTitle}</h3>
          <p className="text-xs text-muted-foreground">{text.statusHelp}</p>
        </div>
        <div className="flex items-center justify-between gap-4">
          <Label htmlFor={`${id}-408`}>{text.status408}</Label>
          <Switch
            id={`${id}-408`}
            checked={statusCodes.includes(408)}
            onCheckedChange={(checked) =>
              onChange({
                retryOnStatusCodes: checked
                  ? [...statusCodes, 408]
                  : statusCodes.filter((status) => status !== 408),
              })
            }
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor={`${id}-new-status`}>{text.additional}</Label>
          <div className="flex flex-wrap gap-2">
            <Input
              id={`${id}-new-status`}
              className="min-w-0 flex-1"
              type="text"
              inputMode="numeric"
              placeholder={text.statusPlaceholder}
              value={newStatus}
              aria-invalid={Boolean(statusError)}
              aria-describedby={`${id}-status-help`}
              onChange={(event) => {
                setNewStatus(event.target.value)
                setStatusError(null)
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault()
                  addStatus()
                }
              }}
            />
            <Button type="button" variant="outline" onClick={addStatus}>
              <Plus />
              {text.add}
            </Button>
          </div>
          <p
            id={`${id}-status-help`}
            className={
              statusError
                ? "text-xs text-destructive"
                : "text-xs text-muted-foreground"
            }
            aria-live="polite"
          >
            {statusError === "range"
              ? text.statusRange
              : statusError === "duplicate"
                ? text.statusDuplicate
                : text.explicit5xx}
          </p>
          {extraCodes.length ? (
            <ul className="flex flex-wrap gap-2" aria-label={text.additional}>
              {extraCodes.map((status) => (
                <li
                  key={status}
                  className="flex items-center gap-1 rounded-md border px-2 py-1 text-xs tabular-nums"
                >
                  {status}
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`${text.removeStatus} ${status}`}
                    onClick={() => {
                      onChange({
                        retryOnStatusCodes: statusCodes.filter(
                          (code) => code !== status
                        ),
                      })
                      document.getElementById(`${id}-new-status`)?.focus()
                    }}
                  >
                    <Trash2 />
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-muted-foreground">{text.noStatuses}</p>
          )}
        </div>
      </div>

      <div className="space-y-4 rounded-xl border border-border p-4">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-1">
              <Label htmlFor={`${id}-smart`} className="text-sm font-semibold">
                {text.smartTitle}
              </Label>
              <InfoHint
                label={text.smartTitle}
                description={
                  zh
                    ? "沿用路由与备用顺序，根据上游错误和初始流状态决定重试、换路或冷却。默认遇到额度不足或限流先冷却当前渠道与模型。使用 Sub2API 等多账号上游时，可在渠道中另开「账号池重试」。已输出的内容不会重放。"
                    : "Keeps your route order. Upstream errors and early stream failures guide retries, switching and cooldowns. Quota or rate limits normally cool down this channel/model. For pools like Sub2API, enable Account pool retry separately on the channel. Committed output is not replayed."
                }
              />
              <GeekBadge />
            </div>
            <p className="text-xs text-muted-foreground">{text.smartHelp}</p>
          </div>
          <Switch
            id={`${id}-smart`}
            checked={policy.smartFailover === true}
            onCheckedChange={(smartFailover) => onChange({ smartFailover })}
          />
        </div>
        {!policy.enabled && (
          <p className="text-xs text-muted-foreground">{text.parentDisabled}</p>
        )}
        {policy.smartFailover && (
          <div className="space-y-6">
            <div className="flex flex-col gap-2">
              <Label htmlFor={`${id}-budget-mode`}>{zh ? "重试计数方式" : "Retry accounting"}</Label>
              <Select value={policy.smartBudgetMode ?? "legacy"} onValueChange={value => onChange({ smartBudgetMode: value as "legacy" | "request" })}>
                <SelectTrigger id={`${id}-budget-mode`} className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="request">{zh ? "两级重试（按渠道与请求）" : "Per channel and request"}</SelectItem>
                  <SelectItem value="legacy">{zh ? "兼容旧配置" : "Legacy limits"}</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">{requestMode
                ? (zh ? "最大模型回退次数不参与计数。切换目标消耗请求总重试次数，可能比旧配置尝试更多渠道。" : "Switches spend request retries instead of the legacy fallback limit. More channels may be tried.")
                : (zh ? "保留原有重试、回退和总尝试上限。选择两级重试可单独设置渠道重试次数。" : "Keeps existing retry, fallback and total attempt caps. Switch modes for a channel override.")}</p>
            </div>
            {requestMode && <SmartRetryFields draft={draft} change={changeDraft} inherited={inherited} hasPool={hasPool} />}
            <div className={requestMode ? "grid gap-4 sm:grid-cols-2" : "grid gap-4 sm:grid-cols-3"}>
              {(
                [
                  [
                    "maxTotalAttempts",
                    text.maxAttempts,
                    1,
                    126,
                    policy.maxTotalAttempts ?? 8,
                    text.budgetHelp,
                  ],
                  [
                    "firstProgressTimeoutMs",
                    text.firstProgress,
                    0,
                    600000,
                    policy.firstProgressTimeoutMs ?? 45000,
                    text.timeoutBudgetHelp,
                  ],
                  [
                    "totalTimeoutMs",
                    text.totalTimeout,
                    0,
                    900000,
                    policy.totalTimeoutMs ?? 120000,
                    text.timeoutBudgetHelp,
                  ],
                ] as const
              ).filter(([field]) => !requestMode || field !== "maxTotalAttempts").map(([field, label, min, max, value, help]) => (
                <BudgetInput
                  key={`${field}-${value}`}
                  budget={field === "maxTotalAttempts" ? budget : undefined}
                  id={`${id}-${field}`}
                  label={label}
                  value={value}
                  min={min}
                  max={max}
                  help={`${min}–${max}. ${help}`}
                  invalidText={`${min}–${max}. ${text.invalidBudget}`}
                  onChange={(next) => onChange({ [field]: next })}
                />
              ))}
            </div>

            <div className="space-y-3">
              <div className="space-y-2 rounded-lg border border-border/70 bg-muted/25 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1">
                    <Label
                      htmlFor={`${id}-smart-default`}
                      className="font-semibold"
                    >
                      {text.smartDefault}
                    </Label>
                    <InfoHint
                      label={text.smartDefault}
                      description={policy.defaultErrorAction === "wait" ? waitHint : text.systemHint}
                    />
                  </div>
                  <Select
                    value={policy.defaultErrorAction ?? "system"}
                    onValueChange={(value) =>
                      onChange({
                        defaultErrorAction: value as GatewayFailoverPolicy["defaultErrorAction"],
                      })
                    }
                  >
                    <SelectTrigger
                      id={`${id}-smart-default`}
                      className="w-full sm:w-56"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="system">{text.system}</SelectItem>
                      <SelectItem value="wait">{zh ? "优先等待恢复" : "Prefer waiting for recovery"}</SelectItem>
                      {actions.map((action) => (
                        <SelectItem key={action} value={action}>
                          {text[action]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {!policy.defaultErrorAction ||
                  policy.defaultErrorAction === "system"
                    ? text.systemHint
                    : policy.defaultErrorAction === "wait" ? waitHint : text.defaultHint}
                </p>
              </div>
              <div className="space-y-1">
                <h4 className="text-sm font-semibold">{text.actionTitle}</h4>
                <p className="text-xs text-muted-foreground">
                  {text.actionHelp}
                </p>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                {categories.map(([key, cn, en]) => (
                  <div key={key} className="min-w-0 space-y-1.5">
                    <Label htmlFor={`${id}-action-${key}`}>
                      {zh ? cn : en}{" "}
                      <span className="text-muted-foreground">({key})</span>
                    </Label>
                    <Select
                      value={policy.errorActions?.[key] ?? "default"}
                      onValueChange={(action) => {
                        const next = { ...policy.errorActions }
                        if (action === "default") delete next[key]
                        else next[key] = action as RelayErrorAction | "system"
                        onChange({ errorActions: next })
                      }}
                    >
                      <SelectTrigger
                        id={`${id}-action-${key}`}
                        className="w-full"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="default">
                          {text.defaultAction}
                        </SelectItem>
                        <SelectItem value="system">{text.system}</SelectItem>
                        {actions.map((action) => (
                          <SelectItem key={action} value={action}>
                            {text[action]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                ))}
              </div>
            </div>

            <div className="space-y-4">
              <div className="space-y-1">
                <h4 className="text-sm font-semibold">
                  {text.ruleTitle} ({rules.length}/32)
                </h4>
                <p className="text-xs text-muted-foreground">{text.ruleHelp}</p>
              </div>
              {rules.length === 0 ? (
                <p className="text-xs text-muted-foreground">{text.noRules}</p>
              ) : (
                <ol className="space-y-2">
                  {rules.map((rule, index) => (
                    <li
                      key={index}
                      className="flex flex-wrap items-start justify-between gap-2 rounded-lg border p-3 text-xs"
                    >
                      <div className="min-w-0 space-y-1 break-words">
                        <p className="font-semibold">
                          {text.rule} {index + 1} · {rule.field} ·{" "}
                          {text[rule.action]}
                        </p>
                        <p className="break-all">
                          {text.keyword}: {rule.keyword}
                        </p>
                        <p className="text-muted-foreground">
                          {text.statuses}:{" "}
                          {rule.statuses.length
                            ? rule.statuses.join(", ")
                            : text.allStatuses}
                        </p>
                      </div>
                      <div className="flex gap-1">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          aria-label={`${text.editRule} ${text.rule} ${index + 1}`}
                          onClick={() => editRule(index)}
                        >
                          {text.editRule}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={`${text.removeRule} ${text.rule} ${index + 1}`}
                          onClick={() => removeRule(index)}
                        >
                          {text.removeRule}
                        </Button>
                      </div>
                    </li>
                  ))}
                </ol>
              )}
              <div className="space-y-4 rounded-lg border bg-muted/20 p-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor={`${id}-rule-field`}>{text.field}</Label>
                    <Select
                      value={ruleDraft.field}
                      onValueChange={(field) =>
                        setRuleDraft((draft) => ({
                          ...draft,
                          field: field as RuleDraft["field"],
                        }))
                      }
                    >
                      <SelectTrigger id={`${id}-rule-field`} className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {(["code", "type", "message"] as const).map((field) => (
                          <SelectItem key={field} value={field}>
                            {field}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={`${id}-rule-action`}>{text.action}</Label>
                    <Select
                      value={ruleDraft.action}
                      onValueChange={(action) =>
                        setRuleDraft((draft) => ({
                          ...draft,
                          action: action as RelayErrorAction,
                        }))
                      }
                    >
                      <SelectTrigger
                        id={`${id}-rule-action`}
                        className="w-full"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {actions.map((action) => (
                          <SelectItem key={action} value={action}>
                            {text[action]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`${id}-rule-keyword`}>{text.keyword}</Label>
                  <Input
                    ref={keywordRef}
                    id={`${id}-rule-keyword`}
                    maxLength={128}
                    value={ruleDraft.keyword}
                    aria-invalid={ruleDraft.keyword.length > 0 && !keywordValid}
                    aria-describedby={`${id}-keyword-help`}
                    onChange={(event) =>
                      setRuleDraft((draft) => ({
                        ...draft,
                        keyword: event.target.value,
                      }))
                    }
                  />
                  <p
                    id={`${id}-keyword-help`}
                    className="text-xs text-muted-foreground"
                  >
                    {text.invalidKeyword}
                  </p>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`${id}-rule-statuses`}>{text.statuses}</Label>
                  <Input
                    id={`${id}-rule-statuses`}
                    value={ruleDraft.statuses}
                    aria-invalid={statuses === null}
                    aria-describedby={`${id}-rule-statuses-help`}
                    onChange={(event) =>
                      setRuleDraft((draft) => ({
                        ...draft,
                        statuses: event.target.value,
                      }))
                    }
                  />
                  <p
                    id={`${id}-rule-statuses-help`}
                    className={
                      statuses === null
                        ? "text-xs text-destructive"
                        : "text-xs text-muted-foreground"
                    }
                  >
                    {statuses === null
                      ? text.invalidStatuses
                      : text.statusesHelp}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    onClick={applyRule}
                    disabled={!ruleValid || (editingRule === null && isAtLimit)}
                  >
                    {editingRule === null ? text.addRule : text.updateRule}
                  </Button>
                  {editingRule !== null && (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={clearRuleEditor}
                    >
                      {text.cancelEdit}
                    </Button>
                  )}
                  {isAtLimit && editingRule === null && (
                    <p className="text-xs text-muted-foreground">
                      {text.limit}
                    </p>
                  )}
                </div>
              </div>
            </div>

            <div className="space-y-3">
              <div className="space-y-1">
                <h4 className="text-sm font-semibold">{text.testTitle}</h4>
                <p className="text-xs text-muted-foreground">{text.testHelp}</p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${id}-test-json`}>{text.testJson}</Label>
                <Textarea
                  id={`${id}-test-json`}
                  rows={5}
                  value={testJson}
                  onChange={(event) => {
                    setTestJson(event.target.value)
                    setTestResult(null)
                  }}
                  className="font-mono"
                  spellCheck={false}
                />
              </div>
              <div className="flex flex-wrap items-end gap-2">
                <div className="w-40 max-w-full space-y-1.5">
                  <Label htmlFor={`${id}-test-status`}>{text.testStatus}</Label>
                  <Input
                    id={`${id}-test-status`}
                    type="text"
                    inputMode="numeric"
                    value={testStatus}
                    onChange={(event) => {
                      setTestStatus(event.target.value)
                      setTestResult(null)
                    }}
                  />
                </div>
                <Button type="button" variant="outline" onClick={testRules}>
                  {text.test}
                </Button>
              </div>
              <p
                className={
                  testResult?.type === "error"
                    ? "text-xs text-destructive"
                    : "text-xs text-muted-foreground"
                }
                aria-live="polite"
              >
                {testResult?.type === "error" &&
                  (testResult.reason === "json"
                    ? text.invalidJson
                    : testResult.reason === "status"
                      ? text.invalidTestStatus
                      : text.invalidShape)}
                {resultStale && text.testStale}
                {!resultStale && testResult?.type === "none" && text.noMatch}
                {!resultStale &&
                  testResult?.type === "match" &&
                  `${text.matched} ${testResult.index + 1}: ${text[testResult.action]}`}
              </p>
            </div>
          </div>
        )}
      </div>
    </section>
  )
}
