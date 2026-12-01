import { describe, expect, it } from 'vitest';
import {
  analyzeLocalPlayers,
  analyzeLocalRoster,
  compareLocalPlayers,
  createLocalWorkspace,
  exportLocalCsv,
  importLocalCsv,
  runLocalBacktest,
  saveLocalRoster,
} from '../src/client/local-workspace.js';

const HEADER = 'season,full_name,role,club_name,fact_type,fact_value,observed_at,confidence,source_reference';

function importRows(rows) {
  const escape = (value) => /[",\r\n]/.test(String(value))
    ? `"${String(value).replaceAll('"', '""')}"`
    : String(value);
  const csv = [HEADER, ...rows.map((row) => row.map(escape).join(','))].join('\n');
  return importLocalCsv(createLocalWorkspace(), csv, 'test.csv', new Date('2026-12-01T12:00:00Z'));
}

describe('manual browser workspace', () => {
  it('imports valid CSV atomically and updates duplicate observations idempotently', () => {
    const first = importRows([
      ['2026/27', 'Giocatore Uno', 'A', 'Inter', 'fantasy_vote', '6.5', '2026-10-01', '0.8', 'manual:1'],
      ['2026/27', 'Giocatore, Due', 'A', 'Milan', 'fantasy_vote', '7', '2026-10-01', '', 'manual:2'],
    ]);

    expect(first.result).toMatchObject({ rowsSeen: 2, playersCreated: 2, factsCreated: 2, factsUpdated: 0 });
    expect(first.workspace.players[1].fullName).toBe('Giocatore, Due');
    expect(() => importLocalCsv(first.workspace, `${HEADER}\n2026/27,Errato,X,Inter,fantasy_vote,6,2026-10-01,,`))
      .toThrow('Riga 2: il ruolo deve essere P, D, C o A.');

    const repeated = importLocalCsv(first.workspace, [
      HEADER,
      '2026/27,Giocatore Uno,A,Inter,fantasy_vote,7,2026-10-01,0.8,manual:1',
    ].join('\n'), 'correzione.csv', new Date('2026-12-02T12:00:00Z'));
    expect(repeated.result).toMatchObject({ playersCreated: 0, factsCreated: 0, factsUpdated: 1 });
    expect(repeated.workspace.facts[0].factValue).toBe('7');
  });

  it('exports local facts in the existing backend CSV format for transfer', () => {
    const { workspace } = importRows([
      ['2026/27', 'Giocatore, Uno', 'A', 'Inter', 'fantasy_vote', '6.5', '2026-10-01', '0.8', 'manual:"1"'],
    ]);
    const csv = exportLocalCsv(workspace);
    const restored = importLocalCsv(createLocalWorkspace(), csv, 'trasferimento.csv');

    expect(csv).toContain('"Giocatore, Uno"');
    expect(csv).toContain('"manual:""1"""');
    expect(restored.result).toMatchObject({ rowsSeen: 1, playersCreated: 1, factsCreated: 1 });
    expect(restored.workspace.facts[0]).toMatchObject({
      factType: 'fantasy_vote',
      factValue: '6.5',
      sourceReference: 'manual:"1"',
    });
  });

  it('keeps analyses temporal and compares only players with the same role', () => {
    const { workspace } = importRows([
      ['2026/27', 'A', 'A', 'Inter', 'fantasy_vote', '6', '2026-10-01', '', 'a1'],
      ['2026/27', 'A', 'A', 'Inter', 'fantasy_vote', '8', '2026-10-02', '', 'a2'],
      ['2026/27', 'A', 'A', 'Inter', 'fantasy_vote', '10', '2026-10-03', '', 'a3'],
      ['2026/27', 'B', 'A', 'Milan', 'fantasy_vote', '4', '2026-10-01', '', 'b1'],
      ['2026/27', 'Portiere', 'P', 'Roma', 'fantasy_vote', '6', '2026-10-01', '', 'p1'],
    ]);
    const players = analyzeLocalPlayers(workspace, workspace.seasons[0].id, new Date('2026-10-02T23:59:59Z'));
    const playerA = players.find((player) => player.fullName === 'A');

    expect(playerA.expectedPoints.sampleSize).toBe(2);
    expect(playerA.expectedPoints.value).toBe(6.4);
    expect(() => compareLocalPlayers(players, [playerA.id, players.find((player) => player.role === 'P').id]))
      .toThrow('Il comparatore accetta solo giocatori dello stesso ruolo.');
    expect(compareLocalPlayers(players, [playerA.id, players.find((player) => player.fullName === 'B').id]).players)
      .toHaveLength(2);
  });

  it('saves and analyzes a Classic formation from imported evidence', () => {
    const roles = ['P', 'D', 'D', 'D', 'C', 'C', 'C', 'C', 'A', 'A', 'A'];
    const rows = roles.map((role, index) => [
      '2026/27', `Giocatore ${index + 1}`, role, 'Club', 'fantasy_vote',
      String(5 + index / 10), '2026-10-01', '', `fact:${index}`,
    ]);
    const { workspace } = importRows(rows);
    const seasonId = workspace.seasons[0].id;
    const saved = saveLocalRoster(workspace, {
      seasonId,
      teamName: 'La mia squadra',
      formation: '3-4-3',
      substitutionPolicy: 'same_role',
      maxSubstitutions: 3,
      players: workspace.players.map((player) => ({ playerId: player.id, slotType: 'starter' })),
    });
    const analysis = analyzeLocalRoster(saved.workspace, saved.roster.id);

    expect(analysis.currentLineup.completeEstimate).toBe(true);
    expect(analysis.optimalLineup.formation).toBe('3-4-3');
    expect(analysis.optimalLineup.status).toBe('estimated');
    const prudent = saveLocalRoster(saved.workspace, {
      seasonId,
      teamName: 'La mia squadra',
      formation: '3-4-3',
      substitutionPolicy: 'same_role',
      optimizationStrategy: 'risk_averse',
      maxSubstitutions: 3,
      players: workspace.players.map((player) => ({ playerId: player.id, slotType: 'starter' })),
    }, saved.roster.id);
    const prudentAnalysis = analyzeLocalRoster(prudent.workspace, prudent.roster.id);
    expect(prudentAnalysis.optimalLineup).toMatchObject({
      status: 'insufficient_data',
      strategy: 'risk_averse',
      formation: null,
    });
    expect(() => saveLocalRoster(workspace, {
      seasonId,
      teamName: 'Modulo non valido',
      formation: '4-4-2',
      players: workspace.players.map((player) => ({ playerId: player.id, slotType: 'starter' })),
    })).toThrow('Il modulo 4-4-2 non è rispettato');
  });

  it('excludes same-time observations from local backtests', () => {
    const { workspace } = importRows([
      ['2026/27', 'A', 'A', 'Inter', 'fantasy_vote', '6', '2026-10-01', '', 'a1'],
      ['2026/27', 'B', 'A', 'Milan', 'fantasy_vote', '9', '2026-10-01', '', 'b1'],
      ['2026/27', 'A', 'A', 'Inter', 'fantasy_vote', '8', '2026-10-02', '', 'a2'],
    ]);
    const result = runLocalBacktest(workspace, workspace.seasons[0].id, { through: new Date('2026-10-03T00:00:00Z') });

    expect(result.observationsEvaluated).toBe(1);
    expect(result.evaluations[0].priorPlayerObservations).toBe(1);
    expect(result.evaluations[0].priorRoleObservations).toBe(2);
  });
});
