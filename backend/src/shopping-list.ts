import { PRODUCT_TYPES, normaliseKey, type ProductType } from "./products.js";

/** One row of shop_order: the normalised shop and the shop as first written, in the order the shops were added (ADR-027/C-006). */
export interface ShopOrderRow {
  shop_key: string;
  shop: string;
}

/** What the list needs of an entry: its id and its product's name, shop and type. */
export interface ListableEntry {
  id: string;
  product: { name: string; shop: string; type: ProductType | null };
}

/** IF-001@2.1.0 ShoppingGroup. */
export interface ShoppingGroupResponse<E> {
  shop: string;
  position: number;
  items: E[];
}

/** IF-001@2.1.0 ShoppingList. */
export interface ShoppingListResponse<E> {
  plan_id: string;
  starts_on: string;
  ends_on: string;
  ended: boolean;
  groups: ShoppingGroupResponse<E>[];
}

/** The shops that always come first, in this order (R-025). */
const FIXED_SHOPS: readonly string[] = ["conad", "eurospin", "lidl"];
/** The shop that always comes last (R-025). */
const ANY_SHOP = "любой";

type Rank = [group: number, index: number, key: string];

/**
 * Where a shop goes: the fixed shops, then the new shops by the order they were added (R-026), then a shop missing
 * from shop_order by its normalised name, then 'любой' (R-025).
 */
function rankOfShop(key: string, added: ReadonlyMap<string, number>): Rank {
  const fixed = FIXED_SHOPS.indexOf(key);
  if (fixed >= 0) return [0, fixed, key];
  if (key === ANY_SHOP) return [3, 0, key];
  const seq = added.get(key);
  return seq === undefined ? [2, 0, key] : [1, seq, key];
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareRanks(a: Rank, b: Rank): number {
  return a[0] - b[0] || a[1] - b[1] || compareText(a[2], b[2]);
}

/** A product with no type counts as other (REQ-019/AC-008). PRODUCT_TYPES is in the order of R-025. */
function typeRank(type: ProductType | null): number {
  return PRODUCT_TYPES.indexOf(type ?? "other");
}

/** By type, then by name ignoring letter case (REQ-019/AC-010), then by entry id. */
function compareEntries(a: ListableEntry, b: ListableEntry): number {
  return (
    typeRank(a.product.type) - typeRank(b.product.type) ||
    compareText(a.product.name.toLowerCase(), b.product.name.toLowerCase()) ||
    compareText(a.id, b.id)
  );
}

/**
 * IF-001@2.1.0 ShoppingList from a plan answer. One group per shop, shops compared as R-003 does. Each entry stays in
 * its own product's shop (REQ-019/AC-007). `shopOrder` holds the shops in the order they were added.
 */
export function buildShoppingList<E extends ListableEntry>(
  plan: { id: string; starts_on: string; ends_on: string; ended: boolean; entries: E[] },
  shopOrder: readonly ShopOrderRow[],
): ShoppingListResponse<E> {
  const added = new Map<string, number>();
  shopOrder.forEach((row, index) => {
    const key = normaliseKey(row.shop_key);
    if (!added.has(key)) added.set(key, index);
  });
  const byShop = new Map<string, E[]>();
  for (const entry of plan.entries) {
    const key = normaliseKey(entry.product.shop);
    const items = byShop.get(key);
    if (items) items.push(entry);
    else byShop.set(key, [entry]);
  }
  const groups = [...byShop.entries()]
    .map(([key, items]) => ({ rank: rankOfShop(key, added), items: [...items].sort(compareEntries) }))
    .sort((a, b) => compareRanks(a.rank, b.rank))
    .map(({ items }, position) => ({ shop: items[0]?.product.shop ?? "", position, items }));
  return { plan_id: plan.id, starts_on: plan.starts_on, ends_on: plan.ends_on, ended: plan.ended, groups };
}
