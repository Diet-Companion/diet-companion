// Add by online lookup (REQ-004, IF-001@1.7.0): the screen state, which state follows each answer,
// and the createProduct body for the missing-values prompt. No browser needed.

import {
  LOOKUP_FAILED_CODE,
  LOOKUP_FIELDS,
  OPTIONAL_NUMBER_FIELDS,
  type Api,
  type LookupField,
  type LookupResult,
  type NewProduct,
  type Product,
  type ProductResult,
  type Recognised,
} from "./api";
import { NUMBER_ERROR, TEXT_ERROR, TYPE_INVALID_CODE, parseDecimal } from "./flow";

export type LookupApi = Pick<Api, "addProductByLookup" | "createProduct">;

/** The shop of every product added by lookup (REQ-004/AC-002). */
export const ANY_SHOP = "любой";

/** The Owner-facing word for the API source value lookup; the one place it is mapped (ADR-024/C-001). */
export const SOURCE_LABEL = "online";

export const LOOKUP_DUPLICATE_TEXT = "A product with that name and shop already exists. Nothing was saved.";
export const LOOKUP_ERROR_TEXT = "The lookup did not work. Try again.";
export const LOOKUP_REFUSED_TEXT = "The product could not be saved. Check the values and try again.";

export interface LookupFault {
  code: string;
  message: string | null;
}

export type LookupValues = Partial<Record<LookupField, string>>;
export type LookupErrors = Partial<Record<LookupField, string>>;

export interface MissingState {
  name: "missing";
  typedName: string;
  /** Exactly the nutrients the lookup did not find. */
  missing: LookupField[];
  recognised: Recognised;
  values: LookupValues;
  errors: LookupErrors;
  fault: LookupFault | null;
}

export type LookupState =
  | { name: "form" }
  | { name: "busy" }
  | MissingState
  | { name: "duplicate"; message: string | null }
  | { name: "error"; fault: LookupFault; retryName: string }
  | { name: "saved"; product: Product }
  | { name: "unauthorized" };

function failedState(typedName: string, message: string | null = null): LookupState {
  return { name: "error", fault: { code: LOOKUP_FAILED_CODE, message }, retryName: typedName };
}

// The state after addProductByLookup. The typed name is kept for a retry.
export function stateAfterLookup(result: LookupResult, typedName: string): LookupState {
  switch (result.kind) {
    case "saved":
      return { name: "saved", product: result.product };
    case "duplicate":
      return { name: "duplicate", message: result.message };
    case "unauthorized":
      return { name: "unauthorized" };
    case "error":
      return { name: "error", fault: { code: result.code, message: result.message }, retryName: typedName };
    case "values_missing": {
      // A nutrient that is neither listed nor found would leave nothing to send: treat it as a failed answer.
      const unanswered = LOOKUP_FIELDS.some((f) => !result.missing.includes(f) && result.recognised[f] === undefined);
      if (unanswered) return failedState(typedName);
      return {
        name: "missing",
        typedName,
        missing: result.missing,
        recognised: result.recognised,
        values: {},
        errors: {},
        fault: null,
      };
    }
  }
}

export type LookupBuild = { ok: true; product: NewProduct } | { ok: false; errors: LookupErrors };

// The found values plus the typed ones, shop 'любой', source lookup. Nothing is built until every typed value is valid.
// The lookup flow sends no product type.
export function buildLookupProduct(state: MissingState, values: LookupValues): LookupBuild {
  const errors: LookupErrors = {};
  const numbers: Partial<Record<LookupField, number>> = {};
  for (const f of LOOKUP_FIELDS) {
    if (state.missing.includes(f)) {
      const raw = (values[f] ?? "").trim();
      if (raw === "") {
        errors[f] = TEXT_ERROR;
        continue;
      }
      const n = parseDecimal(raw);
      if (n === null) errors[f] = NUMBER_ERROR;
      else numbers[f] = n;
    } else {
      const found = state.recognised[f];
      if (found === undefined) errors[f] = NUMBER_ERROR;
      else numbers[f] = found;
    }
  }
  const { calories, protein, fat } = numbers;
  if (Object.keys(errors).length > 0 || calories === undefined || protein === undefined || fat === undefined) {
    return { ok: false, errors };
  }
  const name = (state.recognised.name ?? state.typedName).trim();
  const product: NewProduct = { name, shop: ANY_SHOP, calories, protein, fat, source: "lookup" };
  if (typeof state.recognised.brand === "string" && state.recognised.brand !== "") {
    product.brand = state.recognised.brand;
  }
  for (const key of OPTIONAL_NUMBER_FIELDS) {
    const value = state.recognised[key];
    if (value !== undefined) product[key] = value;
  }
  return { ok: true, product };
}

function isLookupField(x: string): x is LookupField {
  return (LOOKUP_FIELDS as readonly string[]).includes(x);
}

// The state after createProduct on the missing-values prompt. A refusal keeps the prompt, filled, with the error.
export function stateAfterCreate(result: ProductResult, state: MissingState, values: LookupValues): LookupState {
  const keep = (errors: LookupErrors, fault: LookupFault): MissingState => ({ ...state, values, errors, fault });
  switch (result.kind) {
    case "saved":
      return { name: "saved", product: result.product };
    case "duplicate":
      return { name: "duplicate", message: result.message };
    case "unauthorized":
      return { name: "unauthorized" };
    case "values_missing": {
      const errors: LookupErrors = {};
      for (const f of result.missing) if (isLookupField(f)) errors[f] = TEXT_ERROR;
      return keep(errors, { code: "product.values_missing", message: null });
    }
    case "value_invalid": {
      const errors: LookupErrors = {};
      for (const f of result.invalid) if (isLookupField(f)) errors[f] = NUMBER_ERROR;
      return keep(errors, { code: "product.value_invalid", message: result.message });
    }
    case "type_invalid":
      return keep({}, { code: TYPE_INVALID_CODE, message: result.message });
    case "failed":
      return keep({}, { code: LOOKUP_FAILED_CODE, message: result.message });
  }
}

/** Submit the name: one addProductByLookup call. */
export async function runLookup(api: LookupApi, name: string): Promise<LookupState> {
  return stateAfterLookup(await api.addProductByLookup(name), name);
}

/** Submit the typed values: validate first, then one createProduct call. A refusal calls nothing. */
export async function runCreate(api: LookupApi, state: MissingState, values: LookupValues): Promise<LookupState> {
  const built = buildLookupProduct(state, values);
  if (!built.ok) return { ...state, values, errors: built.errors, fault: null };
  return stateAfterCreate(await api.createProduct(built.product), state, values);
}

/** Leave the prompt: nothing is called and nothing is saved (REQ-004/AC-006). */
export function cancelLookup(): LookupState {
  return { name: "form" };
}
