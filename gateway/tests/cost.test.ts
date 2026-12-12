import { describe, expect, it } from 'vitest';
import { PriceTable, formatUsd, nanoToUsd, usdToNano } from '../src/metering/cost.js';

const prices = PriceTable.fromJson({ 'alpha-small': { input_per_1m: 0.15, output_per_1m: 0.6 } });

describe('cost accounting', () => {
  it('computes integer nano-USD from per-1M prices', () => {
    // 120 in * 150 nano + 262 out * 600 nano
    expect(prices.cost('alpha-small', 120, 262)).toBe(120 * 150 + 262 * 600);
  });

  it('formats without float noise and "0" for free requests', () => {
    expect(formatUsd(0)).toBe('0');
    expect(formatUsd(14_700)).toBe('0.0000147');
    expect(formatUsd(1_000_000_000)).toBe('1');
    expect(formatUsd(1_500_000_000)).toBe('1.5');
  });

  it('round-trips usd <-> nano', () => {
    expect(usdToNano(0.00001)).toBe(10_000);
    expect(nanoToUsd(10_000)).toBe(0.00001);
  });

  it('sum of formatted per-request costs equals formatted sum of nano (reconciliation)', () => {
    const nanos = Array.from({ length: 500 }, (_, i) => prices.cost('alpha-small', 3 + (i % 17), 5 + (i % 29)));
    const clientSum = nanos.map((n) => Number(formatUsd(n)) * 1e9).reduce((a, b) => a + Math.round(b), 0);
    expect(clientSum).toBe(nanos.reduce((a, b) => a + b, 0));
  });

  it('rejects malformed price entries', () => {
    expect(() => PriceTable.fromJson({ bad: { input_per_1m: 'x', output_per_1m: 1 } })).toThrow(/Invalid price/);
  });
});
