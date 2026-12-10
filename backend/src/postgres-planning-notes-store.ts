import type pg from "pg";
import type { PlanningNotes, PlanningNotesStore } from "./planning-notes-store.js";

interface NotesRow {
  text: string;
  updated_at: Date;
}

function toNotes(row: NotesRow | undefined): PlanningNotes {
  if (!row) return { text: "", updated_at: null };
  return { text: row.text, updated_at: row.updated_at.toISOString() };
}

/** PlanningNotesStore on PostgreSQL: parameterised SQL, no ORM (ADR-008). */
export class PostgresPlanningNotesStore implements PlanningNotesStore {
  constructor(private readonly pool: pg.Pool) {}

  async read(): Promise<PlanningNotes> {
    const found = await this.pool.query<NotesRow>("SELECT text, updated_at FROM planning_notes WHERE id = 1");
    return toNotes(found.rows[0]);
  }

  /** One statement, so the earlier text is replaced or left as it was. The length check of the table backs the route check. */
  async save(text: string, now: Date): Promise<PlanningNotes> {
    const saved = await this.pool.query<NotesRow>(
      `INSERT INTO planning_notes (id, text, updated_at) VALUES (1, $1, $2)
       ON CONFLICT (id) DO UPDATE SET text = EXCLUDED.text, updated_at = EXCLUDED.updated_at
       RETURNING text, updated_at`,
      [text, now],
    );
    return toNotes(saved.rows[0]);
  }

  async reset(): Promise<void> {
    await this.pool.query("DELETE FROM planning_notes");
  }
}
