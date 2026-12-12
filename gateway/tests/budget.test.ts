import { describe, expect, it } from 'vitest';
import { BudgetLedger } from '../src/limits/budget.js';

const NOW = new Date('2026-11-24T10:00:00Z');

describe('BudgetLedger', () => {
  it('admits while spent < budget, then rejects after the overshoot is settled', () => {
    const b = new BudgetLedger();
    const budget = 10_000; // the budget-demo key: smaller than one request
    const first = b.admit(1, budget, 100, NOW);
    expect(first).not.toBeNull();
    b.settle(first!, 11_250);
    expect(b.admit(1, budget, 100, NOW)).toBeNull();
  });

  it('counts in-flight reservations so concurrent admissions cannot all slip through at spent=0', () => {
    const b = new BudgetLedger();
    const admitted = Array.from({ length: 10 }, () => b.admit(1, 1_000, 400, NOW)).filter(Boolean);
    expect(admitted).toHaveLength(3); // 0, 400, 800 < 1000; 1200 >= 1000
  });

  it('releases the reservation when a request settles at zero (rejected/failed upstream)', () => {
    const b = new BudgetLedger();
    const r = b.admit(1, 1_000, 1_000, NOW)!;
    expect(b.admit(1, 1_000, 10, NOW)).toBeNull();
    b.settle(r, 0);
    expect(b.admit(1, 1_000, 10, NOW)).not.toBeNull();
  });

  it('resets on the first request of a new month', () => {
    const b = new BudgetLedger();
    const r = b.admit(1, 100, 0, NOW)!;
    b.settle(r, 500);
    expect(b.admit(1, 100, 0, NOW)).toBeNull();
    expect(b.admit(1, 100, 0, new Date('2026-12-01T00:00:01Z'))).not.toBeNull();
  });

  it('hydrates persisted spend after a restart', () => {
    const b = new BudgetLedger();
    b.hydrate([{ keyId: 2, month: '2026-11', costNano: 9_999 }]);
    expect(b.spentNano(2, '2026-11')).toBe(9_999);
    expect(b.admit(2, 9_999, 0, NOW)).toBeNull();
  });
});
