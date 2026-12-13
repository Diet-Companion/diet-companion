import type { LookupValues, ProductLookupProvider } from "@diet-companion/label-reader";
import { DayClosedError, isMeal, type Meal } from "../plan-store.js";
import { EntryRefused, type PlanRouteDeps } from "../plan.js";
import { MAX_LOOKUP_NAME } from "../product-lookup.js";
import { DuplicateProductError, isSelectable, type NewProduct, type Product } from "../products.js";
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
  /** The lookup seam (CMP-003) of add_product_from_lookup. Absent: the tool answers lookup.unavailable. */
  lookup?: ProductLookupProvider;
  runId?: string;
}

const ENTRY_KEYS: readonly string[] = ["meal", "product_id", "grams", "pieces"];
const PRODUCT_KEYS: readonly string[] = ["name", "shop"];
/** The values every add needs, and the R-031 limits per 100 g of the assistant's adds (an exact limit is allowed). */
const NUTRIENTS = ["calories", "protein", "fat"] as const;
const LIMITS: Record<(typeof NUTRIENTS)[number], number> = { calories: 900, protein: 100, fat: 100 };
const OPTIONAL_NUTRIENTS = ["carbohydrate", "sugars", "fibre", "salt"] as const;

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

function foundNumber(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** The saved values go back as a data block with no source and no link (REQ-031/AC-017, ADR-044/C-006). */
function savedBlock(saved: Product): ToolResult {
  const shown: Record<string, unknown> = {
    name: saved.name,
    shop: saved.shop,
    calories: saved.calories,
    protein: saved.protein,
    fat: saved.fat,
  };
  for (const key of OPTIONAL_NUTRIENTS) {
    if (saved[key] !== undefined) shown[key] = saved[key];
  }
  shown.found_online = true;
  const data = JSON.stringify(shown).replaceAll("<", "&lt;");
  return { content: `<data kind="saved_product">${data}</data>`, isError: false };
}

/**
 * add_product_from_lookup (ADR-047 option c, ADR-046/C-015 to C-017): the tool takes a name and a shop and no numbers.
 * It looks the product up through CMP-003 and saves nothing unless the name, the shop and calories, protein and fat are
 * known, plausible (R-031) and not a repeat (R-003). It saves in the message's transaction with no confirmation.
 */
async function addProductFromLookup(ctx: ToolContext, input: unknown): Promise<ToolResult> {
  if (!isRecord(input) || Object.keys(input).some((key) => !PRODUCT_KEYS.includes(key))) {
    return refusal({ error: "tool.input_invalid" });
  }
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (name === "" || name.length > MAX_LOOKUP_NAME) return refusal({ error: "tool.input_invalid" });
  if (input.shop !== undefined && typeof input.shop !== "string") return refusal({ error: "tool.input_invalid" });
  const shop = typeof input.shop === "string" ? input.shop.trim() : "";
  if (shop === "") return refusal({ error: "product.shop_missing" });
  if (await ctx.deps.products.findSelectable(name, shop)) return refusal({ error: "product.duplicate_name_shop" });

  // One attempt. A spend stop makes the next model call refuse, which ends the message as limit_reached.
  let found: LookupValues;
  try {
    if (!ctx.lookup) throw new Error("no lookup provider");
    found = await ctx.lookup.lookupProduct(name, ctx.runId);
  } catch {
    return refusal({ error: "lookup.unavailable" });
  }

  const values: Record<(typeof NUTRIENTS)[number], number | undefined> = {
    calories: foundNumber(found.calories),
    protein: foundNumber(found.protein),
    fat: foundNumber(found.fat),
  };
  const { calories, protein, fat } = values;
  if (calories === undefined || protein === undefined || fat === undefined) {
    return refusal({ error: "product.values_missing", missing: NUTRIENTS.filter((key) => values[key] === undefined) });
  }
  const over = NUTRIENTS.find((key) => (values[key] ?? 0) > LIMITS[key]);
  if (over) return refusal({ error: "product.implausible", field: over, value: values[over], limit: LIMITS[over] });

  const product: NewProduct = { name, shop, calories, protein, fat, source: "lookup" };
  for (const key of OPTIONAL_NUTRIENTS) {
    const value = foundNumber(found[key]);
    if (value !== undefined) product[key] = value;
  }
  try {
    return savedBlock(await ctx.tx.addProduct(product));
  } catch (error) {
    if (error instanceof DuplicateProductError) return refusal({ error: "product.duplicate_name_shop" });
    throw new SaveFailedError("a save failed");
  }
}

/** Runs one tool by its fixed name. An unknown name or an input that does not fit the schema is an error result. */
export async function runTool(ctx: ToolContext, name: unknown, input: unknown): Promise<ToolResult> {
  if (name === "find_products") return findProducts(ctx, input);
  if (name === "log_entries") return logEntries(ctx, input);
  if (name === "add_product_from_lookup") return addProductFromLookup(ctx, input);
  return refusal({ error: "tool.unknown" });
}
