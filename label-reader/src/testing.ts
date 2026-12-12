import type { CompleteOutcomeCode, CompleteProvider, CompleteResult } from "./anthropic-complete.js";
import type {
  ConversationProvider,
  ConverseBlock,
  ConverseOutcomeCode,
  ConverseRequest,
  ConverseResult,
  ConverseUsage,
} from "./anthropic-converse.js";
import { DEFAULT_MODEL } from "./anthropic-provider.js";
import type { LabelProvider, LabelValues, LookupValues, ProductLookupProvider } from "./index.js";
import { BudgetStoppedError, type ModelUsage, type SpendMeter } from "./spend-meter.js";

/**
 * The testing entry (ADR-022/C-003, ADR-030/C-011). The production entry (index.ts) never imports this file, and no
 * environment setting selects the fake in production.
 */

/**
 * How a fake reports spend (ADR-035/C-021): through the meter, as the real providers do. `usage` is what each
 * successful fake call reports (counts left out are 0). A call that fails reports nothing.
 */
export interface FakeSpendOptions {
  meter?: SpendMeter;
  usage?: Partial<ConverseUsage>;
  /** Default DEFAULT_MODEL. */
  model?: string;
}

function usageOf(model: string, usage: Partial<ConverseUsage> | undefined): ModelUsage {
  return {
    model,
    inputTokens: usage?.inputTokens ?? 0,
    outputTokens: usage?.outputTokens ?? 0,
    cacheReadInputTokens: usage?.cacheReadInputTokens ?? 0,
    cacheCreationInputTokens: usage?.cacheCreationInputTokens ?? 0,
  };
}

async function report(spend: FakeSpendOptions): Promise<void> {
  if (spend.meter === undefined) return;
  await spend.meter.record(usageOf(spend.model ?? DEFAULT_MODEL, spend.usage));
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
 * A name that is not scripted finds nothing.
 */
export function createFakeLookupProvider(
  script: Readonly<Record<string, FakeLookupResult>> = {},
  spend: FakeSpendOptions = {},
): FakeLookupProvider {
  const scripted = new Map<string, FakeLookupResult>();
  for (const [name, result] of Object.entries(script)) scripted.set(key(name), result);
  const calls: FakeLookupCall[] = [];
  return {
    calls,
    async lookupProduct(name: string, runId?: string): Promise<LookupValues> {
      calls.push(runId === undefined ? { name } : { name, runId });
      const result = scripted.get(key(name)) ?? {};
      if (result instanceof Error) throw result;
      await report(spend);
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

/** What the label fake answers: the values read (keys left out are null), or an error to throw. */
export type FakeLabelResult = Partial<LabelValues> | Error;

export interface FakeLabelProvider extends LabelProvider {
  /** Every call received, in order: the run id only, never the photo. */
  readonly calls: ReadonlyArray<{ runId?: string }>;
}

/**
 * A label provider double. Answers are returned in order and the last one repeats. With no script it reads nothing
 * (all values null). A scripted Error is thrown and reports no spend.
 */
export function createFakeLabelProvider(
  script: readonly FakeLabelResult[] = [],
  spend: FakeSpendOptions = {},
): FakeLabelProvider {
  const answers: readonly FakeLabelResult[] = script.length > 0 ? script : [{}];
  const calls: Array<{ runId?: string }> = [];
  return {
    calls,
    async readLabel(_photo: Uint8Array, runId?: string): Promise<LabelValues> {
      calls.push(runId === undefined ? {} : { runId });
      const answer = answers[Math.min(calls.length - 1, answers.length - 1)]!;
      if (answer instanceof Error) throw answer;
      await report(spend);
      return {
        name: answer.name ?? null,
        shop: answer.shop ?? null,
        calories: answer.calories ?? null,
        protein: answer.protein ?? null,
        fat: answer.fat ?? null,
        brand: answer.brand ?? null,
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
export function createFakeCompleter(
  script: readonly FakeCompleteAnswer[] = [],
  spend: FakeSpendOptions = {},
): FakeCompleter {
  const answers: readonly FakeCompleteAnswer[] = script.length > 0 ? script : [{ text: "{}" }];
  const calls: FakeCompleteCall[] = [];
  return {
    calls,
    async complete(instruction, payload, runId, deadlineMs): Promise<CompleteResult> {
      calls.push(runId === undefined ? { instruction, payload, deadlineMs } : { instruction, payload, runId, deadlineMs });
      const answer = answers[Math.min(calls.length - 1, answers.length - 1)]!;
      if ("code" in answer) return { ok: false, code: answer.code };
      await report(spend);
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
 * With a meter it behaves as the real call does (ADR-035/C-021): allow() first, a refusal throws BudgetStoppedError
 * and plays no turn, and a reply reports its usage. A call that gets no reply reports nothing.
 */
export function createFakeConversation(
  script: readonly FakeConverseTurn[] = [],
  spend: Pick<FakeSpendOptions, "meter" | "model"> = {},
): FakeConversation {
  const calls: FakeConverseCall[] = [];
  const held: Array<(result: ConverseResult) => void> = [];
  function play(request: ConverseRequest, runId: string | undefined, deadlineMs: number): Promise<ConverseResult> {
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
  }
  const { meter } = spend;
  return {
    calls,
    converse(request, runId, deadlineMs): Promise<ConverseResult> {
      if (meter === undefined) return play(request, runId, deadlineMs);
      return meter.allow().then(async (allowed) => {
        if (!allowed) throw new BudgetStoppedError();
        const result = await play(request, runId, deadlineMs);
        if (result.ok) await meter.record({ model: spend.model ?? DEFAULT_MODEL, ...result.usage });
        return result;
      });
    },
    release(answer): void {
      const resolve = held.shift();
      if (resolve === undefined) throw new Error("fake conversation: no held call to release");
      resolve(toResult(answer));
    },
  };
}
