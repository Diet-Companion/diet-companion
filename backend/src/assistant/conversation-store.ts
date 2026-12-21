/** One stored turn of a day's conversation (ADR-043/C-001 shape: sequence, role, content, outcome code). */
export interface StoredTurn {
  id: string;
  sequence: number;
  role: "owner" | "assistant";
  text: string;
  outcome: string | null;
  screen_ref: string | null;
  created_at: Date;
  /**
   * Set on the Owner turn of a photo message: the values read from the label as text, never the photo (ADR-055/C-003).
   * Null or absent on every other turn.
   */
  photo_read?: string | null;
  /** Set on a reply that refused a second memory change in one message (ADR-058/C-003). Null or absent otherwise. */
  memory_refusal?: string | null;
}

/** The reply a store appends: its text, outcome codes and, when it refused a memory change, the refusal code. */
export interface AppendedReply {
  text: string;
  outcome: string;
  screen_ref: string | null;
  at: Date;
  id?: string | undefined;
  memory_refusal?: string | null | undefined;
}

/**
 * The conversation storage seam (ADR-043, ADR-034/C-013). The Owner message and its completed reply are stored together,
 * in their own step after the outcome. A failed message is never passed here.
 */
export interface ConversationStore {
  /** The turns of the conversation of a day, in order. A day with none gives an empty list. */
  turnsOf(day: string): Promise<StoredTurn[]>;
  /** The days that have a stored conversation, newest first, each with its message count. Never deletes. */
  listDays(): Promise<Array<{ date: string; message_count: number }>>;
  /**
   * Deletes every conversation with its messages and undo rows, in one transaction (ADR-043/C-001, C-004). Memories,
   * entries and products stay. With no conversation it changes nothing.
   */
  deleteAll(): Promise<void>;
  /**
   * Reserves the ids of the next Owner message and its reply before the commit, so the undo rows can carry the reply's
   * id (ADR-034/C-013, C-014). Pass them to append. A message that wrote nothing never reserves.
   */
  reserveIds(): { owner: string; reply: string };
  /**
   * Deletes every conversation whose day is before `firstKeptDay` (YYYY-MM-DD), with its messages and undo rows, in one
   * transaction. Idempotent. Only sending a message calls it (ADR-043/C-003). Gives the number of conversations deleted.
   */
  deleteBefore(firstKeptDay: string): Promise<number>;
  /** Stores the Owner message and the reply; gives the reply's number in the day's conversation, from 1. */
  append(
    day: string,
    owner: { text: string; at: Date; id?: string | undefined; photo_read?: string | undefined },
    reply: AppendedReply,
  ): Promise<{ replyNumber: number }>;
}

/** How many days after its date a conversation stays readable: through D+30, gone from D+31 (REQ-033/AC-023, AC-024). */
export const RETENTION_DAYS = 30;

/**
 * The oldest day still readable when today is `today` (YYYY-MM-DD, the ADR-016 day function): today minus 30 days
 * (ADR-043/C-002). Ordinary 24-hour days are assumed; daylight-saving days are out of scope (REQ-033).
 */
export function oldestReadableDay(today: string): string {
  const [year, month, day] = today.split("-").map(Number) as [number, number, number];
  const moment = new Date(Date.UTC(year, month - 1, day - RETENTION_DAYS));
  return moment.toISOString().slice(0, 10);
}

/** The in-memory conversation store: conversations by date. */
export class InMemoryConversationStore implements ConversationStore {
  private readonly days = new Map<string, readonly StoredTurn[]>();

  constructor(private readonly newId: () => string) {}

  async turnsOf(day: string): Promise<StoredTurn[]> {
    return [...(this.days.get(day) ?? [])];
  }

  async listDays(): Promise<Array<{ date: string; message_count: number }>> {
    return [...this.days.entries()]
      .map(([date, turns]) => ({ date, message_count: turns.length }))
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  }

  async deleteAll(): Promise<void> {
    this.days.clear();
  }

  reserveIds(): { owner: string; reply: string } {
    return { owner: this.newId(), reply: this.newId() };
  }

  async deleteBefore(firstKeptDay: string): Promise<number> {
    let deleted = 0;
    for (const day of [...this.days.keys()]) {
      if (day < firstKeptDay) {
        this.days.delete(day);
        deleted += 1;
      }
    }
    return deleted;
  }

  async append(
    day: string,
    owner: { text: string; at: Date; id?: string | undefined; photo_read?: string | undefined },
    reply: AppendedReply,
  ): Promise<{ replyNumber: number }> {
    const turns = this.days.get(day) ?? [];
    const next: StoredTurn[] = [
      ...turns,
      {
        id: owner.id ?? this.newId(),
        sequence: turns.length + 1,
        role: "owner",
        text: owner.text,
        outcome: null,
        screen_ref: null,
        created_at: owner.at,
        ...(owner.photo_read === undefined ? {} : { photo_read: owner.photo_read }),
      },
      {
        id: reply.id ?? this.newId(),
        sequence: turns.length + 2,
        role: "assistant",
        text: reply.text,
        outcome: reply.outcome,
        screen_ref: reply.screen_ref,
        created_at: reply.at,
        ...(reply.memory_refusal == null ? {} : { memory_refusal: reply.memory_refusal }),
      },
    ];
    this.days.set(day, next);
    return { replyNumber: next.filter((turn) => turn.role === "assistant").length };
  }
}
