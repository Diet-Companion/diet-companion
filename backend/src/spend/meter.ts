import type { SpendMeter, SpendUsage } from "@diet-companion/label-reader";
import { monthWindow, type MonthWindow } from "./month.js";
import { costMicroUsd, type PriceTable } from "./prices.js";
import type { SpendStore } from "./store.js";

/** $95.00 in micro-dollars: from here no model call is made (R-034). A configuration value with this default. */
export const DEFAULT_STOP_MICRO_USD = 95_000_000;
/** $80.00 in micro-dollars: the next answered reply warns once a month (R-034). A configuration value with this default. */
export const DEFAULT_WARN_MICRO_USD = 80_000_000;

export interface AppSpendMeterConfig {
  store: SpendStore;
  prices: PriceTable;
  /** The injected clock; the system clock is never read here. */
  clock: () => Date;
  /** The deployment Owner zone: the first value of the time zone setting (ADR-035/C-026, A-124). */
  ownerZone: string;
  newId: () => string;
  stopMicroUsd?: number;
  warnMicroUsd?: number;
}

/**
 * The SpendMeter of CMP-002 (ADR-035 option a). CMP-003's providers call allow() and record(); the assistant route reads
 * the end date and runs the warning check.
 */
export class AppSpendMeter implements SpendMeter {
  private readonly stop: number;
  private readonly warn: number;

  constructor(private readonly config: AppSpendMeterConfig) {
    this.stop = config.stopMicroUsd ?? DEFAULT_STOP_MICRO_USD;
    this.warn = config.warnMicroUsd ?? DEFAULT_WARN_MICRO_USD;
  }

  /** The spend month of now in the zone of the setting. */
  async window(): Promise<MonthWindow> {
    const zone = await this.config.store.timeZone(this.config.ownerZone);
    return monthWindow(this.config.clock(), zone);
  }

  /** False when the month total is at or above the stop figure (ADR-035/C-022). */
  async allow(): Promise<boolean> {
    const w = await this.window();
    return (await this.config.store.total(w.from, w.to)) < this.stop;
  }

  /** Writes one model_spend row with the cost from the price table (ADR-035/C-023). Outside any message transaction. */
  async record(usage: SpendUsage): Promise<void> {
    await this.config.store.add({
      id: this.config.newId(),
      recordedAt: this.config.clock(),
      costMicroUsd: costMicroUsd(this.config.prices, usage),
      usage,
    });
  }

  /** The first day of the next month in the setting's zone, YYYY-MM-DD. */
  async endDate(): Promise<string> {
    return (await this.window()).endDate;
  }

  /**
   * The warning check (ADR-035/C-024): true once per month, when the month total, this message's own calls included,
   * is at or above the warn figure and warned_month is not the current month or later.
   */
  async warnIfDue(): Promise<boolean> {
    const w = await this.window();
    return this.config.store.warnIfDue(w.month, w.from, w.to, this.warn);
  }
}
