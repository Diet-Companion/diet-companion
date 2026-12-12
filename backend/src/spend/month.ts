/** Calendar fields of an instant in an IANA zone. The platform time zone database decides, so daylight saving is right. */
function fieldsIn(at: Date, zone: string) {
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
  const n = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? "0");
  return { year: n("year"), month: n("month"), day: n("day"), hour: n("hour"), minute: n("minute"), second: n("second") };
}

/** The offset of the zone from UTC at the instant, in milliseconds. */
function offsetMs(at: Date, zone: string): number {
  const f = fieldsIn(at, zone);
  return Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute, f.second) - Math.floor(at.getTime() / 1000) * 1000;
}

/** The instant of 00:00 on the 1st of a month in the zone. */
function startOfMonth(year: number, month: number, zone: string): Date {
  const guess = Date.UTC(year, month - 1, 1);
  const first = guess - offsetMs(new Date(guess), zone);
  return new Date(guess - offsetMs(new Date(first), zone));
}

const pad = (n: number): string => String(n).padStart(2, "0");

/** The spend month that holds an instant (ADR-035/C-023). */
export interface MonthWindow {
  /** YYYY-MM in the zone: the value of app_settings.warned_month. */
  month: string;
  /** 00:00 on the 1st, inclusive. */
  from: Date;
  /** 00:00 on the 1st of the next month, exclusive. */
  to: Date;
  /** The first day of the next month, YYYY-MM-DD: the end date of a limit_reached answer. */
  endDate: string;
}

/** The month of `now` in the zone, from 00:00 on the 1st to the next month's start. */
export function monthWindow(now: Date, zone: string): MonthWindow {
  const { year, month } = fieldsIn(now, zone);
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  return {
    month: `${year}-${pad(month)}`,
    from: startOfMonth(year, month, zone),
    to: startOfMonth(nextYear, nextMonth, zone),
    endDate: `${nextYear}-${pad(nextMonth)}-01`,
  };
}
