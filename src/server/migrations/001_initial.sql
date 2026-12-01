CREATE TABLE seasons (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  starts_on TEXT,
  ends_on TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (name)
);

CREATE TABLE providers (
  id INTEGER PRIMARY KEY,
  provider_key TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  authorization_status TEXT NOT NULL
    CHECK (authorization_status IN ('unverified', 'authorized', 'manual_only', 'disabled')),
  terms_url TEXT,
  verified_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE feeds (
  id INTEGER PRIMARY KEY,
  provider_id INTEGER NOT NULL REFERENCES providers(id),
  feed_key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  cadence_minutes INTEGER NOT NULL CHECK (cadence_minutes > 0),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  last_checked_at TEXT,
  next_check_at TEXT,
  health_status TEXT NOT NULL DEFAULT 'not_configured'
    CHECK (health_status IN ('not_configured', 'healthy', 'degraded', 'stale', 'disabled')),
  last_error TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  created_at TEXT NOT NULL,
  UNIQUE (provider_id, feed_key)
);

CREATE TABLE feed_runs (
  id INTEGER PRIMARY KEY,
  feed_id INTEGER NOT NULL REFERENCES feeds(id),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'skipped')),
  records_seen INTEGER NOT NULL DEFAULT 0 CHECK (records_seen >= 0),
  records_changed INTEGER NOT NULL DEFAULT 0 CHECK (records_changed >= 0),
  error_message TEXT
);

CREATE TABLE clubs (
  id INTEGER PRIMARY KEY,
  season_id INTEGER NOT NULL REFERENCES seasons(id),
  name TEXT NOT NULL,
  short_name TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (season_id, name)
);

CREATE TABLE players (
  id INTEGER PRIMARY KEY,
  season_id INTEGER NOT NULL REFERENCES seasons(id),
  club_id INTEGER REFERENCES clubs(id),
  full_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('P', 'D', 'C', 'A')),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (season_id, full_name)
);

CREATE TABLE player_facts (
  id INTEGER PRIMARY KEY,
  player_id INTEGER NOT NULL REFERENCES players(id),
  fact_type TEXT NOT NULL,
  fact_value TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  source_provider_id INTEGER REFERENCES providers(id),
  source_reference TEXT,
  confidence REAL CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  created_at TEXT NOT NULL
);

CREATE TABLE data_changes (
  id INTEGER PRIMARY KEY,
  entity_type TEXT NOT NULL,
  entity_id INTEGER NOT NULL,
  field_name TEXT NOT NULL,
  old_value TEXT,
  new_value TEXT,
  change_type TEXT NOT NULL CHECK (change_type IN ('insert', 'update', 'delete', 'import')),
  source_provider_id INTEGER REFERENCES providers(id),
  source_reference TEXT,
  changed_at TEXT NOT NULL
);

CREATE INDEX idx_feeds_due ON feeds(enabled, next_check_at);
CREATE INDEX idx_feed_runs_feed_started ON feed_runs(feed_id, started_at);
CREATE INDEX idx_players_season_role ON players(season_id, role, active);
CREATE INDEX idx_player_facts_player_observed ON player_facts(player_id, observed_at);
CREATE INDEX idx_data_changes_entity_changed ON data_changes(entity_type, entity_id, changed_at);
