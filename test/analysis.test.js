import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/server/db.js';
import { analyzePlayers, comparePlayers } from '../src/server/analysis.js';
import { importPlayerFactsCsv } from '../src/server/imports.js';

let database;

afterEach(() => {
  database?.close();
  database = undefined;
});

function playerRows(name, club, scores, extraFacts = []) {
  const rows = scores.map((score, index) => {
    const day = String(index + 1).padStart(2, '0');
    return `2026/27,${name},A,${club},fantasy_vote,${score},2026-10-${day},0.8,match:${name}:${day}`;
  });
  return [...rows, ...extraFacts.map((fact) =>
    `2026/27,${name},A,${club},${fact.type},${fact.value},${fact.date ?? '2026-10-06'},0.9,source:${name}:${fact.type}`,
  )];
}

async function seedPlayers() {
  database = await openDatabase(':memory:');
  const rows = [
    'season,full_name,role,club_name,fact_type,fact_value,observed_at,confidence,source_reference',
    ...playerRows('Attaccante Uno', 'Inter', [8, 7, 9, 8, 7], [
      { type: 'official_starting', value: 'true' },
      { type: 'probable_starting', value: 'true' },
      { type: 'lineup_probability', value: '80%' },
      { type: 'availability', value: 'disponibile' },
      { type: 'market_price', value: '10' },
      { type: 'fantasy_vote', value: '10', date: '2026-10-11' },
    ]),
    ...playerRows('Attaccante Due', 'Roma', [5, 5, 4, 5, 5], [
      { type: 'official_starting', value: 'false' },
      { type: 'market_price', value: '10' },
    ]),
  ].join('\n');
  importPlayerFactsCsv(database, rows);
  return database.prepare('SELECT id, full_name FROM players ORDER BY full_name').all();
}

describe('player estimates and comparator', () => {
  it('uses only observations available at the analysis time and keeps source probabilities distinct', async () => {
    const players = await seedPlayers();
    const forwardId = players.find((player) => player.full_name === 'Attaccante Uno').id;
    const [forward] = analyzePlayers(database, {
      seasonId: 1,
      playerIds: [forwardId],
      asOf: new Date('2026-10-10T23:59:59.000Z'),
    });

    expect(forward.expectedPoints.sampleSize).toBe(5);
    expect(forward.expectedPoints.value).toBeGreaterThan(7);
    expect(forward.IS).toBe(100);
    expect(forward.confidence).toMatchObject({ coverage: 100 });
    expect(forward.sourceLineup).toMatchObject({
      probability: 0.8,
      origin: 'Importazione manuale',
      probableStarting: true,
      officialStarting: true,
      modelProbability: null,
    });
    expect(forward.recommendations.mustStart.status).toBe('candidato_must_start');
    expect(forward.recommendations.valueBet.status).toBe('candidato_value_bet');
  });

  it('compares only same-role players and gives explicit evidence-based avoid signals', async () => {
    const players = await seedPlayers();
    const comparison = comparePlayers(database, {
      seasonId: 1,
      playerIds: players.map((player) => player.id),
      asOf: '2026-10-10T23:59:59.000Z',
    });

    expect(comparison.role).toBe('A');
    expect(comparison.players[0].fullName).toBe('Attaccante Uno');
    expect(comparison.players[0].IS).toBeGreaterThan(comparison.players[1].IS);
    expect(comparison.players[1].recommendations.avoid.status).toBe('evitare');
    expect(() => comparePlayers(database, { seasonId: 1, playerIds: [players[0].id] }))
      .toThrow('Seleziona da 2 a 4 giocatori');
  });

  it('does not fabricate estimates or lineup probabilities when evidence is absent', async () => {
    database = await openDatabase(':memory:');
    const csv = [
      'season,full_name,role,club_name,fact_type,fact_value,observed_at',
      '2026/27,Senza dati,D,Lazio,availability,disponibile,2026-10-01',
    ].join('\n');
    importPlayerFactsCsv(database, csv);
    const playerId = database.prepare('SELECT id FROM players').get().id;
    const [analysis] = analyzePlayers(database, { seasonId: 1, playerIds: [playerId] });

    expect(analysis.expectedPoints.value).toBeNull();
    expect(analysis.IS).toBeNull();
    expect(analysis.sourceLineup.probability).toBeNull();
    expect(analysis.sourceLineup.modelProbability).toBeNull();
    expect(analysis.recommendations.safety.status).toBe('dati_insufficienti');
    expect(analysis.recommendations.valueBet.status).toBe('non_valutabile');
  });
});
