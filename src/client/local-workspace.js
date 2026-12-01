import { parseCsv } from '../server/csv.js';

const STORAGE_KEY = 'fantacalcio-intelligence.local.v1';
const REQUIRED_COLUMNS = ['season', 'full_name', 'role', 'club_name', 'fact_type', 'fact_value', 'observed_at'];
const OPTIONAL_COLUMNS = ['confidence', 'source_reference'];
const ALLOWED_FACT_TYPES = new Set([
  'appearance', 'minutes', 'goals', 'assists', 'yellow_cards', 'red_cards', 'penalty_goals',
  'clean_sheets', 'goals_conceded', 'saves', 'rating', 'fantasy_vote', 'probable_starting',
  'official_starting', 'lineup_probability', 'availability', 'suspension', 'ballot', 'result',
  'expected_points', 'source_probability', 'market_price',
]);
const ROLES = ['P', 'D', 'C', 'A'];
const FORMATIONS = ['3-4-3', '3-5-2', '4-3-3', '4-4-2', '4-5-1', '5-3-2', '5-4-1'];
const UNAVAILABLE_PATTERN = /out|unavailable|injur|infortun|squalific|indisponibil/i;

export function createLocalWorkspace() {
  return { nextIds: { season: 1, player: 1, fact: 1, roster: 1 }, seasons: [], players: [], facts: [], rosters: [], latestImport: null };
}

export function readLocalWorkspace() {
  const saved = localStorage.getItem(STORAGE_KEY);
  if (!saved) return createLocalWorkspace();
  const workspace = JSON.parse(saved);
  if (!workspace || !Array.isArray(workspace.players) || !Array.isArray(workspace.facts)
    || !Array.isArray(workspace.seasons) || !Array.isArray(workspace.rosters)) {
    throw new Error('I dati locali salvati non sono validi; non sono stati sovrascritti.');
  }
  return { ...createLocalWorkspace(), ...workspace };
}

export function writeLocalWorkspace(workspace) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(workspace));
}

export function exportLocalCsv(workspace) {
  const playerById = new Map(workspace.players.map((player) => [player.id, player]));
  const seasonById = new Map(workspace.seasons.map((season) => [season.id, season]));
  const columns = [...REQUIRED_COLUMNS, ...OPTIONAL_COLUMNS];
  const rows = workspace.facts.map((fact) => {
    const player = playerById.get(fact.playerId);
    const season = player && seasonById.get(player.seasonId);
    if (!player || !season) {
      throw new Error(`Esportazione interrotta: riferimenti mancanti per il dato ${fact.id}.`);
    }
    return [
      season.name,
      player.fullName,
      player.role,
      player.clubName ?? '',
      fact.factType,
      fact.factValue,
      fact.observedAt,
      fact.confidence ?? '',
      fact.sourceReference ?? '',
    ];
  });
  return [columns, ...rows].map((row) => row.map(escapeCsvField).join(',')).join('\r\n') + '\r\n';
}

