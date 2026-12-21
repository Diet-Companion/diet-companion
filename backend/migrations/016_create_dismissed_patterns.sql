-- 016: noticed patterns the Owner deleted are never offered again (ADR-056/C-001, REQ-032/AC-029, AC-030, AC-034, R-037).
-- Forward-only (ADR-008/C-001).
-- pattern_key: the candidate id a noticed memory was saved from; null on a stated memory and on a noticed memory saved
-- before this migration (ADR-056 A-175). Set only when a noticed memory is saved; an edit of the text never changes it.
ALTER TABLE memories ADD COLUMN pattern_key text;

-- One row per dismissed pattern. It holds no memory text and no memory id, and has no foreign key or cascade
-- from memories or messages (ADR-056/C-001).
CREATE TABLE dismissed_patterns (
  pattern_key text PRIMARY KEY,
  dismissed_at timestamptz NOT NULL
);
