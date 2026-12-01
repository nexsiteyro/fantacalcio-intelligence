import { analyzePlayers } from './analysis.js';

const FORMATIONS = new Set(['3-4-3', '3-5-2', '4-3-3', '4-4-2', '4-5-1', '5-3-2', '5-4-1']);
const UNAVAILABLE_PATTERN = /out|unavailable|injur|infortun|squalific|indisponibil/i;

export class RosterError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'RosterError';
    this.status = status;
  }
}

export function saveRoster(database, input, rosterId = null, now = new Date()) {
  const roster = validateRosterInput(input, database);
  const timestamp = now.toISOString();
  const save = database.transaction(() => {
    let id = rosterId;
    if (id === null) {
      const inserted = database.prepare(`
        INSERT INTO rosters (
          season_id, team_name, formation, substitution_policy, max_substitutions,
          optimization_strategy, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        roster.seasonId,
        roster.teamName,
        roster.formation,
        roster.substitutionPolicy,
        roster.maxSubstitutions,
        roster.optimizationStrategy,
        timestamp,
        timestamp,
      );
      id = Number(inserted.lastInsertRowid);
    } else {
      const existing = database.prepare('SELECT id FROM rosters WHERE id = ?').get(id);
      if (!existing) throw new RosterError(`Rosa ${id} non trovata.`, 404);
      database.prepare(`
        UPDATE rosters SET team_name = ?, formation = ?, substitution_policy = ?,
          max_substitutions = ?, optimization_strategy = ?, updated_at = ? WHERE id = ?
      `).run(
        roster.teamName,
        roster.formation,
        roster.substitutionPolicy,
        roster.maxSubstitutions,
        roster.optimizationStrategy,
        timestamp,
        id,
      );
      database.prepare('DELETE FROM roster_players WHERE roster_id = ?').run(id);
    }

    const savePlayer = database.prepare(`
      INSERT INTO roster_players (roster_id, player_id, slot_type, slot_order, bench_order)
      VALUES (?, ?, ?, ?, ?)
    `);
    roster.players.forEach((player, index) => {
      const benchOrder = player.slotType === 'bench' ? player.benchOrder : null;
      const slotOrder = player.slotType === 'starter' ? index : player.benchOrder - 1;
      savePlayer.run(id, player.playerId, player.slotType, slotOrder, benchOrder);
    });
    return id;
  });

  const id = save();
  return getRoster(database, id);
}

export function getRoster(database, rosterId) {
  const roster = database.prepare(`
    SELECT id, season_id AS seasonId, team_name AS teamName, formation,
      substitution_policy AS substitutionPolicy, max_substitutions AS maxSubstitutions,
      optimization_strategy AS optimizationStrategy,
      created_at AS createdAt, updated_at AS updatedAt
    FROM rosters WHERE id = ?
  `).get(rosterId);
  if (!roster) throw new RosterError(`Rosa ${rosterId} non trovata.`, 404);

  roster.players = database.prepare(`
    SELECT roster_players.player_id AS playerId, players.full_name AS fullName,
      players.role, roster_players.slot_type AS slotType,
      roster_players.slot_order AS slotOrder, roster_players.bench_order AS benchOrder
    FROM roster_players
    JOIN players ON players.id = roster_players.player_id
    WHERE roster_players.roster_id = ?
    ORDER BY roster_players.slot_type = 'bench', roster_players.slot_order
  `).all(rosterId);
  return roster;
}

export function listRosters(database) {
  return database.prepare(`
    SELECT rosters.id, seasons.name AS season, rosters.team_name AS teamName,
      rosters.formation, rosters.substitution_policy AS substitutionPolicy,
      rosters.max_substitutions AS maxSubstitutions,
      rosters.optimization_strategy AS optimizationStrategy,
      (SELECT COUNT(*) FROM roster_players WHERE roster_id = rosters.id AND slot_type = 'starter') AS starterCount,
      (SELECT COUNT(*) FROM roster_players WHERE roster_id = rosters.id AND slot_type = 'bench') AS benchCount
    FROM rosters
    JOIN seasons ON seasons.id = rosters.season_id
    ORDER BY rosters.updated_at DESC, rosters.id DESC
  `).all();
}

export function analyzeRoster(database, rosterId, { asOf = new Date() } = {}) {
  const roster = getRoster(database, rosterId);
  const seasonPlayers = new Map(
    analyzePlayers(database, { seasonId: roster.seasonId, asOf }).map((player) => [player.id, player]),
  );
  const players = roster.players.map((member) => ({
    ...member,
    ...seasonPlayers.get(member.playerId),
  }));
  const starters = players.filter((player) => player.slotType === 'starter');
  const bench = players.filter((player) => player.slotType === 'bench').sort((left, right) => left.benchOrder - right.benchOrder);

  return {
    roster: {
      id: roster.id,
      teamName: roster.teamName,
      formation: roster.formation,
      substitutionPolicy: roster.substitutionPolicy,
      maxSubstitutions: roster.maxSubstitutions,
      optimizationStrategy: roster.optimizationStrategy,
    },
    starters,
    bench,
    currentLineup: {
      expectedPoints: sumKnownExpectedPoints(starters),
      completeEstimate: starters.every((player) => player.expectedPoints.value !== null),
    },
    optimalLineup: findOptimalLineup(players, roster.optimizationStrategy),
    substitutionPlan: planSubstitutions(starters, bench, roster),
    evidenceWarnings: players
      .filter((player) => player.expectedPoints.value === null)
      .map((player) => `${player.fullName}: stima non disponibile per assenza di fantavoti importati.`),
  };
}

function validateRosterInput(input, database) {
  if (!input || typeof input !== 'object') throw new RosterError('Corpo della rosa non valido.');
  const seasonId = Number(input.seasonId);
  const teamName = typeof input.teamName === 'string' ? input.teamName.trim() : '';
  const formation = input.formation;
  const substitutionPolicy = input.substitutionPolicy ?? 'same_role';
  const maxSubstitutions = Number(input.maxSubstitutions ?? 3);
  const optimizationStrategy = input.optimizationStrategy ?? 'expected_points';
  if (!Number.isSafeInteger(seasonId) || seasonId <= 0) throw new RosterError('seasonId deve essere un intero positivo.');
  if (!teamName || teamName.length > 100) throw new RosterError('Il nome della squadra è obbligatorio (massimo 100 caratteri).');
  if (!FORMATIONS.has(formation)) throw new RosterError('Modulo Classic non supportato.');
  if (!['same_role', 'any_role'].includes(substitutionPolicy)) {
    throw new RosterError('substitutionPolicy deve essere same_role oppure any_role.');
  }
  if (!['expected_points', 'risk_averse'].includes(optimizationStrategy)) {
    throw new RosterError('optimizationStrategy deve essere expected_points oppure risk_averse.');
  }
  if (!Number.isSafeInteger(maxSubstitutions) || maxSubstitutions < 0 || maxSubstitutions > 11) {
    throw new RosterError('maxSubstitutions deve essere compreso tra 0 e 11.');
  }
  if (!Array.isArray(input.players) || input.players.length < 11 || input.players.length > 40) {
    throw new RosterError('La rosa deve contenere 11 titolari e al massimo 29 riserve.');
  }

  const ids = input.players.map((player) => Number(player?.playerId));
  if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0) || new Set(ids).size !== ids.length) {
    throw new RosterError('Ogni giocatore deve avere un identificativo valido e univoco nella rosa.');
  }
  if (input.players.some((player) => !['starter', 'bench'].includes(player?.slotType))) {
    throw new RosterError('slotType deve essere starter oppure bench.');
  }

  const playerRows = database.prepare(`
    SELECT id, season_id AS seasonId, role FROM players WHERE id IN (${ids.map(() => '?').join(',')})
  `).all(...ids);
  if (playerRows.length !== ids.length) throw new RosterError('Uno o più giocatori non esistono.');
  if (playerRows.some((player) => player.seasonId !== seasonId)) {
    throw new RosterError('Tutti i giocatori devono appartenere alla stagione selezionata.');
  }
  const roles = new Map(playerRows.map((player) => [player.id, player.role]));
  const players = input.players.map((player) => ({
    playerId: Number(player.playerId),
    role: roles.get(Number(player.playerId)),
    slotType: player.slotType,
    benchOrder: player.slotType === 'bench' ? Number(player.benchOrder) : null,
  }));
  const counts = countFormationRoles(formation);
  const starters = players.filter((player) => player.slotType === 'starter');
  const bench = players.filter((player) => player.slotType === 'bench');
  if (starters.length !== 11) throw new RosterError('La formazione deve contenere esattamente 11 titolari.');
  for (const role of ['P', 'D', 'C', 'A']) {
    const count = starters.filter((player) => player.role === role).length;
    if (count !== counts[role]) throw new RosterError(`Il modulo ${formation} richiede ${counts[role]} titolari nel ruolo ${role}.`);
  }
  const benchOrders = bench.map((player) => player.benchOrder).sort((left, right) => left - right);
  if (benchOrders.some((order, index) => !Number.isSafeInteger(order) || order !== index + 1)) {
    throw new RosterError('L’ordine della panchina deve essere consecutivo a partire da 1.');
  }

  return {
    seasonId,
    teamName,
    formation,
    substitutionPolicy,
    maxSubstitutions,
    optimizationStrategy,
    players,
  };
}

function findOptimalLineup(players, strategy) {
  const scoredPlayers = players.filter((player) =>
    player.expectedPoints.value !== null
    && (strategy !== 'risk_averse' || player.risk.standardDeviation !== null));
  const playerScore = (player) => strategy === 'risk_averse'
    ? player.expectedPoints.value - player.risk.standardDeviation
    : player.expectedPoints.value;
  const formations = [...FORMATIONS];
  let best = null;
  for (const formation of formations) {
    const roles = countFormationRoles(formation);
    const selected = [];
    for (const role of ['P', 'D', 'C', 'A']) {
      const ranked = scoredPlayers
        .filter((player) => player.role === role)
        .sort((left, right) =>
          (playerScore(right) - playerScore(left))
          || (right.expectedPoints.value - left.expectedPoints.value)
          || ((right.IS ?? -1) - (left.IS ?? -1))
          || left.fullName.localeCompare(right.fullName));
      if (ranked.length < roles[role]) {
        selected.length = 0;
        break;
      }
      selected.push(...ranked.slice(0, roles[role]));
    }
    if (selected.length !== 11) continue;
    const expectedPoints = sumKnownExpectedPoints(selected);
    const totalIS = selected.reduce((total, player) => total + (player.IS ?? 0), 0);
    const riskPenalty = strategy === 'risk_averse'
      ? selected.reduce((total, player) => total + player.risk.standardDeviation, 0)
      : null;
    const objectiveScore = strategy === 'risk_averse' ? expectedPoints - riskPenalty : expectedPoints;
    if (!best || objectiveScore > best.objectiveScore
      || (objectiveScore === best.objectiveScore && expectedPoints > best.expectedPoints)
      || (objectiveScore === best.objectiveScore && expectedPoints === best.expectedPoints && totalIS > best.totalIS)) {
      best = { formation, players: selected, expectedPoints, riskPenalty, objectiveScore, totalIS };
    }
  }

  if (!best) {
    return {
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
  }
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
  const absences = starters.filter((player) =>
    player.sourceLineup.officialStarting === false
    || (player.availability && UNAVAILABLE_PATTERN.test(player.availability.value)));
  if (absences.length === 0) {
    return { status: 'nessuna_assenza_confermata', substitutions: [], resultingFormation: roster.formation };
  }

  const resulting = [...starters];
  const usedBench = new Set();
  const substitutions = [];
  for (const absent of absences.slice(0, roster.maxSubstitutions)) {
    const replacement = bench.find((candidate) => {
      if (usedBench.has(candidate.playerId)) return false;
      if (candidate.sourceLineup.officialStarting === false) return false;
      if (candidate.availability && UNAVAILABLE_PATTERN.test(candidate.availability.value)) return false;
      if (roster.substitutionPolicy === 'same_role' && candidate.role !== absent.role) return false;
      const candidateLineup = resulting.filter((player) => player.playerId !== absent.playerId).concat(candidate);
      return roster.substitutionPolicy === 'same_role'
        || FORMATIONS.has(formationForRoles(candidateLineup));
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

  return {
    status: 'assenze_analizzate',
    substitutions,
    resultingFormation: formationForRoles(resulting),
  };
}

function formationForRoles(players) {
  if (players.length !== 11 || players.filter((player) => player.role === 'P').length !== 1) return null;
  const counts = players.reduce((result, player) => {
    result[player.role] = (result[player.role] ?? 0) + 1;
    return result;
  }, {});
  return `${counts.D ?? 0}-${counts.C ?? 0}-${counts.A ?? 0}`;
}

function countFormationRoles(formation) {
  const [defenders, midfielders, attackers] = formation.split('-').map(Number);
  return { P: 1, D: defenders, C: midfielders, A: attackers };
}

function sumKnownExpectedPoints(players) {
  if (players.some((player) => player.expectedPoints.value === null)) return null;
  return round(players.reduce((total, player) => total + player.expectedPoints.value, 0), 2);
}

function round(value, digits) {
  return Number(value.toFixed(digits));
}