export function importLocalCsv(workspace, csvText, filename = 'import.csv', now = new Date()) {
  let parsed;
  try {
    parsed = parseCsv(csvText);
  } catch (cause) {
    throw new Error(`CSV non valido: ${cause.message}`);
  }
  if (parsed.length < 2) throw new Error('Il file deve contenere intestazioni e almeno una riga.');
  const headers = parsed[0].map((header) => header.trim().toLowerCase());
  if (new Set(headers).size !== headers.length) throw new Error('Le intestazioni CSV non possono essere duplicate.');
  const allowed = new Set([...REQUIRED_COLUMNS, ...OPTIONAL_COLUMNS]);
  const unknown = headers.find((header) => !allowed.has(header));
  if (unknown) throw new Error(`Colonna non riconosciuta: "${unknown}".`);
  const missing = REQUIRED_COLUMNS.find((column) => !headers.includes(column));
  if (missing) throw new Error(`Colonna obbligatoria mancante: "${missing}".`);
  const rows = parsed.slice(1).map((values, index) => {
    const rowNumber = index + 2;
    if (values.length !== headers.length) {
      throw new Error(`Riga ${rowNumber}: numero di colonne errato: attese ${headers.length}, ricevute ${values.length}.`);
    }
    const row = Object.fromEntries(headers.map((header, column) => [header, values[column].trim()]));
    const item = {
      season: row.season,
      fullName: row.full_name,
      role: row.role.toUpperCase(),
      clubName: row.club_name,
      factType: row.fact_type,
      factValue: row.fact_value,
      observedAt: row.observed_at,
      confidence: row.confidence ? Number(row.confidence) : null,
      sourceReference: row.source_reference || null,
    };
    if ([item.season, item.fullName, item.role, item.clubName, item.factType, item.factValue, item.observedAt].some((value) => !value)) {
      throw new Error(`Riga ${rowNumber}: tutti i campi obbligatori devono essere compilati.`);
    }
    if (!ROLES.includes(item.role)) throw new Error(`Riga ${rowNumber}: il ruolo deve essere P, D, C o A.`);
    if (!ALLOWED_FACT_TYPES.has(item.factType)) throw new Error(`Riga ${rowNumber}: tipo dato non supportato: "${item.factType}".`);
    if (!isValidTimestamp(item.observedAt)) throw new Error(`Riga ${rowNumber}: la data deve essere ISO 8601 valida.`);
    item.observedAt = new Date(item.observedAt).toISOString();
    if (item.confidence !== null && (!Number.isFinite(item.confidence) || item.confidence < 0 || item.confidence > 1)) {
      throw new Error(`Riga ${rowNumber}: la confidenza deve essere compresa tra 0 e 1.`);
    }
    return item;
  });

  const next = structuredClone(workspace);
  const result = { rowsSeen: rows.length, playersCreated: 0, factsCreated: 0, factsUpdated: 0 };
  const nowIso = now.toISOString();
  for (const item of rows) {
    let season = next.seasons.find((entry) => entry.name === item.season);
    if (!season) {
      season = { id: next.nextIds.season++, name: item.season };
      next.seasons.push(season);
    }
    let player = next.players.find((entry) => entry.seasonId === season.id && entry.fullName === item.fullName);
    if (!player) {
      player = {
        id: next.nextIds.player++,
        seasonId: season.id,
        fullName: item.fullName,
        role: item.role,
        clubName: item.clubName,
        active: true,
      };
      next.players.push(player);
      result.playersCreated += 1;
    } else {
      player.role = item.role;
      player.clubName = item.clubName;
    }
    const existing = next.facts.find((fact) =>
      fact.playerId === player.id
      && fact.factType === item.factType
      && fact.observedAt === item.observedAt
      && fact.sourceReference === item.sourceReference);
    if (existing) {
      if (existing.factValue !== item.factValue || existing.confidence !== item.confidence) {
        existing.factValue = item.factValue;
        existing.confidence = item.confidence;
        existing.updatedAt = nowIso;
        result.factsUpdated += 1;
      }
    } else {
      next.facts.push({
        id: next.nextIds.fact++,
        playerId: player.id,
        factType: item.factType,
        factValue: item.factValue,
        observedAt: item.observedAt,
        confidence: item.confidence,
        sourceReference: item.sourceReference,
        sourceName: 'Importazione manuale (locale)',
        sourceAuthorization: 'manual_only',
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      result.factsCreated += 1;
    }
  }
  next.latestImport = {
    filename,
    startedAt: nowIso,
    finishedAt: now.toISOString(),
    ...result,
    status: 'succeeded',
    error: null,
  };
  return { workspace: next, result };
}

export function getLocalSeasons(workspace) {
  return workspace.seasons
    .map((season) => ({
      ...season,
      startsOn: null,
      endsOn: null,
      playerCount: workspace.players.filter((player) => player.seasonId === season.id && player.active).length,
    }))
    .sort((left, right) => right.name.localeCompare(left.name, 'it'));
}

export function listLocalRosters(workspace) {
  return workspace.rosters
    .map((roster) => ({
      id: roster.id,
      season: workspace.seasons.find((season) => season.id === roster.seasonId)?.name ?? 'Stagione locale',
      teamName: roster.teamName,
      formation: roster.formation,
      substitutionPolicy: roster.substitutionPolicy,
      maxSubstitutions: roster.maxSubstitutions,
      starterCount: roster.players.filter((player) => player.slotType === 'starter').length,
      benchCount: roster.players.filter((player) => player.slotType === 'bench').length,
    }))
    .sort((left, right) => right.id - left.id);
}

export function analyzeLocalPlayers(workspace, seasonId, asOf = new Date()) {
  const analysisTime = asOf instanceof Date ? asOf : new Date(asOf);
  if (!Number.isFinite(analysisTime.getTime())) throw new TypeError('La data di analisi non è valida.');
  const seasonPlayers = workspace.players
    .filter((player) => player.seasonId === Number(seasonId) && player.active)
    .sort((left, right) => left.fullName.localeCompare(right.fullName, 'it'));
  const playerById = new Map(seasonPlayers.map((player) => [player.id, player]));
  const factsByPlayer = new Map(seasonPlayers.map((player) => [player.id, []]));
  const roleRatings = new Map();
  const orderedFacts = workspace.facts
    .filter((fact) => playerById.has(fact.playerId) && Date.parse(fact.observedAt) <= analysisTime.getTime())
    .sort((left, right) => right.observedAt.localeCompare(left.observedAt) || right.id - left.id);
  for (const fact of orderedFacts) {
    factsByPlayer.get(fact.playerId).push(fact);
    if (fact.factType === 'fantasy_vote' && Number.isFinite(Number(fact.factValue))) {
      const role = playerById.get(fact.playerId).role;
      if (!roleRatings.has(role)) roleRatings.set(role, []);
      roleRatings.get(role).push(Number(fact.factValue));
    }
  }
  const players = seasonPlayers.map((player) => buildLocalPlayerAnalysis(
    player,
    factsByPlayer.get(player.id),
    roleRatings.get(player.role) ?? [],
    analysisTime,
  ));
  for (const role of ROLES) {
    const rolePlayers = players.filter((player) => player.role === role && player.expectedPoints.value !== null);
    const values = rolePlayers.map((player) => player.expectedPoints.value);
    const minimum = values.length ? Math.min(...values) : null;
    const maximum = values.length ? Math.max(...values) : null;
    for (const player of rolePlayers) {
      const relativePerformance = maximum === minimum ? 0.5 : (player.expectedPoints.value - minimum) / (maximum - minimum);
      player.IS = Math.round(relativePerformance * 60 + player.confidence.coverage * 0.4);
      player.recommendations.mustStart = getMustStartRecommendation(player);
    }
    const ranked = rolePlayers
      .filter((player) => player.recommendations.valueBet.pointsPerCredit !== undefined)
      .sort((left, right) => right.recommendations.valueBet.pointsPerCredit - left.recommendations.valueBet.pointsPerCredit);
    if (ranked.length > 1) {
      for (const player of ranked.slice(0, Math.ceil(ranked.length / 4))) {
        player.recommendations.valueBet = {
          ...player.recommendations.valueBet,
          status: 'candidato_value_bet',
          reason: `Rapporto punti/credito nel quartile superiore tra ${ranked.length} giocatori dello stesso ruolo con quotazione importata.`,
        };
      }
    }
  }
  for (const player of players) {
    if (player.IS === null) player.recommendations.mustStart = { status: 'non_valutabile', reason: 'Campione di fantavoti assente.' };
  }
  return players;
}

export function compareLocalPlayers(players, playerIds, asOf = new Date()) {
  if (!Array.isArray(playerIds) || playerIds.length < 2 || playerIds.length > 4) {
    throw new Error('Seleziona da 2 a 4 giocatori per il confronto.');
  }
  const ids = [...new Set(playerIds.map(Number))];
  if (ids.length !== playerIds.length) throw new Error('Seleziona giocatori univoci.');
  const selected = players.filter((player) => ids.includes(player.id));
  if (selected.length !== ids.length) throw new Error('Uno o più giocatori non sono nella stagione selezionata.');
  if (new Set(selected.map((player) => player.role)).size !== 1) {
    throw new Error('Il comparatore accetta solo giocatori dello stesso ruolo.');
  }
  return {
    role: selected[0].role,
    asOf: asOf instanceof Date ? asOf.toISOString() : new Date(asOf).toISOString(),
    method: 'Media degli ultimi cinque fantavoti, corretta verso la media del ruolo con tre osservazioni equivalenti; IS relativo al gruppo confrontato.',
    players: selected.sort((left, right) => (right.IS ?? -1) - (left.IS ?? -1)),
  };
}

export function getLocalRoster(workspace, rosterId) {
  const roster = workspace.rosters.find((item) => item.id === Number(rosterId));
  if (!roster) throw new Error(`Rosa ${rosterId} non trovata.`);
  const playerById = new Map(workspace.players.map((player) => [player.id, player]));
  return {
    ...roster,
    players: roster.players.map((member, index) => {
      const player = playerById.get(member.playerId);
      return {
        ...member,
        fullName: player?.fullName ?? 'Giocatore rimosso',
        role: player?.role ?? null,
        slotOrder: member.slotType === 'starter' ? index : member.benchOrder - 1,
      };
    }),
  };
}

export function saveLocalRoster(workspace, input, rosterId = null, now = new Date()) {
  const seasonId = Number(input.seasonId);
  const teamName = typeof input.teamName === 'string' ? input.teamName.trim() : '';
  const maxSubstitutions = Number(input.maxSubstitutions ?? 3);
  const optimizationStrategy = input.optimizationStrategy ?? 'expected_points';
  if (!workspace.seasons.some((season) => season.id === seasonId)) throw new Error('La stagione selezionata non esiste.');
  if (!teamName || teamName.length > 100) throw new Error('Il nome squadra è obbligatorio (massimo 100 caratteri).');
  if (!FORMATIONS.includes(input.formation)) throw new Error('Modulo Classic non supportato.');
  if (!['same_role', 'any_role'].includes(input.substitutionPolicy ?? 'same_role')) {
    throw new Error('Regola sostituzioni non supportata.');
  }
  if (!['expected_points', 'risk_averse'].includes(optimizationStrategy)) {
    throw new Error('Strategia di ottimizzazione non supportata.');
  }
  if (!Number.isSafeInteger(maxSubstitutions) || maxSubstitutions < 0 || maxSubstitutions > 11) {
    throw new Error('Il massimo cambi deve essere compreso tra 0 e 11.');
  }
  if (!Array.isArray(input.players) || input.players.length < 11 || input.players.length > 40) {
    throw new Error('La rosa deve contenere 11 titolari e al massimo 29 riserve.');
  }
  const ids = input.players.map((player) => Number(player.playerId));
  if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0) || new Set(ids).size !== ids.length) {
    throw new Error('Ogni giocatore deve avere un identificativo valido e univoco.');
  }
  const playerById = new Map(workspace.players.map((player) => [player.id, player]));
  const members = input.players.map((member) => {
    const player = playerById.get(Number(member.playerId));
    if (!player || player.seasonId !== seasonId) throw new Error('Tutti i giocatori devono appartenere alla stagione selezionata.');
    if (!['starter', 'bench'].includes(member.slotType)) throw new Error('Assegnazione giocatore non valida.');
    return {
      playerId: player.id,
      role: player.role,
      slotType: member.slotType,
      benchOrder: member.slotType === 'bench' ? Number(member.benchOrder) : null,
    };
  });
  const counts = countFormationRoles(input.formation);
  const starters = members.filter((member) => member.slotType === 'starter');
  const bench = members.filter((member) => member.slotType === 'bench');
  if (starters.length !== 11) throw new Error('La formazione deve contenere esattamente 11 titolari.');
  for (const role of ROLES) {
    if (starters.filter((member) => member.role === role).length !== counts[role]) {
      throw new Error(`Il modulo ${input.formation} non è rispettato per il ruolo ${role}.`);
    }
  }
  const orders = bench.map((member) => member.benchOrder).sort((left, right) => left - right);
  if (orders.some((order, index) => !Number.isSafeInteger(order) || order !== index + 1)) {
    throw new Error('L’ordine della panchina deve essere consecutivo a partire da 1.');
  }
  const next = structuredClone(workspace);
  const id = rosterId ? Number(rosterId) : next.nextIds.roster++;
  const roster = {
    id,
    seasonId,
    teamName,
    formation: input.formation,
    substitutionPolicy: input.substitutionPolicy ?? 'same_role',
    maxSubstitutions,
    optimizationStrategy,
    players: members.map(({ playerId, slotType, benchOrder }) => ({ playerId, slotType, benchOrder })),
    updatedAt: now.toISOString(),
  };
  const index = next.rosters.findIndex((item) => item.id === id);
  if (index < 0) next.rosters.push(roster);
  else next.rosters[index] = roster;
  return { workspace: next, roster: getLocalRoster(next, id) };
}

