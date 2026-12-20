import { useEffect, useState } from "react";
import { AssistantChatView, AssistantHistoryView } from "./AssistantView";
import {
  addPhoto,
  canSend,
  checkBeforeSend,
  checkPhoto,
  refusePhoto,
  removePhoto,
  openChat,
  openHistory,
  openHistoryItem,
  sendMessage,
  typeText,
  type ChatDeps,
  type ChatState,
  type HistoryState,
} from "./assistantLogic";

export interface AssistantScreenProps {
  deps: ChatDeps;
  onUnauthorized: () => void;
  onBack: () => void;
}

type Phase =
  | { name: "loading" }
  | { name: "failed" }
  | { name: "ready"; chat: ChatState; history: HistoryState | null };

// Reads today and that day's conversation each time it opens (ADR-016/C-003). Logs nothing about messages.
export function AssistantScreen(props: AssistantScreenProps) {
  const { deps, onUnauthorized } = props;
  const [phase, setPhase] = useState<Phase>({ name: "loading" });

  async function load() {
    setPhase({ name: "loading" });
    const opened = await openChat(deps);
    if (opened.kind === "unauthorized") onUnauthorized();
    else if (opened.kind === "ok") setPhase({ name: "ready", chat: opened.chat, history: null });
    else setPhase({ name: "failed" });
  }

  function setChat(chat: ChatState) {
    setPhase((p) => (p.name === "ready" ? { ...p, chat } : p));
  }

  async function send() {
    if (phase.name !== "ready") return;
    const blocked = checkBeforeSend(phase.chat);
    if (blocked) {
      setChat(blocked);
      return;
    }
    if (!canSend(phase.chat)) return;
    const started: ChatState = { ...phase.chat, pending: true, error: null };
    setChat(started);
    const next = await sendMessage(deps.assistant, started);
    if (next.kind === "unauthorized") {
      onUnauthorized();
      return;
    }
    setChat(next.state);
  }

  // A photo that is too large or not an accepted image is refused here and not added (REQ-031/AC-022, AC-023).
  async function pickPhoto(file: File) {
    const problem = await checkPhoto(file);
    setPhase((p) => {
      if (p.name !== "ready") return p;
      return { ...p, chat: problem ? refusePhoto(p.chat, problem) : addPhoto(p.chat, file) };
    });
  }

  async function showHistory() {
    const next = await openHistory(deps.assistant);
    if (next.kind === "unauthorized") {
      onUnauthorized();
      return;
    }
    setPhase((p) => (p.name === "ready" ? { ...p, history: next.state } : p));
  }

  async function showItem(date: string) {
    if (phase.name !== "ready" || phase.history === null) return;
    const next = await openHistoryItem(deps.assistant, phase.history, date);
    if (next.kind === "unauthorized") {
      onUnauthorized();
      return;
    }
    setPhase((p) => (p.name === "ready" ? { ...p, history: next.state } : p));
  }

  useEffect(() => {
    void load();
  }, []);

  if (phase.name === "ready" && phase.history) {
    return (
      <AssistantHistoryView
        state={phase.history}
        onOpen={(date) => void showItem(date)}
        onBack={() => setPhase((p) => (p.name === "ready" ? { ...p, history: null } : p))}
      />
    );
  }
  if (phase.name === "ready") {
    return (
      <AssistantChatView
        state={phase.chat}
        onText={(text) => setPhase((p) => (p.name === "ready" ? { ...p, chat: typeText(p.chat, text) } : p))}
        onSend={() => void send()}
        onPhoto={(file) => void pickPhoto(file)}
        onRemovePhoto={() => setPhase((p) => (p.name === "ready" ? { ...p, chat: removePhoto(p.chat) } : p))}
        onHistory={() => void showHistory()}
        onBack={props.onBack}
      />
    );
  }
  if (phase.name === "failed") {
    return (
      <section data-testid="assistant-load-failed">
        <p role="alert">The assistant could not be opened. Try again.</p>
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
    <p role="status" data-testid="assistant-loading">
      Working on it...
    </p>
  );
}
