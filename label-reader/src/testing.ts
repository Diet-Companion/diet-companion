import type { LookupValues, ProductLookupProvider } from "./index.js";

/**
 * The testing entry (ADR-022/C-003). The production entry (index.ts) never imports this file, and no
 * environment setting selects the fake in production.
 */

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
export function createFakeLookupProvider(script: Readonly<Record<string, FakeLookupResult>> = {}): FakeLookupProvider {
  const scripted = new Map<string, FakeLookupResult>();
  for (const [name, result] of Object.entries(script)) scripted.set(key(name), result);
  const calls: FakeLookupCall[] = [];
  return {
    calls,
    async lookupProduct(name: string, runId?: string): Promise<LookupValues> {
      calls.push(runId === undefined ? { name } : { name, runId });
      const result = scripted.get(key(name)) ?? {};
      if (result instanceof Error) throw result;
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