export function analyzeLocalRoster(workspace, rosterId, asOf = new Date()) {
  const roster = getLocalRoster(workspace, rosterId);
  const optimizationStrategy = roster.optimizationStrategy ?? 'expected_points';
  const analysisById = new Map(analyzeLocalPlayers(workspace, roster.seasonId, asOf).map((player) => [player.id, player]));
  const players = roster.players.map((member) => ({ ...member, ...analysisById.get(member.playerId) }));
  const starters = players.filter((player) => player.slotType === 'starter');
  const bench = players.filter((player) => player.slotType === 'bench').sort((left, right) => left.benchOrder - right.benchOrder);
  return {
    roster: {
      id: roster.id,
      teamName: roster.teamName,
      formation: roster.formation,
      substitutionPolicy: roster.substitutionPolicy,
      maxSubstitutions: roster.maxSubstitutions,
      optimizationStrategy,
    },
    starters,
    bench,
    currentLineup: {
      expectedPoints: sumKnownExpectedPoints(starters),
      completeEstimate: starters.every((player) => player.expectedPoints.value !== null),
    },
    optimalLineup: findOptimalLineup(players, optimizationStrategy),
    substitutionPlan: planSubstitutions(starters, bench, roster),
    evidenceWarnings: players
      .filter((player) => player.expectedPoints.value === null)
      .map((player) => `${player.fullName}: stima non disponibile per assenza di fantavoti importati.`),
  };
}

