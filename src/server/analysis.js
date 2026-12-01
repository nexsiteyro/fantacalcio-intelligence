const RECENT_OBSERVATIONS = 5;
const SHRINKAGE_OBSERVATIONS = 3;
const UNAVAILABLE_PATTERN = /out|unavailable|injur|infortun|squalific|indisponibil/i;

export function analyzePlayers(database, { seasonId, playerIds, asOf = new Date() }) {
  const analysisTime = asOf instanceof Date ? asOf : new Date(asOf);
  if (!Number.isFinite(analysisTime.getTime())) throw new TypeError('La data di analisi non è valida.');
  const analysisTimestamp = analysisTime.toISOString();
  const selectedIds = playerIds ? new Set(playerIds) : null;
  const allPlayers = database.prepare(`
    SELECT id, season_id AS seasonId, full_name AS fullName, role, club_id AS clubId,
      (SELECT name FROM clubs WHERE clubs.id = players.club_id) AS clubName
    FROM players
    WHERE season_id = ? AND active = 1
    ORDER BY full_name
  `).all(seasonId);

  if (selectedIds && allPlayers.filter((player) => selectedIds.has(player.id)).length !== selectedIds.size) {
    const foundIds = new Set(allPlayers.map((player) => player.id));
    const missingIds = [...selectedIds].filter((id) => !foundIds.has(id));
    throw new PlayerAnalysisError(`Giocatori non trovati nella stagione selezionata: ${missingIds.join(', ')}.`);
  }
  const playerById = new Map(allPlayers.map((player) => [player.id, player]));
  const players = selectedIds ? allPlayers.filter((player) => selectedIds.has(player.id)) : allPlayers;

  const facts = database.prepare(`
    SELECT player_facts.player_id AS playerId, player_facts.fact_type AS factType,
      player_facts.fact_value AS factValue, player_facts.observed_at AS observedAt,
      player_facts.source_reference AS sourceReference, player_facts.confidence,
      providers.display_name AS sourceName, providers.authorization_status AS sourceAuthorization
    FROM player_facts
    JOIN players ON players.id = player_facts.player_id
    LEFT JOIN providers ON providers.id = player_facts.source_provider_id
    WHERE players.season_id = ? AND players.active = 1 AND player_facts.observed_at <= ?
    ORDER BY player_facts.observed_at DESC, player_facts.id DESC
  `).all(seasonId, analysisTimestamp);

  const factsByPlayer = new Map(allPlayers.map((player) => [player.id, []]));
  const roleRatings = new Map();
  for (const fact of facts) {
    const player = playerById.get(fact.playerId);
    if (player && factsByPlayer.has(fact.playerId)) factsByPlayer.get(fact.playerId).push(fact);
    if (fact.factType === 'fantasy_vote' && player) {
      const value = Number(fact.factValue);
      if (Number.isFinite(value)) {
        if (!roleRatings.has(player.role)) roleRatings.set(player.role, []);
        roleRatings.get(player.role).push(value);
      }
    }
  }

  const allResults = allPlayers.map((player) => buildPlayerAnalysis(
    player,
    factsByPlayer.get(player.id) ?? [],
    roleRatings.get(player.role) ?? [],
    analysisTime,
  ));
  for (const role of new Set(allResults.map((result) => result.role))) {
    const rolePlayers = allResults.filter((result) => result.role === role && result.expectedPoints.value !== null);
    const values = rolePlayers.map((result) => result.expectedPoints.value);
    const minimum = values.length ? Math.min(...values) : null;
    const maximum = values.length ? Math.max(...values) : null;
    for (const player of rolePlayers) {
      const relativePerformance = maximum === minimum ? 0.5 : (player.expectedPoints.value - minimum) / (maximum - minimum);
      player.IS = Math.round((relativePerformance * 60) + (player.confidence.coverage * 0.4));
      player.recommendations.mustStart = getMustStartRecommendation(player);
    }
    const valueRanked = rolePlayers
      .filter((player) => player.recommendations.valueBet.pointsPerCredit !== undefined)
      .sort((left, right) => right.recommendations.valueBet.pointsPerCredit - left.recommendations.valueBet.pointsPerCredit);
    if (valueRanked.length > 1) {
      const candidateCount = Math.ceil(valueRanked.length / 4);
      for (const player of valueRanked.slice(0, candidateCount)) {
        player.recommendations.valueBet = {
          ...player.recommendations.valueBet,
          status: 'candidato_value_bet',
          reason: `Rapporto punti/credito nel quartile superiore tra ${valueRanked.length} giocatori dello stesso ruolo con quotazione importata.`,
        };
      }
    }
  }
  for (const player of allResults) {
    if (player.IS === null) player.recommendations.mustStart = { status: 'non_valutabile', reason: 'Campione di fantavoti assente.' };
  }
  return selectedIds ? allResults.filter((player) => selectedIds.has(player.id)) : allResults;
}

