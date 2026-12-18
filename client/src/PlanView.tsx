import type { Product } from "./api";
import type { Dish } from "./dishApi";
import { DishPick } from "./DishPick";
import { EntryFields } from "./EntryFields";
import { MEALS, type DaySheet, type Meal, type PlanEntry, type PlanSubject } from "./planApi";
import { EMPTY_FORM, MEAL_LABELS, formKey, markOf, type FormValues } from "./planLogic";
import { amountText, type PlanState } from "./planScreenLogic";
import { DayResultList, MealTotalsLine } from "./SheetResult";

export interface PlanViewProps {
  state: PlanState;
  products: Product[];
  dishes: Dish[];
  busy: boolean;
  /** Open days before each shown day, oldest first, as the server sent them; a day without any has no entry. */
  reminders?: Record<string, string[]> | undefined;
  onForm: (date: string, meal: Meal, values: FormValues) => void;
  onSubmit: (date: string, meal: Meal) => void;
  onEdit: (entryId: string, text: string) => void;
  onChange: (date: string, entry: PlanEntry) => void;
  onRemove: (date: string, entry: PlanEntry) => void;
  onBack: () => void;
  /** Dish pick (REQ-013/AC-009): choose a dish for a meal, then add its products. */
  onDishSelect?: (date: string, meal: Meal, dishId: string) => void;
  onDishAdd?: (date: string, meal: Meal) => void;
  /** Suggest tomorrow (REQ-024): offered on the next day only. */
  onSuggest?: () => void;
  /** True while a suggestion request is pending. */
  waiting?: boolean;
}

function subjectText(s: PlanSubject): string {
  return `${s.name}${markOf(s)}`;
}

