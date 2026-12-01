import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../src/server/db.js';
import { BackgroundScheduler } from '../src/server/scheduler.js';
import { getSystemStatus } from '../src/server/status.js';

let database;

afterEach(() => {
  database?.close();
  database = undefined;
});

async function createFeed(providerKey, authorizationStatus, feedKey = 'availability') {
  const timestamp = '2026-11-01T12:00:00.000Z';
  const provider = database.prepare(`
    INSERT INTO providers (provider_key, display_name, authorization_status, created_at)
    VALUES (?, ?, ?, ?)
  `).run(providerKey, providerKey, authorizationStatus, timestamp);
  return database.prepare(`
    INSERT INTO feeds (provider_id, feed_key, display_name, cadence_minutes, enabled, created_at)
    VALUES (?, ?, ?, 60, 1, ?)
  `).run(Number(provider.lastInsertRowid), feedKey, feedKey, timestamp);
}

describe('persistent background scheduler', () => {
  it('queries only explicitly authorized providers and records actual successful checks', async () => {
    database = await openDatabase(':memory:');
    const authorized = await createFeed('licensed-provider', 'authorized');
    await createFeed('manual-import', 'manual_only', 'manual');
    const adapter = vi.fn(async () => ({
      sourceChecked: true,
      checkedAt: '2026-11-01T12:00:00.000Z',
      sourceReference: 'etag:revision-1',
      records: [{
        season: '2026/27',
        fullName: 'Calciatore Uno',
        role: 'A',
        clubName: 'Inter',
        factType: 'goals',
        factValue: 2,
        observedAt: '2026-11-01T11:00:00.000Z',
        confidence: 0.9,
        sourceReference: 'match:1:player:1',
      }],
    }));
    let clock = new Date('2026-11-01T12:00:00.000Z');
    const scheduler = new BackgroundScheduler({
      database,
      adapters: new Map([['licensed-provider', adapter]]),
      now: () => new Date(clock),
      logger: { error: vi.fn() },
    });

    const results = await scheduler.runDueFeeds();
    expect(adapter).toHaveBeenCalledOnce();
    expect(results).toEqual([{ feedId: Number(authorized.lastInsertRowid), status: 'succeeded', recordsSeen: 1, recordsChanged: 1 }]);
    expect(database.prepare(`
      SELECT last_attempted_at, last_checked_at, last_success_at, next_check_at, health_status
      FROM feeds WHERE id = ?
    `).get(Number(authorized.lastInsertRowid))).toMatchObject({
      last_attempted_at: '2026-11-01T12:00:00.000Z',
      last_checked_at: '2026-11-01T12:00:00.000Z',
      last_success_at: '2026-11-01T12:00:00.000Z',
      next_check_at: '2026-11-01T13:00:00.000Z',
      health_status: 'healthy',
    });
    expect(database.prepare('SELECT checked_at, source_reference FROM feed_runs').get()).toEqual({
      checked_at: '2026-11-01T12:00:00.000Z',
      source_reference: 'etag:revision-1',
    });
    expect(database.prepare('SELECT fact_type, fact_value FROM player_facts').get()).toEqual({
      fact_type: 'goals',
      fact_value: '2',
    });
    expect(database.prepare('SELECT COUNT(*) AS count FROM data_changes').get().count).toBe(3);
    clock = new Date('2026-11-01T14:01:00.000Z');
    expect(getSystemStatus(database, scheduler, clock).feedSummary.stale).toBe(1);
  });

  it('counts actual fact changes and remains idempotent on a repeated source snapshot', async () => {
    database = await openDatabase(':memory:');
    const feed = await createFeed('licensed-provider', 'authorized');
    let checkedAt = '2026-11-01T12:00:00.000Z';
    let sourceRevision = 1;
    let factValue = 2;
    const record = {
      season: '2026/27',
      fullName: 'Calciatore Uno',
      role: 'A',
      clubName: 'Inter',
      factType: 'goals',
      factValue,
      observedAt: '2026-11-01T11:00:00.000Z',
    };
    const scheduler = new BackgroundScheduler({
      database,
      adapters: new Map([['licensed-provider', async () => ({
        sourceChecked: true,
        checkedAt,
        sourceReference: `snapshot:${sourceRevision}`,
        records: [record],
      })]]),
      now: () => new Date(checkedAt),
      logger: { error: vi.fn() },
    });

    expect((await scheduler.runDueFeeds())[0]).toMatchObject({ recordsSeen: 1, recordsChanged: 1 });
    checkedAt = '2026-11-01T13:00:00.000Z';
    sourceRevision = 2;
    expect((await scheduler.runDueFeeds())[0]).toMatchObject({ recordsSeen: 1, recordsChanged: 0 });
    expect(database.prepare('SELECT COUNT(*) AS count FROM player_facts').get().count).toBe(1);
    expect(database.prepare('SELECT COUNT(*) AS count FROM data_changes').get().count).toBe(2);
    expect(database.prepare('SELECT COUNT(*) AS count FROM import_batches').get().count).toBe(2);
    expect(database.prepare('SELECT records_seen, records_changed FROM feed_runs ORDER BY id DESC').get())
      .toEqual({ records_seen: 1, records_changed: 0 });

    checkedAt = '2026-11-01T14:00:00.000Z';
    sourceRevision = 3;
    record.factValue = 3;
    expect((await scheduler.runDueFeeds())[0]).toMatchObject({ recordsSeen: 1, recordsChanged: 1 });
    expect(database.prepare('SELECT fact_value FROM player_facts').get().fact_value).toBe('3');
    expect(database.prepare('SELECT COUNT(*) AS count FROM player_facts').get().count).toBe(1);
    expect(database.prepare('SELECT records_seen, records_changed FROM feed_runs ORDER BY id DESC').get())
      .toEqual({ records_seen: 1, records_changed: 1 });
  });

  it('records missing connectors as failures without claiming a source check', async () => {
    database = await openDatabase(':memory:');
    const feed = await createFeed('authorized-but-unavailable', 'authorized');
    const scheduler = new BackgroundScheduler({
      database,
      now: () => new Date('2026-11-01T12:00:00.000Z'),
      logger: { error: vi.fn() },
    });

    const results = await scheduler.runDueFeeds();
    expect(results[0]).toMatchObject({ status: 'failed' });
    expect(results[0].error).toContain('nessuna fonte è stata interrogata');
    expect(database.prepare(`
      SELECT last_attempted_at, last_checked_at, last_success_at, next_check_at, health_status,
        consecutive_failures
      FROM feeds WHERE id = ?
    `).get(Number(feed.lastInsertRowid))).toMatchObject({
      last_attempted_at: '2026-11-01T12:00:00.000Z',
      last_checked_at: null,
      last_success_at: null,
      next_check_at: '2026-11-01T12:01:00.000Z',
      health_status: 'degraded',
      consecutive_failures: 1,
    });
    expect(database.prepare('SELECT status, error_message FROM feed_runs').get().status).toBe('failed');
  });

  it('refuses success-shaped results that do not prove a checked source', async () => {
    database = await openDatabase(':memory:');
    const feed = await createFeed('licensed-provider', 'authorized');
    const scheduler = new BackgroundScheduler({
      database,
      adapters: new Map([['licensed-provider', async () => ({ recordsSeen: 0, recordsChanged: 0 })]]),
      now: () => new Date('2026-11-01T12:00:00.000Z'),
      logger: { error: vi.fn() },
    });

    await scheduler.runDueFeeds();
    expect(database.prepare('SELECT status FROM feed_runs').get().status).toBe('failed');
    expect(database.prepare('SELECT last_checked_at FROM feeds WHERE id = ?').get(Number(feed.lastInsertRowid)).last_checked_at).toBeNull();
  });

  it('does not persist malformed feed records or mark their check as successful', async () => {
    database = await openDatabase(':memory:');
    const feed = await createFeed('licensed-provider', 'authorized');
    const scheduler = new BackgroundScheduler({
      database,
      adapters: new Map([['licensed-provider', async () => ({
        sourceChecked: true,
        checkedAt: '2026-11-01T12:00:00.000Z',
        sourceReference: 'snapshot:invalid',
        records: [{
          season: '2026/27',
          fullName: 'Calciatore Uno',
          role: 'X',
          clubName: 'Inter',
          factType: 'goals',
          factValue: 1,
          observedAt: '2026-11-01T11:00:00.000Z',
        }],
      })]]),
      now: () => new Date('2026-11-01T12:00:00.000Z'),
      logger: { error: vi.fn() },
    });

    const result = await scheduler.runDueFeeds();

    expect(result[0]).toMatchObject({ status: 'failed' });
    expect(database.prepare('SELECT COUNT(*) AS count FROM player_facts').get().count).toBe(0);
    expect(database.prepare('SELECT last_checked_at, health_status FROM feeds WHERE id = ?').get(Number(feed.lastInsertRowid)))
      .toMatchObject({ last_checked_at: null, health_status: 'degraded' });
    expect(database.prepare('SELECT status FROM feed_runs').get().status).toBe('failed');
  });

  it('leaves last-good feed data untouched when a source fails', async () => {
    database = await openDatabase(':memory:');
    const feed = await createFeed('licensed-provider', 'authorized');
    const scheduler = new BackgroundScheduler({
      database,
      adapters: new Map([['licensed-provider', async () => { throw new Error('Provider non raggiungibile.'); }]]),
      now: () => new Date('2026-11-01T12:00:00.000Z'),
      logger: { error: vi.fn() },
    });
    const id = Number(feed.lastInsertRowid);
    database.prepare(`
      UPDATE feeds SET last_checked_at = ?, last_success_at = ?, last_error = NULL WHERE id = ?
    `).run('2026-11-01T10:00:00.000Z', '2026-11-01T10:00:00.000Z', id);

    await scheduler.runDueFeeds();
    expect(database.prepare('SELECT last_success_at, last_checked_at, health_status FROM feeds WHERE id = ?').get(id))
      .toMatchObject({
        last_success_at: '2026-11-01T10:00:00.000Z',
        last_checked_at: '2026-11-01T10:00:00.000Z',
        health_status: 'degraded',
      });
  });
});
