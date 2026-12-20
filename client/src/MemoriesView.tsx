import type { FormEvent } from "react";
import type { Memory } from "./memoriesApi";
import { MEMORY_MAX, newestFirst } from "./memoriesLogic";

export interface MemoriesViewProps {
  items: readonly Memory[];
  /** The memory being edited and its text as typed, or null. */
  editing: { id: string; text: string } | null;
  error: "blank" | "too_long" | "failed" | null;
  onEdit: (memory: Memory) => void;
  onChange: (text: string) => void;
  onSave: () => void;
  onCancel: () => void;
  /** Delete was tapped: asks first, deletes nothing (REQ-032/AC-022). */
  onDelete: (memory: Memory) => void;
  onBack: () => void;
  /** The id of the memory whose delete question is shown, or null. */
  confirming?: string | null;
  /** The Owner chose delete in the question (REQ-032/AC-024). */
  onConfirmDelete?: (memory: Memory) => void;
  /** The Owner chose keep in the question (REQ-032/AC-023). */
  onKeep?: () => void;
}

function errorText(error: "blank" | "too_long" | "failed"): string {
  if (error === "blank") return "A memory can't be empty.";
  if (error === "too_long") return `A memory can have at most ${MEMORY_MAX} characters.`;
  return "That did not work. Try again.";
}

// The page only lists, edits and deletes: there is no way to create a memory here (ADR-036/C-002).
export function MemoriesView(props: MemoriesViewProps) {
  const ordered = newestFirst(props.items);
  return (
    <section data-testid="memories-screen">
      <h2>Memories</h2>
      <p>What the assistant remembers about you. You can change the text of a memory or delete it.</p>
      <button type="button" data-testid="memories-back" onClick={props.onBack}>
        Back
      </button>
      {props.error ? (
        <p role="alert" data-testid="memories-error" data-code={props.error}>
          {errorText(props.error)}
        </p>
      ) : null}
      {ordered.length === 0 ? <p data-testid="memories-empty">No memories yet.</p> : null}
      <ul data-testid="memories-list">
        {ordered.map((memory) => (
          <li key={memory.id} data-testid="memory-item" data-memory-id={memory.id} data-created-at={memory.created_at}>
            {props.editing?.id === memory.id ? (
              <form
                noValidate
                onSubmit={(e: FormEvent<HTMLFormElement>) => {
                  e.preventDefault();
                  props.onSave();
                }}
              >
                <textarea
                  rows={3}
                  aria-label="Memory text"
                  value={props.editing.text}
                  onChange={(e) => props.onChange(e.target.value)}
                  data-testid="memory-text-input"
                />
                <p data-testid="memory-count">{`${props.editing.text.length} / ${MEMORY_MAX}`}</p>
                <button type="submit" data-testid="memory-save">
                  Save
                </button>
                <button type="button" data-testid="memory-cancel" onClick={props.onCancel}>
                  Cancel
                </button>
              </form>
            ) : props.confirming === memory.id ? (
              <div role="alertdialog" aria-label="Delete this memory?" data-testid="memory-delete-confirm">
                <span data-testid="memory-text">{memory.text}</span>
                <p data-testid="memory-delete-question">
                  Delete this memory? It can't be brought back.
                </p>
                <button type="button" data-testid="memory-delete-yes" onClick={() => props.onConfirmDelete?.(memory)}>
                  Delete it
                </button>
                <button type="button" data-testid="memory-delete-keep" onClick={() => props.onKeep?.()}>
                  Keep it
                </button>
              </div>
            ) : (
              <>
                <span data-testid="memory-text">{memory.text}</span>
                <button type="button" data-testid="memory-edit" onClick={() => props.onEdit(memory)}>
                  Edit
                </button>
                <button type="button" data-testid="memory-delete" onClick={() => props.onDelete(memory)}>
                  Delete
                </button>
              </>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
