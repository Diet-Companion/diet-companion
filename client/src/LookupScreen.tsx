import { useState } from "react";
import { LookupView } from "./LookupView";
import {
  cancelLookup,
  runCreate,
  runLookup,
  type LookupApi,
  type LookupState,
  type LookupValues,
  type MissingState,
} from "./lookupLogic";

// The add-by-lookup screen (REQ-004). It sits on top of the add screen while it is open.
export function LookupScreen(props: { api: LookupApi; onBack: () => void; onUnauthorized: () => void }) {
  const [state, setState] = useState<LookupState>({ name: "form" });

  async function settle(pending: Promise<LookupState>) {
    setState({ name: "busy" });
    const next = await pending;
    if (next.name === "unauthorized") props.onUnauthorized();
    else setState(next);
  }

  return (
    <LookupView
      state={state}
      onSubmitName={(name) => void settle(runLookup(props.api, name))}
      onSubmitMissing={(missing: MissingState, values: LookupValues) => void settle(runCreate(props.api, missing, values))}
      onCancel={() => setState(cancelLookup())}
      onRetry={(name) => void settle(runLookup(props.api, name))}
      onRestart={() => setState({ name: "form" })}
      onBack={props.onBack}
    />
  );
}
