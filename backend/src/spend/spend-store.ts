/** One model_spend row (migration 012, ADR-035/C-023). Costs are integer micro-dollars. */
export interface SpendRow {
  id: string;
  recordedAt: Date;
  costMicroUsd: number;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

/**
 * The spend storage seam of CMP-002 over model_spend and app_settings. Reads and writes here never run inside a
 * message transaction, so spend is not rolled back when a message fails.
 */
export interface SpendStore {
  add(row: SpendRow): Promise<void>;
  /** The sum of the costs of rows recorded from `from` (included) to `to` (excluded). */
  totalBetween(from: Date, to: Date): Promise<number>;
  /** The IANA zone of the setting. The first read stores the default zone when no setting exists (ADR-035/C-026). */
  timeZone(): Promise<string>;
  /** warned_month as YYYY-MM, or null when none is set. */
  warnedMonth(): Promise<string | null>;
  setWarnedMonth(month: string): Promise<void>;
}

/** The default store: rows and the setting are kept in memory. */
export class InMemorySpendStore implements SpendStore {
  private readonly stored: SpendRow[] = [];
  private zone: string | undefined;
  private warned: string | null = null;

  constructor(private readonly defaultZone: string) {}

  get rows(): readonly SpendRow[] {
    return this.stored;
  }

  async add(row: SpendRow): Promise<void> {
    this.stored.push(row);
  }

  async totalBetween(from: Date, to: Date): Promise<number> {
    let total = 0;
    for (const row of this.stored) {
      if (row.recordedAt.getTime() >= from.getTime() && row.recordedAt.getTime() < to.getTime()) total += row.costMicroUsd;
    }
    return total;
  }

  async timeZone(): Promise<string> {
    this.zone ??= this.defaultZone;
    return this.zone;
  }

  async warnedMonth(): Promise<string | null> {
    return this.warned;
  }

  async setWarnedMonth(month: string): Promise<void> {
    this.warned = month;
  }
}
