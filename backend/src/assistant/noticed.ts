import { MEALS, type Meal, type PlanStore } from "../plan-store.js";
import type { StoredMemory } from "./message-store.js";

/**
 * How many days before the message the server looks back for a pattern: a starting value, as the final one is open
 * (ADR-036 A-128; operator decision on #540 comment 7851794181).
 */
export const NOTICE_WINDOW_DAYS = 28;

/** The fewest separate days a pattern must show on to be noticed (REQ-032/AC-003, AC-004). */
export const NOTICE_MIN_DAYS = 3;

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
const MEAL_NAMES: Record<Meal, string> = {
  breakfast: "Breakfast",
  brunch: "Brunch",
  lunch: "Lunch",
  afternoon_snack: "Afternoon snack",
  dinner: "Dinner",
};

/** One pattern the server found, which the model may save only by naming its id (ADR-036/C-004). */
export interface NoticedCandidate {
  id: string;
  text: string;
}

function shiftDay(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * The patterns of the journal that show on at least NOTICE_MIN_DAYS distinct calendar dates within the look-back window
 * (ADR-036/C-004, REQ-032/AC-003, AC-004). The one kind so far is a meal left out on the same weekday: a day counts when it
 * has at least one log entry and none in that meal. Today is not counted, as it is not over. A pattern that a memory
 * already states (same text, letter case ignored) or whose id is in `dismissed` is left out. Counting is the server's, never the model's.
 */
export async function noticedCandidates(
  plans: PlanStore,
  memories: readonly StoredMemory[],
  today: string,
  dismissed: readonly string[] = [],
): Promise<NoticedCandidate[]> {
  // counts[weekday][meal] = distinct dates without that meal
  const counts = new Map<string, number>();
  for (let back = 1; back <= NOTICE_WINDOW_DAYS; back += 1) {
    const date = shiftDay(today, -back);
    const entries = (await plans.read(date, "log")).entries;
    if (entries.length === 0) continue;
    const weekday = new Date(`${date}T00:00:00.000Z`).getUTCDay();
    const present = new Set(entries.map((entry) => entry.meal));
    for (const meal of MEALS) {
      if (present.has(meal)) continue;
      const key = `${weekday}:${meal}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const known = new Set(memories.map((memory) => memory.text.trim().toLowerCase()));
  const gone = new Set(dismissed);
  const found: NoticedCandidate[] = [];
  for (let weekday = 0; weekday < 7; weekday += 1) {
    for (const meal of MEALS) {
      if ((counts.get(`${weekday}:${meal}`) ?? 0) < NOTICE_MIN_DAYS) continue;
      const name = WEEKDAY_NAMES[weekday] ?? "";
      const text = `${MEAL_NAMES[meal]} is usually skipped on ${name}s`;
      if (known.has(text.toLowerCase())) continue;
      const id = `meal_skipped:${meal}:${name.toLowerCase()}`;
      // A pattern the Owner deleted is never offered again, whichever days show it (R-037, ADR-056/C-003).
      if (gone.has(id)) continue;
      found.push({ id, text });
    }
  }
  return found;
}

/** The data block that offers the candidates to the model with the Owner's message; empty text when there are none. */
export function candidatesBlock(candidates: readonly NoticedCandidate[]): string {
  if (candidates.length === 0) return "";
  return `<data kind="noticed_candidates">${JSON.stringify(candidates).replaceAll("<", "&lt;")}</data>`;
}
