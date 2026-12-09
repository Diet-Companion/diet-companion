import type pg from "pg";
import type { ShopOrderRow } from "./shopping-list.js";

/** The shops in the order they were added, oldest first (ADR-027/C-006). Read only; products.ts and postgres-store.ts write it. */
export async function readShopOrder(pool: pg.Pool): Promise<ShopOrderRow[]> {
  const result = await pool.query<ShopOrderRow>("SELECT shop_key, shop FROM shop_order ORDER BY added_seq");
  return result.rows;
}
