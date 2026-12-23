-- Clipboard entries: only the owner can read them, and they have no public page.
ALTER TABLE items ADD COLUMN private INTEGER NOT NULL DEFAULT 0;
