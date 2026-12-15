import { useMemo } from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import type { ModelAlias, ProviderInfo } from "../types"
import { displayTarget, findProvider, getAliasTargets, splitTarget, tokens } from "./route-helper"

type Rule = { model: string; fallbacksText: string }

export function RouteOverlap({ aliases, providers, rules, disabled, onApply }: {
  aliases: ModelAlias[]
  providers: ProviderInfo[]
  rules: Rule[]
  disabled: boolean
  onApply: (rules: Rule[]) => void
}) {
  const { i18n } = useTranslation()
  const en = i18n.language.startsWith("en")
  const { changes, next } = useMemo(() => {
    const changes: { model: string; removed: string[]; kept: string[] }[] = []
    const next = rules.flatMap(rule => {
      const alias = aliases.find(a => a.enabled && a.alias === rule.model.trim())
      if (!alias) return [rule]
      const targets = getAliasTargets(alias)
      const removed: string[] = [], kept: string[] = []
      // A named fallback can expand differently later. Never flatten it or
      // remove unknown, disabled or unlisted targets from a user's policy.
      for (const entry of tokens(rule.fallbacksText)) {
        const pair = splitTarget(entry)
        const provider = pair && findProvider(providers, pair.provider)
        const duplicate = pair && provider?.enabled && provider.models.some(m => m.model === pair.model)
          && !aliases.some(a => a.alias === entry)
          && targets.some(t => t.model === pair.model && findProvider(providers, t.provider) === provider)
        if (duplicate) removed.push(displayTarget(entry, providers))
        else kept.push(entry)
      }
      if (!removed.length) return [rule]
      changes.push({ model: rule.model, removed, kept })
      return kept.length ? [{ ...rule, fallbacksText: kept.join("\n") }] : []
    })
    return { changes, next }
  }, [aliases, providers, rules])

  if (!changes.length) return null
  return (
    <details className="m-3 rounded-lg border bg-muted/40 p-3 text-sm">
      <summary className="cursor-pointer font-semibold">
        {en ? "Review targets already in routes" : "检查与路由重复的目标"} · {changes.reduce((sum, c) => sum + c.removed.length, 0)}
      </summary>
      <div className="max-h-64 overflow-auto py-2">
        {changes.map(({ model, removed, kept }, i) => (
          <div key={i} className="border-t py-2">
            <strong>{model}</strong>
            <p className="text-muted-foreground">{en ? "Remove" : "移除"} · {removed.join(" · ")}</p>
            <p>{kept.length ? (en ? "Keep · " : "保留 · ") + kept.join(" → ") : (en ? "Remove empty rule" : "删除清空后的规则")}</p>
          </div>
        ))}
      </div>
      <Button variant="outline" disabled={disabled} onClick={() => onApply(next)}>
        {en ? "Remove from draft" : "从草稿移除，保存后生效"}
      </Button>
    </details>
  )
}
