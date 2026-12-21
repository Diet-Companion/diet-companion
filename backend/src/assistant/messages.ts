import {
  sniffMediaType,
  type ConversationProvider,
  type LabelProvider,
  type LabelValues,
  type ProductLookupProvider,
} from "@diet-companion/label-reader";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { requireOwner, sendError, type PlanRouteDeps } from "../plan.js";
import type { BackendSpendMeter } from "../spend/meter.js";
import { nextMonth } from "../spend/month.js";
import type { PlanningNotesStore } from "../planning-notes-store.js";
import { isCalendarDate } from "../targets.js";
import { todayIn } from "../today.js";
import type { DayResult } from "../totals.js";
import { oldestReadableDay, type ConversationStore, type StoredTurn } from "./conversation-store.js";
import { LOOP_DEADLINE_MS, runLoop, type After, type FailureReason, type LoopResult } from "./loop.js";
import type { MessageStore } from "./message-store.js";
import { MessageTransaction, type ShownDay, type UndoneReply } from "./message-transaction.js";
import { newDinnerState, type DinnerItem } from "./dinner.js";
import { dayTotals, dinnerBlock, plannedBlock, savedEntriesBlock, showDayBlock } from "./reply-block.js";
import { candidatesBlock, noticedCandidates, type NoticedCandidate } from "./noticed.js";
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
  /** The spend meter that warns at the warn figure (ADR-035/C-024). Absent: spend_warning is always false. */
  spend?: BackendSpendMeter;
  /** The lookup seam (CMP-003) that add_product_from_lookup reads through. Absent: the tool answers lookup.unavailable. */
  lookupProvider?: ProductLookupProvider;
  /** The label seam (CMP-003) that reads the photo of a photo message. Absent: such a message fails with assistant.unavailable. */
  labelProvider?: LabelProvider;
  /** The message transaction seam across the plan and product stores (ADR-046/C-015). */
  messages: MessageStore;
  /** The planning notes seam (REQ-023, REQ-028/AC-015): plan_options hands the notes to the model. Absent: none are sent. */
  notes?: PlanningNotesStore;
}

const FAILURE_TEXT: Record<FailureReason, string> = {
  "assistant.timeout": "The assistant took too long to answer, so nothing from your message was saved. Please try again.",
  "assistant.unavailable": "The assistant could not be reached, so nothing from your message was saved. Please try again.",
  "assistant.unusable": "The assistant could not finish your message, so nothing from it was saved. Please try again.",
  "assistant.save_failed": "Saving failed, so nothing from your message was saved. Please try again.",
};

/** The text of a body that is exactly {text} with a non-blank text; undefined means request.invalid. */
function readText(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const keys = Object.keys(body);
  const text: unknown = (body as Record<string, unknown>).text;
  if (keys.length !== 1 || typeof text !== "string" || text.trim() === "") return undefined;
  return text;
}

/** What a send's body holds: the text and at most one photo, or why it is refused (ADR-054/C-001, C-002). */
type MessageBody = { ok: true; text: string; photo: Uint8Array | undefined } | { ok: false; code: "request.invalid" | "assistant.photo_invalid" };

/**
 * The body of a send: JSON {text}, or multipart/form-data with a required non-blank text part and at most one photo part
 * (ADR-054/C-001). The photo is held in memory for the request only and never written anywhere (ADR-054/C-003). Check
 * order: body shape (request.invalid), then the photo (assistant.photo_invalid: over the limit, or a type that the
 * content does not show to be png, jpeg, gif or webp).
 */
