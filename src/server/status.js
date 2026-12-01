export function getSystemStatus(database, scheduler, now = new Date()) {
  const feeds = database.prepare(`
    SELECT feeds.*, providers.provider_key, providers.display_name AS provider_name,
      providers.authorization_status,
      (SELECT status FROM feed_runs WHERE feed_id = feeds.id ORDER BY started_at DESC, id DESC LIMIT 1) AS last_run_status
    FROM feeds
    JOIN providers ON providers.id = feeds.provider_id
    ORDER BY providers.display_name, feeds.display_name
  `).all().map((feed) => {
    let healthStatus = feed.health_status;
    if (!feed.enabled || feed.authorization_status !== 'authorized') {
      healthStatus = feed.enabled ? 'not_configured' : 'disabled';
    } else if (!feed.last_success_at || Date.parse(now) - Date.parse(feed.last_success_at) > feed.cadence_minutes * 2 * 60_000) {
      healthStatus = 'stale';
    }
    return {
      key: feed.feed_key,
      name: feed.display_name,
      provider: feed.provider_name,
      authorizationStatus: feed.authorization_status,
      enabled: Boolean(feed.enabled),
      cadenceMinutes: feed.cadence_minutes,
      lastAttemptedAt: feed.last_attempted_at,
      lastCheckedAt: feed.last_checked_at,
      lastSuccessAt: feed.last_success_at,
      nextCheckAt: feed.next_check_at,
      healthStatus,
      lastError: feed.last_error,
      lastRunStatus: feed.last_run_status,
    };
  });

  const playersBySeason = database.prepare(`
    SELECT seasons.name AS season, COUNT(players.id) AS playerCount
    FROM seasons
    LEFT JOIN players ON players.season_id = seasons.id AND players.active = 1
    GROUP BY seasons.id, seasons.name
    ORDER BY seasons.name DESC
  `).all();
  const latestImport = database.prepare(`
    SELECT filename, started_at AS startedAt, finished_at AS finishedAt, rows_seen AS rowsSeen,
      players_created AS playersCreated, facts_created AS factsCreated, facts_updated AS factsUpdated,
      status, error_message AS error
    FROM import_batches ORDER BY started_at DESC, id DESC LIMIT 1
  `).get() ?? null;

  return {
    generatedAt: now.toISOString(),
    scheduler: scheduler.getStatus(),
    feedSummary: {
      total: feeds.length,
      enabled: feeds.filter((feed) => feed.enabled).length,
      stale: feeds.filter((feed) => feed.healthStatus === 'stale').length,
      degraded: feeds.filter((feed) => feed.healthStatus === 'degraded').length,
      authorized: feeds.filter((feed) => feed.authorizationStatus === 'authorized').length,
    },
    freshnessPolicy: 'Un feed è stale dopo due cadenze senza un controllo riuscito; nessun dato viene cancellato.',
    feeds,
    playersBySeason,
    latestImport,
  };
}
