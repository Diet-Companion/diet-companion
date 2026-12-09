-- 010: daily balance and the weekly plan tables (ADR-027 option a, ADR-027/C-001). Forward-only (ADR-008/C-001).
-- Only new tables are added, so the previous revision keeps working (ADR-008/C-002).
-- The daily balance is used from IF-001@2.1.0 (REQ-018/AC-011); weekly_plan and plan_entries are used by a later slice.
CREATE TABLE daily_balance (
  nutrient text NOT NULL CHECK (nutrient IN ('calories', 'protein', 'fat')),
  meal text NOT NULL CHECK (meal IN ('breakfast', 'brunch', 'lunch', 'afternoon_snack', 'dinner')),
  share integer NOT NULL CHECK (share >= 0 AND share <= 100),
  PRIMARY KEY (nutrient, meal)
);

-- One row at most: a new plan replaces the old one (ADR-027/C-002).
CREATE TABLE weekly_plan (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  id text NOT NULL UNIQUE,
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE plan_entries (
  id text PRIMARY KEY,
  plan_id text NOT NULL REFERENCES weekly_plan (id) ON DELETE CASCADE,
  position integer NOT NULL CHECK (position >= 0),
  product_id text NOT NULL REFERENCES products (id),
  grams integer CHECK (grams > 0),
  pieces integer CHECK (pieces > 0),
  mark text CHECK (mark IN ('bought', 'cancelled')),
  alternative_entry_id text REFERENCES plan_entries (id) ON DELETE SET NULL,
  CHECK ((grams IS NOT NULL)::int + (pieces IS NOT NULL)::int = 1),
  UNIQUE (plan_id, product_id),
  UNIQUE (plan_id, position)
);
