import type { GatewayFailoverPolicyPayload } from "../types"

type Limits = Pick<GatewayFailoverPolicyPayload["limits"], "retryAttempts" | "maxFallbackAttempts">

export function attemptBudget(retry: string, fallback: string, limits: Limits, hasPool: boolean) {
  function valid(raw: string, { min, max }: Limits["retryAttempts"]) {
    const value = Number(raw)
    return raw.trim() !== "" && Number.isInteger(value) && value >= min && value <= max
  }
  if (!valid(retry, limits.retryAttempts) || !valid(fallback, limits.maxFallbackAttempts)) return null

  // Global settings cannot know which targets will be chosen. Allow for an all-pool chain.
  const pool = hasPool && Number(retry) === 0
  const targets = 1 + Number(fallback)
  const perTarget = 1 + (pool ? 1 : Number(retry))
  return { targets, perTarget, total: targets * perTarget, pool }
}
