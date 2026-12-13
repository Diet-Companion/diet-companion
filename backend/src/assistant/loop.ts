import type {
  ConversationProvider,
  ConverseBlock,
  ConverseOutcomeCode,
  ConverseRequest,
} from "@diet-companion/label-reader";
import { ASSISTANT_INSTRUCTION, ASSISTANT_TOOLS } from "./instruction.js";
import { SaveFailedError, type ToolResult } from "./tools.js";

/** One deadline from the receipt of the message covers the whole loop (ADR-044/C-005, R-033). */
export const LOOP_DEADLINE_MS = 60_000;
/** The starting value of the tool-call cap (ADR-044/C-004, A-114). The app option assistantToolCallCap sets it. */
export const DEFAULT_MAX_TOOL_CALLS = 20;

export type FailureReason = "assistant.timeout" | "assistant.unavailable" | "assistant.unusable" | "assistant.save_failed";
/** What ends a message without an answer: a failure, or the spend stop (provider.budget_stopped, ADR-035/C-022). */
export type StopReason = FailureReason | "limit_reached";

/** A timer that fires once after ms, and that can be cancelled. */
export interface MessageTimer {
  fired: Promise<void>;
  cancel(): void;
}

/** The injectable timer next to the clock (ADR-044/C-008): setTimeout by default, a manual timer in tests. */
export type After = (ms: number) => MessageTimer;

export const realAfter: After = (ms) => {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const fired = new Promise<void>((resolve) => {
    handle = setTimeout(resolve, ms);
  });
  return { fired, cancel: () => clearTimeout(handle) };
};

export interface LoopDeps {
  provider: ConversationProvider;
  clock: () => Date;
  after: After;
  maxToolCalls: number;
  runId: string | undefined;
  runTool: (name: unknown, input: unknown) => Promise<ToolResult>;
}

export type LoopResult = { ok: true; text: string } | { ok: false; reason: StopReason };

const REASONS: Record<ConverseOutcomeCode, FailureReason> = {
  "provider.timeout": "assistant.timeout",
  "provider.unreachable": "assistant.unavailable",
  "provider.http": "assistant.unavailable",
  "provider.config": "assistant.unavailable",
  "provider.malformed": "assistant.unusable",
};

type Step = { ok: true; content: ConverseBlock[]; stopReason: string } | { ok: false; reason: StopReason };

const failed = (reason: StopReason): { ok: false; reason: StopReason } => ({ ok: false, reason });

/** True for the error a metered provider throws when the spend meter refuses a call (ADR-035/C-022). */
function isBudgetStop(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "provider.budget_stopped";
}

/** One call, raced against the time left. No retry. An answer at or after 60 s from receipt is too late. */
async function callOnce(deps: LoopDeps, request: ConverseRequest, receivedAt: Date): Promise<Step> {
  const elapsed = (): number => deps.clock().getTime() - receivedAt.getTime();
  const left = LOOP_DEADLINE_MS - elapsed();
  if (left <= 0) return failed("assistant.timeout");
  const timer = deps.after(left);
  try {
    const call = (async () => deps.provider.converse(request, deps.runId, left))().then(
      (answer) => ({ kind: "answer" as const, answer }),
      (error: unknown) => ({ kind: "threw" as const, stopped: isBudgetStop(error) }),
    );
    const won = await Promise.race([call, timer.fired.then(() => ({ kind: "timeout" as const }))]);
    if (won.kind === "timeout") return failed("assistant.timeout");
    if (won.kind === "threw") return failed(won.stopped ? "limit_reached" : "assistant.unavailable");
    if (elapsed() >= LOOP_DEADLINE_MS) return failed("assistant.timeout");
    const answer = won.answer;
    if (!answer.ok) return failed(REASONS[answer.code]);
    return { ok: true, content: answer.content, stopReason: answer.stopReason };
  } finally {
    timer.cancel();
  }
}

function finalText(content: readonly ConverseBlock[]): string {
  return content
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join(" ")
    .trim();
}

/**
 * The conversation loop (ADR-044/C-001, C-004, C-005). `history` is today's earlier turns as text turns. A new messages
 * array is built for every call and an assistant turn's blocks are sent back unchanged, so a request already given to the
 * provider is never touched. The loop saves nothing itself: the tools write through the message transaction.
 * A refused call, on the first turn or a later one, ends the message as limit_reached.
 */
export async function runLoop(
  deps: LoopDeps,
  history: readonly unknown[],
  text: string,
  receivedAt: Date,
): Promise<LoopResult> {
  let messages: readonly unknown[] = [...history, { role: "user", content: text }];
  let toolCalls = 0;
  for (;;) {
    const step = await callOnce(
      deps,
      { system: ASSISTANT_INSTRUCTION, tools: ASSISTANT_TOOLS, messages },
      receivedAt,
    );
    if (!step.ok) return failed(step.reason);
    if (step.stopReason === "end_turn") {
      const answer = finalText(step.content);
      return answer === "" ? failed("assistant.unusable") : { ok: true, text: answer };
    }
    if (step.stopReason !== "tool_use") return failed("assistant.unusable");
    const uses = step.content.filter((block) => block.type === "tool_use");
    if (uses.length === 0) return failed("assistant.unusable");
    const results: Record<string, unknown>[] = [];
    for (const block of uses) {
      const id = block.id;
      if (typeof id !== "string") return failed("assistant.unusable");
      toolCalls += 1;
      if (toolCalls > deps.maxToolCalls) return failed("assistant.unusable");
      let outcome: ToolResult;
      try {
        outcome = await deps.runTool(block.name, block.input);
      } catch (error) {
        if (error instanceof SaveFailedError) return failed("assistant.save_failed");
        throw error;
      }
      results.push({
        type: "tool_result",
        tool_use_id: id,
        content: outcome.content,
        ...(outcome.isError ? { is_error: true } : {}),
      });
    }
    messages = [...messages, { role: "assistant", content: step.content }, { role: "user", content: results }];
  }
}
