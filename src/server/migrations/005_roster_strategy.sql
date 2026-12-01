ALTER TABLE rosters ADD COLUMN optimization_strategy TEXT NOT NULL DEFAULT 'expected_points'
  CHECK (optimization_strategy IN ('expected_points', 'risk_averse'));
