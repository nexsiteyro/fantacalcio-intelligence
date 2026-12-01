import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/server/db.js';

const temporaryDirectories = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe('database foundation', () => {
  it('creates a persistent, versioned schema and can reopen it without losing data', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'fantacalcio-intelligence-'));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, 'app.sqlite');

    const first = await openDatabase(databasePath);
    first.prepare('INSERT INTO seasons (name, created_at) VALUES (?, ?)').run('2026/27', '2026-07-01T00:00:00.000Z');
    first.close();

    const reopened = await openDatabase(databasePath);
    expect(reopened.prepare('SELECT name FROM seasons').get().name).toBe('2026/27');
    expect(reopened.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version).toBe(5);
    expect(() => reopened.prepare('INSERT INTO players (season_id, full_name, role, created_at, updated_at) VALUES (1, ?, ?, ?, ?)').run(
      'Ruolo non valido',
      'X',
      '2026-07-01T00:00:00.000Z',
      '2026-07-01T00:00:00.000Z',
    )).toThrow();
    reopened.close();
  });

  it('supports an isolated in-memory database for focused tests', async () => {
    const database = await openDatabase(':memory:');
    expect(database.prepare('SELECT COUNT(*) AS count FROM feeds').get().count).toBe(0);
    database.close();
  });
});
