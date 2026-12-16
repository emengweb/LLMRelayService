export type Channel = { channelName: string; remark?: string; providerUuid?: string | null; enabled: boolean; models: {model: string}[] }
export type Target = { provider: string; model: string }

// Match the gateway's UUID-first lookup even if a legacy channel name looks like a UUID.
export function findProvider<T extends Channel>(channels: T[], ref: string) {
  if (!ref) return undefined
  return channels.find(c => c.providerUuid === ref) ?? channels.find(c => c.channelName === ref)
}

export function getAliasTargets(alias: Target & { targets?: Target[] }) {
  return alias.targets?.length ? alias.targets : [{ provider: alias.provider, model: alias.model }]
}

export function splitTarget(value: string): Target | undefined {
  const colon = value.indexOf(':')
  if (colon <= 0) return undefined
  const provider = value.slice(0, colon).trim()
  const model = value.slice(colon + 1).trim()
  return provider && model ? {provider, model} : undefined
}

export function displayTarget(value: string, channels: Channel[]) {
  const target = splitTarget(value)
  if (!target) return value
  return `${findProvider(channels, target.provider)?.channelName ?? target.provider}:${target.model}`
}

export function format(targets: Target[], channels: Channel[], english = false) {
  if (!targets.length) throw Error(english ? 'No route targets' : '没有路由目标')
  return targets.map(({provider, model}) => {
    const name = findProvider(channels, provider)?.channelName
    if (!name || !model?.trim() || /[:,\r\n]/.test(name) || /[,\r\n]/.test(model)) throw Error(english ? 'A channel or model is missing or contains a separator.' : '渠道或模型不完整或含分隔符，无法生成')
    return `${name}:${model.trim()}`
  }).join('\n')
}

export const tokens = (s: string) => s.split(/[,\n]/).map(v => v.trim()).filter(Boolean)
export function merge(old: string, source: string, channels: Channel[] = []) {
  const seen = new Set(tokens(old).map(v => displayTarget(v, channels)))
  const extra = [...new Set(tokens(source))].filter(v => !seen.has(displayTarget(v, channels)))
  return extra.length ? old + (old && !old.endsWith('\n') ? '\n' : '') + extra.join('\n') : old
}

export function issues(value: string, channels: Channel[] = [], english = false) {
  const parts = tokens(value).map(v => displayTarget(v, channels))
  return [parts.length !== new Set(parts).size && (english ? 'Duplicate entries' : '有重复项'), parts.some(s => s.includes(':') && !splitTarget(s)) && (english ? 'Empty channel or model' : '渠道或模型为空')].filter(Boolean).join(' · ')
}

type AliasPreset = Target & { alias: string; enabled: boolean; targets?: Target[] }
type Suggestion = { kind: 'alias' | 'channel' | 'model'; value: string; detail?: string }

