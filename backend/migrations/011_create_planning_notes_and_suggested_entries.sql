-- 011: planning notes and suggested entries (ADR-032 option a, ADR-032/C-001). Forward-only (ADR-008/C-001).
-- Only new tables are added; day_entries is not altered (ADR-017/C-001, C-002).
-- planning_notes is used from IF-001@2.2.0 (REQ-023); suggested_entries is used by a later slice.

-- One row at most, with a fixed id. The length is counted in Unicode code points (A-088):
-- char_length counts characters, which are code points in a UTF8 database.
CREATE TABLE planning_notes (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  text text NOT NULL CHECK (char_length(text) <= 5000),
  updated_at timestamptz NOT NULL
);

CREATE TABLE suggested_entries (
  entry_id text PRIMARY KEY REFERENCES day_entries (id) ON DELETE CASCADE,
  edited boolean NOT NULL DEFAULT false
);
