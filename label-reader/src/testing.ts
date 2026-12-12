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
import { noSpendMeter, type SpendMeter, type SpendUsage } from "./spend-meter.js";

/**
 * The testing entry (ADR-022/C-003, ADR-030/C-011). The production entry (index.ts) never imports this file, and no
 * environment setting selects the fake in production.
 */

/** The model name the fakes report to a meter unless a test sets another. A test price table lists it. */
export const FAKE_MODEL = "fake-model";

type SpendCounts = Partial<Omit<SpendUsage, "model">>;

/**
 * How a fake reports spend (ADR-035/C-021). With a meter, every call that got a reply records `usage` through it;
 * the converse fake also asks allow() first and throws provider.budget_stopped on a refusal, like the real provider.
 */
export interface FakeSpendOptions {
  meter?: SpendMeter;
  model?: string;
  /** The usage every call reports. Counts left out are 0. */
  usage?: SpendCounts;
}

function reporter(options: FakeSpendOptions): (usage?: SpendCounts) => Promise<void> {
  const meter = options.meter ?? noSpendMeter;
  const model = options.model ?? FAKE_MODEL;
  return (usage) =>
    meter.record({
      model,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      ...options.usage,
      ...usage,
    });
}

export interface FakeLabelCall {
  bytes: number;
  runId?: string;
}

export interface FakeLabelProvider extends LabelProvider {
  /** Every call received, in order. */
  readonly calls: readonly FakeLabelCall[];
}

/** A label reader double. It answers `result` (keys left out are null), or throws it when it is an Error: no reply, no cost. */
export function createFakeLabelProvider(
  result: Partial<LabelValues> | Error = {},
  options: FakeSpendOptions = {},
): FakeLabelProvider {
  const calls: FakeLabelCall[] = [];
  const report = reporter(options);
  return {
    calls,
    async readLabel(photo: Uint8Array, runId?: string): Promise<LabelValues> {
      calls.push(runId === undefined ? { bytes: photo.length } : { bytes: photo.length, runId });
      if (result instanceof Error) throw result;
      await report();
      return { name: null, shop: null, calories: null, protein: null, fat: null, brand: null, ...result };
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
 * A name that is not scripted finds nothing. An answer reports usage through the meter; an Error does not.
 */
export function createFakeLookupProvider(
  script: Readonly<Record<string, FakeLookupResult>> = {},
  options: FakeSpendOptions = {},
): FakeLookupProvider {
  const scripted = new Map<string, FakeLookupResult>();
  for (const [name, result] of Object.entries(script)) scripted.set(key(name), result);
  const calls: FakeLookupCall[] = [];
  const report = reporter(options);
  return {
    calls,
    async lookupProduct(name: string, runId?: string): Promise<LookupValues> {
      calls.push(runId === undefined ? { name } : { name, runId });
      const result = scripted.get(key(name)) ?? {};
      if (result instanceof Error) throw result;
      await report();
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
 * text "{}". It never reads or changes the instruction or the payload. A text answer, or an unusable one
 * (provider.malformed), reports usage through the meter; the other codes got no reply and cost nothing.
 */
export function createFakeCompleter(script: readonly FakeCompleteAnswer[] = [], options: FakeSpendOptions = {}): FakeCompleter {
  const answers: readonly FakeCompleteAnswer[] = script.length > 0 ? script : [{ text: "{}" }];
  const calls: FakeCompleteCall[] = [];
  const report = reporter(options);
  return {
    calls,
    async complete(instruction, payload, runId, deadlineMs): Promise<CompleteResult> {
      calls.push(runId === undefined ? { instruction, payload, deadlineMs } : { instruction, payload, runId, deadlineMs });
      const answer = answers[Math.min(calls.length - 1, answers.length - 1)]!;
      if (!("code" in answer) || answer.code === "provider.malformed") await report();
      if ("code" in answer) return { ok: false, code: answer.code };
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

/**
 * An answer a call can end with: a reply, or an outcome code (provider.malformed, provider.unreachable, ...).
 * A code may carry the usage the call reports to the meter: only provider.malformed (an unusable reply) is billed.
 */
export type FakeConverseAnswer = FakeConverseReply | { code: ConverseOutcomeCode; usage?: Partial<ConverseUsage> };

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
  /** Every request received, in order, exactly as received. A call the meter refused is not here. */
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
 * With options.meter it behaves like the real provider: allow() first (a refusal throws provider.budget_stopped and
 * records no call), and usage reported through the meter when a reply, or an unusable one, comes back.
 */
export function createFakeConversation(
  script: readonly FakeConverseTurn[] = [],
  options: FakeSpendOptions = {},
): FakeConversation {
  const calls: FakeConverseCall[] = [];
  const held: Array<(answer: FakeConverseAnswer) => void> = [];
  const report = reporter(options);
  const meter = options.meter;
  const settle = async (answer: FakeConverseAnswer): Promise<ConverseResult> => {
    if (meter !== undefined && (!("code" in answer) || answer.code === "provider.malformed")) {
      await report(answer.usage);
    }
    return toResult(answer);
  };
  const play = (request: ConverseRequest, runId: string | undefined, deadlineMs: number): Promise<ConverseResult> => {
    calls.push(runId === undefined ? { request, deadlineMs } : { request, runId, deadlineMs });
    const turn = script[calls.length - 1];
    if (turn === undefined) return Promise.reject(new Error("fake conversation: no scripted turn left"));
    if ("never" in turn) return new Promise<ConverseResult>(() => undefined);
    if ("held" in turn) {
      return new Promise<ConverseResult>((resolve) => {
        held.push((answer) => {
          void settle(answer).then(resolve);
        });
      });
    }
    return settle(turn);
  };
  return {
    calls,
    converse(request, runId, deadlineMs): Promise<ConverseResult> {
      if (meter === undefined) return play(request, runId, deadlineMs);
      return meter.allow().then((allowed) => {
        if (!allowed) throw new LabelProviderError("provider.budget_stopped", "The month's model budget is used up.");
        return play(request, runId, deadlineMs);
      });
    },
    release(answer): void {
      const next = held.shift();
      if (next === undefined) throw new Error("fake conversation: no held call to release");
      next(answer);
    },
  };
}
