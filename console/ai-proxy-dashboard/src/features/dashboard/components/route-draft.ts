import { displayTarget, findProvider, splitTarget, tokens, type Channel, type Target } from './route-helper'

type Rule = { model: string; fallbacksText: string }

export function moveTarget<T>(rows: T[], from: number, to: number) {
  if (from === to || from < 0 || to < 0 || from >= rows.length || to >= rows.length) return rows
  const next = rows.slice()
  next.splice(to, 0, ...next.splice(from, 1))
  return next
}

export function parseTargetText(value: string, providers: Channel[], en: boolean) {
  const targets: Target[] = []
  const problems: string[] = []
  const seen = new Set<string>()
  value.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return
    const pair = splitTarget(line)
    const p = pair && findProvider(providers, pair.provider)
    const problem = (reason: string) => problems.push(`${i + 1} · ${reason}`)
    if (!pair || line.includes(',')) return problem(en ? 'Expected channel:model' : '请按“渠道:模型”填写')
    if (!p) return problem(en ? 'Unknown channel' : '渠道不存在')
    if (!p.models.some(m => m.model === pair.model)) return problem(en ? 'Model not listed' : '该渠道未声明此模型')
    const key = JSON.stringify([p.channelName, pair.model])
    if (seen.has(key)) return problem(en ? 'Duplicate target' : '目标重复')
    seen.add(key)
    targets.push({ provider: p.providerUuid || p.channelName, model: pair.model })
  })
  return { targets, problems }
}

export function repeatedTargets(text: string, targets: Target[], channels: Channel[], aliases: {alias:string}[]) {
  const primary = new Set(targets.map(t => `${findProvider(channels,t.provider)?.channelName ?? t.provider}:${t.model}`))
  return tokens(text).filter(line => !aliases.some(a => a.alias === line) && primary.has(displayTarget(line, channels)))
}

export function updateRule(rules: Rule[], model: string, text: string): Rule[] {
  const i = rules.findIndex(r => r.model.trim() === model)
  const rule = { model, fallbacksText: text }
  if (!text.trim()) return rules.filter((_, index) => index !== i)
  if (i === -1) return [...rules, rule]
  return rules.map((r, index) => index === i ? rule : r)
}