export function runLocalBacktest(workspace, seasonId, { from = null, through = new Date() } = {}) {
  const endTime = normalizeTimestamp(through, 'through');
  const startTime = from === null ? null : normalizeTimestamp(from, 'from');
  if (startTime && Date.parse(startTime) > Date.parse(endTime)) throw new Error('La data iniziale deve precedere quella finale.');
  const playerById = new Map(workspace.players
    .filter((player) => player.seasonId === Number(seasonId) && player.active)
    .map((player) => [player.id, player]));
  const observations = workspace.facts
    .filter((fact) => fact.factType === 'fantasy_vote' && playerById.has(fact.playerId) && fact.observedAt <= endTime)
    .map((fact) => ({
      playerId: fact.playerId,
      role: playerById.get(fact.playerId).role,
      value: Number(fact.factValue),
      observedAt: fact.observedAt,
      id: fact.id,
    }))
    .filter((fact) => Number.isFinite(fact.value))
    .sort((left, right) => left.observedAt.localeCompare(right.observedAt) || left.id - right.id);
  const evaluations = [];
  let skipped = 0;
  for (let index = 0; index < observations.length; index += 1) {
    const target = observations[index];
    if (startTime && target.observedAt < startTime) continue;
    const history = observations.slice(0, index).filter((fact) => fact.observedAt < target.observedAt);
    const playerHistory = history.filter((fact) => fact.playerId === target.playerId).map((fact) => fact.value).reverse();
    const roleHistory = history.filter((fact) => fact.role === target.role).map((fact) => fact.value);
    const personalMean = mean(playerHistory.slice(0, 5));
    const roleMean = mean(roleHistory);
    const estimate = estimateHistoricalPoints(playerHistory, roleHistory);
    if (personalMean === null || roleMean === null || estimate === null) {
      skipped += 1;
      continue;
    }
    evaluations.push({
      playerId: target.playerId,
      role: target.role,
      observedAt: target.observedAt,
      actual: target.value,
      predictions: { rollingPlayerMean: personalMean, roleMean, roleShrunkMean: estimate.value },
      priorPlayerObservations: playerHistory.length,
      priorRoleObservations: roleHistory.length,
    });
  }
  return {
    seasonId: Number(seasonId),
    window: { from: startTime, through: endTime },
    methodology: 'Walk-forward temporale: ogni target è confrontato solo con fantavoti osservati strettamente prima del suo timestamp.',
    leakageProtection: 'Nessun dato con timestamp uguale o successivo al target entra nel calcolo.',
    observationsEvaluated: evaluations.length,
    targetsSkippedWithoutHistory: skipped,
    baselines: {
      rollingPlayerMean: calculateMetrics(evaluations, 'rollingPlayerMean'),
      roleMean: calculateMetrics(evaluations, 'roleMean'),
      roleShrunkMean: calculateMetrics(evaluations, 'roleShrunkMean'),
    },
    evaluations,
    accuracyClaim: null,
  };
}

