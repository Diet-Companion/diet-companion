import { MEAL_LABELS } from "./balanceApi";
import type { NutrientResult } from "./planApi";
import type { ShoppingChoice, ShoppingEntry } from "./shoppingApi";
import { MarkControls, StatusNote, type ShoppingMarkProps } from "./ShoppingMarkControls";
import {
  periodText,
  refusalTexts,
  type AddDraft,
  type EditDraft,
  type PlanState,
  type ShoppingFailure,
} from "./shoppingPlanLogic";

const LABELS: Record<NutrientResult["nutrient"], string> = {
  calories: "Calories",
  protein: "Protein",
  fat: "Fat",
};

export const ERROR_TEXT = "The shopping plan could not be read or started. Nothing was changed.";
export const ENDED_TEXT = "This plan has ended. Its marks stay as they were.";

/** Entry editing: the drafts the Owner typed and the handlers (REQ-018/AC-006 to AC-008). */
export interface ShoppingEditProps {
  /** The selectable products only (REQ-020/AC-013). */
  choices: ShoppingChoice[];
  add: AddDraft;
  editing: EditDraft | null;
  onSelect: (productId: string) => void;
  onAddAmount: (text: string) => void;
  onAdd: () => void;
  onEdit: (entry: ShoppingEntry) => void;
  onEditAmount: (text: string) => void;
  onSave: () => void;
  onRemove: (entryId: string) => void;
}

/** Pairing alternatives: the partner chosen per entry and the handlers (REQ-018/AC-032). */
export interface ShoppingPairProps {
  /** The partner entry id chosen in the selector of each entry; missing means none chosen. */
  chosen: Record<string, string>;
  onChoose: (entryId: string, partnerId: string) => void;
  onPair: (entryId: string) => void;
  onUnpair: (entryId: string) => void;
}

export interface ShoppingPlanViewProps {
  /** Null while the plan is being read. */
  state: PlanState | null;
  busy: boolean;
  onStart: () => void;
  onConfirm: () => void;
  onCancel: () => void;
  onRetry: () => void;
  onBack: () => void;
  /** Opens the shopping list screen (REQ-019). */
  onOpenList?: () => void;
  edit?: ShoppingEditProps;
  pair?: ShoppingPairProps;
  /** Mark and undo handlers (REQ-020/AC-003 to AC-006). */
  marks?: ShoppingMarkProps;
}

/** The pair controls of one entry: the selector and button when unpaired, the unpair button when paired. */
function PairControls(props: { entry: ShoppingEntry; entries: ShoppingEntry[]; pair: ShoppingPairProps; busy: boolean }) {
  const { entry, pair } = props;
  if (entry.alternative !== undefined && entry.alternative !== null) {
    return (
      <button
        type="button"
        data-testid={`shopping-entry-unpair-${entry.id}`}
        disabled={props.busy}
        onClick={() => pair.onUnpair(entry.id)}
      >
        Unpair
      </button>
    );
  }
  const options = props.entries.filter((e) => e.id !== entry.id && (e.alternative === undefined || e.alternative === null));
  const chosen = pair.chosen[entry.id] ?? "";
  return (
    <>
      <select
        data-testid={`shopping-entry-pair-select-${entry.id}`}
        aria-label="Alternative"
        value={chosen}
        disabled={props.busy}
        onChange={(e) => pair.onChoose(entry.id, e.target.value)}
      >
        <option value="">Choose an alternative</option>
        {options.map((o) => (
          <option key={o.id} value={o.id}>{`${o.product.name} (${o.product.shop})`}</option>
        ))}
      </select>
      <button
        type="button"
        data-testid={`shopping-entry-pair-${entry.id}`}
        disabled={props.busy || chosen === ""}
        onClick={() => pair.onPair(entry.id)}
      >
        Pair
      </button>
    </>
  );
}

