-- 014: the label values read from a photo sent with an assistant message (ADR-055/C-003, REQ-031).
-- Forward-only (ADR-008/C-001). The column holds only the read values as text, never the photo. It is set on the Owner
-- message of a photo message and is null on every other message. It goes with its conversation on the purge and on delete.
ALTER TABLE messages ADD COLUMN photo_read text;
