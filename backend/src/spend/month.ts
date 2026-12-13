import { todayIn } from "../today.js";

/** The spend month of an instant as YYYY-MM, in the zone of the app setting (ADR-035/C-023). */
export function monthOf(now: Date, zone: string): string {
  return todayIn(now, zone).slice(0, 7);
}

/** The month after a YYYY-MM month. */
export function nextMonth(month: string): string {
  const year = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7));
  const y = m === 12 ? year + 1 : year;
  const n = m === 12 ? 1 : m + 1;
  return `${String(y).padStart(4, "0")}-${String(n).padStart(2, "0")}`;
}

/** The offset of the zone from UTC at an instant, in milliseconds, from the platform time zone database. */
function offsetMs(at: Date, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(at);
  const n = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second"));
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/**
 * The instant of 00:00 on the 1st of a YYYY-MM month in the zone. The offset is read at the guess and read again at
 * the corrected instant, so a daylight saving change near the month start does not shift the window (ADR-035/C-023).
 */
export function monthStart(month: string, zone: string): Date {
  const local = Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, 1);
  const first = local - offsetMs(new Date(local), zone);
  return new Date(local - offsetMs(new Date(first), zone));
}
