import type { FormEvent } from "react";
import type { LookupField } from "./api";
import {
  LOOKUP_DUPLICATE_TEXT,
  LOOKUP_ERROR_TEXT,
  LOOKUP_REFUSED_TEXT,
  SOURCE_LABEL,
  type LookupState,
  type LookupValues,
  type MissingState,
} from "./lookupLogic";

const PROMPTS: Record<LookupField, string> = {
  calories: "Calories (kcal per 100 g)",
  protein: "Protein (g per 100 g)",
  fat: "Fat (g per 100 g)",
};

const SAVED_LINES: Record<LookupField, [string, string]> = {
  calories: ["Calories: ", " kcal per 100 g"],
  protein: ["Protein: ", " g per 100 g"],
  fat: ["Fat: ", " g per 100 g"],
};

const FIELDS: readonly LookupField[] = ["calories", "protein", "fat"];

export interface LookupViewProps {
  state: LookupState;
  onSubmitName: (name: string) => void;
  onSubmitMissing: (state: MissingState, values: LookupValues) => void;
  onCancel: () => void;
  onRetry: (name: string) => void;
  /** Back to the form for another name. */
  onRestart: () => void;
  /** Leave the lookup for the add screen. */
  onBack: () => void;
}

function NameForm(props: { onSubmit: (name: string) => void; onBack: () => void }) {
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const v = new FormData(e.currentTarget).get("name");
    props.onSubmit(typeof v === "string" ? v : "");
  }
  return (
    <form onSubmit={submit} noValidate>
      <div className="field">
        <label htmlFor="lookup-name">Product name</label>
        <input
          id="lookup-name"
          name="name"
          type="text"
          autoComplete="off"
          data-testid="lookup-name"
        />
      </div>
      <button type="submit" data-testid="lookup-submit">
        Look up and save
      </button>
      <button type="button" data-testid="lookup-back" onClick={props.onBack}>
        Back
      </button>
    </form>
  );
}

function MissingForm(props: {
  state: MissingState;
  onSubmit: (state: MissingState, values: LookupValues) => void;
  onCancel: () => void;
}) {
  const { state } = props;
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const values: LookupValues = {};
    for (const f of state.missing) {
      const v = data.get(f);
      values[f] = typeof v === "string" ? v : "";
    }
    props.onSubmit(state, values);
  }
  return (
    <form onSubmit={submit} noValidate>
      <p>Some values could not be found online. Please enter them. Nothing is saved yet.</p>
      {state.fault ? (
        <p role="alert" data-testid="lookup-error" data-code={state.fault.code}>
          {state.fault.message ?? LOOKUP_REFUSED_TEXT}
        </p>
      ) : null}
      {state.missing.map((f) => (
        <div className="field" key={f} data-testid={`lookup-missing-${f}`}>
          <label htmlFor={`lookup-missing-input-${f}`}>{PROMPTS[f]}</label>
          <input
            id={`lookup-missing-input-${f}`}
            name={f}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            defaultValue={state.values[f] ?? ""}
            aria-invalid={state.errors[f] ? true : undefined}
          />
          {state.errors[f] ? (
            <p role="alert" data-testid={`lookup-missing-error-${f}`}>
              {state.errors[f]}
            </p>
          ) : null}
        </div>
      ))}
      <button type="submit" data-testid="lookup-missing-submit">
        Save product
      </button>
      <button type="button" data-testid="lookup-missing-cancel" onClick={props.onCancel}>
        Cancel
      </button>
    </form>
  );
}

export function LookupView(props: LookupViewProps) {
  const { state } = props;
  switch (state.name) {
    case "form":
      return <NameForm onSubmit={props.onSubmitName} onBack={props.onBack} />;
    case "busy":
      return <p role="status">Working on it...</p>;
    case "missing":
      return <MissingForm state={state} onSubmit={props.onSubmitMissing} onCancel={props.onCancel} />;
    case "duplicate":
      return (
        <section>
          <p role="alert" data-testid="lookup-duplicate" data-code="product.duplicate_name_shop">
            {state.message ?? LOOKUP_DUPLICATE_TEXT}
          </p>
          <button type="button" onClick={props.onRestart}>
            Try another name
          </button>
        </section>
      );
    case "error":
      return (
        <section>
          <p role="alert" data-testid="lookup-error" data-code={state.fault.code}>
            {state.fault.message ?? LOOKUP_ERROR_TEXT}
          </p>
          <button type="button" data-testid="lookup-retry" onClick={() => props.onRetry(state.retryName)}>
            Try again
          </button>
          <button type="button" onClick={props.onRestart}>
            Change the name
          </button>
        </section>
      );
    case "saved": {
      const p = state.product;
      return (
        <section data-testid="lookup-saved">
          <p role="status">Product saved.</p>
          <p>
            Name: <span data-testid="lookup-saved-name">{p.name}</span>
          </p>
          <p>
            Shop: <span data-testid="lookup-saved-shop">{p.shop}</span>
          </p>
          <p>
            Source: <span data-testid="lookup-saved-source" data-source={p.source}>{SOURCE_LABEL}</span>
          </p>
          {FIELDS.map((f) => (
            <p key={f}>
              {SAVED_LINES[f][0]}
              <span data-testid={`lookup-saved-value-${f}`}>{String(p[f])}</span>
              {SAVED_LINES[f][1]}
            </p>
          ))}
          <button type="button" onClick={props.onRestart}>
            Add another
          </button>
        </section>
      );
    }
    case "unauthorized":
      return null;
  }
}
