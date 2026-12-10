import { useEffect, useState } from "react";
import { PlanningNotesView } from "./PlanningNotesView";
import type { PlanningNotesApi } from "./planningNotesApi";
import { loadNotes, saveNotes, typeText, type NotesState } from "./planningNotesLogic";

export interface PlanningNotesScreenProps {
  api: PlanningNotesApi;
  onUnauthorized: () => void;
  onBack: () => void;
}

type Phase = { name: "loading" } | { name: "failed" } | { name: "ready"; state: NotesState };

// Reads the saved notes each time it opens, so the field always starts from what the server holds.
export function PlanningNotesScreen(props: PlanningNotesScreenProps) {
  const { api, onUnauthorized } = props;
  const [phase, setPhase] = useState<Phase>({ name: "loading" });

  async function load() {
    setPhase({ name: "loading" });
    const result = await loadNotes(api);
    if (result.kind === "unauthorized") {
      onUnauthorized();
    } else if (result.kind === "ok") {
      setPhase({ name: "ready", state: result.state });
    } else {
      setPhase({ name: "failed" });
    }
  }

  async function save() {
    if (phase.name !== "ready") return;
    const result = await saveNotes(api, phase.state);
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
      <PlanningNotesView
        state={phase.state}
        onChange={(text) => setPhase((p) => (p.name === "ready" ? { name: "ready", state: typeText(p.state, text) } : p))}
        onSave={() => void save()}
        onBack={props.onBack}
      />
    );
  }
  if (phase.name === "failed") {
    return (
      <section data-testid="planning-notes-load-failed">
        <p role="alert">Your planning notes could not be read. Try again.</p>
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
    <p role="status" data-testid="planning-notes-loading">
      Working on it...
    </p>
  );
}
