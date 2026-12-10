import type { FormEvent } from "react";
import { NOTES_MAX, errorText, lengthOf, type NotesState } from "./planningNotesLogic";

export interface PlanningNotesViewProps {
  state: NotesState;
  onChange: (text: string) => void;
  onSave: () => void;
  onBack: () => void;
}

// Controlled, so a refused save keeps the text as typed. No maxLength: it counts UTF-16 units, the cap counts code points.
export function PlanningNotesView(props: PlanningNotesViewProps) {
  const { state } = props;
  const length = lengthOf(state.text);
  return (
    <section data-testid="planning-notes-screen">
      <h2>Planning notes</h2>
      <p>Write your routine and limits in your own words. They are sent with every suggestion request.</p>
      <button type="button" data-testid="planning-notes-back" onClick={props.onBack}>
        Back
      </button>
      <form
        noValidate
        onSubmit={(e: FormEvent<HTMLFormElement>) => {
          e.preventDefault();
          props.onSave();
        }}
      >
        <div className="field">
          <label htmlFor="planning-notes-text">Notes</label>
          <textarea
            id="planning-notes-text"
            rows={12}
            autoComplete="off"
            value={state.text}
            onChange={(e) => props.onChange(e.target.value)}
            aria-invalid={state.error ? true : undefined}
            data-testid="planning-notes-text"
          />
        </div>
        <p data-testid="planning-notes-count" data-length={length}>{`${length} / ${NOTES_MAX}`}</p>
        {state.error ? (
          <p role="alert" data-testid="planning-notes-error" data-code={state.error.code}>
            {errorText(state.error)}
          </p>
        ) : null}
        {state.saved ? (
          <p role="status" data-testid="planning-notes-saved">
            Saved
          </p>
        ) : null}
        <button type="submit" data-testid="planning-notes-save">
          Save
        </button>
      </form>
    </section>
  );
}
