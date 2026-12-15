import type {
  Binding,
  ChannelPrice,
  DynamicRule,
  DynamicView,
  PriceData,
  PriceKind,
  PriceSettings,
  SourcePreview,
} from "../../../../../../src/price-contract"
export type * from "../../../../../../src/price-contract"
export type Draft = {
  targets: { provider: string; model: string }[]
  alias?: string
}
async function call<T>(action: string, body?: unknown): Promise<T> {
  const res = await fetch(
    "/__console/api/prices/" + action,
    body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
  )
  const data = await res.json()
  if (!res.ok)
    throw new Error(
      res.status === 401 ? "unauthorized" : data.error || "Price request failed"
    )
  return data as T
}
export const getPrices = (windowMin = 1440) =>
  call<PriceData>("list?windowMin=" + windowMin)
export const saveSettings = (settings: PriceSettings) =>
  call<PriceSettings>("settings", settings)
export const previewSource = (
  channel: string,
  kind: PriceKind,
  url: string,
  raw?: unknown
) => call<SourcePreview>("preview", { channel, kind, url, raw })
export const saveBinding = (
  channel: string,
  binding: Binding | null,
  token?: string
) => call<ChannelPrice>("bind", { channel, binding, token })
export const syncPrice = (channel: string) =>
  call<ChannelPrice>("sync", { channel })
export const clearRenewal = (channel: string) =>
  call<void>("clear", { channel })
export const getDynamic = (id: number) => call<DynamicView>("dynamic?id=" + id)
export const previewDynamic = (rule: DynamicRule) =>
  call<DynamicView>("rank", { rule })
export const saveDynamic = (id: number, rule: DynamicRule | null) =>
  call<DynamicView>("dynamic", { id, rule })
export const averageUsage = (model: string) =>
  call<{ input: number; output: number; cachePct: number; total: number }>(
    "usage?model=" + encodeURIComponent(model)
  )
export const defaultRule = (
  model: string,
  type: DynamicRule["type"]
): DynamicRule => ({
  enabled: false,
  model,
  type,
  strategy: "value",
  exclude: [],
  pin: "",
  limit: 5,
  minSamples: 0,
  minSuccess: 0,
  maxRate: 0,
  requireFresh: false,
  requirePrice: false,
  excludeRenewal: true,
  windowMin: 1440,
  refreshMin: 5,
  priceRefreshMin: 0,
  freshMin: 0,
  holdMin: 15,
  margin: 5,
  weights: { cost: 40, reliability: 35, latency: 20, priority: 5 },
  input: 10000,
  output: 2000,
  cachePct: 0,
})
export function openRouteDraft(draft: Draft) {
  sessionStorage.setItem("lrs.routeDraft", JSON.stringify(draft))
  location.hash = "/routes?tab=aliases"
}
export function takeRouteDraft(): Draft | null {
  const raw = sessionStorage.getItem("lrs.routeDraft")
  sessionStorage.removeItem("lrs.routeDraft")
  return raw ? JSON.parse(raw) : null
}