function buildLocalPlayerAnalysis(player, facts, roleRatings, asOf) {
  const ratings = facts.filter((fact) => fact.factType === 'fantasy_vote')
    .map((fact) => ({ ...fact, numericValue: Number(fact.factValue) }))
    .filter((fact) => Number.isFinite(fact.numericValue))
    .slice(0, 5);
  const estimate = estimateHistoricalPoints(ratings.map((fact) => fact.numericValue), roleRatings);
  const standardDeviation = sampleStandardDeviation(ratings.map((fact) => fact.numericValue));
  const latestFact = (type) => facts.find((fact) => fact.factType === type) ?? null;
  const latestRating = ratings[0] ?? null;
  const lineupFact = latestFact('lineup_probability');
  const probableFact = latestFact('probable_starting');
  const officialFact = latestFact('official_starting');
  const availabilityFact = latestFact('availability');
  const unavailable = availabilityFact ? UNAVAILABLE_PATTERN.test(availabilityFact.factValue) : false;
  const coverage = Math.round(Math.min(ratings.length / 5, 1) * 100);
  const ageDays = latestRating ? Math.max(0, (asOf.getTime() - Date.parse(latestRating.observedAt)) / 86_400_000) : null;
  const volatility = standardDeviation === null
    ? { level: 'non_valutabile', standardDeviation: null }
    : { level: standardDeviation <= 1 ? 'basso' : standardDeviation <= 2.5 ? 'medio' : 'alto', standardDeviation: round(standardDeviation, 2) };
  const sourceExpected = numericFact(latestFact('expected_points'));
  const marketPrice = numericFact(latestFact('market_price'));
  const expectedValue = estimate?.value ?? null;
  const sourceConfidenceValues = ratings.map((fact) => fact.confidence).filter((value) => value !== null);
  const sourceConfidenceMean = mean(sourceConfidenceValues);
  const lineupProbability = lineupFact ? normalizeProbability(lineupFact.factValue) : null;
  const officialStarting = officialFact ? parseBoolean(officialFact.factValue) : null;
  const analysis = {
    ...player,
    expectedPoints: {
      value: expectedValue === null ? null : round(expectedValue, 2),
      source: expectedValue === null ? null : 'media_fantavoti_recenti_con_shrinkage_ruolo',
      sampleSize: ratings.length,
    },
    sourceExpectedPoints: sourceExpected === null ? null : {
      value: sourceExpected,
      origin: latestFact('expected_points').sourceName,
      observedAt: latestFact('expected_points').observedAt,
    },
    IS: null,
    confidence: { coverage, meaning: 'Copertura del campione, non probabilità calibrata di accuratezza.' },
    risk: volatility,
    evidence: {
      fantasyVotes: ratings.length,
      sourceConfidenceMean: sourceConfidenceMean === null ? null : round(sourceConfidenceMean, 2),
      latestObservationAt: latestRating?.observedAt ?? null,
      observationAgeDays: ageDays === null ? null : round(ageDays, 1),
      source: latestRating ? { name: latestRating.sourceName, authorization: latestRating.sourceAuthorization } : null,
    },
    sourceLineup: {
      probability: lineupProbability,
      rawValue: lineupFact?.factValue ?? null,
      origin: lineupFact?.sourceName ?? null,
      sourceReference: lineupFact?.sourceReference ?? null,
      observedAt: lineupFact?.observedAt ?? null,
      probableStarting: probableFact ? parseBoolean(probableFact.factValue) : null,
      probableOrigin: probableFact?.sourceName ?? null,
      probableObservedAt: probableFact?.observedAt ?? null,
      officialStarting,
      officialObservedAt: officialFact?.observedAt ?? null,
      modelProbability: null,
    },
    availability: availabilityFact ? {
      value: availabilityFact.factValue,
      origin: availabilityFact.sourceName,
      observedAt: availabilityFact.observedAt,
    } : null,
    marketPrice,
    recommendations: {
      safety: unavailable ? { status: 'cautela', reason: 'Disponibilità importata come non disponibile.' }
        : volatility.level === 'non_valutabile' ? { status: 'dati_insufficienti', reason: 'Servono almeno due fantavoti per stimare la variabilità.' }
          : volatility.level === 'basso' && coverage >= 60 ? { status: 'profilo_stabile', reason: 'Variabilità storica contenuta e campione adeguato; non è una garanzia di rendimento.' }
            : { status: 'rischio_da_valutare', reason: `Variabilità storica ${volatility.level}; valutare le fonti e il contesto della giornata.` },
      valueBet: expectedValue === null || marketPrice === null || marketPrice <= 0
        ? { status: 'non_valutabile', reason: 'Mancano una stima supportata e una quotazione importata.' }
        : { status: 'rapporto_calcolabile', pointsPerCredit: round(expectedValue / marketPrice, 3), reason: 'Rapporto calcolato dalla stima storica e dalla quotazione importata.' },
      mustStart: { status: 'non_valutabile', reason: 'Indice IS non calcolato.' },
      avoid: unavailable ? { status: 'evitare', reason: `Disponibilità importata: ${availabilityFact.factValue}.` }
        : officialStarting === false ? { status: 'evitare', reason: 'La formazione ufficiale importata non lo include tra i titolari.' }
          : { status: 'nessun_segnale_per_evitare', reason: 'Non ci sono dati sufficienti per consigliare di evitarlo.' },
    },
  };
  return analysis;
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
  if (player.IS >= 75 && (!player.availability || !UNAVAILABLE_PATTERN.test(player.availability.value))) {
    return { status: 'candidato_must_start', reason: 'Titolare ufficiale importato e IS elevato nel gruppo analizzato.' };
  }
  return { status: 'non_consigliato', reason: 'La formazione ufficiale o le informazioni di disponibilità non supportano un must-start.' };
}

