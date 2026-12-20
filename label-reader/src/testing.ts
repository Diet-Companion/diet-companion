import type { CompleteOutcomeCode, CompleteProvider, CompleteResult } from "./anthropic-complete.js";
import type {
  ConversationProvider,
  ConverseBlock,
  ConverseOutcomeCode,
  ConverseRequest,
  ConverseResult,
  ConverseUsage,
} from "./anthropic-converse.js";
import { LabelProviderError } from "./anthropic-provider.js";
import type { LabelProvider, LabelValues, LookupValues, ProductLookupProvider } from "./index.js";
import { UNMETERED, recordSafely, type SpendMeter, type SpendUsage } from "./spend-meter.js";

/**
 * The testing entry (ADR-022/C-003, ADR-030/C-011). The production entry (index.ts) never imports this file, and no
 * environment setting selects the fake in production.
 */

/**
 * Options of the fakes. `meter` receives the usage of every call that got a reply, the way the Anthropic providers
 * report it (ADR-035/C-021). `usage` sets the usage each call reports; counts left out are 0. The conversation fake
 * reports the usage of the reply it plays and ignores `usage`. Every fake asks `meter.allow()` first: a refusal
 * throws provider.budget_stopped and the fake records no call.
 */
export interface FakeMeterOptions {
  meter?: SpendMeter;
  usage?: Partial<SpendUsage>;
}

function usageOf(usage: Partial<SpendUsage> | undefined): SpendUsage {
  return {
    inputTokens: usage?.inputTokens ?? 0,
    outputTokens: usage?.outputTokens ?? 0,
    cacheReadInputTokens: usage?.cacheReadInputTokens ?? 0,
    cacheCreationInputTokens: usage?.cacheCreationInputTokens ?? 0,
  };
}

/** The same refusal the Anthropic providers give when the spend meter says no (ADR-035/C-021). */
async function requireAllowed(meter: SpendMeter): Promise<void> {
  if (!(await meter.allow())) {
    throw new LabelProviderError("provider.budget_stopped", "The spend meter stopped the call.");
  }
}

export interface FakeLabelCall {
  photoLength: number;
  runId?: string;
  /** The deadline the caller passed, when it passed one (ADR-055/C-001). */
  deadlineMs?: number;
}

export interface FakeLabelProvider extends LabelProvider {
  /** Every call received, in order. */
  readonly calls: readonly FakeLabelCall[];
}

/**
 * A label reader double. It returns the values given, with null for keys left out, or throws the Error given.
 * A call that returns values reports its usage through the meter.
 */
export function createFakeLabelProvider(
  result: Partial<LabelValues> | Error = {},
  options: FakeMeterOptions = {},
): FakeLabelProvider {
  const meter = options.meter ?? UNMETERED;
  const calls: FakeLabelCall[] = [];
  return {
    calls,
    async readLabel(photo: Uint8Array, runId?: string, deadlineMs?: number): Promise<LabelValues> {
      await requireAllowed(meter);
      calls.push({
        photoLength: photo.length,
        ...(runId === undefined ? {} : { runId }),
        ...(deadlineMs === undefined ? {} : { deadlineMs }),
      });
      if (result instanceof Error) throw result;
      await recordSafely(meter, usageOf(options.usage));
      return {
        name: result.name ?? null,
        shop: result.shop ?? null,
        calories: result.calories ?? null,
        protein: result.protein ?? null,
        fat: result.fat ?? null,
        brand: result.brand ?? null,
      };
    },
  };
}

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
 * A name that is not scripted finds nothing. A call that returns values reports its usage through the meter.
 */
