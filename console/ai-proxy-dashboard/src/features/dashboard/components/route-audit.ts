import type { ModelAlias, ProviderInfo } from "../types"
import {
  findProvider,
  getAliasTargets,
  splitTarget,
  tokens,
  type Target,
} from "./route-helper"

export type Rule = { model: string; fallbacksText: string }
type Protocol = ProviderInfo["type"]
type Level = "error" | "warning" | "info"
type Finding = {
  level: Level
  message: string
  target?: string
  position?: number
  removal?: { id: string; recommended: boolean }
}
type Group = {
  scope: "alias" | "rule"
  name: string
  index: number
  findings: Finding[]
}

const entryId = (rule: number, position: number) => `${rule}:${position}`

export function auditRoutes(
  aliases: ModelAlias[],
  providers: ProviderInfo[],
  rules: Rule[],
  en = false
) {
  const groups: Group[] = []
  const byName = new Map(aliases.map((alias) => [alias.alias, alias]))
  const targets = new Map<string, ReturnType<typeof inspect>[]>()
  const duplicate = en ? "Duplicate target" : "重复目标"
  const disabledAlias = en ? "Alias disabled" : "别名已禁用"
  const noTargets = en ? "No available targets" : "无可用目标"
  const malformed = en ? "Missing channel or model" : "渠道或模型为空"

  function inspect({ provider: ref, model }: Target) {
    const provider = findProvider(providers, ref)
    const listed = provider?.models.some((item) => item.model === model)
    const problems: string[] = []
    if (!ref || !model) problems.push(malformed)
    else if (!provider) problems.push(en ? "Channel not found" : "渠道不存在")
    else {
      if (!provider.enabled)
        problems.push(en ? "Channel disabled" : "渠道已禁用")
      if (!listed)
        problems.push(en ? "Model not declared by channel" : "渠道未声明该模型")
    }
    return {
      key: JSON.stringify([provider?.channelName ?? ref, model]),
      label: `${provider?.channelName ?? ref}:${model}`,
      // Alias forwarding does not require a listed model. Explicit fallbacks do.
      protocol: provider?.enabled && model ? provider.type : undefined,
      listed,
      problems,
    }
  }

  aliases.forEach((alias, index) => {
    const entries = getAliasTargets(alias).map(inspect)
    targets.set(alias.alias, entries)
    const findings: Finding[] = []
    if (!alias.enabled) findings.push({ level: "info", message: disabledAlias })
    const protocols = new Set<Protocol>()
    const seen = new Set<string>()
    entries.forEach(({ key, label, protocol, problems }, position) => {
      const reasons = [...problems]
      if (seen.has(key)) reasons.push(duplicate)
      seen.add(key)
      if (protocol) protocols.add(protocol)
      if (reasons.length)
        findings.push({
          level: alias.enabled ? "warning" : "info",
          target: label,
          position,
          message: reasons.join(" · "),
        })
    })
    if (alias.enabled && !protocols.size)
      findings.push({ level: "error", message: noTargets })
    if (protocols.size > 1)
      findings.push({
        level: "info",
        message: en
          ? "Mixed protocols: only targets matching the request protocol can be used together."
          : "包含不同协议，只有与请求协议相同的目标才能互相回退。",
      })
    if (findings.length)
      groups.push({ scope: "alias", name: alias.alias, index, findings })
  })

  // The gateway merges same-name rules in input order. Keep the earliest occurrence.
  const seenByModel = new Map<string, Set<string>>()
  rules.forEach((rule, index) => {
    const name = rule.model.trim()
    const source = byName.get(name)
    const primary = source?.enabled ? (targets.get(name) ?? []) : []
    const expected = new Set<Protocol>()
    if (source?.enabled) {
      for (const item of primary) if (item.protocol) expected.add(item.protocol)
    } else if (name) {
      for (const p of providers) {
        if (
          p.enabled &&
          p.routingVisibility === "direct" &&
          p.models.some((m) => m.model === name)
        )
          expected.add(p.type)
      }
    }
    const entries = tokens(rule.fallbacksText)
    const findings: Finding[] = []
    const seen = seenByModel.get(name) ?? new Set<string>()
    if (name && seenByModel.has(name))
      findings.push({
        level: "info",
        message: en
          ? "Same-name rules are merged in order on save"
          : "同名规则保存时会按顺序合并",
      })
    if (name) seenByModel.set(name, seen)
    if (!name)
      findings.push({
        level: "error",
        message: en ? "Missing request model" : "缺少请求模型名",
      })
    else if (!expected.size)
      findings.push({
        level: "warning",
        message: source
          ? (source.enabled ? noTargets : disabledAlias) +
            (en ? " · Request protocol unknown" : " · 请求协议未知")
          : en
            ? "No matching alias or direct model. Request protocol unknown."
            : "未匹配到别名或直连模型，无法判断请求协议。",
      })
    if (!entries.length)
      findings.push({
        level: "error",
        message: en
          ? "Empty rule: no fallback targets"
          : "空规则：未填写回退目标",
      })

    let available = false
    entries.forEach((target, position) => {
      const alias = byName.get(target)
      const pair = splitTarget(target)
      const explicit = pair && inspect(pair)
      const reasons: string[] = []
      const protocols = new Set<Protocol>()
      // A reference is a policy dependency, not an interchangeable expansion of its current targets.
      if (alias?.enabled) {
        for (const item of targets.get(target) ?? [])
          if (item.protocol) protocols.add(item.protocol)
      }
      if (explicit?.protocol && explicit.listed)
        protocols.add(explicit.protocol)
      if (alias) {
        if (!alias.enabled) reasons.push(disabledAlias)
        else if (!protocols.size)
          reasons.push(
            en
              ? "Referenced alias has no available targets"
              : "引用的别名无可用目标"
          )
      } else if (explicit) reasons.push(...explicit.problems)
      else
        reasons.push(
          target.includes(":")
            ? malformed
            : en
              ? "Alias not found"
              : "别名不存在"
        )

      const compatible = [...protocols].some(
        (type) => !expected.size || expected.has(type)
      )
      if (protocols.size && !compatible)
        reasons.push(
          `${en ? "Incompatible protocol" : "协议不兼容"} (${[...protocols].join("/")} → ${[...expected].join("/")})`
        )
      const key = !alias && explicit ? explicit.key : JSON.stringify([target])
      const repeat = seen.has(key)
      const overlap =
        !alias && explicit && primary.some((item) => item.key === explicit.key)
      const recommended = Boolean(
        !alias &&
        explicit &&
        !reasons.length &&
        expected.size &&
        (repeat || overlap)
      )
      if (repeat) reasons.push(duplicate)
      if (overlap)
        reasons.push(
          en ? "Already in the same-name alias" : "与同名别名目标重复"
        )
      const referenced = alias?.enabled
        ? (targets.get(target) ?? []).filter(
            (item) =>
              item.protocol && (!expected.size || expected.has(item.protocol))
          )
        : []
      const covered = referenced.filter((item) =>
        primary.some((route) => route.key === item.key)
      )
      if (covered.length)
        reasons.push(
          en
            ? "Referenced alias overlaps the route. Keep the alias reference."
            : "引用的别名与路由有重复目标，建议保留别名引用。"
        )
      seen.add(key)
      const fullyCovered =
        covered.length > 0 && covered.length === referenced.length && !pair
      if (compatible && !overlap && !fullyCovered) available = true
      if (!reasons.length) return
      const protectedReference = alias && compatible && !repeat
      findings.push({
        level: recommended || protectedReference ? "info" : "warning",
        target,
        position,
        message: reasons.join(" · "),
        removal: protectedReference
          ? undefined
          : { id: entryId(index, position), recommended },
      })
    })
    if (entries.length && !available)
      findings.push({
        level: "warning",
        message: en
          ? "No usable additional fallback targets"
          : "无可用的额外回退目标",
      })
    if (findings.length) groups.push({ scope: "rule", name, index, findings })
  })
  return groups
}

export function previewCleanup(rules: Rule[], selected: ReadonlySet<string>) {
  const changes: {
    index: number
    model: string
    removed: string[]
    kept: string[]
  }[] = []
  const next = rules.flatMap((rule, index) => {
    const removed: string[] = [],
      kept: string[] = []
    tokens(rule.fallbacksText).forEach((entry, position) => {
      if (selected.has(entryId(index, position))) removed.push(entry)
      else kept.push(entry)
    })
    if (!removed.length) return [rule]
    changes.push({ index, model: rule.model, removed, kept })
    return kept.length ? [{ ...rule, fallbacksText: kept.join("\n") }] : []
  })
  return { changes, next }
}