function estimateHistoricalPoints(playerValues, roleValues) {
  const recent = playerValues.slice(0, 5);
  const playerMean = mean(recent);
  if (playerMean === null) return null;
  const roleMean = mean(roleValues);
  return { value: (playerMean * recent.length + (roleMean ?? playerMean) * 3) / (recent.length + 3) };
}

function findOptimalLineup(players, strategy) {
  const scored = players.filter((player) =>
    player.expectedPoints.value !== null
    && (strategy !== 'risk_averse' || player.risk.standardDeviation !== null));
  const playerScore = (player) => strategy === 'risk_averse'
    ? player.expectedPoints.value - player.risk.standardDeviation
    : player.expectedPoints.value;
  let best = null;
  for (const formation of FORMATIONS) {
    const required = countFormationRoles(formation);
    const selected = [];
    for (const role of ROLES) {
      const ranked = scored.filter((player) => player.role === role)
        .sort((left, right) =>
          (playerScore(right) - playerScore(left))
          || (right.expectedPoints.value - left.expectedPoints.value)
          || (right.IS ?? -1) - (left.IS ?? -1));
      if (ranked.length < required[role]) {
        selected.length = 0;
        break;
      }
      selected.push(...ranked.slice(0, required[role]));
    }
    if (selected.length !== 11) continue;
    const points = sumKnownExpectedPoints(selected);
    const totalIS = selected.reduce((total, player) => total + (player.IS ?? 0), 0);
    const riskPenalty = strategy === 'risk_averse'
      ? selected.reduce((total, player) => total + player.risk.standardDeviation, 0)
      : null;
    const objectiveScore = strategy === 'risk_averse' ? points - riskPenalty : points;
    if (!best || objectiveScore > best.objectiveScore
      || (objectiveScore === best.objectiveScore && points > best.expectedPoints)
      || (objectiveScore === best.objectiveScore && points === best.expectedPoints && totalIS > best.totalIS)) {
      best = { formation, players: selected, expectedPoints: points, riskPenalty, objectiveScore, totalIS };
    }
  }
  if (!best) return {
    status: 'insufficient_data',
    strategy,
    formation: null,
    players: [],
    expectedPoints: null,
    riskAdjustedPoints: null,
    caveat: strategy === 'risk_averse'
      ? 'La modalità prudente richiede almeno due fantavoti per ciascun giocatore e dati sufficienti a coprire un modulo Classic.'
      : 'Servono stime importate sufficienti per coprire un modulo Classic completo.',
  };
  const unestimated = players.filter((player) => player.expectedPoints.value === null);
  const unmeasuredRisk = strategy === 'risk_averse'
    ? players.filter((player) => player.expectedPoints.value !== null && player.risk.standardDeviation === null)
    : [];
  const excludedCount = unestimated.length + unmeasuredRisk.length;
  return {
    status: excludedCount ? 'partial_estimate' : 'estimated',
    strategy,
    formation: best.formation,
    players: best.players,
    expectedPoints: round(best.expectedPoints, 2),
    riskAdjustedPoints: strategy === 'risk_averse' ? round(best.objectiveScore, 2) : null,
    riskPenalty: strategy === 'risk_averse' ? round(best.riskPenalty, 2) : null,
    caveat: strategy === 'risk_averse'
      ? `Modalità prudente: punti attesi meno deviazione standard storica (peso 1). ${unmeasuredRisk.length} giocatori senza almeno due fantavoti e ${unestimated.length} senza stima sono esclusi. Non è una misura probabilistica né una previsione validata.`
      : unestimated.length
        ? `${unestimated.length} giocatori senza stima sono esclusi dall’ottimizzazione; il risultato può cambiare con dati aggiuntivi.`
        : 'Selezione basata sulle stime storiche importate; non è una previsione validata.',
  };
}

