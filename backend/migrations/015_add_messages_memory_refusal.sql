-- 015: the code of a memory change a reply refused (ADR-058/C-003, REQ-032/AC-031 to AC-033).
-- Forward-only (ADR-008/C-001). Set on an assistant message whose reply refused a second memory change in one message
-- (value one_change_per_message); null on every other message, and on every message stored before this migration.
ALTER TABLE messages ADD COLUMN memory_refusal text;
