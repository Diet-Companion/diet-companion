/** The planning notes as the API shows them (IF-001@2.2.0 PlanningNotes). */
export interface PlanningNotes {
  text: string;
  /** ISO date-time of the last save; null when nothing was saved. */
  updated_at: string | null;
}

/** The most characters the notes may hold, counted as Unicode code points (A-088, ADR-032/C-001). */
export const MAX_NOTES_CHARACTERS = 5000;

/** Planning notes storage seam (CMP-002 owns the table, ADR-032/C-001). One row at most. */
export interface PlanningNotesStore {
  /** The saved notes, or empty text with a null updated_at when nothing was saved. */
  read(): Promise<PlanningNotes>;
  /** Replaces the earlier text; it is not kept (REQ-023/AC-002). Stores the text exactly as given (REQ-023/AC-001). */
  save(text: string, now: Date): Promise<PlanningNotes>;
  /** Test seeding only (CMP-002 seeding_cleanup): removes the planning_notes row. Never called in production. */
  reset(): Promise<void>;
}

export class InMemoryPlanningNotesStore implements PlanningNotesStore {
  private row: { text: string; updatedAt: Date } | null = null;

  async read(): Promise<PlanningNotes> {
    if (!this.row) return { text: "", updated_at: null };
    return { text: this.row.text, updated_at: this.row.updatedAt.toISOString() };
  }

  async save(text: string, now: Date): Promise<PlanningNotes> {
    this.row = { text, updatedAt: new Date(now.getTime()) };
    return this.read();
  }

  async reset(): Promise<void> {
    this.row = null;
  }
}
