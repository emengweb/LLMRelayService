import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { ArrowDown, ArrowUp, ArrowDownToLine, ArrowUpToLine, Copy, Ellipsis, GripVertical, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger, DialogDescription } from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu"
import { Textarea } from "@/components/ui/textarea"
import type { ConsoleStatsBucket, ModelAlias, ProviderInfo } from "../types"
import { attachMenu, findProvider, issues, merge, type Target } from "./route-helper"
import { parseTargetText, repeatedTargets } from "./route-draft"
import { InfoHint, RouteInfo } from "./route-info"
import type { ChannelPrice, PriceRow } from "./price-client"

function useEnglish() { return useTranslation().i18n.language.startsWith("en") }

function CompleteText({ providers, value, change, label, aliases, requestModel }: {
  aliases?: ModelAlias[]; requestModel?: string
  providers: ProviderInfo[]; value: string; change: (v: string) => void; label: string
}) {
  const en = useEnglish()
  const input = useRef<HTMLTextAreaElement>(null)
  const onInsert = useRef(change)
  useEffect(() => { onInsert.current = change }, [change])
  useEffect(() => {
    if (input.current) return attachMenu(input.current, providers, v => onInsert.current(v), en, aliases, requestModel)
  }, [providers, en, aliases, requestModel])
  return <Textarea ref={input} aria-label={label} value={value} onChange={e => change(e.target.value)} spellCheck={false}
    placeholder={aliases ? (en ? 'Alias or channel:model' : '别名或渠道:模型') : en ? 'channel:model' : '渠道:模型'} className="min-h-28 max-h-[42dvh] resize-y font-mono text-base sm:text-sm" />
}

export function BatchTargets({ targets, providers, apply }: { targets: Target[]; providers: ProviderInfo[]; apply: (rows: Target[]) => void }) {
  const en = useEnglish()
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const { targets: parsed, problems } = parseTargetText(text, providers, en)
  const title = en ? 'Bulk edit' : '批量编辑'
  return <Dialog open={open} onOpenChange={show => {
    if (show) setText(targets.filter(t => t.provider || t.model).map(t => `${findProvider(providers,t.provider)?.channelName ?? t.provider}:${t.model}`).join('\n'))
    setOpen(show)
  }}>
    <DialogTrigger asChild><Button type="button" variant="outline" size="xs">{title}</Button></DialogTrigger>
    <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
      <DialogHeader><DialogTitle>{title}</DialogTitle>
        <DialogDescription>{en ? 'One channel:model per line, in priority order. Applying replaces draft targets only.' : '每行一个“渠道:模型”，首行为首选。可粘贴多行，应用时只替换草稿中的目标。'}</DialogDescription>
      </DialogHeader>
      <CompleteText providers={providers} value={text} change={setText} label={title} />
      <div role="status" className="text-sm text-muted-foreground">{parsed.length} {en ? 'valid targets' : '个有效目标'}
        {problems.map(line => <p className="text-destructive" key={line}>{en ? 'Line ' : '第 '}{line}</p>)}
      </div>
      <DialogFooter><Button variant="ghost" onClick={() => setOpen(false)}>{en ? 'Cancel' : '取消'}</Button>
        <Button disabled={!parsed.length || !!problems.length} onClick={() => { apply(parsed); setOpen(false) }}>{en ? 'Apply to draft' : '应用到草稿'}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}

