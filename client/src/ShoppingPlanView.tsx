import { MEAL_LABELS } from "./balanceApi";
import type { NutrientResult } from "./planApi";
import type { ShoppingEntry } from "./shoppingApi";
import { periodText, type PlanState } from "./shoppingPlanLogic";

const LABELS: Record<NutrientResult["nutrient"], string> = {
  calories: "Calories",
  protein: "Protein",
  fat: "Fat",
};

export const ERROR_TEXT = "The shopping plan could not be read or started. Nothing was changed.";

export interface ShoppingPlanViewProps {
  /** Null while the plan is being read. */
  state: PlanState | null;
  busy: boolean;
  onStart: () => void;
  onConfirm: () => void;
  onCancel: () => void;
  onRetry: () => void;
  onBack: () => void;
}

function EntryRow(props: { entry: ShoppingEntry }) {
  const { entry } = props;
  const p = entry.product;
  return (
    <li data-testid={`shopping-entry-row-${entry.id}`}>
      <strong>{p.name}</strong>
      <p>{p.type ? `${p.shop} · ${p.type}` : p.shop}</p>
      <p data-testid={`shopping-entry-amount-${entry.id}`}>{`${Math.round(entry.weight_grams)} g`}</p>
      {entry.pieces !== null ? (
        <p data-testid={`shopping-entry-pieces-${entry.id}`}>{`${entry.pieces} pieces`}</p>
      ) : null}
    </li>
  );
}

function NutrientBlock(props: { result: NutrientResult }) {
  const { result } = props;
  const n = result.nutrient;
  const hasTarget = result.minimum !== null && result.maximum !== null;
  return (
    <li>
      <h3>{LABELS[n]}</h3>
      <p>
        Plan total: <span data-testid={`shopping-total-${n}`}>{`${result.total} ${result.unit}`}</span>
      </p>
      <p>
        Weekly target:{" "}
        {hasTarget ? (
          <span
            data-testid={`shopping-target-${n}`}
            data-min={result.minimum ?? undefined}
            data-max={result.maximum ?? undefined}
          >
            {`${result.minimum}–${result.maximum} ${result.unit}`}
          </span>
        ) : (
          <span data-testid={`shopping-target-${n}`}>no target</span>
        )}
      </p>
      <p>
        Difference:{" "}
        <span data-testid={`shopping-diff-${n}`} data-status={result.status}>
          {result.signed_number ?? ""}
        </span>
      </p>
    </li>
  );
}

export function ShoppingPlanView(props: ShoppingPlanViewProps) {
  const { state } = props;
  if (state === null) {
    return (
      <section data-testid="shopping-plan-screen">
        <p role="status" data-testid="shopping-plan-loading">
          Working on it...
        </p>
      </section>
    );
  }
  const plan = state.plan;
  return (
    <section data-testid="shopping-plan-screen">
      <h2>Shopping plan</h2>
      {state.error ? (
        <p role="alert" data-testid="shopping-error" data-code={state.error.code ?? "unknown"}>
          {ERROR_TEXT}
        </p>
      ) : null}
      {state.known && plan === null ? (
        <p data-testid="shopping-plan-empty">There is no shopping plan yet.</p>
      ) : null}
      {state.confirming ? (
        <div data-testid="shopping-plan-confirm">
          <p role="alert">Starting a new plan replaces the current plan and its marks. Start a new plan?</p>
          <button type="button" data-testid="shopping-plan-confirm-start" disabled={props.busy} onClick={props.onConfirm}>
            Yes, replace the plan
          </button>
          <button type="button" data-testid="shopping-plan-confirm-cancel" disabled={props.busy} onClick={props.onCancel}>
            Keep the current plan
          </button>
        </div>
      ) : state.known ? (
        <button type="button" data-testid="shopping-plan-start" disabled={props.busy} onClick={props.onStart}>
          Start a new plan
        </button>
      ) : (
        <button type="button" data-testid="shopping-plan-retry" disabled={props.busy} onClick={props.onRetry}>
          Try again
        </button>
      )}
      {plan ? (
        <>
          <p data-testid="shopping-plan-period" data-starts-on={plan.starts_on} data-ends-on={plan.ends_on}>
            {periodText(plan)}
          </p>
          {plan.entries.length === 0 ? (
            <p>The suggested list is empty.</p>
          ) : (
            <ul>
              {plan.entries.map((e) => (
                <EntryRow key={e.id} entry={e} />
              ))}
            </ul>
          )}
          <ul>
            {plan.totals.map((t) => (
              <NutrientBlock key={t.nutrient} result={t} />
            ))}
          </ul>
          {plan.meal_targets.length > 0 ? (
            <ul>
              {plan.meal_targets.map((t) => (
                <li
                  key={`${t.meal}-${t.nutrient}`}
                  data-testid={`shopping-meal-target-${t.meal}-${t.nutrient}`}
                  data-min={t.minimum}
                  data-max={t.maximum}
                >
                  {`${MEAL_LABELS[t.meal]} ${t.nutrient}: ${t.minimum}–${t.maximum} ${t.unit} (${t.share}%)`}
                </li>
              ))}
            </ul>
          ) : null}
        </>
      ) : null}
      <button type="button" data-testid="shopping-plan-back" onClick={props.onBack}>
        Back
      </button>
    </section>
  );
}
