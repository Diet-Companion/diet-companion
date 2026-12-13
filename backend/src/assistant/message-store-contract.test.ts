import { describe, expect, it } from "vitest";
import { InMemoryPlanStore } from "../in-memory-plan-store.js";
import { DayClosedError, type NewStoredEntry } from "../plan-store.js";
import { InMemoryProductStore, type NewProduct } from "../products.js";
import { InMemoryMessageStore } from "./in-memory-message-store.js";
import type { MessageStore } from "./message-store.js";

export const DAY = "2026-12-10";
export const AT = new Date("2026-12-10T11:00:00.000Z");

/** A made-up product. */
export const CONTRACT_PRODUCT: NewProduct = {
  name: "Corn flakes",
  shop: "Shop Alpha",
  calories: 370,
  protein: 7,
  fat: 1,
  source: "lookup",
};

/** What a store holds after a run, read outside the handle. */
export interface Snapshot {
  products: string[];
  marked: string[];
  shops: string[];
  entries: number;
}

export interface ContractFixture {
  store: MessageStore;
  /** Closes the day by the store's own means. */
  closeDay(day: string): Promise<void>;
  snapshot(): Promise<Snapshot>;
}

const EMPTY: Snapshot = { products: [], marked: [], shops: [], entries: 0 };
const entryOf = (productId: string): NewStoredEntry => ({
  meal: "lunch",
  product_id: productId,
  dish_id: null,
  grams: 100,
  pieces: null,
  from_dish_id: null,
});

/** The contract of the message handle (ADR-046/C-017): the same suite runs against both store implementations. */
export function messageStoreContract(label: string, make: () => Promise<ContractFixture>): void {
  describe(`the message handle on ${label}`, () => {
    // characterization: ADR-046/C-017 and the ticket text are the only sources
    it("commits the product, its shop_order row, its marker and an entry together", async () => {
      const f = await make();
      await f.store.run(DAY, AT, async (handle) => {
        const saved = await handle.addProduct(CONTRACT_PRODUCT);
        await (await handle.entries()).add(entryOf(saved.id));
      });
      expect(await f.snapshot()).toEqual({
        products: ["Corn flakes"],
        marked: ["Corn flakes"],
        shops: ["shop alpha"],
        entries: 1,
      });
    });

    // characterization: ADR-046/C-017 and the ticket text are the only sources
    it("rolls everything back when the work fails after a product write", async () => {
      const f = await make();
      await expect(
        f.store.run(DAY, AT, async (handle) => {
          await handle.addProduct(CONTRACT_PRODUCT);
          throw new Error("forced failure");
        }),
      ).rejects.toThrow("forced failure");
      expect(await f.snapshot()).toEqual(EMPTY);
    });

    // characterization: ADR-046/C-016, C-017 and the ticket text are the only sources
    it("rolls the product back when an entry operation is refused on a closed day", async () => {
      const f = await make();
      await f.closeDay(DAY);
      await expect(
        f.store.run(DAY, AT, async (handle) => {
          await handle.addProduct(CONTRACT_PRODUCT);
          await handle.entries();
        }),
      ).rejects.toBeInstanceOf(DayClosedError);
      expect(await f.snapshot()).toEqual(EMPTY);
    });

    // characterization: ADR-046/C-016 and the ticket text are the only sources
    it("adds a product with today closed and marks it", async () => {
      const f = await make();
      await f.closeDay(DAY);
      await f.store.run(DAY, AT, (handle) => handle.addProduct(CONTRACT_PRODUCT));
      expect(await f.snapshot()).toEqual({
        products: ["Corn flakes"],
        marked: ["Corn flakes"],
        shops: ["shop alpha"],
        entries: 0,
      });
    });
  });
}

async function inMemory(): Promise<ContractFixture> {
  let p = 0;
  let e = 0;
  const products = new InMemoryProductStore(() => `p-${++p}`);
  const plans = new InMemoryPlanStore(() => `e-${++e}`);
  return {
    store: new InMemoryMessageStore(plans, products),
    closeDay: (day) => plans.closeDay(day, AT, async () => []),
    snapshot: async () => {
      const records = await products.listByState("selectable");
      return {
        products: records.map((r) => r.product.name),
        marked: records.filter((r) => r.by_assistant === true).map((r) => r.product.name),
        shops: products.shopOrder().map((row) => row.shop_key),
        entries: (await plans.read(DAY, "log")).entries.length,
      };
    },
  };
}

messageStoreContract("in-memory stores", inMemory);
