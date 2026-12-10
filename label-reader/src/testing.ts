import type { CompleteOutcomeCode, CompleteProvider, CompleteResult } from "./anthropic-complete.js";
import type { LookupValues, ProductLookupProvider } from "./index.js";

/**
 * The testing entry (ADR-022/C-003, ADR-030/C-011). The production entry (index.ts) never imports this file, and no
 * environment setting selects the fake in production.
 */

/** What the fake answers for a name: the values found (keys left out are not found), or an error to throw. */
export type FakeLookupResult = Partial<LookupValues> | Error;

export interface FakeLookupCall {
  name: string;
  runId?: string;
}

export interface FakeLookupProvider extends ProductLookupProvider {
  /** Every call received, in order. */
  readonly calls: readonly FakeLookupCall[];
}

function key(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * A lookup provider scripted by name (letter case and extra spaces ignored). A scripted name returns its
 * values, with null for keys left out (all values, some missing, or none with `{}`), or throws its Error.
 * A name that is not scripted finds nothing.
 */
export function createFakeLookupProvider(script: Readonly<Record<string, FakeLookupResult>> = {}): FakeLookupProvider {
  const scripted = new Map<string, FakeLookupResult>();
  for (const [name, result] of Object.entries(script)) scripted.set(key(name), result);
  const calls: FakeLookupCall[] = [];
  return {
    calls,
    async lookupProduct(name: string, runId?: string): Promise<LookupValues> {
      calls.push(runId === undefined ? { name } : { name, runId });
      const result = scripted.get(key(name)) ?? {};
      if (result instanceof Error) throw result;
      return {
        calories: result.calories ?? null,
        protein: result.protein ?? null,
        fat: result.fat ?? null,
        carbohydrate: result.carbohydrate ?? null,
        sugars: result.sugars ?? null,
        fibre: result.fibre ?? null,
        salt: result.salt ?? null,
      };
    },
  };
}

/** What the complete fake answers: a text (a plan or not), or an outcome code such as a timeout. */
export type FakeCompleteAnswer = { text: string; stopReason?: string } | { code: CompleteOutcomeCode };

export interface FakeCompleteCall {
  instruction: string;
  payload: string;
  runId?: string;
  deadlineMs: number;
}

export interface FakeCompleter extends CompleteProvider {
  /** Every call received, in order, with the instruction and payload exactly as received (A-078). */
  readonly calls: readonly FakeCompleteCall[];
}

/**
 * A complete() double. Answers are returned in order and the last one repeats. With no script it answers the
 * text "{}". It never reads or changes the instruction or the payload.
 */
export function createFakeCompleter(script: readonly FakeCompleteAnswer[] = []): FakeCompleter {
  const answers: readonly FakeCompleteAnswer[] = script.length > 0 ? script : [{ text: "{}" }];
  const calls: FakeCompleteCall[] = [];
  return {
    calls,
    async complete(instruction, payload, runId, deadlineMs): Promise<CompleteResult> {
      calls.push(runId === undefined ? { instruction, payload, deadlineMs } : { instruction, payload, runId, deadlineMs });
      const answer = answers[Math.min(calls.length - 1, answers.length - 1)]!;
      if ("code" in answer) return { ok: false, code: answer.code };
      return { ok: true, text: answer.text, stopReason: answer.stopReason ?? "end_turn" };
    },
  };
}
