import type { FormEvent } from "react";
import type { AssistantMessage } from "./assistantApi";
import { NOT_SENT_TEXT, type ChatState, type HistoryState } from "./assistantLogic";

function MessageList(props: { messages: AssistantMessage[] }) {
  return (
    <ol data-testid="assistant-messages">
      {props.messages.map((m) => (
        <li
          key={m.id}
          data-testid="assistant-message"
          data-role={m.role}
          data-outcome={m.role === "assistant" ? (m.outcome ?? undefined) : undefined}
        >
          <p>{m.text}</p>
          {m.role === "owner" && m.had_photo === true ? (
            <p data-testid="assistant-photo-marker">Photo sent, not kept</p>
          ) : null}
        </li>
      ))}
    </ol>
  );
}

export interface AssistantChatViewProps {
  state: ChatState;
  onText: (text: string) => void;
  onSend: () => void;
  onPhoto?: (file: File) => void;
  onRemovePhoto?: () => void;
  onHistory: () => void;
  onBack: () => void;
}

// Controlled, so a failed send keeps the text as typed. While an answer is awaited the button is disabled.
export function AssistantChatView(props: AssistantChatViewProps) {
  const { state } = props;
  return (
    <section data-testid="assistant-screen">
      <h2>Assistant</h2>
      <button type="button" data-testid="assistant-back" onClick={props.onBack}>
        Back
      </button>
      <button type="button" data-testid="assistant-history" onClick={props.onHistory}>
        History
      </button>
      <MessageList messages={state.messages} />
      {state.error ? (
        <p role="alert" data-testid="assistant-error" data-reason={state.error}>
          {NOT_SENT_TEXT}
        </p>
      ) : null}
      {state.pending ? (
        <p role="status" data-testid="assistant-waiting">
          Waiting for the answer...
        </p>
      ) : null}
      <form
        noValidate
        onSubmit={(e: FormEvent<HTMLFormElement>) => {
          e.preventDefault();
          props.onSend();
        }}
      >
        <div className="field">
          <label htmlFor="assistant-input">Message</label>
          <input
            id="assistant-input"
            type="text"
            autoComplete="off"
            value={state.text}
            readOnly={state.pending}
            onChange={(e) => props.onText(e.target.value)}
            data-testid="assistant-input"
          />
        </div>
        <div className="field">
          <label htmlFor="assistant-photo">Label photo (one per message)</label>
          <input
            id="assistant-photo"
            type="file"
            accept="image/*"
            disabled={state.pending}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) props.onPhoto?.(file);
            }}
            data-testid="assistant-photo-input"
          />
        </div>
        {state.photo ? (
          <p data-testid="assistant-photo-added">{`Photo added: ${state.photo.name}`}</p>
        ) : null}
        {state.photo ? (
          <button
            type="button"
            data-testid="assistant-photo-remove"
            disabled={state.pending}
            onClick={() => props.onRemovePhoto?.()}
          >
            Remove photo
          </button>
        ) : null}
        {state.photoRefused ? (
          <p role="alert" data-testid="assistant-photo-refused">
            A message holds one photo. The first photo stays.
          </p>
        ) : null}
        {state.photoProblem === "too_large" ? (
          <p role="alert" data-testid="assistant-photo-too-large">
            The photo is too large. A photo can be at most 15 MiB.
          </p>
        ) : null}
        {state.photoProblem === "bad_type" ? (
          <p role="alert" data-testid="assistant-photo-bad-type">
            The file type is not accepted. Use a png, jpeg, gif or webp image.
          </p>
        ) : null}
        {state.error === "assistant.photo_invalid" ? (
          <p role="alert" data-testid="assistant-photo-invalid">
            The photo was refused: it is over 15 MiB or not a png, jpeg, gif or webp image.
          </p>
        ) : null}
        {state.needsText ? (
          <p role="alert" data-testid="assistant-needs-text">
            Type the text that names the shop before sending the photo.
          </p>
        ) : null}
        <button type="submit" data-testid="assistant-send" disabled={state.pending}>
          Send
        </button>
      </form>
    </section>
  );
}

export interface AssistantHistoryViewProps {
  state: HistoryState;
  onOpen: (date: string) => void;
  onBack: () => void;
}

// The past conversations, read-only: no input and no send control here.
export function AssistantHistoryView(props: AssistantHistoryViewProps) {
  const { state } = props;
  return (
    <section data-testid="assistant-history-view">
      <h2>Conversation history</h2>
      <button type="button" data-testid="assistant-history-back" onClick={props.onBack}>
        Back to the chat
      </button>
      {state.failed ? (
        <p role="alert" data-testid="assistant-history-error">
          The history could not be read. Try again.
        </p>
      ) : null}
      {state.items.length === 0 && !state.failed ? (
        <p data-testid="assistant-history-empty">No conversations yet.</p>
      ) : (
        <ul>
          {state.items.map((item) => (
            <li
              key={item.date}
              data-testid="assistant-history-item"
              data-date={item.date}
              data-count={item.message_count}
            >
              <button type="button" onClick={() => props.onOpen(item.date)}>
                {`${item.date} (${item.message_count} messages)`}
              </button>
            </li>
          ))}
        </ul>
      )}
      {state.opened ? (
        <div data-testid="assistant-history-conversation" data-date={state.opened.date}>
          <h3>{state.opened.date}</h3>
          <MessageList messages={state.opened.messages} />
        </div>
      ) : null}
    </section>
  );
}
