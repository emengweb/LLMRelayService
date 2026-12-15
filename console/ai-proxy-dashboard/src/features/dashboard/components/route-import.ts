import type { ProviderInfo } from "../types"
import { findProvider, type Target } from "./route-helper"

export function draftTargets(
  targets: Target[],
  providers: ProviderInfo[]
): Target[] {
  // Ignore empty editor placeholders, not partially edited rows. Never carry editor IDs over.
  return targets
    .filter((t) => t.provider.trim() || t.model.trim())
    .map(({ provider, model }) => {
      const channel = findProvider(providers, provider.trim())
      return {
        provider:
          channel?.providerUuid || channel?.channelName || provider.trim(),
        model: model.trim(),
      }
    })
}

export function targetKey({ provider, model }: Target) {
  return JSON.stringify([provider, model])
}

function compact(model: string) {
  return model.toLowerCase().replace(/[\s._:/-]+/g, "")
}

export function candidates(
  providers: ProviderInfo[],
  current: Target[],
  query: string,
  similar: boolean
) {
  const seen = new Set(current.map(targetKey))
  const term = query.trim()
  const needle = compact(term)
  if (!term) return []
  return [...providers]
    .sort(
      (a, b) =>
        b.priority - a.priority || a.channelName.localeCompare(b.channelName)
    )
    .flatMap((channel) =>
      channel.models.flatMap(({ model }) => {
        if (!model.trim()) return []
        if (similar) {
          const name = compact(model)
          if (
            model === term ||
            !needle ||
            !name ||
            !(name.includes(needle) || needle.includes(name))
          )
            return []
        } else if (model !== term) return []
        const target = {
          provider: channel.providerUuid || channel.channelName,
          model,
        }
        const key = targetKey(target)
        if (seen.has(key)) return []
        seen.add(key)
        return [{ key, target, channel }]
      })
    )
}

export type ImportMode = "append" | "replace" | "channels" | "clone"

export function previewTargets(
  providers: ProviderInfo[],
  current: Target[],
  source: Target[],
  mode: ImportMode,
  from: string,
  replacement: string,
  choices: Map<number, string>,
  excluded: Set<number>
) {
  const base = mode === "append" || mode === "channels" ? current : []
  const seen = new Set(base.map(targetKey))
  const additions: Target[] = []
  const rows = source.map(({ provider, model: original }, index) => {
    const channel = findProvider(providers, provider)
    const batch = !from || original === from ? replacement.trim() : ""
    const model =
      choices.get(index) ?? (batch || (mode === "channels" ? "" : original))
    const target = { provider, model }
    const key = targetKey(target)
    const status = excluded.has(index)
      ? "excluded"
      : !channel
        ? "missing"
        : !model
          ? "empty"
          : !channel.models.some((m) => m.model === model)
            ? "unsupported"
            : seen.has(key)
              ? "duplicate"
              : "ready"
    if (status === "ready") {
      seen.add(key)
      additions.push(target)
    }
    return { channel, provider, original, model, status } as const
  })
  const blocked = rows.some((row) =>
    ["missing", "empty", "unsupported"].includes(row.status)
  )
  return { rows, blocked, additions, result: [...base, ...additions] }
}