function planSubstitutions(starters, bench, roster) {
  const absences = starters.filter((player) => player.sourceLineup.officialStarting === false
    || (player.availability && UNAVAILABLE_PATTERN.test(player.availability.value)));
  if (!absences.length) return { status: 'nessuna_assenza_confermata', substitutions: [], resultingFormation: roster.formation };
  const resulting = [...starters];
  const usedBench = new Set();
  const substitutions = [];
  for (const absent of absences.slice(0, roster.maxSubstitutions)) {
    const replacement = bench.find((candidate) => {
      if (usedBench.has(candidate.playerId) || candidate.sourceLineup.officialStarting === false) return false;
      if (candidate.availability && UNAVAILABLE_PATTERN.test(candidate.availability.value)) return false;
      if (roster.substitutionPolicy === 'same_role' && candidate.role !== absent.role) return false;
      const candidateLineup = resulting.filter((player) => player.playerId !== absent.playerId).concat(candidate);
      return roster.substitutionPolicy === 'same_role' || FORMATIONS.includes(formationForRoles(candidateLineup));
    });
    if (!replacement) {
      substitutions.push({ out: absent.fullName, in: null, reason: 'Nessuna riserva compatibile secondo le regole impostate.' });
      continue;
    }
    usedBench.add(replacement.playerId);
    resulting.splice(resulting.findIndex((player) => player.playerId === absent.playerId), 1, replacement);
    substitutions.push({
      out: absent.fullName,
      in: replacement.fullName,
      reason: `Prima riserva compatibile nell’ordine ${replacement.benchOrder}; regola ${roster.substitutionPolicy}.`,
    });
  }
  return { status: 'assenze_analizzate', substitutions, resultingFormation: formationForRoles(resulting) };
}

