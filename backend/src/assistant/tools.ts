import { DayClosedError, isMeal, type Meal } from "../plan-store.js";
import { EntryRefused, type PlanRouteDeps } from "../plan.js";
import { isSelectable } from "../products.js";
import type { MessageTransaction } from "./message-transaction.js";

/** A save threw something other than a refusal: the message ends as assistant.save_failed. */
export class SaveFailedError extends Error {}

/** What goes back to the model: the tool_result content, and whether it is an error. */
export interface ToolResult {
  content: string;
  isError: boolean;
}

export interface ToolContext {
  deps: PlanRouteDeps;
  tx: MessageTransaction;
}

const ENTRY_KEYS: readonly string[] = ["meal", "product_id", "grams", "pieces"];

const result = (value: unknown): ToolResult => ({ content: JSON.stringify(value), isError: false });
const refusal = (value: unknown): ToolResult => ({ content: JSON.stringify(value), isError: true });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The entries of a log_entries input when it fits the tool's schema, else undefined. */
function readEntries(input: unknown): Array<{ meal: Meal; body: Record<string, unknown> }> | undefined {
  if (!isRecord(input) || Object.keys(input).some((key) => key !== "entries")) return undefined;
  const raw = input.entries;
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: Array<{ meal: Meal; body: Record<string, unknown> }> = [];
  for (const item of raw as unknown[]) {
    if (!isRecord(item) || Object.keys(item).some((key) => !ENTRY_KEYS.includes(key))) return undefined;
    const meal: unknown = item.meal;
    if (!isMeal(meal) || typeof item.product_id !== "string") return undefined;
    if (item.grams !== undefined && typeof item.grams !== "number") return undefined;
    if (item.pieces !== undefined && typeof item.pieces !== "number") return undefined;
    out.push({ meal, body: item });
  }
  return out;
}

/** find_products (read only): the names go to the model inside a delimited data block (ADR-044/C-006). */
async function findProducts(ctx: ToolContext, input: unknown): Promise<ToolResult> {
  const query: unknown = isRecord(input) && Object.keys(input).length === 1 ? input.query : undefined;
  if (typeof query !== "string" || query.trim() === "") return refusal({ error: "tool.input_invalid" });
  const needle = query.trim().toLowerCase();
  const records = [
    ...(await ctx.deps.products.listByState("selectable")),
    ...(await ctx.deps.products.listByState("deleted")),
  ];
  const found = records
    .filter((record) => record.product.name.toLowerCase().includes(needle))
    .map((record) => ({
      id: record.product.id,
      name: record.product.name,
      shop: record.product.shop,
      selectable: isSelectable(record.state),
    }));
  // A name cannot close the block: every less-than sign is escaped.
  const data = JSON.stringify(found).replaceAll("<", "&lt;");
  return { content: `<data kind="products">${data}</data>`, isError: false };
}

/**
 * log_entries: each entry goes through addEntryWork inside the message transaction (ADR-044/C-002). A refused entry is
 * reported with its code and the others are still tried; a closed today refuses the call. Any other failure is a save
 * failure and ends the message.
 */
async function logEntries(ctx: ToolContext, input: unknown): Promise<ToolResult> {
  const entries = readEntries(input);
  if (!entries) return refusal({ error: "tool.input_invalid" });
  const results: unknown[] = [];
  let refused = false;
  for (const [index, entry] of entries.entries()) {
    try {
      const saved = await ctx.tx.addEntry(ctx.deps, entry.body, entry.meal);
      results.push({ index, saved_entry_id: saved.id });
    } catch (error) {
      if (error instanceof DayClosedError) return refusal({ error: "day.closed" });
      if (!(error instanceof EntryRefused)) throw new SaveFailedError("a save failed");
      refused = true;
      results.push({ index, error: "entry.invalid", reasons: error.reasons });
    }
  }
  return refused ? refusal({ results }) : result({ results });
}

/** Runs one tool by its fixed name. An unknown name or an input that does not fit the schema is an error result. */
export async function runTool(ctx: ToolContext, name: unknown, input: unknown): Promise<ToolResult> {
  if (name === "find_products") return findProducts(ctx, input);
  if (name === "log_entries") return logEntries(ctx, input);
  return refusal({ error: "tool.unknown" });
}
