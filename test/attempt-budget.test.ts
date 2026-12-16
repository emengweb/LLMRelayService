import { expect, test } from 'bun:test';
import { attemptBudget } from '../console/ai-proxy-dashboard/src/features/dashboard/components/attempt-budget';

const limits = { retryAttempts: { min: 0, max: 5 }, maxFallbackAttempts: { min: 0, max: 20 } };

test('counts the primary and allows each fallback its own retries', () => {
  expect(attemptBudget('1', '2', limits, false)?.total).toBe(6);
  expect(attemptBudget('2', '2', limits, false)?.total).toBe(9);
  expect(attemptBudget('2', '3', limits, false)?.total).toBe(12);
  expect(attemptBudget('0', '0', limits, false)?.total).toBe(1);
  expect(attemptBudget('5', '20', limits, true)?.total).toBe(126);
});

test('pool retry is an alternative, not an additional ordinary retry', () => {
  expect(attemptBudget('0', '2', limits, true)).toEqual({ targets: 3, perTarget: 2, total: 6, pool: true });
  expect(attemptBudget('1', '2', limits, true)?.total).toBe(6);
  expect(attemptBudget('0', '2', limits, false)?.total).toBe(3);
});

test('incomplete or invalid edits do not reuse stale values', () => {
  for (const value of ['', '-1', '1.5', 'bad', '21']) {
    expect(attemptBudget(value, '1', limits, false)).toBeNull();
    expect(attemptBudget('1', value, limits, false)).toBeNull();
  }
  expect(attemptBudget('6', '1', limits, false)).toBeNull();
});
