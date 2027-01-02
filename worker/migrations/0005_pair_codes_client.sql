ALTER TABLE pair_codes ADD COLUMN client_hash TEXT NOT NULL DEFAULT '';

CREATE INDEX idx_pair_codes_client_expires ON pair_codes(client_hash, expires_at);
