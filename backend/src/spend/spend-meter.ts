import type { ModelUsage, SpendMeter as SpendMeterSeam } from "@diet-companion/label-reader";
import { costMicroUsd, type PriceTable } from "./prices.js";
import type { SpendStore } from "./spend-store.js";

/** The stop figure, $95.00 in micro-dollars (REQ-029). A configuration value; this is its default. */
export const DEFAULT_STOP_MICRO_USD = 95_000_000;
/** The warn figure, $80.00 in micro-dollars (REQ-029). A configuration value; this is its default. */
export const DEFAULT_WARN_MICRO_USD = 80_000_000;

export interface SpendMeterOptions {
  store: SpendStore;
  prices: PriceTable;
  /** The injected clock; the system clock is never read here. */
  clock: () => Date;
  newId: () => string;
  stopMicroUsd?: number;
  warnMicroUsd?: number;
}

function pad(n: number, width: number): string {
  return String(n).padStart(width, "0");
}

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function localParts(instantMs: number, zone: string): LocalParts {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(instantMs));
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? "0");
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour"),
    minute: get("minute"),
    second: get("second"),
  };
}

/** The zone's offset from UTC at an instant, in ms, from the platform time zone database (ADR-035/C-023). */
function zoneOffsetMs(instantMs: number, zone: string): number {
  const p = localParts(instantMs, zone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(instantMs / 1000) * 1000;
}

/** The month (YYYY-MM) that the instant falls in, in the zone. */
export function monthOf(now: Date, zone: string): string {
  const p = localParts(now.getTime(), zone);
  return `${pad(p.year, 4)}-${pad(p.month, 2)}`;
}

/** The next month (YYYY-MM). */
export function nextMonth(month: string): string {
  const year = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7));
  return m === 12 ? `${pad(year + 1, 4)}-01` : `${pad(year, 4)}-${pad(m + 1, 2)}`;
}

/**
 * The instant when the month starts: 00:00 on the 1st in the zone. The offset is looked up at the instant itself, so a
 * daylight saving change near the month start does not shift it. In the rare zone with no local midnight, it is the
 * first instant that exists after it.
 */
export function monthStart(month: string, zone: string): Date {
  const guess = Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, 1);
  let instant = guess;
  for (let i = 0; i < 3; i++) instant = guess - zoneOffsetMs(instant, zone);
  return new Date(instant);
}

/**
 * The SpendMeter of CMP-002 (ADR-035 option a). CMP-003 asks allow() before a conversation call and calls record()
 * with the usage of every reply. record() writes one row outside any message transaction, so spend is never rolled
 * back when a message fails (ADR-035/C-023). The month total, the stop and the warning state come from the rows.
 */
export class SpendMeter implements SpendMeterSeam {
  readonly stopMicroUsd: number;
  readonly warnMicroUsd: number;

  constructor(private readonly options: SpendMeterOptions) {
    this.stopMicroUsd = options.stopMicroUsd ?? DEFAULT_STOP_MICRO_USD;
    this.warnMicroUsd = options.warnMicroUsd ?? DEFAULT_WARN_MICRO_USD;
  }

  /** The sum of this month's rows, in micro-dollars. The month runs in the zone of the app setting. */
  async monthTotalMicroUsd(): Promise<number> {
    const zone = await this.options.store.timeZone();
    const month = monthOf(this.options.clock(), zone);
    return this.options.store.monthTotal(monthStart(month, zone), monthStart(nextMonth(month), zone));
  }

  /** False when the month total is at or above the stop figure. */
  async allow(): Promise<boolean> {
    return (await this.monthTotalMicroUsd()) < this.stopMicroUsd;
  }

  async record(usage: ModelUsage): Promise<void> {
    await this.options.store.add({
      id: this.options.newId(),
      recordedAt: this.options.clock(),
      costMicroUsd: costMicroUsd(this.options.prices, usage),
      usage,
    });
  }

  /** True when warned_month is that month or a later one, so a later month leaves an earlier month warned. */
  async warnedFor(month: string): Promise<boolean> {
    const warned = await this.options.store.warnedMonth();
    return warned !== null && warned >= month;
  }

  async markWarned(month: string): Promise<void> {
    await this.options.store.setWarnedMonth(month);
  }
}
