import { useEffect, useState } from "react";
import { MemoriesView } from "./MemoriesView";
import type { MemoriesApi, Memory } from "./memoriesApi";
import { removeMemory, saveEdit } from "./memoriesLogic";

export interface MemoriesScreenProps {
  api: MemoriesApi;
  onUnauthorized: () => void;
  onBack: () => void;
}

type Phase = { name: "loading" } | { name: "failed" } | { name: "ready"; items: Memory[] };

// Reads the memories each time it opens, so the page always shows what the server holds.
export function MemoriesScreen(props: MemoriesScreenProps) {
  const { api, onUnauthorized } = props;
  const [phase, setPhase] = useState<Phase>({ name: "loading" });
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [error, setError] = useState<"blank" | "too_long" | "failed" | null>(null);
  // The memory whose delete question is shown. Leaving the page drops it, which counts as keep (REQ-032/AC-025).
  const [confirming, setConfirming] = useState<string | null>(null);

  async function load() {
    setPhase({ name: "loading" });
    const result = await api.listMemories();
    if (result.kind === "unauthorized") onUnauthorized();
    else if (result.kind === "ok") setPhase({ name: "ready", items: result.items });
    else setPhase({ name: "failed" });
  }

  async function save() {
    if (phase.name !== "ready" || !editing) return;
    const outcome = await saveEdit(api, phase.items, editing.id, editing.text);
    if (outcome.kind === "unauthorized") return onUnauthorized();
    if (outcome.kind === "refused") return setError(outcome.reason);
    if (outcome.kind === "failed") return setError("failed");
    setPhase({ name: "ready", items: outcome.items });
    setEditing(null);
    setError(null);
  }

  async function remove(memory: Memory) {
    if (phase.name !== "ready") return;
    setConfirming(null);
    const outcome = await removeMemory(api, phase.items, memory.id);
    if (outcome.kind === "unauthorized") return onUnauthorized();
    if (outcome.kind === "failed") return setError("failed");
    setPhase({ name: "ready", items: outcome.items });
    setEditing((e) => (e?.id === memory.id ? null : e));
    setError(null);
  }

  useEffect(() => {
    void load();
  }, []);

  if (phase.name === "ready") {
    return (
      <MemoriesView
        items={phase.items}
        editing={editing}
        error={error}
        onEdit={(memory) => {
          setEditing({ id: memory.id, text: memory.text });
          setError(null);
        }}
        onChange={(text) => setEditing((e) => (e ? { ...e, text } : e))}
        onSave={() => void save()}
        onCancel={() => {
          setEditing(null);
          setError(null);
        }}
        confirming={confirming}
        onDelete={(memory) => {
          setConfirming(memory.id);
          setEditing(null);
          setError(null);
        }}
        onConfirmDelete={(memory) => void remove(memory)}
        onKeep={() => setConfirming(null)}
        onBack={props.onBack}
      />
    );
  }
  if (phase.name === "failed") {
    return (
      <section data-testid="memories-load-failed">
        <p role="alert">Your memories could not be read. Try again.</p>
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
    <p role="status" data-testid="memories-loading">
      Working on it...
    </p>
  );
}
