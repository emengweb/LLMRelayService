import { and, eq, like, lt } from 'drizzle-orm';
import { createDbClient } from './db/client';
import { gatewaySettings as table } from './db/schema';

// Separate keys avoid rewriting every channel on a single price change.
const prefix = 'pricing.v1.';
export async function readRecords(section: string) {
  const key = prefix + section + '.';
  const rows = await createDbClient()
    .select()
    .from(table)
    .where(like(table.key, key + '%'));
  return new Map(
    rows.map((row) => [row.key.slice(key.length), { value: JSON.parse(row.valueJson), revision: row.updatedAt }]),
  );
}

export async function setRecord(section: string, id: string, value: unknown, expected?: number) {
  const db = createDbClient();
  const key = prefix + section + '.' + id;
  const updatedAt = Math.max(Date.now(), (expected ?? 0) + 1);
  const valueJson = JSON.stringify(value);
  const where = expected == null ? eq(table.key, key) : and(eq(table.key, key), eq(table.updatedAt, expected));
  if (value === null) {
    await db.delete(table).where(where);
  } else if (expected != null) {
    const changed = await db
      .update(table)
      .set({ updatedAt, valueJson })
      .where(where)
      .returning({ key: table.key });
    if (!changed.length) throw new Error('Configuration changed. Refresh before retrying.');
  } else {
    await db
      .insert(table)
      .values({ key, updatedAt, valueJson })
      .onConflictDoUpdate({ target: table.key, set: { updatedAt, valueJson } });
  }
  return updatedAt;
}

// The scheduled worker holds a short database lease. Manual requests stay interactive.
export async function acquirePriceLease(now: number) {
  const key = prefix + 'scheduler';
  const result = await createDbClient()
    .insert(table)
    .values({ key, updatedAt: now, valueJson: '{}' })
    .onConflictDoUpdate({ target: table.key, set: { updatedAt: now }, setWhere: lt(table.updatedAt, now - 55000) })
    .returning({ key: table.key });
  return result.length > 0;
}

export function numberIn(value: unknown, min: number, max: number, integral = true): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    (integral && !Number.isInteger(value)) ||
    value < min ||
    value > max
  ) {
    throw new Error(`Expected ${integral ? 'an integer' : 'a number'} between ${min} and ${max}`);
  }
  return value;
}
export function flag(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('Expected boolean');
  return value;
}
export function text(value: unknown, max = 256): string {
  if (typeof value !== 'string' || value.length > max || /[\u0000-\u001f]/.test(value))
    throw new Error('Invalid text');
  return value.trim();
}
