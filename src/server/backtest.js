import { estimateHistoricalPoints } from './analysis.js';

export class BacktestError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BacktestError';
  }
}

export function runWalkForwardBacktest(database, { seasonId, from = null, through = new Date() }) {
  const normalizedSeasonId = Number(seasonId);
  if (!Number.isSafeInteger(normalizedSeasonId) || normalizedSeasonId <= 0) {
    throw new BacktestError('seasonId deve essere un intero positivo.');
  }
  const endTime = normalizeTimestamp(through, 'through');
  const startTime = from === null ? null : normalizeTimestamp(from, 'from');
  if (startTime && Date.parse(startTime) > Date.parse(endTime)) {
    throw new BacktestError('from deve essere precedente o uguale a through.');
  }

  const observations = database.prepare(`
    SELECT player_facts.player_id AS playerId, players.role, player_facts.fact_value AS value,
      player_facts.observed_at AS observedAt, player_facts.id
    FROM player_facts
    JOIN players ON players.id = player_facts.player_id
    WHERE players.season_id = ? AND players.active = 1
      AND player_facts.fact_type = 'fantasy_vote' AND player_facts.observed_at <= ?
    ORDER BY player_facts.observed_at, player_facts.id
  `).all(normalizedSeasonId, endTime)
    .map((observation) => ({ ...observation, numericValue: Number(observation.value) }))
    .filter((observation) => Number.isFinite(observation.numericValue));

  const evaluations = [];
  let skippedWithoutHistory = 0;
  for (let targetIndex = 0; targetIndex < observations.length; targetIndex += 1) {
    const target = observations[targetIndex];
    if (startTime && Date.parse(target.observedAt) < Date.parse(startTime)) continue;

    const history = observations.slice(0, targetIndex).filter((observation) =>
      observation.observedAt < target.observedAt);
    const playerHistory = history
      .filter((observation) => observation.playerId === target.playerId)
      .map((observation) => observation.numericValue)
      .reverse();
    if (playerHistory.length === 0) {
      skippedWithoutHistory += 1;
      continue;
    }

    const roleHistory = history
      .filter((observation) => observation.role === target.role)
      .map((observation) => observation.numericValue);
    const personalMean = mean(playerHistory.slice(0, 5));
    const roleMean = mean(roleHistory);
    const estimate = estimateHistoricalPoints(playerHistory, roleHistory);
    if (estimate === null || roleMean === null) {
      skippedWithoutHistory += 1;
      continue;
    }
    evaluations.push({
      playerId: target.playerId,
      role: target.role,
      observedAt: target.observedAt,
      actual: target.numericValue,
      predictions: {
        rollingPlayerMean: personalMean,
        roleMean,
        roleShrunkMean: estimate.value,
      },
      priorPlayerObservations: playerHistory.length,
      priorRoleObservations: roleHistory.length,
    });
  }

  return {
    seasonId: normalizedSeasonId,
    window: { from: startTime, through: endTime },
    methodology: 'Walk-forward temporale: ogni target è confrontato solo con fantavoti osservati strettamente prima del suo timestamp. Modello: media degli ultimi cinque fantavoti del giocatore, corretta verso la media storica del ruolo con tre osservazioni equivalenti.',
    leakageProtection: 'Nessun dato con timestamp uguale o successivo al target entra nel calcolo.',
    observationsEvaluated: evaluations.length,
    targetsSkippedWithoutHistory: skippedWithoutHistory,
    baselines: {
      rollingPlayerMean: calculateMetrics(evaluations, 'rollingPlayerMean'),
      roleMean: calculateMetrics(evaluations, 'roleMean'),
      roleShrunkMean: calculateMetrics(evaluations, 'roleShrunkMean'),
    },
    evaluations,
    accuracyClaim: null,
  };
}

function calculateMetrics(evaluations, key) {
  const absoluteErrors = evaluations.map((row) => Math.abs(row.actual - row.predictions[key]));
  const squaredErrors = evaluations.map((row) => (row.actual - row.predictions[key]) ** 2);
  if (absoluteErrors.length === 0) return { samples: 0, mae: null, rmse: null };
  return {
    samples: absoluteErrors.length,
    mae: round(mean(absoluteErrors), 3),
    rmse: round(Math.sqrt(mean(squaredErrors)), 3),
  };
}

function normalizeTimestamp(value, name) {
  const timestamp = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(timestamp.getTime())) throw new BacktestError(`${name} non è una data valida.`);
  return timestamp.toISOString();
}

function mean(values) {
  return values.length ? values.reduce((total, value) => total + value, 0) / values.length : null;
}

function round(value, digits) {
  return Number(value.toFixed(digits));
}
