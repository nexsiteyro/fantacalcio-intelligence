import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/server/db.js';
import { importPlayerFactsCsv } from '../src/server/imports.js';

let database;

afterEach(() => {
  database?.close();
  database = undefined;
});

const csv = (value = '12') => [
  'season,full_name,role,club_name,fact_type,fact_value,observed_at,confidence,source_reference',
  `2026/27,"Mario, Rossi",A,Inter,goals,${value},2026-10-01T10:00:00Z,0.8,feed:player-1`,
].join('\n');

describe('manual CSV import', () => {
  it('imports provenance, is idempotent and records corrections', async () => {
    database = await openDatabase(':memory:');
    const first = importPlayerFactsCsv(database, csv());
    const repeated = importPlayerFactsCsv(database, csv());
    const corrected = importPlayerFactsCsv(database, csv('13'));

    expect(first).toMatchObject({ rowsSeen: 1, playersCreated: 1, factsCreated: 1, factsUpdated: 0 });
    expect(repeated).toMatchObject({ playersCreated: 0, factsCreated: 0, factsUpdated: 0 });
    expect(corrected).toMatchObject({ playersCreated: 0, factsCreated: 0, factsUpdated: 1 });
    expect(database.prepare('SELECT full_name FROM players').get().full_name).toBe('Mario, Rossi');
    expect(database.prepare('SELECT fact_value FROM player_facts').get().fact_value).toBe('13');
    expect(database.prepare(`
      SELECT old_value, new_value, change_type, source_reference, providers.authorization_status
      FROM data_changes JOIN providers ON providers.id = data_changes.source_provider_id
      WHERE entity_type = 'player_fact' AND field_name = 'fact_value'
      ORDER BY data_changes.id DESC LIMIT 1
    `).get()).toMatchObject({
      old_value: '12',
      new_value: '13',
      change_type: 'import',
      source_reference: 'feed:player-1',
      authorization_status: 'manual_only',
    });
  });

  it('rejects invalid rows atomically and persists a failed import record', async () => {
    database = await openDatabase(':memory:');
    const invalidCsv = csv().replace(',A,Inter,', ',X,Inter,');
    expect(() => importPlayerFactsCsv(database, invalidCsv, { filename: 'invalid.csv' }))
      .toThrow('Riga 2: Il ruolo deve essere P, D, C o A.');
    expect(database.prepare('SELECT COUNT(*) AS count FROM players').get().count).toBe(0);
    expect(database.prepare('SELECT status, error_message FROM import_batches').get()).toMatchObject({
      status: 'failed',
      error_message: 'Riga 2: Il ruolo deve essere P, D, C o A.',
    });
  });

  it('rejects malformed quoted fields without writing partial data', async () => {
    database = await openDatabase(':memory:');
    expect(() => importPlayerFactsCsv(database, `${csv()}\n"unfinished`)).toThrow('Campo CSV tra virgolette non terminato.');
    expect(database.prepare('SELECT COUNT(*) AS count FROM players').get().count).toBe(0);
    expect(database.prepare('SELECT status FROM import_batches').get().status).toBe('failed');
  });

  it('records a club transfer without duplicating the player or his observation', async () => {
    database = await openDatabase(':memory:');
    importPlayerFactsCsv(database, csv());
    const transfer = importPlayerFactsCsv(database, csv().replace(',Inter,', ',Roma,'));
    expect(transfer).toMatchObject({ playersCreated: 0, factsCreated: 0, factsUpdated: 0 });
    expect(database.prepare(`
      SELECT clubs.name AS clubName FROM players JOIN clubs ON clubs.id = players.club_id
    `).get().clubName).toBe('Roma');
    expect(database.prepare(`
      SELECT old_value, new_value, change_type FROM data_changes WHERE field_name = 'club_name'
    `).get()).toMatchObject({ old_value: 'Inter', new_value: 'Roma', change_type: 'import' });
  });
});
