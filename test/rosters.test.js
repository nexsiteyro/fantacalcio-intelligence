import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/server/db.js';
import { importPlayerFactsCsv } from '../src/server/imports.js';
import { analyzeRoster, getRoster, saveRoster } from '../src/server/rosters.js';

let database;

afterEach(() => {
  database?.close();
  database = undefined;
});

async function seedSquad({ volatilityScenario = false } = {}) {
  database = await openDatabase(':memory:');
  const squad = [
    { name: 'Portiere Uno', role: 'P', score: 5, slotType: 'starter' },
    { name: 'Difensore Uno', role: 'D', score: 8, slotType: 'starter' },
    { name: 'Difensore Due', role: 'D', score: 7, slotType: 'starter' },
    { name: 'Difensore Tre', role: 'D', score: 6, slotType: 'starter' },
    { name: 'Centrocampista Uno', role: 'C', score: 8, slotType: 'starter' },
    { name: 'Centrocampista Due', role: 'C', score: 7, slotType: 'starter' },
    { name: 'Centrocampista Tre', role: 'C', score: 6, slotType: 'starter' },
    { name: 'Centrocampista Quattro', role: 'C', score: 5, slotType: 'starter' },
    { name: 'Attaccante Uno', role: 'A', score: 9, slotType: 'starter', officialStarting: false },
    { name: 'Attaccante Due', role: 'A', score: 8, slotType: 'starter' },
    { name: 'Attaccante Tre', role: 'A', score: 5, slotType: 'starter' },
    { name: 'Portiere Riserva', role: 'P', score: 3, slotType: 'bench', benchOrder: 1 },
    { name: 'Difensore Riserva', role: 'D', score: 5, slotType: 'bench', benchOrder: 2 },
    { name: 'Centrocampista Riserva', role: 'C', score: 9, slotType: 'bench', benchOrder: 3 },
    { name: 'Attaccante Riserva', role: 'A', score: 7, slotType: 'bench', benchOrder: 4 },
  ];
  const csvRows = [
    'season,full_name,role,club_name,fact_type,fact_value,observed_at,confidence,source_reference',
  ];
  const scenarioRatings = volatilityScenario ? {
    'Attaccante Uno': [8.8, 9.2, 8.8, 9.2],
    'Attaccante Due': [8.9, 8.9, 8.9, 8.9],
    'Attaccante Tre': [8.85, 8.85, 8.85, 8.85],
    'Attaccante Riserva': [8.8, 8.8, 8.8, 8.8],
  } : {};
  for (const player of squad) {
    const ratings = scenarioRatings[player.name] ?? [player.score, player.score, player.score, player.score];
    for (let match = 1; match <= 4; match += 1) {
      const day = String(match).padStart(2, '0');
      csvRows.push(`2026/27,${player.name},${player.role},Inter,fantasy_vote,${ratings[match - 1]},2026-10-${day},0.8,${player.name}:${match}`);
    }
    if (player.officialStarting !== undefined) {
      csvRows.push(`2026/27,${player.name},${player.role},Inter,official_starting,false,2026-10-05,0.9,official:${player.name}`);
    }
  }
  importPlayerFactsCsv(database, csvRows.join('\n'));

  const players = new Map(
    database.prepare('SELECT id, full_name AS name, role FROM players').all().map((player) => [player.name, player]),
  );
  const starters = squad.filter((player) => player.slotType === 'starter');
  const bench = squad.filter((player) => player.slotType === 'bench');
  return {
    players,
    input: {
      seasonId: 1,
      teamName: 'Squadra Demo',
      formation: '3-4-3',
      substitutionPolicy: 'same_role',
      maxSubstitutions: 3,
      players: [
        ...starters.map((player) => ({ playerId: players.get(player.name).id, slotType: 'starter' })),
        ...bench.map((player) => ({
          playerId: players.get(player.name).id,
          slotType: 'bench',
          benchOrder: player.benchOrder,
        })),
      ],
    },
  };
}

