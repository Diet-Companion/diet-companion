import type { SpendUsage } from "@diet-companion/label-reader";

/** One model_spend row: one call that got a reply (ADR-035/C-023). */
export interface SpendRow {
  id: string;
  recordedAt: Date;
  /** Integer micro-dollars. */
  costMicroUsd: number;
  usage: SpendUsage;
}

/**
 * The spend store seam (ADR-035/C-023, C-024, C-026): model_spend and app_settings. It is never part of the message
 * transaction, so spend is not rolled back when a message fails.
 */
export interface SpendStore {
  add(row: SpendRow): Promise<void>;
  /** The sum of the costs of the rows recorded from `from`, inclusive, to `to`, exclusive. */
  total(from: Date, to: Date): Promise<number>;
  /** The time zone setting. The first read inserts the row with `initial`, the deployment Owner zone (A-124). */
  timeZone(initial: string): Promise<string>;
  /** app_settings.warned_month, YYYY-MM, or null. */
  warnedMonth(): Promise<string | null>;
  /**
   * One atomic step: when the total of the window is at or above `warnAt` and warned_month is not `month` or later,
   * sets warned_month to `month` and returns true. Otherwise changes nothing and returns false.
   */
  warnIfDue(month: string, from: Date, to: Date, warnAt: number): Promise<boolean>;
}

export class InMemorySpendStore implements SpendStore {
  readonly rows: SpendRow[] = [];
  private zone: string | undefined;
  private warned: string | null = null;

  async add(row: SpendRow): Promise<void> {
    this.rows.push(row);
  }

  async total(from: Date, to: Date): Promise<number> {
    return this.rows
      .filter((r) => r.recordedAt.getTime() >= from.getTime() && r.recordedAt.getTime() < to.getTime())
      .reduce((sum, r) => sum + r.costMicroUsd, 0);
  }

  async timeZone(initial: string): Promise<string> {
    this.zone ??= initial;
    return this.zone;
  }

  async warnedMonth(): Promise<string | null> {
    return this.warned;
  }

  async warnIfDue(month: string, from: Date, to: Date, warnAt: number): Promise<boolean> {
    if (this.warned !== null && this.warned >= month) return false;
    if ((await this.total(from, to)) < warnAt) return false;
    this.warned = month;
    return true;
  }

  /** Test seeding only: sets the warned month. */
  seedWarnedMonth(month: string | null): void {
    this.warned = month;
  }
}
