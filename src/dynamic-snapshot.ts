import type { DynamicRule, Ranked } from './price-contract';

export type RouteSnapshot = {
  rule: DynamicRule;
  rows: Ranked[];
  updatedAt: number;
  since: number;
  revision: number;
};
export const snapshots = new Map<number, RouteSnapshot>();

// The proxy only sees already computed results; it never waits for a price source.
export function snapshotTargets(id: number | undefined, type: string, eligible: (row: Ranked) => boolean) {
  const snapshot = id == null ? undefined : snapshots.get(id);
  if (!snapshot?.rule.enabled || type !== snapshot.rule.type) return [];
  return snapshot.rows.filter(eligible).map((r) => ({ provider: r.uuid, model: r.model }));
}
