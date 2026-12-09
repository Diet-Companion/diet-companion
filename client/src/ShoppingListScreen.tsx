import { useEffect, useState } from "react";
import { ShoppingListView } from "./ShoppingListView";
import type { ShoppingListApi } from "./shoppingApi";
import { loadList, type ListState } from "./shoppingListLogic";

export interface ShoppingListScreenProps {
  api: ShoppingListApi;
  onUnauthorized: () => void;
  onBack: () => void;
}

// Reads the list each time it opens, so the order, the marks and the status come from the server.
export function ShoppingListScreen(props: ShoppingListScreenProps) {
  const { api, onUnauthorized } = props;
  const [state, setState] = useState<ListState | null>(null);

  useEffect(() => {
    let live = true;
    void loadList(api).then((outcome) => {
      if (!live) return;
      if (outcome.kind === "unauthorized") onUnauthorized();
      else setState(outcome.state);
    });
    return () => {
      live = false;
    };
  }, []);

  return <ShoppingListView state={state} onBack={props.onBack} />;
}