export function comparePlayers(database, { seasonId, playerIds, asOf = new Date() }) {
  if (!Array.isArray(playerIds) || playerIds.length < 2 || playerIds.length > 4) {
    throw new PlayerAnalysisError('Seleziona da 2 a 4 giocatori per il confronto.');
  }
  const uniqueIds = [...new Set(playerIds.map(Number))];
  if (uniqueIds.length !== playerIds.length || uniqueIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
    throw new PlayerAnalysisError('Gli identificativi dei giocatori devono essere interi univoci e positivi.');
  }
  if (!Number.isSafeInteger(Number(seasonId)) || Number(seasonId) <= 0) {
    throw new PlayerAnalysisError('seasonId deve essere un intero positivo.');
  }
  const analysis = analyzePlayers(database, { seasonId: Number(seasonId), playerIds: uniqueIds, asOf });
  const roles = new Set(analysis.map((player) => player.role));
  if (roles.size !== 1) throw new PlayerAnalysisError('Il comparatore accetta solo giocatori dello stesso ruolo.');
  return {
    role: analysis[0].role,
    asOf: asOf instanceof Date ? asOf.toISOString() : new Date(asOf).toISOString(),
    method: 'Media degli ultimi cinque fantavoti, corretta verso la media del ruolo con tre osservazioni equivalenti; IS relativo al gruppo confrontato.',
    players: analysis.sort((left, right) => (right.IS ?? -1) - (left.IS ?? -1)),
  };
}

export class PlayerAnalysisError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PlayerAnalysisError';
  }
}

export function estimateHistoricalPoints(playerValues, roleValues) {
  const recentValues = playerValues.slice(0, RECENT_OBSERVATIONS);
  const playerAverage = average(recentValues);
  if (playerAverage === null) return null;
  const roleAverage = average(roleValues);
  const value = ((playerAverage * recentValues.length)
    + ((roleAverage ?? playerAverage) * SHRINKAGE_OBSERVATIONS))
    / (recentValues.length + SHRINKAGE_OBSERVATIONS);
  return {
    value,
    playerAverage,
    sampleSize: recentValues.length,
    roleAverage,
  };
}

function buildPlayerAnalysis(player, facts, roleRatings, asOf) {
  const playerRatings = facts
    .filter((fact) => fact.factType === 'fantasy_vote')
    .map((fact) => ({ ...fact, numericValue: Number(fact.factValue) }))
    .filter((fact) => Number.isFinite(fact.numericValue))
    .slice(0, RECENT_OBSERVATIONS);
  const estimate = estimateHistoricalPoints(
    playerRatings.map((fact) => fact.numericValue),
    roleRatings,
  );
  const expectedValue = estimate?.value ?? null;
  const standardDeviation = sampleStandardDeviation(playerRatings.map((fact) => fact.numericValue));
  const latestRating = playerRatings[0] ?? null;
  const latestFact = (factType) => facts.find((fact) => fact.factType === factType) ?? null;
  const lineupProbabilityFact = latestFact('lineup_probability');
  const probableStartingFact = latestFact('probable_starting');
  const officialStartingFact = latestFact('official_starting');
  const availabilityFact = latestFact('availability');
  const sourceExpectedPoints = numericFact(latestFact('expected_points'));
  const marketPrice = numericFact(latestFact('market_price'));
  const lineupProbability = lineupProbabilityFact ? normalizeProbability(lineupProbabilityFact.factValue) : null;
  const officialStarting = officialStartingFact ? parseBoolean(officialStartingFact.factValue) : null;
  const unavailable = availabilityFact ? UNAVAILABLE_PATTERN.test(availabilityFact.factValue) : false;
  const confidenceCoverage = Math.min(playerRatings.length / RECENT_OBSERVATIONS, 1) * 100;
  const ageDays = latestRating ? Math.max(0, (asOf.getTime() - Date.parse(latestRating.observedAt)) / 86_400_000) : null;
  const volatility = standardDeviation === null
    ? { level: 'non_valutabile', standardDeviation: null }
    : {
      level: standardDeviation <= 1 ? 'basso' : standardDeviation <= 2.5 ? 'medio' : 'alto',
      standardDeviation: round(standardDeviation, 2),
    };
  const confidenceMean = playerRatings.length
    ? average(playerRatings.map((fact) => fact.confidence).filter((value) => value !== null))
    : null;
  const evidence = {
    fantasyVotes: playerRatings.length,
    sourceConfidenceMean: confidenceMean === null ? null : round(confidenceMean, 2),
    latestObservationAt: latestRating?.observedAt ?? null,
    observationAgeDays: ageDays === null ? null : round(ageDays, 1),
    source: latestRating ? { name: latestRating.sourceName, authorization: latestRating.sourceAuthorization } : null,
  };
  const playerAnalysis = {
    ...player,
    expectedPoints: {
      value: expectedValue === null ? null : round(expectedValue, 2),
      source: expectedValue === null ? null : 'media_fantavoti_recenti_con_shrinkage_ruolo',
      sampleSize: playerRatings.length,
    },
    sourceExpectedPoints: sourceExpectedPoints === null ? null : {
      value: sourceExpectedPoints,
      origin: latestFact('expected_points').sourceName,
      observedAt: latestFact('expected_points').observedAt,
    },
    IS: null,
    confidence: { coverage: Math.round(confidenceCoverage), meaning: 'Copertura del campione, non probabilità calibrata di accuratezza.' },
    risk: volatility,
    evidence,
    sourceLineup: {
      probability: lineupProbability,
      rawValue: lineupProbabilityFact?.factValue ?? null,
      origin: lineupProbabilityFact?.sourceName ?? null,
      sourceReference: lineupProbabilityFact?.sourceReference ?? null,
      observedAt: lineupProbabilityFact?.observedAt ?? null,
      probableStarting: probableStartingFact ? parseBoolean(probableStartingFact.factValue) : null,
      probableOrigin: probableStartingFact?.sourceName ?? null,
      probableObservedAt: probableStartingFact?.observedAt ?? null,
      officialStarting,
      officialObservedAt: officialStartingFact?.observedAt ?? null,
      modelProbability: null,
    },
    availability: availabilityFact ? {
      value: availabilityFact.factValue,
      origin: availabilityFact.sourceName,
      observedAt: availabilityFact.observedAt,
    } : null,
    marketPrice,
    recommendations: {
      safety: getSafetyRecommendation(volatility, confidenceCoverage, unavailable),
      valueBet: getValueRecommendation(expectedValue, marketPrice),
      mustStart: { status: 'non_valutabile', reason: 'Indice IS non calcolato.' },
      avoid: getAvoidRecommendation(unavailable, officialStarting, availabilityFact, officialStartingFact),
    },
  };
  return playerAnalysis;
}