export function complete(value: string, pos: number, channels: Channel[], aliases: AliasPreset[] = [], requestModel = '') {
  const left = value.slice(0, pos)
  const start = Math.max(left.lastIndexOf('\n'), left.lastIndexOf(',')) + 1
  const tail = value.slice(pos).search(/[,\n]/)
  const end = tail < 0 ? value.length : pos + tail
  const token = left.slice(start)
  const colon = token.indexOf(':')
  const query = token.slice(colon + 1).trim().toLowerCase()
  const used = new Set(tokens(value.slice(0, start) + value.slice(end)).map(v => displayTarget(v, channels)))
  const items: Suggestion[] = []
  const channel = colon < 0 ? undefined : findProvider(channels, token.slice(0, colon).trim())
  if (colon >= 0) {
    if (channel?.enabled) {
      for (const model of new Set(channel.models.map(m => m.model))) items.push({ kind: 'model', value: model })
    }
  } else {
    for (const alias of aliases) {
      if (!alias.enabled || alias.alias === requestModel.trim() || used.has(alias.alias)) continue
      if (!alias.alias.toLowerCase().includes(query)) continue
      const targets = getAliasTargets(alias).flatMap(target => {
        const provider = findProvider(channels, target.provider)
        return provider?.enabled ? [`${provider.channelName}:${target.model}`] : []
      })
      if (!targets.length) continue
      items.push({ kind: 'alias', value: alias.alias, detail: targets[0] + (targets.length > 1 ? ` +${targets.length - 1}` : '') })
    }
    for (const c of channels) if (c.enabled) items.push({ kind: 'channel', value: c.channelName, detail: c.remark })
  }
  const score = (item: Suggestion) => {
    const text = item.value.toLowerCase()
    return text === query ? 0 : text.startsWith(query) ? 1 : 2
  }
  const matches = items.filter(item => item.value.toLowerCase().includes(query)
    || (item.kind === 'channel' && item.detail?.toLowerCase().includes(query)))
    .sort((a,b) => score(a) - score(b))
  // Keep both entry points visible even when there are many aliases.
  if (!query && colon < 0 && matches[3]?.kind === 'alias') {
    const firstChannel = matches.findIndex(item => item.kind === 'channel')
    if (firstChannel > 3) matches.splice(3, 0, ...matches.splice(firstChannel, 3))
  }
  function pick(item: Suggestion): [string, number] {
    const prefix = value.slice(0, start) + (item.kind === 'model' ? `${channel?.channelName}:` : '') + item.value
    if (item.kind === 'channel') return [prefix + ':' + value.slice(end), prefix.length + 1]
    return [prefix + (value.slice(end) || '\n'), prefix.length + 1]
  }
  return { items: matches, pick, used, channel: channel?.channelName }
}

// Mirror wrapping and scrolling without touching the textarea selection.
function caret(el: HTMLTextAreaElement) {
  const mirror = document.createElement('div')
  const style = getComputedStyle(el)
  Object.assign(mirror.style, {position:'fixed', visibility:'hidden', left:'0', top:'0', boxSizing:'border-box',
    width:el.clientWidth+'px', padding:style.padding, font:style.font, lineHeight:style.lineHeight,
    letterSpacing:style.letterSpacing, whiteSpace:'pre-wrap', overflowWrap:'break-word', tabSize:style.tabSize})
  mirror.textContent = el.value.slice(0,el.selectionStart)
  const marker = mirror.appendChild(document.createElement('span'))
  marker.textContent = el.value.slice(el.selectionStart) || '\u200b'
  document.body.append(mirror)
  const point = marker.getClientRects()[0]
  const box = el.getBoundingClientRect()
  mirror.remove()
  return { x:box.left + point.left - el.scrollLeft, y:box.top + point.top - el.scrollTop, height:point.height }
}