async function readBody(request: FastifyRequest): Promise<MessageBody> {
  if (!request.isMultipart()) {
    const text = readText(request.body);
    return text === undefined ? { ok: false, code: "request.invalid" } : { ok: true, text, photo: undefined };
  }
  let text: string | undefined;
  let photo: Uint8Array | undefined;
  let shapeOk = true;
  let tooLarge = false;
  try {
    for await (const part of request.parts()) {
      if (part.type === "field") {
        if (part.fieldname !== "text" || text !== undefined || typeof part.value !== "string") shapeOk = false;
        else text = part.value;
        continue;
      }
      if (part.fieldname !== "photo" || photo !== undefined || tooLarge) {
        shapeOk = false;
        part.file.resume();
        continue;
      }
      try {
        photo = await part.toBuffer();
      } catch (error) {
        if ((error as { code?: unknown }).code !== "FST_REQ_FILE_TOO_LARGE") throw error;
        tooLarge = true;
      }
    }
  } catch {
    return { ok: false, code: "request.invalid" };
  }
  if (!shapeOk || text === undefined || text.trim() === "") return { ok: false, code: "request.invalid" };
  if (tooLarge || (photo !== undefined && sniffMediaType(photo) === undefined)) {
    return { ok: false, code: "assistant.photo_invalid" };
  }
  return { ok: true, text, photo };
}