describe('saved Classic rosters and lineup analysis', () => {
  it('saves an ordered XI and bench, then ranks a complete data-backed lineup', async () => {
    const { input } = await seedSquad();
    const roster = saveRoster(database, input);
    const analysis = analyzeRoster(database, roster.id, { asOf: '2026-10-06T00:00:00.000Z' });

    expect(roster.optimizationStrategy).toBe('expected_points');
    expect(roster.players.filter((player) => player.slotType === 'starter')).toHaveLength(11);
    expect(roster.players.filter((player) => player.slotType === 'bench').map((player) => player.benchOrder))
      .toEqual([1, 2, 3, 4]);
    expect(analysis.currentLineup.completeEstimate).toBe(true);
    expect(analysis.optimalLineup.status).toBe('estimated');
    expect(analysis.optimalLineup.players).toHaveLength(11);
    expect(new Set(analysis.optimalLineup.players.map((player) => player.playerId)).size).toBe(11);
    expect(analysis.optimalLineup.expectedPoints).toBeGreaterThan(0);
    expect(analysis.evidenceWarnings).toEqual([]);
  });

  it('persists and applies a risk-averse objective without changing expected-point mode', async () => {
    const { input } = await seedSquad({ volatilityScenario: true });
    const roster = saveRoster(database, input);
    const expectedAnalysis = analyzeRoster(database, roster.id, { asOf: '2026-10-06T00:00:00.000Z' });
    expect(expectedAnalysis.optimalLineup.players.map((player) => player.fullName)).toContain('Attaccante Uno');

    const prudentRoster = saveRoster(database, { ...input, optimizationStrategy: 'risk_averse' }, roster.id);
    const prudentAnalysis = analyzeRoster(database, prudentRoster.id, { asOf: '2026-10-06T00:00:00.000Z' });

    expect(prudentRoster.optimizationStrategy).toBe('risk_averse');
    expect(prudentAnalysis.optimalLineup.strategy).toBe('risk_averse');
    expect(prudentAnalysis.optimalLineup.players.map((player) => player.fullName)).toContain('Attaccante Riserva');
    expect(prudentAnalysis.optimalLineup.players.map((player) => player.fullName)).not.toContain('Attaccante Uno');
    expect(prudentAnalysis.optimalLineup.riskPenalty).toBeGreaterThanOrEqual(0);
    expect(prudentAnalysis.optimalLineup.riskAdjustedPoints).toBeCloseTo(
      prudentAnalysis.optimalLineup.expectedPoints - prudentAnalysis.optimalLineup.riskPenalty,
      2,
    );
    expect(prudentAnalysis.optimalLineup.caveat).toContain('deviazione standard storica');
  });

  it('requires measurable variance evidence in risk-averse mode', async () => {
    const { input } = await seedSquad();
    const roster = saveRoster(database, { ...input, optimizationStrategy: 'risk_averse' });
    database.prepare(`
      DELETE FROM player_facts
      WHERE fact_type = 'fantasy_vote'
        AND id NOT IN (
          SELECT MIN(id) FROM player_facts WHERE fact_type = 'fantasy_vote' GROUP BY player_id
        )
    `).run();

    const analysis = analyzeRoster(database, roster.id);

    expect(analysis.optimalLineup).toMatchObject({
      status: 'insufficient_data',
      strategy: 'risk_averse',
      formation: null,
      players: [],
    });
    expect(analysis.optimalLineup.caveat).toContain('almeno due fantavoti');
  });

  it('uses the configured substitution rule and preserves bench order', async () => {
    const { input } = await seedSquad();
    const roster = saveRoster(database, input);
    const sameRolePlan = analyzeRoster(database, roster.id, { asOf: '2026-10-06T00:00:00.000Z' }).substitutionPlan;
    expect(sameRolePlan.substitutions[0]).toMatchObject({
      out: 'Attaccante Uno',
      in: 'Attaccante Riserva',
    });

    const anyRoleRoster = saveRoster(database, { ...input, substitutionPolicy: 'any_role' }, roster.id);
    const anyRolePlan = analyzeRoster(database, anyRoleRoster.id, { asOf: '2026-10-06T00:00:00.000Z' }).substitutionPlan;
    expect(anyRolePlan.substitutions[0]).toMatchObject({
      out: 'Attaccante Uno',
      in: 'Difensore Riserva',
    });
    expect(anyRolePlan.resultingFormation).toBe('4-4-2');
  });

  it('rejects invalid formations without changing an existing saved roster', async () => {
    const { input } = await seedSquad();
    const roster = saveRoster(database, input);
    const invalid = { ...input, formation: '5-4-1' };
    expect(() => saveRoster(database, invalid, roster.id)).toThrow('Il modulo 5-4-1 richiede 5 titolari nel ruolo D.');
    expect(getRoster(database, roster.id).formation).toBe('3-4-3');
  });

  it('does not present an optimal XI when imported facts cannot cover a complete formation', async () => {
    const { input } = await seedSquad();
    const roster = saveRoster(database, input);
    database.prepare('DELETE FROM player_facts WHERE player_id IN (SELECT player_id FROM roster_players WHERE roster_id = ?)').run(roster.id);
    const analysis = analyzeRoster(database, roster.id);
    expect(analysis.optimalLineup).toMatchObject({
      status: 'insufficient_data',
      formation: null,
      players: [],
      expectedPoints: null,
    });
    expect(analysis.evidenceWarnings).toHaveLength(15);
  });
});
