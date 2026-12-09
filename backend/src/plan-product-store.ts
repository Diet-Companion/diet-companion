import type {
  EditOutcome,
  ListState,
  NewProduct,
  Product,
  ProductChanges,
  ProductRecord,
  ProductStore,
} from "./products.js";

/**
 * Wraps the in-memory product store so that a nutrient edit that records a new product, and a soft delete, also
 * remove the plan entries of the old product (ADR-027/C-003). PostgreSQL does this inside the product
 * transaction, so this wrapper is only for the in-memory fake. Every other call passes through.
 */
export class PlanTrackingProductStore implements ProductStore {
  constructor(
    private readonly inner: ProductStore,
    private readonly onRetired: (productId: string) => Promise<void>,
  ) {}

  findSelectable(name: string, shop: string): Promise<Product | undefined> {
    return this.inner.findSelectable(name, shop);
  }

  add(product: NewProduct): Promise<Product> {
    return this.inner.add(product);
  }

  get(id: string): Promise<ProductRecord | undefined> {
    return this.inner.get(id);
  }

  listByState(state: ListState): Promise<ProductRecord[]> {
    return this.inner.listByState(state);
  }

  async softDelete(id: string, at: Date): Promise<ProductRecord | undefined> {
    const record = await this.inner.softDelete(id, at);
    if (record && record.state.deleted_at !== null) await this.onRetired(id);
    return record;
  }

  restore(id: string): Promise<ProductRecord | undefined> {
    return this.inner.restore(id);
  }

  async edit(id: string, changes: ProductChanges): Promise<EditOutcome | undefined> {
    const outcome = await this.inner.edit(id, changes);
    if (outcome?.versioned && outcome.replaced_id !== null) await this.onRetired(outcome.replaced_id);
    return outcome;
  }
}
