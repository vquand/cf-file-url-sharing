-- SQLite cannot alter a CHECK constraint, so rebuild items to allow kind = 'text'.
CREATE TABLE items_new (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('url', 'video', 'text')),
  status TEXT NOT NULL CHECK (status IN ('uploading', 'active', 'expired')),
  ttl_hours INTEGER NOT NULL DEFAULT 24,
  target_url TEXT,
  filename TEXT,
  mime TEXT,
  size INTEGER,
  duration_s REAL,
  has_thumb INTEGER NOT NULL DEFAULT 0,
  upload_id TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  expired_at INTEGER,
  views INTEGER NOT NULL DEFAULT 0,
  scan_uuid TEXT,
  scan_status TEXT,
  scan_report TEXT,
  scanned_at INTEGER,
  text_body TEXT
);

INSERT INTO items_new (
  id, kind, status, ttl_hours, target_url, filename, mime, size, duration_s, has_thumb,
  upload_id, created_at, expires_at, expired_at, views, scan_uuid, scan_status, scan_report, scanned_at
)
SELECT
  id, kind, status, ttl_hours, target_url, filename, mime, size, duration_s, has_thumb,
  upload_id, created_at, expires_at, expired_at, views, scan_uuid, scan_status, scan_report, scanned_at
FROM items;

DROP TABLE items;
ALTER TABLE items_new RENAME TO items;
CREATE INDEX idx_items_status_exp ON items(status, expires_at);