// Keep the slots in place for hit testing; only the card follows the pointer.
function startTargetDrag(handle: HTMLButtonElement, event: PointerEvent, index: number) {
  const list = handle.closest('[data-target-list]')
  const pane = handle.closest<HTMLElement>('[data-route-scroll]')
  if (!list || !pane) return null
  const slots = Array.from(list.querySelectorAll<HTMLElement>('[data-target-row]'))
  const slot = slots[index]
  const card = slot?.firstElementChild as HTMLElement | null
  if (!card) return null
  const offset = event.clientY - slot.getBoundingClientRect().top
  let y = event.clientY
  let frame = 0
  let target = index
  handle.setPointerCapture(event.pointerId)

  function paint() {
    frame = 0
    const bounds = pane!.getBoundingClientRect()
    const edge = y < bounds.top + 48 ? -1 : y > bounds.bottom - 48 ? 1 : 0
    if (edge) {
      const before = pane!.scrollTop
      pane!.scrollTop += edge * 9
      if (pane!.scrollTop !== before) frame = requestAnimationFrame(paint)
    }
    const first = slots[0].getBoundingClientRect().top
    const last = slots[slots.length - 1].getBoundingClientRect().top
    const top = Math.min(last, Math.max(first, y - offset))
    const boundary = slots.findIndex(item => {
      const rect = item.getBoundingClientRect()
      return top < rect.top + rect.height / 2
    })
    const next = boundary < 0 ? slots.length - 1 : boundary
    if (target !== next) slots[target]?.removeAttribute('data-drop')
    target = Math.max(0, next)
    if (target !== index) slots[target].dataset.drop = ''
    card!.dataset.dragging = ''
    card!.style.transform = `translateY(${top - slot.getBoundingClientRect().top}px)`
  }
  function cancel() {
    cancelAnimationFrame(frame)
    slots[target]?.removeAttribute('data-drop')
    card!.removeAttribute('data-dragging')
    card!.style.removeProperty('transform')
    if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId)
  }
  return {
    pointerId: event.pointerId,
    update(clientY: number) {
      y = clientY
      if (!frame) frame = requestAnimationFrame(paint)
    },
    finish(clientY: number) {
      cancelAnimationFrame(frame)
      y = clientY
      if (clientY !== event.clientY || card.hasAttribute('data-dragging')) paint()
      cancel()
      return target
    },
    cancel,
  }
}

