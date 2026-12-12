/**
 * Budget ledger: monthly spend per key, held in memory (authoritative for admission) and persisted
 * through the request recorder (usage_monthly rows updated atomically with the request log).
 *
 * Admission rule
 *   admit  ⇔  spent(month) + reserved(in flight) < budget
 *   then reserve an INPUT-ONLY cost estimate for the request; settle() swaps it for the real cost.
 *
 * Why not reserve a worst-case cost? The seeded `budget-demo` key has a budget smaller than one
 * request's cost on purpose: its first request must be admitted and consume the budget, the second
 * must be rejected. A worst-case reservation would reject the first one.
 *
 * Overshoot (documented trade-off): the final cost is unknown at admission (especially for streams),
 * so an admitted request may push spend past the budget by at most its own output cost. With N
 * concurrent in-flight requests for one key the worst case is N × (largest single request cost);
 * the input-cost reservations shrink that window under load. After settlement `spent >= budget` and
 * every later request is rejected.
 *
 * All methods are synchronous, so there is no read-then-write race inside one gateway instance.
 */

export interface Reservation {
  keyId: number;
  month: string;
  estimateNano: number;
}

export const monthOf = (d: Date = new Date()): string => d.toISOString().slice(0, 7);

export class BudgetLedger {
  private readonly spent = new Map<string, number>();
  private readonly reserved = new Map<number, number>();

  private slot(keyId: number, month: string): string {
    return `${keyId}:${month}`;
  }

  hydrate(rows: { keyId: number; month: string; costNano: number }[]): void {
    for (const r of rows) this.spent.set(this.slot(r.keyId, r.month), r.costNano);
  }

  spentNano(keyId: number, month: string = monthOf()): number {
    return this.spent.get(this.slot(keyId, month)) ?? 0;
  }

  /** Atomically check the budget and reserve an estimate. Returns null when the budget is exhausted. */
  admit(keyId: number, budgetNano: number, estimateNano: number, now: Date = new Date()): Reservation | null {
    const month = monthOf(now);
    const inFlight = this.reserved.get(keyId) ?? 0;
    if (this.spentNano(keyId, month) + inFlight >= budgetNano) return null;
    this.reserved.set(keyId, inFlight + estimateNano);
    return { keyId, month, estimateNano };
  }

  /** Replace the reservation with the real cost (use 0 when nothing was billed). */
  settle(res: Reservation, actualNano: number): void {
    const inFlight = (this.reserved.get(res.keyId) ?? 0) - res.estimateNano;
    this.reserved.set(res.keyId, Math.max(0, inFlight));
    const slot = this.slot(res.keyId, res.month);
    this.spent.set(slot, (this.spent.get(slot) ?? 0) + actualNano);
  }

  /** Spend recorded for something that never held a reservation (e.g. a settled cache write). */
  inFlightNano(keyId: number): number {
    return this.reserved.get(keyId) ?? 0;
  }
}
