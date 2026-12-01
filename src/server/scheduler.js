import { importProviderFacts } from './imports.js';

const RETRY_BASE_MS = 60_000;
const RETRY_CAP_MS = 6 * 60 * 60 * 1_000;

export class BackgroundScheduler {
  constructor({
    database,
    adapters = new Map(),
    now = () => new Date(),
    intervalMs = 30_000,
    logger = console,
  }) {
    this.database = database;
    this.adapters = adapters;
    this.now = now;
    this.intervalMs = intervalMs;
    this.logger = logger;
    this.timer = null;
    this.activeRun = null;
    this.running = false;
    this.lastTickAt = null;
    this.lastError = null;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.scheduleRun();
    }, this.intervalMs);
    this.timer.unref?.();
    this.scheduleRun();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.activeRun) await this.activeRun.catch(() => {});
  }

  scheduleRun() {
    if (this.activeRun) return;
    const activeRun = this.runDueFeeds();
    this.activeRun = activeRun;
    activeRun.catch((error) => this.reportError(error)).finally(() => {
      if (this.activeRun === activeRun) this.activeRun = null;
    });
  }

  getStatus() {
    return {
      running: Boolean(this.timer),
      lastTickAt: this.lastTickAt,
      lastError: this.lastError,
      intervalMs: this.intervalMs,
    };
  }

  async runDueFeeds() {
    if (this.running) return [];
    this.running = true;
    const tickTime = this.now().toISOString();
    const outcomes = [];
    try {
      const dueFeeds = this.database.prepare(`
        SELECT feeds.*, providers.provider_key, providers.display_name AS provider_name
        FROM feeds
        JOIN providers ON providers.id = feeds.provider_id
        WHERE feeds.enabled = 1
          AND providers.authorization_status = 'authorized'
          AND (feeds.next_check_at IS NULL OR feeds.next_check_at <= ?)
        ORDER BY feeds.next_check_at, feeds.id
      `).all(tickTime);

      for (const feed of dueFeeds) {
        outcomes.push(await this.checkFeed(feed));
      }
      this.lastError = null;
      return outcomes;
    } catch (error) {
      this.reportError(error);
      throw error;
    } finally {
      this.lastTickAt = tickTime;
      this.running = false;
    }
  }

  async checkFeed(feed) {
    const startedAt = this.now().toISOString();
    const run = this.database.prepare(`
      INSERT INTO feed_runs (feed_id, started_at, status) VALUES (?, ?, 'running')
    `).run(feed.id, startedAt);
    const runId = Number(run.lastInsertRowid);
    this.database.prepare('UPDATE feeds SET last_attempted_at = ? WHERE id = ?').run(startedAt, feed.id);
    const adapter = this.adapters.get(feed.provider_key);

    try {
      if (!adapter) {
        throw new Error('Connettore autorizzato non configurato; nessuna fonte è stata interrogata.');
      }
      const result = await adapter({
        feed: { id: feed.id, key: feed.feed_key, name: feed.display_name },
        provider: { key: feed.provider_key, name: feed.provider_name },
        lastSuccessAt: feed.last_success_at,
      });
      validateAdapterResult(result, this.now());
      const imported = importProviderFacts(this.database, result.records, {
        providerId: feed.provider_id,
        filename: `feed-${String(feed.feed_key).slice(0, 245)}.csv`,
        sourceReference: result.sourceReference.trim(),
        recordSourceReference: `feed:${feed.provider_key}:${feed.feed_key}`,
        now: this.now,
      });
      const recordsSeen = imported.rowsSeen;
      const recordsChanged = imported.factsCreated + imported.factsUpdated;
      const finishedAt = this.now().toISOString();
      const sourceCheckedAt = new Date(result.checkedAt).toISOString();
      const nextCheckAt = new Date(Date.parse(finishedAt) + feed.cadence_minutes * 60_000).toISOString();

      this.database.transaction(() => {
        this.database.prepare(`
          UPDATE feed_runs
          SET finished_at = ?, checked_at = ?, source_reference = ?, status = 'succeeded',
              records_seen = ?, records_changed = ?
          WHERE id = ?
        `).run(finishedAt, sourceCheckedAt, result.sourceReference.trim(), recordsSeen, recordsChanged, runId);
        this.database.prepare(`
          UPDATE feeds
          SET last_checked_at = ?, last_success_at = ?, next_check_at = ?, health_status = 'healthy',
              last_error = NULL, consecutive_failures = 0
          WHERE id = ?
        `).run(sourceCheckedAt, sourceCheckedAt, nextCheckAt, feed.id);
      })();
      return { feedId: feed.id, status: 'succeeded', recordsSeen, recordsChanged };
    } catch (error) {
      const finishedAt = this.now().toISOString();
      const failures = feed.consecutive_failures + 1;
      const retryDelay = Math.min(RETRY_BASE_MS * (2 ** Math.min(failures - 1, 16)), RETRY_CAP_MS);
      const nextCheckAt = new Date(Date.parse(finishedAt) + retryDelay).toISOString();
      const errorMessage = error instanceof Error ? error.message : String(error);

      this.database.transaction(() => {
        this.database.prepare(`
          UPDATE feed_runs SET finished_at = ?, status = 'failed', error_message = ? WHERE id = ?
        `).run(finishedAt, errorMessage, runId);
        this.database.prepare(`
          UPDATE feeds
          SET next_check_at = ?, health_status = 'degraded', last_error = ?,
              consecutive_failures = ?
          WHERE id = ?
        `).run(nextCheckAt, errorMessage, failures, feed.id);
      })();
      this.logger.error?.(`Aggiornamento feed "${feed.feed_key}" non riuscito: ${errorMessage}`);
      return { feedId: feed.id, status: 'failed', error: errorMessage };
    }
  }

  reportError(error) {
    this.lastError = error instanceof Error ? error.message : String(error);
    this.logger.error?.(`Errore del processo scheduler: ${this.lastError}`);
  }
}

function validateAdapterResult(result, currentTime) {
  const checkedAt = Date.parse(result?.checkedAt);
  if (!result || result.sourceChecked !== true
    || typeof result.sourceReference !== 'string' || result.sourceReference.trim() === ''
    || !Number.isFinite(checkedAt) || checkedAt > currentTime.getTime()
    || !Array.isArray(result.records)) {
    throw new TypeError('Il connettore deve attestare il controllo e restituire record normalizzati, anche se vuoti.');
  }
}
