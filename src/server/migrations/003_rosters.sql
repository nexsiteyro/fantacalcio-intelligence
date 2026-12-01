CREATE TABLE rosters (
  id INTEGER PRIMARY KEY,
  season_id INTEGER NOT NULL REFERENCES seasons(id),
  team_name TEXT NOT NULL,
  formation TEXT NOT NULL
    CHECK (formation IN ('3-4-3', '3-5-2', '4-3-3', '4-4-2', '4-5-1', '5-3-2', '5-4-1')),
  substitution_policy TEXT NOT NULL DEFAULT 'same_role'
    CHECK (substitution_policy IN ('same_role', 'any_role')),
  max_substitutions INTEGER NOT NULL DEFAULT 3 CHECK (max_substitutions >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE roster_players (
  id INTEGER PRIMARY KEY,
  roster_id INTEGER NOT NULL REFERENCES rosters(id) ON DELETE CASCADE,
  player_id INTEGER NOT NULL REFERENCES players(id),
  slot_type TEXT NOT NULL CHECK (slot_type IN ('starter', 'bench')),
  slot_order INTEGER NOT NULL CHECK (slot_order >= 0),
  bench_order INTEGER,
  CHECK (
    (slot_type = 'starter' AND bench_order IS NULL)
    OR (slot_type = 'bench' AND bench_order IS NOT NULL AND bench_order > 0)
  ),
  UNIQUE (roster_id, player_id),
  UNIQUE (roster_id, slot_type, slot_order),
  UNIQUE (roster_id, bench_order)
);

CREATE INDEX idx_rosters_season ON rosters(season_id);
CREATE INDEX idx_roster_players_roster_slot ON roster_players(roster_id, slot_type, slot_order);
