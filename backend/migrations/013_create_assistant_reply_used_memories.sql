-- 013: the memories a reply used (ADR-053 option a, ADR-052 option c). Forward-only (ADR-008/C-001).
-- Only a new table is added; no existing table is altered (ADR-053/C-002).
-- No foreign key to messages or memories: the rows are written in the message transaction before the reply is stored,
-- and deleting a memory or a conversation never cascades into them (ADR-053/C-002).
CREATE TABLE assistant_reply_used_memories (
  reply_id text NOT NULL,
  memory_id text NOT NULL,
  PRIMARY KEY (reply_id, memory_id)
);
