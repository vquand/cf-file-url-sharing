CREATE TABLE items (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('url', 'video')),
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
  scanned_at INTEGER
);

CREATE INDEX idx_items_status_exp ON items(status, expires_at);
