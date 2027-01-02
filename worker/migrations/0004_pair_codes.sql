CREATE TABLE pair_codes (
  code TEXT PRIMARY KEY,
  secret_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  approved_at INTEGER
);

CREATE INDEX idx_pair_codes_expires ON pair_codes(expires_at);
