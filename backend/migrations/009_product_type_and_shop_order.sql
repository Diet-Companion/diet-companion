-- 009: product type and shop order (ADR-027 option a, REQ-002/AC-020 to AC-022, REQ-019). Forward-only (ADR-008/C-001).
-- Only a nullable column and a new table are added, so the previous revision keeps working (ADR-008/C-002).
-- Existing products keep no type (REQ-002/AC-021).
ALTER TABLE products
  ADD COLUMN type text,
  ADD CONSTRAINT products_type_check CHECK (type IS NULL OR type IN ('fruits', 'vegetable', 'meat', 'fish', 'bread', 'other'));

-- The order in which shops were added (ADR-027/C-006). shop_key is the normalised shop (R-003).
CREATE TABLE shop_order (
  shop_key text PRIMARY KEY,
  shop text NOT NULL,
  added_seq bigint GENERATED ALWAYS AS IDENTITY
);

-- Seed (A-069): products have no creation time, so existing shops other than Conad, Eurospin, Lidl and 'любой'
-- are ordered by normalised name.
INSERT INTO shop_order (shop_key, shop)
SELECT shop_key, shop FROM (
  SELECT DISTINCT ON (shop_key) shop_key, shop FROM (
    SELECT lower(btrim(regexp_replace(shop, '\s+', ' ', 'g'))) AS shop_key,
           btrim(regexp_replace(shop, '\s+', ' ', 'g')) AS shop
    FROM products
  ) s
  WHERE shop_key NOT IN ('conad', 'eurospin', 'lidl', 'любой')
  ORDER BY shop_key, shop
) d
ORDER BY shop_key;
