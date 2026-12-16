import { useId } from "react"
import { useTranslation } from "react-i18next"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { InfoHint } from "./route-info"
import type { GatewayFailoverPolicy } from "../types"

export type RetryDraft = {
  channel: string | null
  off: boolean
  total: string
  initial: string
  maximum: string
}

export function retryDraft(policy: GatewayFailoverPolicy): RetryDraft {
  return {
    off: policy.smartChannelRetries === 0,
    channel: policy.smartChannelRetries == null ? null : String(policy.smartChannelRetries),
    total: String((policy.maxTotalAttempts ?? 8) - 1),
    initial: String(policy.retryInitialMs ?? 1000),
    maximum: String(policy.retryMaxMs ?? 15000),
  }
}

function valid(value: string, min: number, max: number) {
  return /^\d+$/.test(value) && Number(value) >= min && Number(value) <= max
}

export function parseRetryDraft(draft: RetryDraft) {
  if (draft.channel !== null && !valid(draft.channel, 0, 100)) return null
  if (!valid(draft.total, 0, 125) || !valid(draft.initial, 100, 60000) || !valid(draft.maximum, Number(draft.initial), 60000)) return null
  return {
    smartChannelRetries: draft.channel === null ? null : Number(draft.channel),
    maxTotalAttempts: Number(draft.total) + 1,
    retryInitialMs: Number(draft.initial),
    retryMaxMs: Number(draft.maximum),
  }
}

export function SmartRetryFields({ draft, change, inherited, hasPool }: {
  draft: RetryDraft
  change: (patch: Partial<RetryDraft>) => void
  inherited: string
  hasPool: boolean
}) {
  const id = useId()
  const zh = useTranslation().i18n.language.startsWith("zh")
  const channelLabel = zh ? "单渠道最大重试次数" : "Retries per channel"
  const totalLabel = zh ? "请求总最大重试次数" : "Total retries per request"
  const retries = Number(draft.channel ?? inherited)
  const total = Number(draft.total)
  const invalid = !parseRetryDraft(draft) || (draft.channel === null && !valid(inherited, 0, 5))
  const mode = draft.channel === null ? "inherit" : draft.off ? "off" : "custom"
  const numberInput = (field: Exclude<keyof RetryDraft, "off">, label: string, min: number, max: number) => (
    <Input id={`${id}-${field}`} aria-label={label} inputMode="numeric" className="min-w-0 tabular-nums"
      value={draft[field] ?? ""} aria-invalid={!valid(draft[field] ?? "", min, max)}
      onChange={event => change({ [field]: event.target.value })} />
  )
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex items-center gap-1">
            <Label htmlFor={`${id}-mode`}>{channelLabel}</Label>
            <InfoHint label={channelLabel} description={zh
              ? "每个渠道的原地重试次数，不含首发。同一渠道换模型不重置额度。自定义值只在智能模式生效，覆盖单路由重试次数。"
              : "Extra same-target retries per channel, shared across its models. A custom value overrides ordinary retries only in smart mode."} />
          </div>
          <Select value={mode} onValueChange={value => change({ off: value === "off", channel: value === "inherit" ? null : value === "off" ? "0" : String(Math.max(1, Number(inherited) || 1)) })}>
            <SelectTrigger id={`${id}-mode`} className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent><SelectGroup>
              <SelectItem value="inherit">{zh ? `继承单路由设置（${inherited || "—"}）` : `Inherit (${inherited || "—"})`}</SelectItem>
              <SelectItem value="off">{zh ? "不重试（0）" : "No retries (0)"}</SelectItem>
              <SelectItem value="custom">{zh ? "自定义次数" : "Custom retries"}</SelectItem>
            </SelectGroup></SelectContent>
          </Select>
          {mode === "custom" && numberInput("channel", channelLabel, 0, 100)}
          <p className="text-xs text-muted-foreground">{zh ? "0–100 次，0 不原地重试。" : "0–100. Zero skips regular retries."}</p>
        </div>
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex items-center gap-1">
            <Label htmlFor={`${id}-total`}>{totalLabel}</Label>
            <InfoHint label={totalLabel} description={zh
              ? "每次客户端请求独立计数，不含首次请求。原地重试、账号池重试、切换渠道及模型回退都消耗一次，切换不重置。次数用尽或总超时即停止。"
              : "Excludes the first dispatch. Retries, pool retries, switches and fallbacks share one allowance per client request. Switching never resets it. The total timeout still applies."} />
          </div>
          {numberInput("total", totalLabel, 0, 125)}
          <p className="text-xs text-muted-foreground">{zh ? "0–125 次，含所有切换与回退。" : "0–125, including switches and fallbacks."}</p>
        </div>
      </div>
      <p role="status" className={invalid || total < retries ? "text-xs text-lrs-warn" : "text-xs text-muted-foreground"}>
        {invalid ? (zh ? "请检查次数与退避间隔，最大间隔不能小于初始间隔。" : "Check retry counts and delays. Maximum must be at least the initial delay.") : <>
          {zh ? `每个渠道最多原地重试 ${Math.min(retries, total)} 次，整个请求最多尝试 ${total + 1} 次（含首发）。` : `Up to ${Math.min(retries, total)} retries per channel and ${total + 1} total attempts including the first.`}
          {total < retries && (zh ? " 总预算不足以用完单渠道重试，可能无法换路。" : " The total cap may cut retries short and prevent switching.")}
          {hasPool && retries === 0 && total > 0 && (zh ? " 账号池渠道仍可补试一次，计入总预算。" : " Pool channels may still retry once within the total cap.")}
        </>}
      </p>
      <details className="text-xs">
        <summary className="cursor-pointer py-1 font-medium">{zh ? "高级重试设置" : "Advanced retry settings"}</summary>
        <div className="my-2 grid grid-cols-2 gap-3">
          {(["initial", "maximum"] as const).map(field => {
            const label = field === "initial" ? (zh ? "初始重试间隔（毫秒）" : "Initial delay (ms)") : (zh ? "最大退避间隔（毫秒）" : "Max backoff (ms)")
            return <div key={field} className="flex min-w-0 flex-col gap-1.5">
              <Label htmlFor={`${id}-${field}`}>{label}</Label>
              {numberInput(field, label, field === "initial" ? 100 : Number(draft.initial), 60000)}
            </div>
          })}
        </div>
        <p className="text-muted-foreground">{zh ? "100–60000 毫秒。等待时间逐次翻倍并略有随机变化，Retry-After 更长时按上游要求等待。" : "100–60000 ms. Delay doubles with jitter. A longer Retry-After takes precedence."}</p>
      </details>
    </div>
  )
}