export function attachMenu(el: HTMLTextAreaElement, channels: Channel[], change: (s:string)=>void, english = false, aliases: AliasPreset[] = [], requestModel = '') {
  const menu = document.createElement('div')
  menu.setAttribute('role','listbox')
  menu.style.cssText = 'position:fixed;z-index:2147483646;width:min(340px,95vw);max-height:min(260px,40vh);overflow:auto;border:1px solid #8995a655;border-radius:10px;box-shadow:0 10px 30px #0003;padding:5px;background:var(--popover, Canvas);color:var(--popover-foreground, CanvasText);font:13px/1.5 system-ui'
  const dialog = el.closest<HTMLElement>('[role="dialog"]')
  if (dialog && typeof menu.showPopover === 'function') {
    // Stay inside the modal for pointer events, but use the top layer for viewport positioning.
    menu.popover = 'manual'
    Object.assign(menu.style, { margin: '0', inset: 'auto', pointerEvents: 'auto' })
  }
  let index = 0, composing = false
  const close = () => menu.remove()
  function position() {
    if (!menu.isConnected) return
    const {x,y,height} = caret(el)
    const rect = el.getBoundingClientRect()
    if (y + height < Math.max(0,rect.top) || y > Math.min(innerHeight,rect.bottom)) return close()
    menu.style.left = Math.max(4,Math.min(innerWidth-menu.offsetWidth-5,x))+'px'
    menu.style.top = (y+height+menu.offsetHeight+8 < innerHeight ? y+height+5 : Math.max(4,y-menu.offsetHeight-5))+'px'
  }
  function highlight() {
    Array.from(menu.children).forEach((child,i) => {
      child.setAttribute('aria-selected',String(i===index))
      ;(child as HTMLElement).style.background = i===index ? 'var(--accent)' : 'transparent'
    })
    menu.children[index]?.scrollIntoView({block:'nearest'})
  }
  function show() {
    close()
    if (composing || document.activeElement !== el || el.selectionStart !== el.selectionEnd) return
    const {items,pick,channel,used} = complete(el.value,el.selectionStart,channels,aliases,requestModel)
    if (!items.length) return
    index = 0
    menu.replaceChildren()
    for (const item of items) {
      const row = menu.appendChild(document.createElement('div'))
      row.setAttribute('role','option')
      row.style.cssText = 'cursor:pointer;padding:9px;border-radius:5px;overflow-wrap:anywhere;touch-action:pan-y'
      const tag = row.appendChild(document.createElement('span'))
      tag.className = item.kind === 'alias' ? 'mr-2 rounded bg-primary/10 px-1.5 py-0.5 text-xs text-primary' : 'mr-2 text-xs text-muted-foreground'
      tag.textContent = item.kind === 'alias' ? (english ? 'Alias' : '别名')
        : item.kind === 'channel' ? (english ? 'Channel' : '渠道') : (english ? 'Model' : '模型')
      row.append(item.value)
      if (item.kind === 'model' && used.has(`${channel}:${item.value}`)) row.append(english ? '  ✓ Selected' : '  ✓ 已选')
      if (item.detail) {
        const hint = row.appendChild(document.createElement('div'))
        hint.className = 'mt-0.5 truncate text-xs text-muted-foreground'
        hint.textContent = item.detail
      }
      row.onmousedown = e => e.preventDefault()
      row.onclick = () => {
        const [next,pos] = pick(item)
        close()
        change(next)
        requestAnimationFrame(() => {
          if (el.value !== next || document.activeElement !== el) return
          el.setSelectionRange(pos,pos)
          if (pos === next.length) el.scrollTop = el.scrollHeight
          if (item.kind === 'channel' || !next.slice(pos).split(/[,\n]/)[0]) show()
        })
      }
    }
    if (menu.popover === 'manual' && dialog) {
      dialog.append(menu)
      menu.showPopover()
    } else {
      menu.style.pointerEvents = 'auto'
      document.body.append(menu)
    }
    position()
    highlight()
  }
  const abort = new AbortController()
  const opts = {signal:abort.signal}
  for (const event of ['focus','click','input']) el.addEventListener(event,show,opts)
  el.addEventListener('blur',close,opts)
  el.addEventListener('compositionstart',()=>{composing=true;close()},opts)
  el.addEventListener('compositionend',()=>{composing=false;show()},opts)
  el.addEventListener('keydown',e=>{
    if (composing || e.isComposing || e.keyCode === 229) return
    if (e.ctrlKey && e.code==='Space') {e.preventDefault();show();return}
    if (!menu.isConnected) return
    if (!['ArrowDown','ArrowUp','Enter','Escape'].includes(e.key) || e.shiftKey || e.ctrlKey) return close()
    e.preventDefault()
    e.stopPropagation()
    if (e.key==='Escape') return close()
    if (e.key==='Enter') return (menu.children[index] as HTMLElement).click()
    const n=menu.childElementCount
    index=(index+n+(e.key==='ArrowUp'?-1:1))%n
    highlight()
  },opts)
  window.addEventListener('resize',position,opts)
  window.addEventListener('scroll',e=>{if(e.target!==menu) position()}, {...opts,capture:true})
  return () => {abort.abort();close()}
}
