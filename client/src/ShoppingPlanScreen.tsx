import { useEffect, useState } from "react";
import { ShoppingPlanView } from "./ShoppingPlanView";
import type { ShoppingApi } from "./shoppingApi";
import { cancelStart, confirmStart, loadPlan, pressStart, type PlanOutcome, type PlanState } from "./shoppingPlanLogic";

export interface ShoppingPlanScreenProps {
  api: ShoppingApi;
  onUnauthorized: () => void;
  onBack: () => void;
}

// Reads the plan each time it opens, so the period, today and every amount come from the server.
export function ShoppingPlanScreen(props: ShoppingPlanScreenProps) {
  const { api, onUnauthorized } = props;
  const [state, setState] = useState<PlanState | null>(null);
  const [busy, setBusy] = useState(false);

  async function run(pending: Promise<PlanOutcome>) {
    setBusy(true);
    const outcome = await pending;
    setBusy(false);
    if (outcome.kind === "unauthorized") {
      onUnauthorized();
    } else {
      setState(outcome.state);
    }
  }

  useEffect(() => {
    void run(loadPlan(api));
  }, []);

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
    />
  );
}
