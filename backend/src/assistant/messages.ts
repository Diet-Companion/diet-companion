import type { ConversationProvider } from "@diet-companion/label-reader";
import type { FastifyInstance } from "fastify";
import { requireOwner, sendError, type PlanRouteDeps } from "../plan.js";
import type { AppSpendMeter } from "../spend/meter.js";
import { isCalendarDate } from "../targets.js";
import { todayIn } from "../today.js";
import type { ConversationStore, StoredTurn } from "./conversation-store.js";
import { runLoop, type After, type FailureReason, type LoopResult } from "./loop.js";
import { MessageTransaction } from "./message-transaction.js";
import { runTool } from "./tools.js";

/** Dependencies of the assistant operations (CMP-002, IF-001@2.3.0). */
export interface AssistantRouteDeps extends PlanRouteDeps {
  /** The conversation seam (ADR-044/C-008). Absent: a message fails with assistant.unavailable. */
  provider?: ConversationProvider;
  conversations: ConversationStore;
  after: After;
  /** The tool-call cap of one message (ADR-044/C-004). */
  maxToolCalls: number;
  /** Receives log lines holding the run id and an outcome code only (ADR-044/C-007). */
  log: (message: string) => void;
  /** The spend meter: the end date of a stop and the once-a-month warning (ADR-035/C-022, C-024). */
  spend: AppSpendMeter;
}

/** The reasons of a failed message. A budget stop is not one of them: it answers limit_reached. */
type FailedReason = Exclude<FailureReason, "assistant.budget_stopped">;

const FAILURE_TEXT: Record<FailedReason, string> = {
  "assistant.timeout": "The assistant took too long to answer, so nothing from your message was saved. Please try again.",
  "assistant.unavailable": "The assistant could not be reached, so nothing from your message was saved. Please try again.",
  "assistant.unusable": "The assistant could not finish your message, so nothing from it was saved. Please try again.",
  "assistant.save_failed": "Saving failed, so nothing from your message was saved. Please try again.",
};

const LIMIT_TEXT =
  "The assistant has reached this month's model limit, so nothing from your message was saved. It works again from the first day of next month.";

/** The text of a body that is exactly {text} with a non-blank text; undefined means request.invalid. */
function readText(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const keys = Object.keys(body);
  const text: unknown = (body as Record<string, unknown>).text;
  if (keys.length !== 1 || typeof text !== "string" || text.trim() === "") return undefined;
  return text;
}

function safeToken(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : undefined;
}

/** One message of AssistantConversation (IF-001@2.3.0 AssistantMessage). */
function toMessage(turn: StoredTurn) {
  return {
    id: turn.id,
    role: turn.role,
    text: turn.text,
    created_at: turn.created_at.toISOString(),
    outcome: turn.outcome,
    screen_ref: turn.screen_ref,
  };
}

/** Commits after a usable final answer and rolls back on anything else. A commit that throws is a save failure. */
async function finish(tx: MessageTransaction, result: LoopResult): Promise<LoopResult> {
  if (!result.ok) {
    await tx.rollback();
    return result;
  }
  try {
    await tx.commit();
    return result;
  } catch {
    return { ok: false, reason: "assistant.save_failed" };
  }
}