export function RowActions({ index, count, move, copy, remove }: {
  index: number; count: number; move: (to: number) => void; copy: () => void; remove: () => void
}) {
  const en = useEnglish()
  const drag = useRef<ReturnType<typeof startTargetDrag> | null>(null)
  useEffect(() => () => drag.current?.cancel(), [])
  const toolbar = useRef<HTMLDivElement>(null)
  const removeButton = useRef<HTMLButtonElement>(null)
  const [slots, setSlots] = useState(2)
  useLayoutEffect(() => {
    const bar = toolbar.current
    const button = removeButton.current
    if (!bar || !button) return
    const measure = () => {
      const width = button.getBoundingClientRect().width
      if (width) setSlots(Math.floor(bar.getBoundingClientRect().width / width))
    }
    const observer = new ResizeObserver(measure)
    observer.observe(bar)
    observer.observe(button)
    measure()
    return () => observer.disconnect()
  }, [])
  const actions = [
    { label: en ? 'Copy target' : '复制此目标', icon: Copy, run: copy, disabled: false },
    { label: en ? 'Move up' : '上移', icon: ArrowUp, run: () => move(index - 1), disabled: !index },
    { label: en ? 'Move down' : '下移', icon: ArrowDown, run: () => move(index + 1), disabled: index === count - 1 },
    { label: en ? 'Make primary' : '设为首选', icon: ArrowUpToLine, run: () => move(0), disabled: !index },
    { label: en ? 'Move to bottom' : '移至底部', icon: ArrowDownToLine, run: () => move(count - 1), disabled: index === count - 1 },
  ].filter(action => count > 1 || !action.disabled)
  // Reserve delete first, and one overflow button only when necessary.
  const visible = slots >= actions.length + 1 ? actions.length : Math.max(0, slots - 2)
  const removeLabel = en ? 'Remove' : '移除'
  const moreLabel = en ? 'More' : '更多'
  const iconClass = 'size-11 lg:size-8'
  return <>
    <button type="button" className="flex h-9 min-w-10 touch-none select-none items-center justify-center gap-1 rounded text-muted-foreground focus-visible:ring-2 disabled:opacity-60 enabled:cursor-grab active:cursor-grabbing"
      aria-label={`${en ? 'Move target' : '移动目标'} ${index+1}`} disabled={count < 2}
      onKeyDown={e => {
        if (e.key === 'Escape') { drag.current?.cancel(); drag.current = null }
        if (!drag.current && ['ArrowUp','ArrowDown'].includes(e.key)) { e.preventDefault(); move(index + (e.key === 'ArrowUp' ? -1 : 1)) }
      }}
      onPointerDown={e => {
        if (e.button !== 0 || !e.isPrimary || drag.current) return
        drag.current = startTargetDrag(e.currentTarget, e.nativeEvent, index)
      }}
      onPointerMove={e => { if (drag.current?.pointerId === e.pointerId) drag.current.update(e.clientY) }}
      onPointerUp={e => {
        if (drag.current?.pointerId !== e.pointerId) return
        const to = drag.current.finish(e.clientY)
        drag.current = null
        if (to !== index) move(to)
      }}
      onLostPointerCapture={e => {
        if (drag.current?.pointerId !== e.pointerId) return
        drag.current.cancel()
        drag.current = null
      }}>
      <GripVertical className="size-4"/><span className="font-mono text-xs">{index+1}</span>
    </button>
    <span className={index ? 'text-xs text-muted-foreground' : 'text-xs font-semibold text-primary'}>{index ? (en ? 'Backup' : '备用') : (en ? 'Primary' : '首选')}</span>
    <div ref={toolbar} className="flex min-w-0 flex-1 items-center justify-end text-muted-foreground">
      {actions.slice(0, visible).map(({ label, icon: Icon, run, disabled }) => (
        <Button key={label} type="button" variant="ghost" size="icon-sm" className={iconClass}
          title={label} aria-label={`${label} ${index + 1}`} disabled={disabled} onClick={run}>
          <Icon />
        </Button>
      ))}
      <Button ref={removeButton} type="button" variant="ghost" size="icon-sm"
        className={`${iconClass} text-destructive hover:bg-destructive/10 hover:text-destructive`}
        title={removeLabel} aria-label={`${removeLabel} ${index + 1}`} disabled={count === 1} onClick={remove}>
        <Trash2 />
      </Button>
      {visible < actions.length && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="ghost" size="icon-sm" className={iconClass}
              title={moreLabel} aria-label={`${en ? 'Target actions' : '目标操作'} ${index + 1}`}><Ellipsis /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {actions.slice(visible).map(({ label, icon: Icon, run, disabled }) => (
              <DropdownMenuItem key={label} disabled={disabled} onSelect={run}><Icon />{label}</DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  </>
}

export function PriceHelp() {
  const en = useEnglish()
  return <InfoHint label={en ? 'Effective prices' : '实际价格'} description={en
    ? 'Final USD prices per million tokens or per request. The channel rate replaces the group rate, not a second multiplier. Manual prices are final. Unknown prices and missing samples do not mean free or unavailable.'
    : '显示每百万 token 或每次请求的最终美元价格。渠道倍率覆盖分组倍率，不重复相乘；手动价就是最终价。未知价格不代表免费，无样本不代表不可用。'} />
}

function usd(price: number) { return `$${Number(price.toPrecision(8))}` }

export function TargetPrice({ row, channel }: { row?: PriceRow; channel?: ChannelPrice }) {
  const en = useEnglish()
  const price = row?.price
  const rate = row?.rate ?? channel?.rate
  const source = row && ({ manual: en ? 'Manual' : '手动', synced: en ? 'Synced' : '同步', catalog: en ? 'Catalog' : '目录', unknown: '' })[row.source]
  return <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs leading-relaxed break-words text-muted-foreground tabular-nums">
    <span className="font-medium text-foreground">{en ? 'Rate' : '实际倍率'} {rate == null ? '—' : `×${rate}`}</span>
    {price ? <>
      {price.perRequest == null || price.input > 0 || price.output > 0 ? <span>{en ? 'In' : '输入'} {usd(price.input)} · {en ? 'Out' : '输出'} {usd(price.output)} / 1M</span> : null}
      {price.perRequest != null && <span>{usd(price.perRequest)} / {en ? 'request' : '次'}</span>}
      {source && <span>{source}</span>}
    </> : <span>{en ? 'Price unknown' : '价格未知'}</span>}
    {(row?.stale ?? channel?.stale) && <span className="text-lrs-warn">{en ? 'Stale price' : '价格已过期'}</span>}
    {(row?.renewal ?? channel?.renewal) && <span className="font-medium text-destructive">{en ? 'Renewal needed' : '待续费'}</span>}
    {row?.enabled === false && <span className="text-destructive">{en ? 'Disabled' : '已停用'}</span>}
  </span>
}

export function ModelAvailability({ row }: { row: PriceRow }) {
  const en = useEnglish()
  return <span className="flex flex-wrap gap-x-2 text-xs leading-relaxed text-muted-foreground tabular-nums">
    <span>{en ? 'Model' : '模型'} · {row.total ? `${(100 * row.success / row.total).toFixed(1)}% (${row.success}/${row.total})` : en ? 'No samples' : '暂无样本'}</span>
    {row.avgMs != null && <span>{en ? 'Avg' : '平均'} {Math.round(row.avgMs)} ms</span>}
    {row.p95Ms != null && <span>P95 {Math.round(row.p95Ms)} ms</span>}
  </span>
}

export function ChannelStats({ provider, stats }: { provider: ProviderInfo; stats?: ConsoleStatsBucket }) {
  const en = useEnglish()
  const state = !provider.enabled ? (en ? 'Disabled' : '已禁用') : ({healthy: en?'Healthy':'正常', degraded: en?'Degraded':'不稳定', down: en?'Down':'异常', 'no-data': en?'Unknown':'状态未知'})[provider.healthStatus ?? 'no-data']
  return <span className="inline-flex flex-wrap items-center gap-1 text-xs tabular-nums text-muted-foreground">
    <span className={!provider.enabled || provider.healthStatus === 'down' ? 'text-destructive' : provider.healthStatus === 'healthy' ? 'text-primary' : ''}>{state}</span>
    {stats?.requests ? <> · {((stats.requests - stats.errors) / stats.requests * 100).toFixed(1)}% · {stats.avg_duration_ms == null ? '—' : `${Math.round(stats.avg_duration_ms)} ms`} · {stats.requests} {en?'requests':'次'}</> : (en ? ' · No data' : ' · 暂无统计')}
  </span>
}

export function InlineFallback({ alias, aliases, targets, providers, text, change, saved, save, busy, stale, message }: {
  alias: string; aliases: ModelAlias[]; targets: Target[]; providers: ProviderInfo[]; text: string; change: (v:string)=>void;
  saved: string; save: ()=>void; busy: boolean; stale: boolean; message: string
}) {
  const { t } = useTranslation()
  const en = useEnglish()
  const [expanded, setExpanded] = useState(!!text)
  const repeats = repeatedTargets(text, targets, providers, aliases)
  const warning = issues(text,providers,en)
  const title = t('routes.failoverCustomTitle')
  const dirty = text !== saved
  return <section className="mt-5 space-y-2 border-t pt-4">
    <div className="flex items-center gap-1"><h3 className="text-sm font-semibold">{title}</h3><RouteInfo topic="custom" label={title}/>
      <Button type="button" variant="ghost" size="xs" className="ml-auto" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? (en?'Collapse':'收起') : text ? (en?'Edit':'编辑') : (en?'Add':'添加')}</Button>
    </div>
    <p className="text-xs leading-relaxed text-muted-foreground">{en ? 'Route targets already run first. Add only other models or aliases here.' : '路由中的备用目标会先尝试。这里只需填写其他模型或别名。'}</p>
    {expanded && <>
      <CompleteText providers={providers} aliases={aliases} requestModel={alias} value={text} change={change} label={title}/>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <DropdownMenu><DropdownMenuTrigger asChild><Button variant="outline" size="xs">{en?'Reference alias':'引用其他路由'}</Button></DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-64 overflow-auto">
            {aliases.filter(a => a.enabled && a.alias !== alias).map(a => <DropdownMenuItem key={a.id} onSelect={() => change(merge(text,a.alias))}>{a.alias}</DropdownMenuItem>)}
            {!aliases.some(a=>a.enabled && a.alias !== alias) && <DropdownMenuItem disabled>{en?'No other aliases':'暂无可引用的别名'}</DropdownMenuItem>}
          </DropdownMenuContent></DropdownMenu>
        <div className="flex gap-2"><Button variant="ghost" size="xs" disabled={!dirty || busy} onClick={()=>change(saved)}>{en?'Reset':'还原'}</Button>
        <Button size="xs" variant="outline" disabled={!dirty || busy || stale || !!warning || !!repeats.length} onClick={save}>{en?'Save rule only':'仅保存回退规则'}</Button></div>
      </div>
      {stale && <p className="text-xs text-muted-foreground">{en?'Save the route first. Rule changes are saved separately.':'请先保存路由；回退规则需单独保存。'}</p>}
      {!!warning && <p className="text-sm text-destructive">{warning}</p>}
      {repeats.length > 0 && <p className="break-all text-xs text-destructive">{en?'Already in route: ':'已在路由中：'}{repeats.join(' · ')}</p>}
    </>}
    {dirty && <span className="text-xs text-muted-foreground">{en?'Rule not saved':'回退规则未保存'}</span>}
    {message && <p role="status" className="text-sm">{message}</p>}
  </section>
}