// The close reminder of a day: nothing when no day is open. It never blocks the forms (REQ-011/AC-012, AC-013).
function CloseReminder(props: { dates: string[] | undefined }) {
  const dates = props.dates ?? [];
  if (dates.length === 0) return null;
  return (
    <div role="status" data-testid="close-reminder">
      <p>
        Days still open: <span data-testid="close-reminder-count">{dates.length}</span>
      </p>
      <ul>
        {dates.map((d) => (
          <li key={d} data-testid={`close-reminder-day-${d}`}>
            {d}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The same marker the log screen shows on an entry the assistant saved (REQ-028/AC-016). */
function AssistantMark(props: { entry: PlanEntry }) {
  if (props.entry.byAssistant !== true) return null;
  return <small data-testid={`plan-assistant-mark-${props.entry.id}`}>added by assistant</small>;
}

type RowProps ={ date: string; entry: PlanEntry; edit: string | undefined } & Pick<
  PlanViewProps,
  "busy" | "onEdit" | "onChange" | "onRemove"
>;

function EntryRow(props: RowProps) {
  const { entry } = props;
  const suggested = entry.suggested === true ? "true" : "false";
  const edited = entry.edited === true ? "true" : "false";
  // An entry saved as a whole dish before IF-001 2.0.0: the dish name and Remove, no amount (REQ-013/AC-017).
  if (entry.dish !== null && entry.product === null) {
    return (
      <li data-testid={`plan-entry-row-${entry.id}`} data-kind="dish" data-suggested={suggested} data-edited={edited}>
        <span>{subjectText(entry.dish)}</span>
        <AssistantMark entry={entry} />
        <button
          type="button"
          disabled={props.busy}
          onClick={() => props.onRemove(props.date, entry)}
          data-testid={`plan-entry-remove-${entry.id}`}
        >
          Remove
        </button>
      </li>
    );
  }
  return (
    <li data-testid={`plan-entry-row-${entry.id}`} data-suggested={suggested} data-edited={edited}>
      <span>{entry.product ? subjectText(entry.product) : ""}</span>
      <AssistantMark entry={entry} />
      <input
        type="text"
        inputMode="numeric"
        autoComplete="off"
        aria-label={entry.pieces !== null ? "Amount in pieces" : "Amount in grams"}
        value={props.edit ?? amountText(entry)}
        onChange={(e) => props.onEdit(entry.id, e.target.value)}
        data-testid={`plan-entry-amount-${entry.id}`}
      />
      <span>{entry.pieces !== null ? "pieces" : "g"}</span>
      <button
        type="button"
        disabled={props.busy}
        onClick={() => props.onChange(props.date, entry)}
        data-testid={`plan-entry-change-${entry.id}`}
      >
        Change
      </button>
      <button
        type="button"
        disabled={props.busy}
        onClick={() => props.onRemove(props.date, entry)}
        data-testid={`plan-entry-remove-${entry.id}`}
      >
        Remove
      </button>
    </li>
  );
}

function MealBlock(props: { day: DaySheet; meal: Meal; view: PlanViewProps }) {
  const { day, meal, view } = props;
  const sheet = day.meals.find((m) => m.meal === meal);
  const entries = sheet?.entries ?? [];
  const key = formKey(day.date, meal);
  const values = view.state.forms[key] ?? EMPTY_FORM;
  return (
    <section data-testid={`plan-meal-${meal}`}>
      <h4>{MEAL_LABELS[meal]}</h4>
      <ul>
        {entries.map((entry) => (
          <EntryRow
            key={entry.id}
            date={day.date}
            entry={entry}
            edit={view.state.edits[entry.id]}
            busy={view.busy}
            onEdit={view.onEdit}
            onChange={view.onChange}
            onRemove={view.onRemove}
          />
        ))}
      </ul>
      <MealTotalsLine prefix="plan" meal={meal} totals={sheet?.totals} />
      <form
        noValidate
        data-testid={`plan-entry-form-${meal}`}
        onSubmit={(e) => {
          e.preventDefault();
          view.onSubmit(day.date, meal);
        }}
      >
        <EntryFields
          prefix="plan-entry"
          meal={meal}
          values={values}
          products={view.products}
          onChange={(next) => view.onForm(day.date, meal, next)}
        />
        <button type="submit" disabled={view.busy} data-testid={`plan-entry-save-${meal}`}>
          Add
        </button>
      </form>
      <DishPick
        prefix="plan"
        meal={meal}
        dishes={view.dishes}
        value={view.state.dishPicks?.[key] ?? ""}
        busy={view.busy}
        onSelect={(dishId) => view.onDishSelect?.(day.date, meal, dishId)}
        onAdd={() => view.onDishAdd?.(day.date, meal)}
      />
    </section>
  );
}

// Suggest tomorrow (REQ-024): the button, the waiting line, the notice and the failure message of the next day.
function SuggestControls(props: { day: DaySheet; view: PlanViewProps }) {
  const { day, view } = props;
  const shownSuggest = view.state.suggest;
  return (
    <div>
      {view.onSuggest ? (
        <button
          type="button"
          disabled={view.busy || view.waiting === true || day.closed}
          onClick={() => view.onSuggest?.()}
          data-testid="suggest-tomorrow"
        >
          Suggest tomorrow
        </button>
      ) : null}
      {view.waiting === true ? (
        <p role="status" data-testid="suggest-tomorrow-waiting">
          Asking for a suggestion. This can take up to a minute...
        </p>
      ) : null}
      {shownSuggest?.notice ? (
        <p role="status" data-testid="suggest-tomorrow-notice">
          Nothing bought was used for this suggestion.
        </p>
      ) : null}
      {shownSuggest?.error ? (
        <p role="alert" data-testid="suggest-tomorrow-error" data-code={shownSuggest.error.code}>
          {shownSuggest.error.text}
        </p>
      ) : null}
    </div>
  );
}

export function PlanView(props: PlanViewProps) {
  const { state } = props;
  return (
    <section data-testid="plan-screen">
      <h2>Daily plan</h2>
      <button type="button" onClick={props.onBack}>
        Back
      </button>
      {state.error ? (
        <p
          role="alert"
          data-testid="plan-error"
          data-code={state.error.code}
          data-reasons={state.error.reasons.join(",")}
        >
          {state.error.text}
        </p>
      ) : null}
      {state.days.map((day, index) => (
        <section key={day.date} data-testid={`plan-day-${day.date}`} data-date={day.date}>
          <h3>{day.date === state.today ? "Today" : "Next day"}</h3>
          <p data-testid="plan-day-date">{day.date}</p>
          {day.closed ? <p>This day is closed.</p> : null}
          {index === 1 && day.date !== state.today ? <SuggestControls day={day} view={props} /> : null}
          <CloseReminder dates={props.reminders?.[day.date]} />
          <DayResultList prefix="plan" result={day.result} />
          {MEALS.map((meal) => (
            <MealBlock key={meal} day={day} meal={meal} view={props} />
          ))}
        </section>
      ))}
    </section>
  );
}
