import { useEffect, useState } from "react";
import { BalanceView } from "./BalanceView";
import type { BalanceApi } from "./balanceApi";
import { loadBalance, saveBalance, setShare, type BalanceState } from "./balance";
import type { Nutrient } from "./targetsApi";

export interface BalanceScreenProps {
  api: BalanceApi;
  onUnauthorized: () => void;
  onBack: () => void;
}

type Phase = { name: "loading" } | { name: "failed" } | { name: "ready"; state: BalanceState };

// Reads the saved balance each time it opens, so the fields always start from what the server holds.
export function BalanceScreen(props: BalanceScreenProps) {
  const { api, onUnauthorized } = props;
  const [phase, setPhase] = useState<Phase>({ name: "loading" });

  async function load() {
    setPhase({ name: "loading" });
    const result = await loadBalance(api);
    if (result.kind === "unauthorized") {
      onUnauthorized();
    } else if (result.kind === "ok") {
      setPhase({ name: "ready", state: result.state });
    } else {
      setPhase({ name: "failed" });
    }
  }

  async function save(nutrient: Nutrient) {
    if (phase.name !== "ready") return;
    const result = await saveBalance(api, phase.state, nutrient);
    if (result.kind === "unauthorized") {
      onUnauthorized();
      return;
    }
    setPhase({ name: "ready", state: result.state });
  }

  useEffect(() => {
    void load();
  }, []);

  if (phase.name === "ready") {
    return (
      <BalanceView
        state={phase.state}
        onChange={(n, meal, value) =>
          setPhase((p) => (p.name === "ready" ? { name: "ready", state: setShare(p.state, n, meal, value) } : p))
        }
        onSave={(n) => void save(n)}
        onBack={props.onBack}
      />
    );
  }
  if (phase.name === "failed") {
    return (
      <section data-testid="balance-load-failed">
        <p role="alert">Your daily balance could not be read. Try again.</p>
        <button type="button" onClick={() => void load()}>
          Try again
        </button>
        <button type="button" onClick={props.onBack}>
          Back
        </button>
      </section>
    );
  }
  return (
    <p role="status" data-testid="balance-loading">
      Working on it...
    </p>
  );
}
