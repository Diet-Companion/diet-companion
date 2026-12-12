import type { ModelUsage } from "@diet-companion/label-reader";

/** One model_spend row (ADR-035/C-023): the cost is whole micro-dollars. */
export interface SpendRow {
  id: string;
  recordedAt: Date;
  costMicroUsd: number;
  usage: ModelUsage;
}

/** The spend storage seam (ADR-035/C-026). Postgres is the production store; the in-memory one is the default. */
export interface SpendStore {
  add(row: SpendRow): Promise<void>;
  /** The sum of cost over rows with from <= recorded_at < to. */
  monthTotal(from: Date, to: Date): Promise<number>;
  /** The IANA zone of the app setting. The first read creates the setting with the deployment Owner zone (A-124). */
  timeZone(): Promise<string>;
  /** The warned month (YYYY-MM), or null when none was set. */
  warnedMonth(): Promise<string | null>;
  setWarnedMonth(month: string): Promise<void>;
}

/** The in-memory store: the default and the test double. */
export class InMemorySpendStore implements SpendStore {
  readonly rows: SpendRow[] = [];
  private warned: string | null = null;

  constructor(private readonly zone: string) {}

  async add(row: SpendRow): Promise<void> {
    this.rows.push(row);
  }

  async monthTotal(from: Date, to: Date): Promise<number> {
    let total = 0;
    for (const row of this.rows) {
      if (row.recordedAt >= from && row.recordedAt < to) total += row.costMicroUsd;
    }
    return total;
  }

  async timeZone(): Promise<string> {
    return this.zone;
  }

  async warnedMonth(): Promise<string | null> {
    return this.warned;
  }

  async setWarnedMonth(month: string): Promise<void> {
    this.warned = month;
  }
}
