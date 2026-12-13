import type { SpendMeter, SpendUsage } from "@diet-companion/label-reader";
import { monthOf, monthStart, nextMonth } from "./month.js";
import type { SpendStore } from "./spend-store.js";

/** The stop figure, $95.00 in micro-dollars (REQ-029). A configuration value; the option stopMicroUsd sets it. */
export const DEFAULT_STOP_MICRO_USD = 95_000_000;
/** The warn figure, $80.00 in micro-dollars (REQ-029). A configuration value; the option warnMicroUsd sets it. */
export const DEFAULT_WARN_MICRO_USD = 80_000_000;

/** Micro-dollars per million tokens, per kind of token (ADR-035/C-025). */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** The price table: one entry per model name. */
export type PriceTable = Readonly<Record<string, ModelPrice>>;

/** The cost of one call in integer micro-dollars, rounded once over the four kinds of token. */
export function costMicroUsd(price: ModelPrice, usage: SpendUsage): number {
  const scaled =
    usage.inputTokens * price.input +
    usage.outputTokens * price.output +
    usage.cacheReadInputTokens * price.cacheRead +
    usage.cacheCreationInputTokens * price.cacheWrite;
  return Math.round(scaled / 1_000_000);
}

export interface BackendSpendMeterOptions {
  store: SpendStore;
  prices: PriceTable;
  /** The model the providers using this meter call. It must be in the price table. */
  model: string;
  /** The injected clock; the system clock is never read here. */
  clock: () => Date;
  newId: () => string;
  stopMicroUsd?: number;
  warnMicroUsd?: number;
}

/**
 * The backend SpendMeter of CMP-002 (ADR-035 option a). record() writes one model_spend row outside any message
 * transaction; allow() refuses at or above the stop figure of the month total. It logs nothing (ADR-044/C-007).
 */
export class BackendSpendMeter implements SpendMeter {
  readonly stopMicroUsd: number;
  readonly warnMicroUsd: number;
  private readonly price: ModelPrice;

  constructor(private readonly options: BackendSpendMeterOptions) {
    if (!Object.prototype.hasOwnProperty.call(options.prices, options.model)) {
      throw new Error("The price table has no entry for the model.");
    }
    this.price = options.prices[options.model]!;
    this.stopMicroUsd = options.stopMicroUsd ?? DEFAULT_STOP_MICRO_USD;
    this.warnMicroUsd = options.warnMicroUsd ?? DEFAULT_WARN_MICRO_USD;
  }

  /** The spend month of the clock now, as YYYY-MM, in the zone of the setting. */
  async currentMonth(): Promise<string> {
    return monthOf(this.options.clock(), await this.options.store.timeZone());
  }

  /** The sum of the rows of the current month, from 00:00 on the 1st to the next month's start, in micro-dollars. */
  async monthTotalMicroUsd(): Promise<number> {
    const zone = await this.options.store.timeZone();
    const month = monthOf(this.options.clock(), zone);
    return this.options.store.totalBetween(monthStart(month, zone), monthStart(nextMonth(month), zone));
  }

  async allow(): Promise<boolean> {
    return (await this.monthTotalMicroUsd()) < this.stopMicroUsd;
  }

  async record(usage: SpendUsage): Promise<void> {
    await this.options.store.add({
      id: this.options.newId(),
      recordedAt: this.options.clock(),
      costMicroUsd: costMicroUsd(this.price, usage),
      model: this.options.model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadInputTokens: usage.cacheReadInputTokens,
      cacheCreationInputTokens: usage.cacheCreationInputTokens,
    });
  }

  /** True when warned_month is that month or a later one (slice 2b reads it). */
  async warnedFor(month: string): Promise<boolean> {
    const warned = await this.options.store.warnedMonth();
    return warned !== null && warned >= month;
  }

  async markWarned(month: string): Promise<void> {
    await this.options.store.setWarnedMonth(month);
  }
}
