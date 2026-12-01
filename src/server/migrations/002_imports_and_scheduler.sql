ALTER TABLE feeds ADD COLUMN last_attempted_at TEXT;
ALTER TABLE feeds ADD COLUMN last_success_at TEXT;
ALTER TABLE player_facts ADD COLUMN source_hash TEXT;
ALTER TABLE player_facts ADD COLUMN updated_at TEXT;

CREATE UNIQUE INDEX idx_player_facts_source_hash
  ON player_facts(source_hash);

CREATE TABLE import_batches (
  id INTEGER PRIMARY KEY,
  filename TEXT NOT NULL,
  source_provider_id INTEGER NOT NULL REFERENCES providers(id),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  rows_seen INTEGER NOT NULL DEFAULT 0 CHECK (rows_seen >= 0),
  players_created INTEGER NOT NULL DEFAULT 0 CHECK (players_created >= 0),
  facts_created INTEGER NOT NULL DEFAULT 0 CHECK (facts_created >= 0),
  facts_updated INTEGER NOT NULL DEFAULT 0 CHECK (facts_updated >= 0),
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
  error_message TEXT
);

CREATE INDEX idx_import_batches_started ON import_batches(started_at);
