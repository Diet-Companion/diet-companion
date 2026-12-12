-- 012: assistant tables (ADR-043 option a, ADR-034 option a, ADR-035 option a, ADR-036 option a, CMP-002).
-- Forward-only (ADR-008/C-001). Only new tables are added; no existing table is altered (ADR-034/C-012, ADR-036/C-001).

-- ADR-043/C-001: one conversation per day, by the Owner-zone date.
CREATE TABLE conversations (
  id text PRIMARY KEY,
  day date NOT NULL UNIQUE
);

-- ADR-043/C-001: the messages of a conversation, in sequence order. Deleting a conversation deletes its messages.
CREATE TABLE messages (
  id text PRIMARY KEY,
  conversation_id text NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  sequence integer NOT NULL CHECK (sequence >= 1),
  role text NOT NULL CHECK (role IN ('owner', 'assistant')),
  content text NOT NULL,
  outcome text,
  screen_ref text,
  memory_refs text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL,
  UNIQUE (conversation_id, sequence)
);

-- ADR-034/C-012: undo rows of a reply. No foreign key to messages: they are written in the message transaction
-- before the reply is stored (ADR-034/C-013, C-014). Deleting a conversation removes them in code, in a later slice.
CREATE TABLE assistant_undo (
  reply_id text NOT NULL,
  seq integer NOT NULL,
  kind text NOT NULL,
  "before" jsonb NOT NULL,
  PRIMARY KEY (reply_id, seq)
);

-- ADR-034/C-012, C-016: marks set by the assistant. No foreign key: the target is in one of two tables.
CREATE TABLE assistant_marks (
  target_type text NOT NULL CHECK (target_type IN ('entry', 'product')),
  target_id text NOT NULL,
  PRIMARY KEY (target_type, target_id)
);

-- ADR-036/C-001: memories. source_reply_id has no foreign key, so deleting messages never deletes a memory.
-- The text size limit is a configuration value (A-129), not a database check.
CREATE TABLE memories (
  id text PRIMARY KEY,
  text text NOT NULL,
  origin text NOT NULL CHECK (origin IN ('stated', 'noticed')),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  source_reply_id text
);

-- ADR-035/C-023: one row per model call; cost in integer micro-dollars; token counts as converse() returns them.
CREATE TABLE model_spend (
  id text PRIMARY KEY,
  recorded_at timestamptz NOT NULL,
  cost_micro_usd bigint NOT NULL CHECK (cost_micro_usd >= 0),
  model text NOT NULL,
  input_tokens integer NOT NULL,
  output_tokens integer NOT NULL,
  cache_read_input_tokens integer NOT NULL,
  cache_creation_input_tokens integer NOT NULL
);
CREATE INDEX model_spend_recorded_at ON model_spend (recorded_at);

-- ADR-035/C-024, C-026: one row at most, with a fixed id as planning_notes has. The migration inserts no row;
-- the slice that reads the setting inserts it with the deployment Owner zone (A-124).
CREATE TABLE app_settings (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  time_zone text NOT NULL,
  warned_month text
);