function getSafetyRecommendation(risk, coverage, unavailable) {
  if (unavailable) return { status: 'cautela', reason: 'Disponibilità importata come non disponibile.' };
  if (risk.level === 'non_valutabile') return { status: 'dati_insufficienti', reason: 'Servono almeno due fantavoti per stimare la variabilità.' };
  if (risk.level === 'basso' && coverage >= 60) return { status: 'profilo_stabile', reason: 'Variabilità storica contenuta e campione adeguato; non è una garanzia di rendimento.' };
  return { status: 'rischio_da_valutare', reason: `Variabilità storica ${risk.level}; valutare le fonti e il contesto della giornata.` };
}

function getValueRecommendation(expectedPoints, marketPrice) {
  if (marketPrice === null || marketPrice <= 0 || expectedPoints === null) {
    return { status: 'non_valutabile', reason: 'Mancano una stima supportata e una quotazione importata.' };
  }
  return {
    status: 'rapporto_calcolabile',
    pointsPerCredit: round(expectedPoints / marketPrice, 3),
    reason: 'Rapporto calcolato dalla stima storica e dalla quotazione importata; non misura il valore di mercato da solo.',
  };
}

function getMustStartRecommendation(player) {
  if (player.sourceLineup.officialStarting !== true) {
    return {
      status: 'non_confermato',
      reason: player.sourceLineup.officialStarting === false
        ? 'La formazione ufficiale importata non lo include tra i titolari.'
        : 'Non è stata importata una conferma di formazione ufficiale.',
    };
  }
  if (player.IS >= 75 && !player.availability) {
    return { status: 'candidato_must_start', reason: 'Titolare ufficiale importato e IS elevato nel gruppo analizzato.' };
  }
  if (player.IS >= 75 && player.availability && !UNAVAILABLE_PATTERN.test(player.availability.value)) {
    return { status: 'candidato_must_start', reason: 'Titolare ufficiale importato, IS elevato e disponibilità non segnalata come negativa.' };
  }
  return { status: 'non_consigliato', reason: 'La formazione ufficiale o le informazioni di disponibilità non supportano un must-start.' };
}

function getAvoidRecommendation(unavailable, officialStarting, availabilityFact, officialStartingFact) {
  if (unavailable) return { status: 'evitare', reason: `Disponibilità importata: ${availabilityFact.factValue}.` };
  if (officialStarting === false) return { status: 'evitare', reason: 'La formazione ufficiale importata non lo include tra i titolari.' };
  return {
    status: 'nessun_segnale_per_evitare',
    reason: officialStartingFact ? 'La formazione ufficiale importata non segnala una panchina.' : 'Non ci sono dati sufficienti per consigliare di evitarlo.',
  };
}

function numericFact(fact) {
  if (!fact) return null;
  const value = Number(fact.factValue);
  return Number.isFinite(value) ? value : null;
}

function normalizeProbability(value) {
  const numeric = Number(value.replace('%', '').trim());
  if (!Number.isFinite(numeric) || numeric < 0 || numeric > 100) return null;
  return numeric > 1 ? numeric / 100 : numeric;
}

function parseBoolean(value) {
  if (/^(true|1|si|sì|yes|titolare)$/i.test(value.trim())) return true;
  if (/^(false|0|no|panchina)$/i.test(value.trim())) return false;
  return null;
}

function average(values) {
  return values.length ? values.reduce((total, value) => total + value, 0) / values.length : null;
}

function sampleStandardDeviation(values) {
  if (values.length < 2) return null;
  const mean = average(values);
  const variance = values.reduce((total, value) => total + ((value - mean) ** 2), 0) / (values.length - 1);
  return Math.sqrt(variance);
}

function round(value, digits) {
  return Number(value.toFixed(digits));
}