/** IF-001@2.3.0 sendAssistantMessage and the two history reads. Check order of a send: owner, body, then the message. */
export function registerAssistantRoutes(app: FastifyInstance, deps: AssistantRouteDeps): void {
  const clock = deps.clock ?? ((): Date => new Date());

  // listAssistantConversations: every stored day, newest first. Never deletes (ADR-043/C-002).
  app.get("/assistant/conversations", async (request, reply) => {
    if (!(await requireOwner(deps, request))) {
      return sendError(request, reply, 401, "auth.required", "No valid Owner session.");
    }
    return reply.code(200).send({ items: await deps.conversations.listDays() });
  });

  // getAssistantConversation: one day's messages in order. Never deletes (ADR-043/C-002).
  app.get<{ Params: { date: string } }>("/assistant/conversations/:date", async (request, reply) => {
    if (!(await requireOwner(deps, request))) {
      return sendError(request, reply, 401, "auth.required", "No valid Owner session.");
    }
    const date = request.params.date;
    if (!isCalendarDate(date)) {
      return sendError(request, reply, 400, "request.invalid", "The date must be a valid calendar date, YYYY-MM-DD.");
    }
    const turns = await deps.conversations.turnsOf(date);
    if (turns.length === 0) {
      return sendError(request, reply, 404, "assistant.conversation_not_found", "No conversation is stored for this day.");
    }
    return reply.code(200).send({ date, messages: turns.map(toMessage) });
  });

  app.post("/assistant/messages", async (request, reply) => {
    if (!(await requireOwner(deps, request))) {
      return sendError(request, reply, 401, "auth.required", "No valid Owner session.");
    }
    const text = readText(request.body);
    if (text === undefined) {
      return sendError(request, reply, 400, "request.invalid", "The body needs a text that is not blank, and nothing else.");
    }
    const header = request.headers["x-run-id"];
    const runId = typeof header === "string" ? header : undefined;
    const logOutcome = (code: string): void => deps.log(`assistant run_id=${safeToken(runId) ?? "none"} outcome=${code}`);
    const fail = (reason: FailedReason) => {
      logOutcome(reason);
      return sendError(request, reply, 502, "assistant.failed", FAILURE_TEXT[reason], {
        outcome: "failed",
        failure_reason: reason,
      });
    };
    // The meter refused a call, before the first or on a later turn: nothing was saved and nothing is stored (R-034).
    const limitReached = async () => {
      logOutcome("limit_reached");
      return sendError(request, reply, 429, "assistant.limit_reached", LIMIT_TEXT, {
        outcome: "limit_reached",
        end_date: await deps.spend.endDate(),
      });
    };
    const provider = deps.provider;
    if (!provider) return fail("assistant.unavailable");

    // The time of receipt and today come from the clock once (ADR-044/C-005, ADR-016).
    const receivedAt = clock();
    const today = todayIn(receivedAt, deps.timeZone);
    const earlier = await deps.conversations.turnsOf(today);
    const history = earlier.map((turn) => ({ role: turn.role === "owner" ? "user" : "assistant", content: turn.text }));
    const tx = new MessageTransaction(deps.plans, today, receivedAt);
    let result: LoopResult;
    try {
      const loop = await runLoop(
        {
          provider,
          clock,
          after: deps.after,
          maxToolCalls: deps.maxToolCalls,
          runId,
          runTool: (name, input) => runTool({ deps, tx }, name, input),
        },
        history,
        text,
        receivedAt,
      );
      result = await finish(tx, loop);
    } catch (error) {
      await tx.rollback();
      throw error;
    }
    if (!result.ok) {
      const reason = result.reason;
      return reason === "assistant.budget_stopped" ? limitReached() : fail(reason);
    }

    // The warning check, right after the commit: it counts this message's own calls, sets warned_month once a month and
    // never runs for a failed or limit_reached message (ADR-035/C-024). A spend store error leaves the reply unwarned.
    let spendWarning = false;
    try {
      spendWarning = await deps.spend.warnIfDue();
    } catch {
      spendWarning = false;
    }

    // After the commit, in their own step: the Owner message and the completed reply (ADR-034/C-013).
    const outcome = tx.savedIds.length > 0 ? "saved" : "answered";
    const screenRef = outcome === "saved" ? `log:${today}` : null;
    const stored = await deps.conversations.append(
      today,
      { text, at: receivedAt },
      { text: result.text, outcome, screen_ref: screenRef, at: clock() },
    );
    logOutcome(outcome);
    return reply.code(200).send({
      outcome,
      text: result.text,
      date: today,
      reply_number: stored.replyNumber,
      spend_warning: spendWarning,
      screen_ref: screenRef,
      changed_entry_id: null,
      removed_entry_ids: [],
      already_gone_entry_ids: [],
      saved_entry_ids: tx.savedIds,
      totals: null,
    });
  });
}
