import { Info } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"

const help = {
  aliases: ["把客户端请求的别名指向一个或多个渠道。第一个可用目标优先，其余按顺序备用，不用再复制到回退策略。", "Map a requested alias to an ordered list. The first available target is primary. The rest are already backups; do not repeat them in fallback rules."],
  failover: ["决定哪些错误可以重试或换路、最多尝试几次。自定义规则只需补充路由之外的目标。关闭总开关也会停用别名备用目标。", "Choose which errors trigger retries or switches and set limits. Add only extra targets in custom rules. The master switch also controls alias backups."],
  map: ["按请求模型和协议查看已保存的候选顺序。实际请求还受错误类型、冷却状态、尝试次数和剩余时间影响。", "See saved candidates by model and protocol. Errors, cooldowns and remaining time and attempts determine the actual path."],
  targets: ["从上到下依次尝试。拖动手柄或用菜单调整顺序；渠道和模型都相同的目标只会排一次。", "Drag the handle or use the menu to set priority. Identical channel and model pairs enter the queue only once."],
  global: ["这些开关和次数限制对全部模型生效。先尝试别名中的备用目标，再尝试自定义回退，最后补充全局候选。", "Switches and budgets apply to all models. Alias backups come first, then custom fallbacks, then global candidates."],
  mode: ["只决定最后补充哪些候选。关闭全局候选仍可使用别名备用和自定义回退；任意模型可能改变能力和费用。", "Controls the final pool only. Turning it off keeps alias backups and custom rules. Any-model fallback may change capabilities and cost."],
  retry: ["同一渠道额外尝试的次数，不含第一次请求。设为 0 可直接换路。智能策略可能跳过原地重试。", "Extra attempts on the current route, excluding the initial request. Zero skips retries. Smart policies can switch immediately."],
  switches: ["一次请求最多切换到几个备用目标。设为 0 只允许当前渠道重试。智能模式还受总尝试次数和时间限制。", "Maximum number of switches to backups. Zero allows only same-route retries. Smart mode also limits total attempts and time."],
  triggers: ["只有满足条件的故障才进入恢复流程。智能模式可以按故障类型直接返回、重试、切换或冷却。已输出的流不会重新生成。", "Only eligible failures enter recovery. Smart rules may return, retry, switch or cool down. Committed streams are never replayed."],
  custom: ["按客户端请求的模型名匹配，不继承别名背后真实模型的规则。用于不同模型间降级、跨系列替代或业务兜底。只填路由中没有的目标，每行一个别名或“渠道:模型”。", "Matches the client’s requested name, not the underlying model. Use for a downgrade, another model family, or a business-specific backup. Enter only additional aliases or channel:model pairs, one per line."],
  metrics: ["最近 24 小时按渠道汇总的请求成功率和平均耗时，不是单个模型的探活结果。样本不足时不推测。", "Channel-wide request success rate and mean duration over 24 hours, not live model probes. No estimates for missing data."],
} as const

export function RouteInfo({ topic, label }: { topic: keyof typeof help; label: string }) {
  const { i18n } = useTranslation()
  const en = i18n.language.startsWith("en")
  return <InfoHint label={label} description={help[topic][en ? 1 : 0]} />
}

export function InfoHint({ label, description }: { label: string; description: string }) {
  const { i18n } = useTranslation()
  const en = i18n.language.startsWith("en")
  const [open, setOpen] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  const pinned = useRef(false)
  function show() { clearTimeout(timer.current); setOpen(true) }
  function dismiss() { clearTimeout(timer.current); pinned.current = false; setOpen(false) }
  function leave() {
    clearTimeout(timer.current)
    if (!pinned.current) timer.current = window.setTimeout(dismiss, 180)
  }
  useEffect(() => () => clearTimeout(timer.current), [])
  return (
    <Popover open={open} onOpenChange={(value) => {
      if (!value) dismiss()
      else { pinned.current = true; show() }
    }}>
      <PopoverTrigger asChild>
        <button type="button" aria-label={`${label} · ${en ? "Help" : "说明"}`}
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground/75 hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring aria-expanded:text-primary pointer-coarse:size-8"
          onPointerEnter={e => { if (e.pointerType === "mouse") show() }} onPointerLeave={leave}
          onClick={e => { if (open && !pinned.current) { e.preventDefault(); pinned.current = true; show() } }}
          onFocus={e => { if (e.currentTarget.matches(":focus-visible")) show() }} onBlur={dismiss}
          onKeyDown={e => { if (e.key === "Escape") dismiss() }}>
          <Info aria-hidden className="size-3.5" strokeWidth={1.7} />
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="center" collisionPadding={12} sideOffset={5}
        className="w-72 max-w-[calc(100vw-24px)] space-y-1 p-3 text-left text-xs leading-relaxed shadow-md"
        aria-label={label} onOpenAutoFocus={e => e.preventDefault()} onCloseAutoFocus={e => e.preventDefault()}
        onPointerEnter={show} onPointerLeave={leave} onEscapeKeyDown={dismiss} onInteractOutside={e => {
          if (!(e.target as Element).closest('button[aria-haspopup="dialog"]')) dismiss()
        }}>
        <div className="font-semibold text-foreground">{label}</div>
        <p className="text-muted-foreground">{description}</p>
      </PopoverContent>
    </Popover>
  )
}
