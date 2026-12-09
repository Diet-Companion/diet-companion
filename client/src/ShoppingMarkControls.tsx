import type { EntryStatus, MarkStatus, ShoppingEntry } from "./shoppingApi";

/** Shown for an entry the server returns as cancelled with no stored mark (REQ-020/AC-017). */
export const WEEK_ENDED_TEXT = "not bought, the week ended";

const STATUS_TEXT: Record<EntryStatus, string> = {
  unmarked: "not marked",
  bought: "bought",
  cancelled: "cancelled",
};

/** The mark handlers of the plan screen (REQ-020/AC-003 to AC-006). */
export interface ShoppingMarkProps {
  onMark: (entryId: string, status: MarkStatus) => void;
  onUnmark: (entryId: string) => void;
}

/** The status text of an entry, from the returned status and mark only; null when the server sent no status. */
export function statusText(entry: ShoppingEntry): string | null {
  if (entry.status === undefined) return null;
  if (entry.status === "cancelled" && entry.mark === null) return WEEK_ENDED_TEXT;
  return STATUS_TEXT[entry.status];
}

/** The status of an entry with data-status exactly as returned. */
export function StatusNote(props: { entry: ShoppingEntry; testId: string }) {
  const { entry } = props;
  const text = statusText(entry);
  if (text === null || entry.status === undefined) return null;
  return (
    <p data-testid={props.testId} data-status={entry.status}>
      {text}
    </p>
  );
}

/** True only for an entry with a stored mark; an entry cancelled by the week end has none to undo. */
export function hasStoredMark(entry: ShoppingEntry): boolean {
  return entry.mark === "bought" || entry.mark === "cancelled";
}

export function MarkControls(props: { entry: ShoppingEntry; marks: ShoppingMarkProps; busy: boolean }) {
  const { entry, marks } = props;
  return (
    <>
      <button
        type="button"
        data-testid={`shopping-entry-mark-bought-${entry.id}`}
        disabled={props.busy}
        onClick={() => marks.onMark(entry.id, "bought")}
      >
        Bought
      </button>
      <button
        type="button"
        data-testid={`shopping-entry-mark-cancelled-${entry.id}`}
        disabled={props.busy}
        onClick={() => marks.onMark(entry.id, "cancelled")}
      >
        Cancelled
      </button>
      {hasStoredMark(entry) ? (
        <button
          type="button"
          data-testid={`shopping-entry-unmark-${entry.id}`}
          disabled={props.busy}
          onClick={() => marks.onUnmark(entry.id)}
        >
          Undo mark
        </button>
      ) : null}
    </>
  );
}
