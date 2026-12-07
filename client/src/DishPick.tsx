import type { Dish } from "./dishApi";
import type { Meal } from "./planApi";

export interface DishPickProps {
  /** Test id prefix: plan or log. */
  prefix: "plan" | "log";
  meal: Meal;
  dishes: Dish[];
  /** The chosen dish id, "" for none. */
  value: string;
  busy: boolean;
  onSelect: (dishId: string) => void;
  onAdd: () => void;
}

// Dish prefill (ADR-025): choose a selectable dish, then one pick call adds its lines as ordinary product entries.
export function DishPick(props: DishPickProps) {
  const { prefix, meal } = props;
  return (
    <>
      <select
        aria-label="Dish"
        value={props.value}
        onChange={(e) => props.onSelect(e.target.value)}
        data-testid={`${prefix}-dish-select-${meal}`}
      >
        <option value="">Choose a dish</option>
        {props.dishes.map((d) => (
          <option key={d.id} value={d.id}>
            {d.name}
          </option>
        ))}
      </select>
      <button
        type="button"
        disabled={props.busy || props.value === ""}
        onClick={props.onAdd}
        data-testid={`${prefix}-dish-add-${meal}`}
      >
        Add dish products
      </button>
    </>
  );
}
