import type { FormEvent } from "react";
import { MEALS, MEAL_LABELS, type Meal } from "./balanceApi";
import { errorText, typedSum, type BalanceState } from "./balance";
import { TARGET_LABELS } from "./targets";
import { NUTRIENTS, type Nutrient } from "./targetsApi";

export interface BalanceViewProps {
  state: BalanceState;
  onChange: (nutrient: Nutrient, meal: Meal, value: string) => void;
  onSave: (nutrient: Nutrient) => void;
  onBack: () => void;
}

// Controlled, so a refused save keeps the fields as typed. One block per nutrient, five shares in meal order.
export function BalanceView(props: BalanceViewProps) {
  const { state } = props;
  return (
    <section data-testid="balance-form">
      <h2>Daily balance</h2>
      <p>Share of each meal, in percent of the daily target. The five shares of a nutrient must add up to 100.</p>
      <button type="button" data-testid="balance-back" onClick={props.onBack}>
        Back
      </button>
      {NUTRIENTS.map((n) => {
        const error = state.errors[n];
        return (
          <form
            key={n}
            noValidate
            data-nutrient={n}
            onSubmit={(e: FormEvent<HTMLFormElement>) => {
              e.preventDefault();
              props.onSave(n);
            }}
          >
            <h3>{TARGET_LABELS[n]}</h3>
            {MEALS.map((m) => (
              <div className="field" key={m}>
                <label htmlFor={`balance-share-${n}-${m}`}>{MEAL_LABELS[m]} (%)</label>
                <input
                  id={`balance-share-${n}-${m}`}
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  value={state.fields[n][m]}
                  onChange={(e) => props.onChange(n, m, e.target.value)}
                  aria-invalid={error ? true : undefined}
                  data-testid={`balance-share-${n}-${m}`}
                />
              </div>
            ))}
            <p data-testid={`balance-sum-${n}`}>{`Sum: ${typedSum(state.fields[n])}%`}</p>
            {error ? (
              <p
                role="alert"
                data-testid="balance-error"
                data-code={error.code}
                data-sum={error.sum ?? undefined}
                data-meals={error.meals.length > 0 ? error.meals.join(",") : undefined}
              >
                {errorText(error)}
              </p>
            ) : null}
            {state.saved[n] ? (
              <p role="status" data-testid={`balance-saved-${n}`}>
                Saved
              </p>
            ) : null}
            <button type="submit" data-testid={`balance-save-${n}`}>
              Save
            </button>
          </form>
        );
      })}
    </section>
  );
}
