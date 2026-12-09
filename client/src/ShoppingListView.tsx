import type { ShoppingEntry, ShoppingListGroup } from "./shoppingApi";
import type { ListState } from "./shoppingListLogic";
import { StatusNote } from "./ShoppingMarkControls";

export const LIST_ERROR_TEXT = "The shopping list could not be read. Nothing was changed.";
export const LIST_EMPTY_TEXT = "There is no shopping plan yet, so there is no list.";

export interface ShoppingListViewProps {
  /** Null while the list is being read. */
  state: ListState | null;
  onBack: () => void;
}

/** One item: the product type (other when it has none), name, amount, status and its alternative. */
function Item(props: { entry: ShoppingEntry }) {
  const { entry } = props;
  const p = entry.product;
  const alt = entry.alternative ?? null;
  return (
    <li data-testid={`shopping-list-item-${entry.id}`} data-type={p.type ?? "other"}>
      <strong>{p.name}</strong>
      <p data-testid={`shopping-list-amount-${entry.id}`}>
        {entry.pieces !== null ? `${Math.round(entry.weight_grams)} g (${entry.pieces} pieces)` : `${Math.round(entry.weight_grams)} g`}
      </p>
      <StatusNote entry={entry} testId={`shopping-list-item-status-${entry.id}`} />
      {alt ? (
        <p data-testid={`shopping-list-alt-${entry.id}`} data-entry-id={alt.entry_id}>
          {`alternative to ${alt.name} (${alt.shop})`}
        </p>
      ) : null}
    </li>
  );
}

function Group(props: { group: ShoppingListGroup; index: number }) {
  const { group, index } = props;
  return (
    <section data-testid={`shopping-list-group-${index}`} data-shop={group.shop}>
      <h3>{group.shop}</h3>
      <ul>
        {group.items.map((entry) => (
          <Item key={entry.id} entry={entry} />
        ))}
      </ul>
    </section>
  );
}

function Body(props: { state: ListState | null }) {
  const { state } = props;
  if (state === null) {
    return (
      <p role="status" data-testid="shopping-list-loading">
        Working on it...
      </p>
    );
  }
  if (state.kind === "no_plan") return <p data-testid="shopping-list-empty">{LIST_EMPTY_TEXT}</p>;
  if (state.kind === "error") {
    return (
      <p role="alert" data-testid="shopping-list-error" data-code={state.code ?? "unknown"}>
        {LIST_ERROR_TEXT}
      </p>
    );
  }
  // The groups and items are rendered in the order returned; the client does no sorting (ADR-027/C-006).
  return (
    <>
      {state.list.groups.map((group, index) => (
        <Group key={`${group.position}-${group.shop}`} group={group} index={index} />
      ))}
    </>
  );
}

export function ShoppingListView(props: ShoppingListViewProps) {
  return (
    <section data-testid="shopping-list-screen">
      <h2>Shopping list</h2>
      <Body state={props.state} />
      <button type="button" data-testid="shopping-list-back" onClick={props.onBack}>
        Back
      </button>
    </section>
  );
}
