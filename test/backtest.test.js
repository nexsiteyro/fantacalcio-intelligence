import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/server/db.js';
import { importPlayerFactsCsv } from '../src/server/imports.js';
import { runWalkForwardBacktest } from '../src/server/backtest.js';

let database;

afterEach(() => {
  database?.close();
  database = undefined;
});

describe('temporal backtesting', () => {
  it('evaluates only prior observations and reports comparable simple baselines', async () => {
    database = await openDatabase(':memory:');
    const csv = [
      'season,full_name,role,club_name,fact_type,fact_value,observed_at,source_reference',
      '2026/27,Attaccante Uno,A,Inter,fantasy_vote,5,2026-10-01,uno:1',
      '2026/27,Attaccante Due,A,Roma,fantasy_vote,9,2026-10-01,due:1',
      '2026/27,Attaccante Uno,A,Inter,fantasy_vote,6,2026-10-02,uno:2',
      '2026/27,Attaccante Due,A,Roma,fantasy_vote,9,2026-10-02,due:2',
      '2026/27,Attaccante Uno,A,Inter,fantasy_vote,7,2026-10-03,uno:3',
      '2026/27,Attaccante Due,A,Roma,fantasy_vote,9,2026-10-03,due:3',
      '2026/27,Attaccante Uno,A,Inter,fantasy_vote,8,2026-10-04,uno:4',
      '2026/27,Attaccante Due,A,Roma,fantasy_vote,9,2026-10-04,due:4',
      '2026/27,Attaccante Due,A,Roma,fantasy_vote,100,2026-10-05,due:5',
    ].join('\n');
    importPlayerFactsCsv(database, csv);

    const result = runWalkForwardBacktest(database, {
      seasonId: 1,
      through: '2026-10-04T23:59:59Z',
    });

    expect(result.observationsEvaluated).toBe(6);
    expect(result.targetsSkippedWithoutHistory).toBe(2);
    expect(result.evaluations).toHaveLength(6);
    expect(result.evaluations.every((row) => row.priorPlayerObservations >= 1)).toBe(true);
    expect(result.evaluations.every((row) => row.observedAt <= result.window.through)).toBe(true);
    expect(result.evaluations.find((row) => row.observedAt.startsWith('2026-10-02'))).toMatchObject({
      priorRoleObservations: 2,
      predictions: { rollingPlayerMean: 5, roleMean: 7 },
    });
    expect(result.baselines.rollingPlayerMean.samples).toBe(6);
    expect(result.baselines.roleMean.mae).not.toBeNull();
    expect(result.baselines.roleShrunkMean.rmse).not.toBeNull();
    expect(result.accuracyClaim).toBeNull();
    expect(result.methodology).toContain('strettamente prima');
  });

  it('normalizes offset timestamps before ordering history and excludes same-time observations', async () => {
    database = await openDatabase(':memory:');
    const csv = [
      'season,full_name,role,club_name,fact_type,fact_value,observed_at',
      '2026/27,Attaccante Uno,A,Inter,fantasy_vote,4,2026-10-01T10:00:00+02:00',
      '2026/27,Attaccante Due,A,Roma,fantasy_vote,20,2026-10-01T08:00:00Z',
      '2026/27,Attaccante Uno,A,Inter,fantasy_vote,8,2026-10-02T10:00:00+02:00',
    ].join('\n');
    importPlayerFactsCsv(database, csv);

    const stored = database.prepare(`
      SELECT observed_at FROM player_facts ORDER BY observed_at, id
    `).all().map((row) => row.observed_at);
    expect(stored).toEqual([
      '2026-10-01T08:00:00.000Z',
      '2026-10-01T08:00:00.000Z',
      '2026-10-02T08:00:00.000Z',
    ]);

    const result = runWalkForwardBacktest(database, { seasonId: 1, through: '2026-10-02T23:59:59Z' });
    expect(result.evaluations).toHaveLength(1);
    expect(result.evaluations[0].priorRoleObservations).toBe(2);
    expect(result.evaluations[0].predictions.roleMean).toBe(12);
  });
});