function EntryRow(props: {
  entry: ShoppingEntry;
  entries: ShoppingEntry[];
  edit?: ShoppingEditProps;
  pair?: ShoppingPairProps;
  marks?: ShoppingMarkProps;
  busy: boolean;
}) {
  const { entry, edit, pair, marks } = props;
  const p = entry.product;
  const alt = entry.alternative ?? null;
  const draft = edit?.editing ?? null;
  const editing = draft !== null && draft.entryId === entry.id ? draft : null;
  return (
    <li data-testid={`shopping-entry-row-${entry.id}`}>
      <strong>{p.name}</strong>
      <p>{p.type ? `${p.shop} · ${p.type}` : p.shop}</p>
      <p data-testid={`shopping-entry-amount-${entry.id}`}>{`${Math.round(entry.weight_grams)} g`}</p>
      {entry.pieces !== null ? (
        <p data-testid={`shopping-entry-pieces-${entry.id}`}>{`${entry.pieces} pieces`}</p>
      ) : null}
      <StatusNote entry={entry} testId={`shopping-entry-status-${entry.id}`} />
      {alt ? (
        <p data-testid={`shopping-entry-alt-${entry.id}`} data-entry-id={alt.entry_id}>
          {`alternative to ${alt.name} (${alt.shop})`}
        </p>
      ) : null}
      {entry.counts_towards_targets === false ? (
        <p data-testid={`shopping-entry-not-counted-${entry.id}`}>Not counted in the totals</p>
      ) : null}
      {marks ? <MarkControls entry={entry} marks={marks} busy={props.busy} /> : null}
      {pair ? <PairControls entry={entry} entries={props.entries} pair={pair} busy={props.busy} /> : null}
      {edit ? (
        <>
          {editing ? (
            <>
              <input
                type="text"
                inputMode="numeric"
                data-testid={`shopping-entry-edit-amount-${entry.id}`}
                aria-label={entry.pieces !== null ? "Pieces" : "Grams"}
                value={editing.amount}
                disabled={props.busy}
                onChange={(e) => edit.onEditAmount(e.target.value)}
              />
              <button type="button" data-testid={`shopping-entry-save-${entry.id}`} disabled={props.busy} onClick={edit.onSave}>
                Save
              </button>
            </>
          ) : (
            <button
              type="button"
              data-testid={`shopping-entry-edit-${entry.id}`}
              disabled={props.busy}
              onClick={() => edit.onEdit(entry)}
            >
              Change amount
            </button>
          )}
          <button
            type="button"
            data-testid={`shopping-entry-remove-${entry.id}`}
            disabled={props.busy}
            onClick={() => edit.onRemove(entry.id)}
          >
            Remove
          </button>
        </>
      ) : null}
    </li>
  );
}

/** The add form: only selectable products are listed; a product with a piece weight is added by the piece. */
function AddForm(props: { edit: ShoppingEditProps; busy: boolean }) {
  const { edit } = props;
  const chosen = edit.choices.find((c) => c.id === edit.add.productId);
  const byPiece = chosen?.by_piece === true;
  return (
    <div data-testid="shopping-entry-add-form">
      <select
        data-testid="shopping-entry-select"
        aria-label="Product"
        value={edit.add.productId}
        disabled={props.busy}
        onChange={(e) => edit.onSelect(e.target.value)}
      >
        <option value="">Choose a product</option>
        {edit.choices.map((c) => (
          <option key={c.id} value={c.id}>{`${c.name} (${c.shop})`}</option>
        ))}
      </select>
      <input
        type="text"
        inputMode="numeric"
        data-testid={byPiece ? "shopping-entry-pieces" : "shopping-entry-grams"}
        aria-label={byPiece ? "Pieces" : "Grams"}
        value={edit.add.amount}
        disabled={props.busy}
        onChange={(e) => edit.onAddAmount(e.target.value)}
      />
      <button type="button" data-testid="shopping-entry-add" disabled={props.busy} onClick={edit.onAdd}>
        Add
      </button>
    </div>
  );
}

/** A refusal: its code, its reasons and a readable message per reason. The typed values stay. */
function ErrorNote(props: { error: ShoppingFailure }) {
  const { error } = props;
  const texts = refusalTexts(error);
  if (texts === null) {
    return (
      <p role="alert" data-testid="shopping-error" data-code={error.code ?? "unknown"}>
        {ERROR_TEXT}
      </p>
    );
  }
  const reasons = error.reasons !== undefined && error.reasons.length > 0 ? error.reasons.join(",") : undefined;
  return (
    <div role="alert" data-testid="shopping-error" data-code={error.code ?? "unknown"} data-reasons={reasons}>
      {texts.map((t) => (
        <p key={t}>{t}</p>
      ))}
    </div>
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
  const { state, edit, pair, marks } = props;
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
      {state.error ? <ErrorNote error={state.error} /> : null}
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
          {plan.ended ? <p data-testid="shopping-plan-ended">{ENDED_TEXT}</p> : null}
          {props.onOpenList ? (
            <button type="button" data-testid="shopping-plan-open-list" onClick={props.onOpenList}>
              Shopping list
            </button>
          ) : null}
          {edit ? <AddForm edit={edit} busy={props.busy} /> : null}
          {plan.entries.length === 0 ? (
            <p>The suggested list is empty.</p>
          ) : (
            <ul>
              {plan.entries.map((e) => (
                <EntryRow
                  key={e.id}
                  entry={e}
                  entries={plan.entries}
                  busy={props.busy}
                  {...(edit ? { edit } : {})}
                  {...(pair ? { pair } : {})}
                  {...(marks ? { marks } : {})}
                />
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
