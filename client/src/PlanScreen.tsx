import { useEffect, useState } from "react";
import { readReminders } from "./closeLogic";
import { PlanView } from "./PlanView";
import {
  changeAmount,
  clearSuggest,
  openPlan,
  pickDish,
  removeEntry,
  setDishPick,
  setEdit,
  setForm,
  submitEntry,
  suggestTomorrow,
  type Catalogs,
  type Next,
  type PlanDeps,
  type PlanState,
} from "./planScreenLogic";

export interface PlanScreenProps {
  deps: PlanDeps;
  onUnauthorized: () => void;
  onBack: () => void;
}

type Phase = { name: "loading" } | { name: "failed" } | { name: "ready"; state: PlanState; catalogs: Catalogs };

// Reads today from the server each time it opens (ADR-016/C-003); every write is followed by a re-read.
export function PlanScreen(props: PlanScreenProps) {
  const { deps, onUnauthorized } = props;
  const [phase, setPhase] = useState<Phase>({ name: "loading" });
  const [busy, setBusy] = useState(false);
  // True while a Suggest tomorrow request is pending: the call may take up to 60 seconds, there is no polling.
  const [waiting, setWaiting] = useState(false);
  // Open days before each shown day, as the server sends them (REQ-011/AC-004). Never blocks planning.
  const [reminders, setReminders] = useState<Record<string, string[]>>({});

  async function load() {
    setPhase({ name: "loading" });
    const opened = await openPlan(deps);
    if (opened.kind === "unauthorized") onUnauthorized();
    else if (opened.kind === "ok") setPhase({ name: "ready", state: opened.state, catalogs: opened.catalogs });
    else setPhase({ name: "failed" });
  }

  async function run(step: (state: PlanState) => Promise<Next>) {
    if (phase.name !== "ready" || busy) return;
    setBusy(true);
    const next = await step(phase.state);
    setBusy(false);
    if (next.kind === "unauthorized") {
      onUnauthorized();
      return;
    }
    setPhase((p) => (p.name === "ready" ? { ...p, state: next.state } : p));
  }

  async function suggest() {
    if (phase.name !== "ready" || busy) return;
    setWaiting(true);
    setPhase((p) => (p.name === "ready" ? { ...p, state: clearSuggest(p.state) } : p));
    await run((s) => suggestTomorrow(deps, s));
    setWaiting(false);
  }

  useEffect(() => {
    void load();
  }, []);

  const datesKey = phase.name === "ready" ? phase.state.days.map((d) => d.date).join(",") : "";
  useEffect(() => {
    if (datesKey === "") return undefined;
    let live = true;
    void readReminders(deps.plan, datesKey.split(",")).then((found) => {
      if (live) setReminders(found);
    });
    return () => {
      live = false;
    };
  }, [datesKey]);

  if (phase.name === "ready") {
    return (
      <PlanView
        state={phase.state}
        products={phase.catalogs.products}
        dishes={phase.catalogs.dishes}
        busy={busy}
        waiting={waiting}
        reminders={reminders}
        onForm={(date, meal, values) =>
          setPhase((p) => (p.name === "ready" ? { ...p, state: setForm(p.state, date, meal, values) } : p))
        }
        onSubmit={(date, meal) => void run((s) => submitEntry(deps, s, date, meal))}
        onEdit={(id, text) => setPhase((p) => (p.name === "ready" ? { ...p, state: setEdit(p.state, id, text) } : p))}
        onChange={(date, entry) => void run((s) => changeAmount(deps, s, date, entry))}
        onRemove={(date, entry) => void run((s) => removeEntry(deps, s, date, entry))}
        onDishSelect={(date, meal, dishId) =>
          setPhase((p) => (p.name === "ready" ? { ...p, state: setDishPick(p.state, date, meal, dishId) } : p))
        }
        onDishAdd={(date, meal) => void run((s) => pickDish(deps, s, date, meal))}
        onSuggest={() => void suggest()}
        onBack={props.onBack}
      />
    );
  }
  if (phase.name === "failed") {
    return (
      <section data-testid="plan-load-failed">
        <p role="alert">Your plan could not be read. Try again.</p>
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
    <p role="status" data-testid="plan-loading">
      Working on it...
    </p>
  );
}
