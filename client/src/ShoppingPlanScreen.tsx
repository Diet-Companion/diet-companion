import { useEffect, useState } from "react";
import { ShoppingListScreen } from "./ShoppingListScreen";
import { ShoppingPlanView } from "./ShoppingPlanView";
import type {
  ShoppingApi,
  ShoppingChoice,
  ShoppingEditApi,
  ShoppingListApi,
  ShoppingMarkApi,
  ShoppingPairApi,
} from "./shoppingApi";
import { markEntry, unmarkEntry } from "./shoppingMarkLogic";
import {
  EMPTY_ADD,
  addEntry,
  cancelStart,
  changeEntry,
  confirmStart,
  loadPlan,
  pairEntries,
  pressStart,
  removeEntry,
  startEdit,
  unitOf,
  unpairEntry,
  type AddDraft,
  type EditDraft,
  type PlanOutcome,
  type PlanState,
} from "./shoppingPlanLogic";

export interface ShoppingPlanScreenProps {
  /** The mark and list calls are optional: without them the screen offers no marks and no list. */
  api: ShoppingApi & ShoppingEditApi & ShoppingPairApi & Partial<ShoppingMarkApi & ShoppingListApi>;
  onUnauthorized: () => void;
  onBack: () => void;
}

function marksOf(api: ShoppingPlanScreenProps["api"]): ShoppingMarkApi | null {
  const mark = api.markShoppingEntry;
  const unmark = api.unmarkShoppingEntry;
  if (!mark || !unmark) return null;
  return {
    markShoppingEntry: (id, status) => mark.call(api, id, status),
    unmarkShoppingEntry: (id) => unmark.call(api, id),
  };
}

function listOf(api: ShoppingPlanScreenProps["api"]): ShoppingListApi | null {
  const list = api.getShoppingList;
  return list ? { getShoppingList: () => list.call(api) } : null;
}

// Reads the plan each time it opens, so the period, today and every amount come from the server.
export function ShoppingPlanScreen(props: ShoppingPlanScreenProps) {
  const { api, onUnauthorized } = props;
  const [state, setState] = useState<PlanState | null>(null);
  const [busy, setBusy] = useState(false);
  const [choices, setChoices] = useState<ShoppingChoice[]>([]);
  // What the Owner typed stays after a refusal and clears after a save.
  const [add, setAdd] = useState<AddDraft>(EMPTY_ADD);
  const [editing, setEditing] = useState<EditDraft | null>(null);
  // The partner picked in the selector of each entry (entry id to partner entry id).
  const [partners, setPartners] = useState<Record<string, string>>({});
  // True while the shopping list screen is open on top of the plan screen.
  const [listOpen, setListOpen] = useState(false);

  async function run(pending: Promise<PlanOutcome>, onSaved?: () => void) {
    setBusy(true);
    const outcome = await pending;
    setBusy(false);
    if (outcome.kind === "unauthorized") {
      onUnauthorized();
    } else {
      setState(outcome.state);
      if (outcome.state.error === null && onSaved) onSaved();
    }
  }

  async function loadChoices() {
    const result = await api.listSelectableProducts();
    if (result.kind === "ok") setChoices(result.products);
    else if (result.kind === "unauthorized") onUnauthorized();
  }

  useEffect(() => {
    void run(loadPlan(api));
    void loadChoices();
  }, []);

  const entries = state?.plan?.entries ?? [];
  const chosen = choices.find((c) => c.id === add.productId);
  const markApi = marksOf(api);
  const listApi = listOf(api);

  if (listOpen && listApi) {
    return (
      <ShoppingListScreen
        api={listApi}
        onUnauthorized={onUnauthorized}
        onBack={() => {
          setListOpen(false);
          void run(loadPlan(api));
        }}
      />
    );
  }

  return (
    <ShoppingPlanView
      state={state}
      busy={busy}
      onStart={() => {
        if (state && !busy) void run(pressStart(api, state));
      }}
      onConfirm={() => {
        if (state && !busy) void run(confirmStart(api, state));
      }}
      onCancel={() => setState((s) => (s ? cancelStart(s) : s))}
      onRetry={() => {
        if (!busy) void run(loadPlan(api));
      }}
      onBack={props.onBack}
      {...(listApi ? { onOpenList: () => setListOpen(true) } : {})}
      {...(markApi
        ? {
            marks: {
              onMark: (entryId, status) => {
                if (state && !busy) void run(markEntry(markApi, state, entryId, status));
              },
              onUnmark: (entryId) => {
                if (state && !busy) void run(unmarkEntry(markApi, state, entryId));
              },
            },
          }
        : {})}
      pair={{
        chosen: partners,
        onChoose: (entryId, partnerId) => setPartners((p) => ({ ...p, [entryId]: partnerId })),
        onPair: (entryId) => {
          const partnerId = partners[entryId] ?? "";
          if (!state || busy || partnerId === "") return;
          void run(pairEntries(api, state, entryId, partnerId), () => setPartners({}));
        },
        onUnpair: (entryId) => {
          if (!state || busy) return;
          void run(unpairEntry(api, state, entryId), () => setPartners({}));
        },
      }}
      edit={{
        choices,
        add,
        editing,
        onSelect: (productId) => setAdd((a) => ({ ...a, productId })),
        onAddAmount: (amount) => setAdd((a) => ({ ...a, amount })),
        onAdd: () => {
          if (!state || busy) return;
          const unit = chosen?.by_piece === true ? "pieces" : "grams";
          void run(addEntry(api, state, add, unit), () => setAdd(EMPTY_ADD));
        },
        onEdit: (entry) => setEditing(startEdit(entry)),
        onEditAmount: (amount) => setEditing((e) => (e ? { ...e, amount } : e)),
        onSave: () => {
          if (!state || busy || !editing) return;
          const entry = entries.find((e) => e.id === editing.entryId);
          if (!entry) return;
          void run(changeEntry(api, state, entry.id, editing.amount, unitOf(entry)), () => setEditing(null));
        },
        onRemove: (entryId) => {
          if (!state || busy) return;
          void run(removeEntry(api, state, entryId), () => setEditing((e) => (e && e.entryId === entryId ? null : e)));
        },
      }}
    />
  );
}
