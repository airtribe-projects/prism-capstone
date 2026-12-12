/**
 * Cost accounting.
 *
 * All money is held as INTEGER NANO-USD (1e-9 USD). Prices in the table are USD per 1M tokens, so a
 * price of P $/1M equals P * 1000 nano-USD per token. The table has at most 3 decimals of precision,
 * which makes every request cost an exact integer: no floating point drift, so the usage API, the
 * budget ledger and the sum of `x-prism-cost-usd` headers reconcile exactly.
 */

export interface ModelPrice {
  inputNanoPerToken: number;
  outputNanoPerToken: number;
}

export const NANO_PER_USD = 1_000_000_000;

export const usdToNano = (usd: number): number => Math.round(usd * NANO_PER_USD);
export const nanoToUsd = (nano: number): number => nano / NANO_PER_USD;

/** Header/JSON representation: up to 9 decimals, trailing zeros trimmed, "0" for free requests. */
export function formatUsd(nano: number): string {
  if (nano === 0) return '0';
  return (nano / NANO_PER_USD).toFixed(9).replace(/0+$/, '').replace(/\.$/, '');
}

/** Rough token estimate (≈4 chars/token) used only for budget reservations and usage fallbacks. */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export class PriceTable {
  private readonly prices = new Map<string, ModelPrice>();

  static fromJson(raw: Record<string, unknown>): PriceTable {
    const table = new PriceTable();
    for (const [model, value] of Object.entries(raw)) {
      if (model.startsWith('_')) continue;
      const v = value as { input_per_1m?: unknown; output_per_1m?: unknown };
      if (typeof v?.input_per_1m !== 'number' || typeof v?.output_per_1m !== 'number' || v.input_per_1m < 0 || v.output_per_1m < 0) {
        throw new Error(`Invalid price entry for model '${model}'`);
      }
      table.set(model, { inputNanoPerToken: Math.round(v.input_per_1m * 1000), outputNanoPerToken: Math.round(v.output_per_1m * 1000) });
    }
    return table;
  }

  set(model: string, price: ModelPrice): void {
    this.prices.set(model, price);
  }

  has(model: string): boolean {
    return this.prices.has(model);
  }

  models(): string[] {
    return [...this.prices.keys()];
  }

  get(model: string): ModelPrice {
    const price = this.prices.get(model);
    if (!price) throw new Error(`No price for model '${model}'`);
    return price;
  }

  /** Exact cost in nano-USD from provider-reported token usage. */
  cost(model: string, promptTokens: number, completionTokens: number): number {
    const p = this.get(model);
    return promptTokens * p.inputNanoPerToken + completionTokens * p.outputNanoPerToken;
  }

  /** Input-only estimate used for budget reservations. */
  estimateInputCost(model: string, promptTokensEstimate: number): number {
    return promptTokensEstimate * this.get(model).inputNanoPerToken;
  }
}