/** The values read from a label as a data block of the Owner's turn; a value not read is shown as not read (ADR-055/C-001). */
function labelBlock(read: LabelValues): string {
  const shown = (value: string | number | null): string | number => (value === null ? "not read" : value);
  const values = {
    name: shown(read.name),
    shop: shown(read.shop),
    brand: shown(read.brand),
    calories: shown(read.calories),
    protein: shown(read.protein),
    fat: shown(read.fat),
  };
  // A read value cannot close the block: every less-than sign is escaped.
  return `<data kind="label_read">${JSON.stringify(values).replaceAll("<", "&lt;")}</data>`;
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
    // IF-001@2.8.0 (ADR-055/C-004): set only for an Owner message sent with a photo. The read values are never returned.
    ...(turn.role === "owner" && turn.photo_read != null ? { had_photo: true } : {}),
    // IF-001@2.9.0 (ADR-058/C-003): set only on a reply that refused a second memory change; absent on every other message.
    ...(turn.role === "assistant" && turn.memory_refusal != null ? { memory_refusal: turn.memory_refusal } : {}),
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

/**
 * The server's plain lines about an undo (REQ-027/AC-030 to AC-034): what was removed, put back or already gone, and the
 * name of a product removed with its reply. Worked out from the stored data after the commit, never typed by the model.
 * A failure to read a product name leaves that line out.
 */
async function undoLines(deps: PlanRouteDeps, undone: UndoneReply): Promise<string[]> {
  const lines: string[] = [];
  const removed = undone.removed.length;
  const gone = undone.alreadyGone.length;
  if (undone.changedId !== undefined) lines.push("The amount was put back to what it was before the change.");
  if (removed > 0) lines.push(`Undid the last reply: ${removed} ${removed === 1 ? "entry" : "entries"} removed.`);
  if (gone > 0) {
    lines.push(
      `${gone} ${gone === 1 ? "entry was" : "entries were"} already deleted, so ${gone === 1 ? "it was" : "they were"} left alone.`,
    );
  }
  const restored = undone.restored?.length ?? 0;
  if (restored > 0) {
    lines.push(`${restored} planned ${restored === 1 ? "entry was" : "entries were"} put back, as the last reply had removed ${restored === 1 ? "it" : "them"}.`);
  }
  const memories = undone.memoryIds?.length ?? 0;
  if (memories > 0) lines.push(`Undid the last reply: ${memories} ${memories === 1 ? "memory" : "memories"} removed.`);
  const back = undone.memoryRestoredIds?.length ?? 0;
  if (back > 0) lines.push(`Undid the last reply: ${back} ${back === 1 ? "memory" : "memories"} put back.`);
  const names: string[] = [];
  for (const id of undone.productIds) {
    try {
      const found = await deps.products.get(id);
      if (found) names.push(found.product.name);
    } catch {
      // The line is left out.
    }
  }
  if (names.length > 0) lines.push(`Removed the product ${names.join(", ")} that the last reply added.`);
  if (lines.length === 0) lines.push("There was nothing left to undo from the last reply.");
  return lines;
}

/**
 * The reply of a message: the server's lines and day totals first when entries were saved or changed (REQ-026/AC-002,
 * REQ-027/AC-028) or an undo reversed a reply (`lead` and `showBlock`), then the answers to the questions about a day
 * (`asked`, REQ-030): each asked day once, in the order asked, read after the commit so it shows the day after any save
 * of the same message, then the kept suggested dinner (REQ-030/AC-007, AC-008), then the server's plain lines about a closed or later day (REQ-026/AC-012, AC-013, AC-015), then
 * the model's own words, such as a question about an item that was not saved. The entries are committed by now, so a
 * failure to build a block sends the other parts alone. `day` is the day the entries went to.
 */
async function replyText(
  deps: PlanRouteDeps,
  day: string,
  shownIds: readonly string[],
  showBlock: boolean,
  lead: readonly string[],
  asked: readonly ShownDay[],
  suggested: readonly DinnerItem[] | undefined,
  today: string,
  notices: readonly string[],
  modelText: string,
): Promise<string> {
  const parts: string[] = [...lead];
  if (shownIds.length > 0 || showBlock) {
    try {
      parts.push((await savedEntriesBlock(deps, day, shownIds)).trim());
    } catch {
      // The model's words alone.
    }
  }
  for (const item of asked) {
    try {
      parts.push((await showDayBlock(deps, item.day, item.entries)).trim());
    } catch {
      // The model's words alone.
    }
  }
  // The kept dinner is worked out again now, so it counts what this message just saved (REQ-030/AC-008).
  if (suggested) {
    try {
      parts.push((await dinnerBlock(deps, today, suggested)).trim());
    } catch {
      // The model's words alone.
    }
  }
  parts.push(...notices, modelText);
  return parts.join("\n\n");
}

/**
 * The outcome code of a completed reply (IF-001@2.3.0 AssistantOutcome): changed, what an undo did, saved, a refusal of
 * the change or the undo, redo_unsupported, or answered. A question about the day changes nothing and is answered.
 */
function replyOutcome(tx: MessageTransaction): string {
  if (tx.changedId !== undefined) return "changed";
  if (tx.undone !== undefined) return tx.undone.outcome;
  if (tx.plannedIds.length > 0) return "planned";
  if (tx.adjustOutcome !== undefined) return tx.adjustOutcome;
  if (tx.savedIds.length > 0 || tx.savedProductIds.length > 0) return "saved";
  if (tx.undoRefusal !== undefined) return tx.undoRefusal;
  if (tx.changeRefusal !== undefined) return tx.changeRefusal;
  if (tx.planOutcome !== undefined) return tx.planOutcome;
  return tx.redoRefused ? "redo_unsupported" : "answered";
}

/**
 * The month to mark warned, or undefined when no warning is due: the month total, with every feature's calls and this
 * message's own, is at or above the warn figure and the month is not warned yet (ADR-035/C-024, REQ-029/AC-049).
 * A meter fault never fails an answered message.
 */
async function warningMonth(spend: BackendSpendMeter): Promise<string | undefined> {
  try {
    const month = await spend.currentMonth();
    if ((await spend.monthTotalMicroUsd()) < spend.warnMicroUsd) return undefined;
    return (await spend.warnedFor(month)) ? undefined : month;
  } catch {
    return undefined;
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
    const oldest = oldestReadableDay(todayIn(clock(), deps.timeZone));
    const days = await deps.conversations.listDays();
    return reply.code(200).send({ items: days.filter((item) => item.date >= oldest) });
  });

  // deleteAssistantHistory: every conversation, today's included. Memories, entries and products stay (ADR-043/C-004).
  app.delete("/assistant/conversations", async (request, reply) => {
    if (!(await requireOwner(deps, request))) {
      return sendError(request, reply, 401, "auth.required", "No valid Owner session.");
    }
    await deps.conversations.deleteAll();
    return reply.code(204).send();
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
    // A day past the window is refused like an unknown day, and never deleted by this read (ADR-043/C-003, REQ-033/AC-027).
    const expired = date < oldestReadableDay(todayIn(clock(), deps.timeZone));
    const turns = expired ? [] : await deps.conversations.turnsOf(date);
    if (turns.length === 0) {
      return sendError(request, reply, 404, "assistant.conversation_not_found", "No conversation is stored for this day.");
    }
    return reply.code(200).send({ date, messages: turns.map(toMessage) });
  });

  app.post("/assistant/messages", async (request, reply) => {
    if (!(await requireOwner(deps, request))) {
      return sendError(request, reply, 401, "auth.required", "No valid Owner session.");
    }
    const body = await readBody(request);
    if (!body.ok) {
      return body.code === "assistant.photo_invalid"
        ? sendError(
            request,
            reply,
            400,
            "assistant.photo_invalid",
            "The photo is over 15 MiB or is not a png, jpeg, gif or webp image, so nothing was saved.",
          )
        : sendError(
            request,
            reply,
            400,
            "request.invalid",
            "The body needs a text that is not blank, and at most one photo, and nothing else.",
          );
    }
    const { text, photo } = body;
    const header = request.headers["x-run-id"];
    const runId = typeof header === "string" ? header : undefined;
    const logOutcome = (code: string): void => deps.log(`assistant run_id=${safeToken(runId) ?? "none"} outcome=${code}`);
    const fail = (reason: FailureReason) => {
      logOutcome(reason);
      return sendError(request, reply, 502, "assistant.failed", FAILURE_TEXT[reason], {
        outcome: "failed",
        failure_reason: reason,
      });
    };
    const provider = deps.provider;
    if (!provider) return fail("assistant.unavailable");

    // The time of receipt and today come from the clock once (ADR-044/C-005, ADR-016).
    const receivedAt = clock();
    const today = todayIn(receivedAt, deps.timeZone);
    const spend = deps.spend;
    // The spend stop (R-034, ADR-035/C-022): 429, outcome limit_reached, the first day of next month in the setting zone.
    const limitReached = async () => {
      logOutcome("limit_reached");
      const month = spend ? await spend.currentMonth() : today.slice(0, 7);
      const endDate = `${nextMonth(month)}-01`;
      return sendError(
        request,
        reply,
        429,
        "assistant.limit_reached",
        `The model spend limit for this month is reached, so nothing from your message was saved. The assistant is available again on ${endDate}.`,
        { outcome: "limit_reached", end_date: endDate },
      );
    };
    // Only a send deletes conversations past the window, first, in its own short transaction. A failure of the purge
    // never fails the message and is logged as an outcome code only (ADR-043/C-003, REQ-033/AC-028).
    try {
      await deps.conversations.deleteBefore(oldestReadableDay(today));
    } catch {
      logOutcome("history_purge_failed");
    }
    const earlier = await deps.conversations.turnsOf(today);
    // A photo message's read values go back to the model, as data, with the turn that carried the photo (ADR-055/C-003).
    const history = earlier.map((turn) => ({
      role: turn.role === "owner" ? "user" : "assistant",
      content: turn.photo_read != null && turn.role === "owner" ? `${turn.text}\n\n${turn.photo_read}` : turn.text,
    }));
    // The photo is read once, before the loop, with no retry; the time left of the 60 seconds is the deadline. It is held
    // in memory for this request only and dropped after the read: it is in no model request of the loop (ADR-055/C-001).
    let labelRead: LabelValues | undefined;
    if (photo !== undefined) {
      try {
        if (!deps.labelProvider) throw new Error("no label provider");
        const left = LOOP_DEADLINE_MS - (clock().getTime() - receivedAt.getTime());
        if (left <= 0) return fail("assistant.timeout");
        labelRead = await deps.labelProvider.readLabel(photo, runId, left);
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (code === "provider.budget_stopped") return limitReached();
        return fail(code === "provider.timeout" ? "assistant.timeout" : "assistant.unavailable");
      }
    }
    const photoRead = labelRead === undefined ? undefined : labelBlock(labelRead);
    const tx = new MessageTransaction(deps.messages, today, receivedAt);
    // The replies of today's conversation, oldest first: the only ones an undo may reverse (ADR-034/C-015, REQ-027/AC-017).
    tx.undoReplyIds = earlier.filter((turn) => turn.role === "assistant").map((turn) => turn.id);
    // The dinner suggestions this message checked; nothing of them is stored (REQ-030/AC-007).
    const dinner = newDinnerState();
    // The patterns seen on at least 3 separate days, counted by the server and offered to the model as data with the
    // Owner's message (ADR-036/C-004). A failed scan offers none; the stored message text stays the Owner's own.
    let noticed: NoticedCandidate[] = [];
    try {
      noticed = await noticedCandidates(
        deps.plans,
        await deps.messages.listMemories(),
        today,
        await deps.messages.listDismissedPatterns(),
      );
    } catch {
      noticed = [];
    }
    const offered = candidatesBlock(noticed);
    const withPhoto = photoRead === undefined ? text : `${text}\n\n${photoRead}`;
    const modelText = offered === "" ? withPhoto : `${withPhoto}\n\n${offered}`;
    let result: LoopResult;
    let warnMonth: string | undefined;
    // The ids of the Owner message and the reply, reserved only when this message wrote something (ADR-034/C-014).
    let reserved: { owner: string; reply: string } | undefined;
    try {
      const loop = await runLoop(
        {
          provider,
          clock,
          after: deps.after,
          maxToolCalls: deps.maxToolCalls,
          runId,
          runTool: (name, input) =>
            runTool(
              { deps, tx, lookup: deps.lookupProvider, runId, dinner, notes: deps.notes, noticed, ...(labelRead ? { labelRead } : {}) },
              name,
              input,
            ),
        },
        history,
        modelText,
        receivedAt,
      );
      // The warning check is read-only and runs before the commit; the month is marked after it (ADR-035/C-024).
      if (loop.ok && spend) warnMonth = await warningMonth(spend);
      // The undo rows go in with the reply's id before the commit, so they commit or roll back with the writes.
      let toFinish: LoopResult = loop;
      if (loop.ok && tx.needsReplyId()) {
        try {
          reserved = deps.conversations.reserveIds();
          await tx.flushUndo(reserved.reply);
        } catch {
          toFinish = { ok: false, reason: "assistant.save_failed" };
        }
      }
      result = await finish(tx, toFinish);
    } catch (error) {
      await tx.rollback();
      throw error;
    }
    if (!result.ok) {
      const reason = result.reason;
      return reason === "limit_reached" ? limitReached() : fail(reason);
    }

    // After the commit, in their own step: the Owner message and the completed reply (ADR-034/C-013).
    // The entries went to one day, today unless the message named an earlier one (REQ-026/AC-014).
    // An undo works on the day of the reply it reversed, or points to that day when it is closed (REQ-027/AC-018).
    const outcome = replyOutcome(tx);
    const noFit = outcome === "no_plan_fits" ? tx.planReason : undefined;
    const loggedDay = tx.entryDay ?? today;
    const undone = tx.undone;
    const changedId = tx.changedId ?? undone?.changedId;
    const undonePlan = undone?.entryKind === "plan";
    const undoShown = undone !== undefined && !undonePlan && (undone.removed.length > 0 || undone.changedId !== undefined);
    const pointsToLog =
      changedId !== undefined ||
      tx.savedIds.length > 0 ||
      tx.changeRefusal === "day_closed" ||
      tx.undoRefusal === "day_closed" ||
      (undone?.day !== undefined && !undonePlan);
    const planned = tx.plannedIds.length > 0;
    // An adjustment saved by adjust_plan (REQ-028/AC-027, AC-029) points to the plan screen like a plan does.
    const adjusted = tx.adjustOutcome !== undefined;
    // A closed today that planning refused points to its plan screen (REQ-028/AC-039).
    const planRefusedClosed = tx.planOutcome === "day_closed" && outcome === "day_closed";
    const screenRef = pointsToLog
      ? `log:${loggedDay}`
      : planned || adjusted || undonePlan || planRefusedClosed
        ? `plan:${undone?.day ?? tx.planDay ?? today}`
        : null;
    const lead = undone ? await undoLines(deps, undone) : [];
    // The server's line for each memory this message saved, from the stored text and never the model's words (REQ-032/AC-001).
    // A pattern the server counted says 'Noticed:' instead (REQ-032/AC-003).
    for (const memory of tx.savedMemories) lead.push(`${memory.origin === "noticed" ? "Noticed" : "Remembered"}: ${memory.text}`);
    // memory_outcome and the memory ids come from the tools' results (ADR-050/C-004).
    // A replace says which memory it replaced, from the stored texts (REQ-032/AC-006).
    for (const { saved, old } of tx.replacedMemories) lead.push(`Replaced the memory "${old.text}" with "${saved.text}".`);
    const savedMemoryIds = [...tx.savedMemories, ...tx.replacedMemories.map((item) => item.saved)].map((memory) => memory.id);
    const removedMemoryIds = [
      ...(undone?.memoryIds ?? []),
      ...tx.replacedMemories.map((item) => item.old.id),
      ...tx.forgotten.map((memory) => memory.id),
    ];
    const askedMemoryIds = tx.askedMemoryIds ?? [];
    // 'Forget that' says which memory it deleted, or that there was none (REQ-032/AC-013, AC-014), from the stored text.
    for (const memory of tx.forgotten) lead.push(`Forgot the memory: ${memory.text}`);
    // A newest reply that only used memories: nothing is deleted. The server names the ones that still exist, in their
    // current text, and says where to delete one (REQ-032/AC-019, decision on #570).
    if (tx.onlyUsed.length > 0) {
      lead.push(
        `Nothing was deleted: the last reply saved no memory. It used ${tx.onlyUsed.map((memory) => `"${memory.text}"`).join(" and ")}. You can delete one on the memory page.`,
      );
    }
    if (tx.nothingToForget) lead.push("There is no memory to forget.");
    // The Owner's answer to a question about a planning note: nothing is saved and the note stays as it is (REQ-032/AC-016, AC-018).
    if (tx.noteAnswer === "change_advised") {
      lead.push("Nothing was saved and your planning note is unchanged. To keep the new fact, change the note on the notes screen first; once it is changed, tell me the fact again and I will remember it.");
    }
    if (tx.noteAnswer === "kept") lead.push("Nothing was saved and your planning note is unchanged.");
    // A question about a memory to drop at the limit, or about a planning note, names none in asked_memory_ids (ADR-050/C-004).
    const memoryOutcome =
      askedMemoryIds.length > 0
        ? "asked_memory_conflict"
        : tx.askedNote
          ? "asked_note_conflict"
          : tx.noteAnswer === "change_advised"
            ? "note_change_advised"
            : tx.noteAnswer === "kept"
              ? "note_kept"
              : tx.askedLimit
                ? "asked_memory_limit"
                : tx.replacedMemories.length > 0
                  ? "replaced"
                  : tx.forgotten.length > 0
                    ? "forgotten"
                    : tx.onlyUsed.length > 0
                      ? "only_used_memories"
                      : tx.nothingToForget
                      ? "nothing_to_forget"
                      : tx.savedMemories.some((memory) => memory.origin === "stated")
                        ? "stated_saved"
                        : tx.savedMemories.length > 0
                          ? "noticed_saved"
                          : null;
    // A plan's lines and totals are worked out from the stored entries after the commit (REQ-028/AC-022). A failure to
    // read them leaves the block out and the model's words alone.
    let plannedTotals: DayResult | null = null;
    if (planned) {
      try {
        const block = await plannedBlock(deps, tx.planDay ?? today, tx.plannedIds);
        lead.push(block.text);
        plannedTotals = block.result;
      } catch {
        plannedTotals = null;
      }
    }
    // The plan after an adjustment: the entries it saved and the totals against the ranges, so a nutrient outside its range
    // shows how far (REQ-028/AC-027, AC-029, R-012).
    if (adjusted) {
      try {
        const planDay = tx.planDay ?? today;
        const block = await plannedBlock(deps, planDay, tx.adjustedIds, `Adjusted plan for ${planDay}, entries saved:`);
        lead.push(block.text);
        plannedTotals = block.result;
      } catch {
        plannedTotals = null;
      }
    }
    // A question about a day is answered from the stored data, read now, after the commit (REQ-030).
    const answer = await replyText(
      deps,
      loggedDay,
      changedId !== undefined ? [changedId] : tx.savedIds,
      undoShown,
      lead,
      tx.shownDays,
      dinner.best?.items,
      today,
      tx.notices,
      result.text,
    );
    let totals: DayResult | null = plannedTotals;
    if (changedId !== undefined || undoShown) {
      try {
        totals = await dayTotals(deps, loggedDay);
      } catch {
        totals = null;
      }
    }
    const stored = await deps.conversations.append(
      today,
      { text, at: receivedAt, id: reserved?.owner, ...(photoRead === undefined ? {} : { photo_read: photoRead }) },
      {
        text: answer,
        outcome,
        screen_ref: screenRef,
        at: clock(),
        id: reserved?.reply,
        ...(tx.memoryRefusal === undefined ? {} : { memory_refusal: tx.memoryRefusal }),
      },
    );
    // Only an answered, stored reply marks the month warned, so a failed message never does.
    let spendWarning = false;
    if (spend && warnMonth !== undefined) {
      try {
        await spend.markWarned(warnMonth);
        spendWarning = true;
      } catch {
        spendWarning = false;
      }
    }
    logOutcome(outcome);
    return reply.code(200).send({
      outcome,
      text: answer,
      date: today,
      reply_number: stored.replyNumber,
      spend_warning: spendWarning,
      screen_ref: screenRef,
      changed_entry_id: changedId ?? null,
      removed_entry_ids: undone?.removed ?? [],
      already_gone_entry_ids: undone?.alreadyGone ?? [],
      saved_entry_ids: planned ? tx.plannedIds : adjusted ? tx.adjustedIds : tx.savedIds,
      totals,
      // Set only for no_plan_fits, copied from the plan tool's result and never from the model's text (ADR-048/C-001, C-002).
      reason: noFit?.reason ?? null,
      reason_nutrient: noFit?.nutrient ?? null,
      suggestion: noFit?.suggestion ?? null,
      // IF-001@2.6.0 (ADR-050/C-003): what the reply did about memories, beside the entry outcome.
      memory_outcome: memoryOutcome,
      saved_memory_ids: savedMemoryIds,
      removed_memory_ids: removedMemoryIds,
      asked_memory_ids: askedMemoryIds,
      // IF-001@2.7.0 (ADR-052/C-007): the memories this reply used; on the used-only refusal, the ones it names.
      used_memory_ids: tx.usedMemoryIds,
      // IF-001@2.9.0 (ADR-058/C-002): why a second memory change was refused, set by the server and never by the model's text.
      memory_refusal: tx.memoryRefusal ?? null,
    });
  });
}