function calculateMetrics(evaluations, key) {
  const absolute = evaluations.map((row) => Math.abs(row.actual - row.predictions[key]));
  const squared = evaluations.map((row) => (row.actual - row.predictions[key]) ** 2);
  return absolute.length
    ? { samples: absolute.length, mae: round(mean(absolute), 3), rmse: round(Math.sqrt(mean(squared)), 3) }
    : { samples: 0, mae: null, rmse: null };
}

function countFormationRoles(formation) {
  const [defenders, midfielders, attackers] = formation.split('-').map(Number);
  return { P: 1, D: defenders, C: midfielders, A: attackers };
}

function formationForRoles(players) {
  if (players.length !== 11 || players.filter((player) => player.role === 'P').length !== 1) return null;
  const counts = players.reduce((result, player) => {
    result[player.role] = (result[player.role] ?? 0) + 1;
    return result;
  }, {});
  return `${counts.D ?? 0}-${counts.C ?? 0}-${counts.A ?? 0}`;
}

function sumKnownExpectedPoints(players) {
  if (players.some((player) => player.expectedPoints.value === null)) return null;
  return round(players.reduce((total, player) => total + player.expectedPoints.value, 0), 2);
}

function sampleStandardDeviation(values) {
  if (values.length < 2) return null;
  const average = mean(values);
  return Math.sqrt(values.reduce((total, value) => total + ((value - average) ** 2), 0) / (values.length - 1));
}

function normalizeProbability(value) {
  const number = Number(value.replace('%', '').trim());
  if (!Number.isFinite(number) || number < 0 || number > 100) return null;
  return number > 1 ? number / 100 : number;
}

function parseBoolean(value) {
  if (/^(true|1|si|sì|yes|titolare)$/i.test(value.trim())) return true;
  if (/^(false|0|no|panchina)$/i.test(value.trim())) return false;
  return null;
}

function numericFact(fact) {
  if (!fact) return null;
  const value = Number(fact.factValue);
  return Number.isFinite(value) ? value : null;
}

function isValidTimestamp(value) {
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) return false;
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10) === value.slice(0, 10)
    && Number.isFinite(Date.parse(value));
}

function escapeCsvField(value) {
  const text = String(value ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function normalizeTimestamp(value, name) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error(`${name} non è una data valida.`);
  return date.toISOString();
}

function mean(values) {
  return values.length ? values.reduce((total, value) => total + value, 0) / values.length : null;
}

function round(value, digits) {
  return Number(value.toFixed(digits));
}