export function createFakeLookupProvider(
  script: Readonly<Record<string, FakeLookupResult>> = {},
  options: FakeMeterOptions = {},
): FakeLookupProvider {
  const meter = options.meter ?? UNMETERED;
  const scripted = new Map<string, FakeLookupResult>();
  for (const [name, result] of Object.entries(script)) scripted.set(key(name), result);
  const calls: FakeLookupCall[] = [];
  return {
    calls,
    async lookupProduct(name: string, runId?: string): Promise<LookupValues> {
      await requireAllowed(meter);
      calls.push(runId === undefined ? { name } : { name, runId });
      const result = scripted.get(key(name)) ?? {};
      if (result instanceof Error) throw result;
      await recordSafely(meter, usageOf(options.usage));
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
 * text "{}". It never reads or changes the instruction or the payload. A text answer reports its usage through
 * the meter; an outcome code reports none.
 */
export function createFakeCompleter(
  script: readonly FakeCompleteAnswer[] = [],
  options: FakeMeterOptions = {},
): FakeCompleter {
  const meter = options.meter ?? UNMETERED;
  const answers: readonly FakeCompleteAnswer[] = script.length > 0 ? script : [{ text: "{}" }];
  const calls: FakeCompleteCall[] = [];
  return {
    calls,
    async complete(instruction, payload, runId, deadlineMs): Promise<CompleteResult> {
      await requireAllowed(meter);
      calls.push(runId === undefined ? { instruction, payload, deadlineMs } : { instruction, payload, runId, deadlineMs });
      const answer = answers[Math.min(calls.length - 1, answers.length - 1)]!;
      if ("code" in answer) return { ok: false, code: answer.code };
      await recordSafely(meter, usageOf(options.usage));
      return { ok: true, text: answer.text, stopReason: answer.stopReason ?? "end_turn" };
    },
  };
}

/** A reply of the conversation fake: content blocks (tool_use included), a stop reason and token counts. */
export interface FakeConverseReply {
  content: ConverseBlock[];
  stopReason: string;
  /** Counts left out are 0. */
  usage?: Partial<ConverseUsage>;
}

/** An answer a call can end with: a reply, or an outcome code (provider.malformed, provider.unreachable, ...). */
export type FakeConverseAnswer = FakeConverseReply | { code: ConverseOutcomeCode };

/**
 * One scripted turn: an answer; `{ never: true }`, a call that never settles on its own; or `{ held: true }`, a call
 * that settles only when the test calls release().
 */
export type FakeConverseTurn = FakeConverseAnswer | { never: true } | { held: true };

export interface FakeConverseCall {
  request: ConverseRequest;
  runId?: string;
  deadlineMs: number;
}

export interface FakeConversation extends ConversationProvider {
  /** Every request received, in order, exactly as received. */
  readonly calls: readonly FakeConverseCall[];
  /** Settles the oldest held call with the answer. Throws when no call is held. */
  release(answer: FakeConverseAnswer): void;
}

function toResult(answer: FakeConverseAnswer): ConverseResult {
  if ("code" in answer) return { ok: false, code: answer.code };
  return {
    ok: true,
    content: answer.content,
    stopReason: answer.stopReason,
    usage: {
      inputTokens: answer.usage?.inputTokens ?? 0,
      outputTokens: answer.usage?.outputTokens ?? 0,
      cacheReadInputTokens: answer.usage?.cacheReadInputTokens ?? 0,
      cacheCreationInputTokens: answer.usage?.cacheCreationInputTokens ?? 0,
    },
  };
}

/**
 * A converse() double (ADR-044/C-008). Turns play in order, one per call. It records every request as received
 * and never reads or changes it. A call after the script is used up throws, so a second request cannot pass unseen.
 * With a meter, a call asks allow() first (a refusal throws provider.budget_stopped and records no request) and a
 * reply reports its usage. Without a meter the call is as before.
 */
export function createFakeConversation(
  script: readonly FakeConverseTurn[] = [],
  options: FakeMeterOptions = {},
): FakeConversation {
  const calls: FakeConverseCall[] = [];
  const held: Array<(result: ConverseResult) => void> = [];
  const inner: FakeConversation = {
    calls,
    converse(request, runId, deadlineMs): Promise<ConverseResult> {
      calls.push(runId === undefined ? { request, deadlineMs } : { request, runId, deadlineMs });
      const turn = script[calls.length - 1];
      if (turn === undefined) return Promise.reject(new Error("fake conversation: no scripted turn left"));
      if ("never" in turn) return new Promise<ConverseResult>(() => undefined);
      if ("held" in turn) {
        return new Promise<ConverseResult>((resolve) => {
          held.push(resolve);
        });
      }
      return Promise.resolve(toResult(turn));
    },
    release(answer): void {
      const resolve = held.shift();
      if (resolve === undefined) throw new Error("fake conversation: no held call to release");
      resolve(toResult(answer));
    },
  };
  const meter = options.meter;
  if (meter === undefined) return inner;
  return {
    calls,
    release: (answer) => inner.release(answer),
    async converse(request, runId, deadlineMs): Promise<ConverseResult> {
      await requireAllowed(meter);
      const result = await inner.converse(request, runId, deadlineMs);
      if (result.ok) await recordSafely(meter, result.usage);
      return result;
    },
  };
}
