import { createHash } from 'node:crypto';
import { parseCsv } from './csv.js';

const REQUIRED_COLUMNS = [
  'season',
  'full_name',
  'role',
  'club_name',
  'fact_type',
  'fact_value',
  'observed_at',
];
const OPTIONAL_COLUMNS = ['confidence', 'source_reference'];
const ALLOWED_FACT_TYPES = new Set([
  'appearance',
  'minutes',
  'goals',
  'assists',
  'yellow_cards',
  'red_cards',
  'penalty_goals',
  'clean_sheets',
  'goals_conceded',
  'saves',
  'rating',
  'fantasy_vote',
  'probable_starting',
  'official_starting',
  'lineup_probability',
  'availability',
  'suspension',
  'ballot',
  'result',
  'expected_points',
  'source_probability',
  'market_price',
]);
const ROLES = new Set(['P', 'D', 'C', 'A']);
const MANUAL_PROVIDER = {
  provider_key: 'manual-import',
  display_name: 'Importazione manuale',
  authorization_status: 'manual_only',
};

export class CsvImportError extends Error {
  constructor(message, rowNumber) {
    super(rowNumber ? `Riga ${rowNumber}: ${message}` : message);
    this.name = 'CsvImportError';
    this.rowNumber = rowNumber ?? null;
  }
}

export function csvTemplate() {
  return `${[...REQUIRED_COLUMNS, ...OPTIONAL_COLUMNS].join(',')}\n`;
}

export function importPlayerFactsCsv(database, csvText, { filename = 'import.csv', now = () => new Date() } = {}) {
  let rows;
  try {
    rows = validateRows(parseCsv(csvText));
  } catch (error) {
    persistFailedBatch(database, filename, error, now());
    throw error;
  }

  try {
    return persistRows(database, rows, { filename, now });
  } catch (error) {
    persistFailedBatch(database, filename, error, now(), rows.length);
    throw error;
  }
}

export function importProviderFacts(database, facts, {
  providerId,
  filename = 'feed-import.csv',
  sourceReference,
  recordSourceReference = sourceReference,
  now = () => new Date(),
} = {}) {
  if (!Array.isArray(facts)) throw new TypeError('Il connettore deve restituire un array di record normalizzati.');
  if (!Number.isSafeInteger(Number(providerId)) || Number(providerId) <= 0) {
    throw new TypeError('Il connettore deve essere associato a un provider esistente.');
  }
  if (typeof sourceReference !== 'string' || sourceReference.trim() === '') {
    throw new TypeError('Il controllo deve includere un riferimento di provenienza.');
  }
  if (typeof recordSourceReference !== 'string' || recordSourceReference.trim() === '') {
    throw new TypeError('L’ingestione deve definire un riferimento stabile per i record.');
  }
  const provider = database.prepare('SELECT authorization_status FROM providers WHERE id = ?').get(Number(providerId));
  if (!provider || provider.authorization_status !== 'authorized') {
    throw new Error('L’ingestione automatica richiede un provider esplicitamente autorizzato.');
  }
  if (facts.length === 0) {
    return { batchId: null, rowsSeen: 0, playersCreated: 0, factsCreated: 0, factsUpdated: 0 };
  }

  const parsedRows = [
    [...REQUIRED_COLUMNS, ...OPTIONAL_COLUMNS],
    ...facts.map((fact) => [
      fact?.season,
      fact?.fullName,
      fact?.role,
      fact?.clubName,
      fact?.factType,
      fact?.factValue,
      fact?.observedAt,
      fact?.confidence,
      fact?.sourceReference ?? recordSourceReference,
    ].map((value) => value === null || value === undefined ? '' : String(value))),
  ];
  const rows = validateRows(parsedRows);
  return persistRows(database, rows, { filename, providerId: Number(providerId), now });
}

function persistRows(database, rows, { filename, providerId = null, now }) {
  const startedAt = now().toISOString();
  return database.transaction(() => {
    const sourceProviderId = providerId ?? ensureManualProvider(database, startedAt);
    const batch = database.prepare(`
      INSERT INTO import_batches (filename, source_provider_id, started_at, rows_seen, status)
      VALUES (?, ?, ?, ?, 'running')
    `).run(filename, sourceProviderId, startedAt, rows.length);
    const batchId = Number(batch.lastInsertRowid);
    const result = { batchId, rowsSeen: rows.length, playersCreated: 0, factsCreated: 0, factsUpdated: 0 };

    for (const item of rows) {
      const seasonId = ensureSeason(database, item.season, startedAt);
      const clubId = ensureClub(database, seasonId, item.clubName, startedAt);
      const playerId = ensurePlayer(database, item, seasonId, clubId, sourceProviderId, startedAt, result);
      upsertFact(database, item, playerId, sourceProviderId, startedAt, result);
    }

    database.prepare(`
      UPDATE import_batches
      SET finished_at = ?, players_created = ?, facts_created = ?, facts_updated = ?, status = 'succeeded'
      WHERE id = ?
    `).run(now().toISOString(), result.playersCreated, result.factsCreated, result.factsUpdated, batchId);
    return result;
  })();
}

function validateRows(parsedRows) {
  if (parsedRows.length < 2) throw new CsvImportError('Il file deve contenere intestazioni e almeno una riga.');
  const headers = parsedRows[0].map((header) => header.trim().toLowerCase());
  if (new Set(headers).size !== headers.length) throw new CsvImportError('Le intestazioni CSV non possono essere duplicate.');
  const allowed = new Set([...REQUIRED_COLUMNS, ...OPTIONAL_COLUMNS]);
  const unknown = headers.find((header) => !allowed.has(header));
  if (unknown) throw new CsvImportError(`Colonna non riconosciuta: "${unknown}".`);
  const missing = REQUIRED_COLUMNS.find((column) => !headers.includes(column));
  if (missing) throw new CsvImportError(`Colonna obbligatoria mancante: "${missing}".`);

  return parsedRows.slice(1).map((values, index) => {
    if (values.length !== headers.length) {
      throw new CsvImportError(`Numero di colonne errato: attese ${headers.length}, ricevute ${values.length}.`, index + 2);
    }
    const valueByColumn = Object.fromEntries(headers.map((header, columnIndex) => [header, values[columnIndex].trim()]));
    const item = {
      season: valueByColumn.season,
      fullName: valueByColumn.full_name,
      role: valueByColumn.role.toUpperCase(),
      clubName: valueByColumn.club_name,
      factType: valueByColumn.fact_type,
      factValue: valueByColumn.fact_value,
      observedAt: valueByColumn.observed_at,
      confidence: valueByColumn.confidence ? Number(valueByColumn.confidence) : null,
      sourceReference: valueByColumn.source_reference || null,
      rowNumber: index + 2,
    };

    for (const [label, value] of [
      ['stagione', item.season],
      ['nome giocatore', item.fullName],
      ['ruolo', item.role],
      ['club', item.clubName],
      ['tipo dato', item.factType],
      ['valore', item.factValue],
      ['data di osservazione', item.observedAt],
    ]) {
      if (!value) throw new CsvImportError(`${label} obbligatorio.`, item.rowNumber);
    }
    if (!ROLES.has(item.role)) throw new CsvImportError('Il ruolo deve essere P, D, C o A.', item.rowNumber);
    if (!ALLOWED_FACT_TYPES.has(item.factType)) {
      throw new CsvImportError(`Tipo dato non supportato: "${item.factType}".`, item.rowNumber);
    }
    if (!isValidTimestamp(item.observedAt)) {
      throw new CsvImportError('La data deve essere ISO 8601 (YYYY-MM-DD o data e ora con fuso).', item.rowNumber);
    }
    item.observedAt = new Date(item.observedAt).toISOString();
    if (item.confidence !== null && (!Number.isFinite(item.confidence) || item.confidence < 0 || item.confidence > 1)) {
      throw new CsvImportError('La confidenza deve essere compresa tra 0 e 1.', item.rowNumber);
    }
    return item;
  });
}

function isValidTimestamp(value) {
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) return false;
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  const validCalendarDay = new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10) === value.slice(0, 10);
  return validCalendarDay && Number.isFinite(Date.parse(value));
}

function ensureManualProvider(database, createdAt) {
  database.prepare(`
    INSERT INTO providers (provider_key, display_name, authorization_status, created_at)
    VALUES (@provider_key, @display_name, @authorization_status, @created_at)
    ON CONFLICT (provider_key) DO NOTHING
  `).run({ ...MANUAL_PROVIDER, created_at: createdAt });
  return database.prepare('SELECT id FROM providers WHERE provider_key = ?').get(MANUAL_PROVIDER.provider_key).id;
}

function persistFailedBatch(database, filename, error, now, rowsSeen = 0) {
  const failedAt = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  database.transaction(() => {
    const providerId = ensureManualProvider(database, failedAt);
    database.prepare(`
      INSERT INTO import_batches (
        filename, source_provider_id, started_at, finished_at, rows_seen, status, error_message
      ) VALUES (?, ?, ?, ?, ?, 'failed', ?)
    `).run(filename, providerId, failedAt, failedAt, rowsSeen, error.message);
  })();
}

function ensureSeason(database, seasonName, createdAt) {
  database.prepare(`
    INSERT INTO seasons (name, created_at) VALUES (?, ?) ON CONFLICT (name) DO NOTHING
  `).run(seasonName, createdAt);
  return database.prepare('SELECT id FROM seasons WHERE name = ?').get(seasonName).id;
}

function ensureClub(database, seasonId, clubName, createdAt) {
  database.prepare(`
    INSERT INTO clubs (season_id, name, created_at) VALUES (?, ?, ?)
    ON CONFLICT (season_id, name) DO NOTHING
  `).run(
    seasonId,
    clubName,
    createdAt,
  );
  return database.prepare('SELECT id FROM clubs WHERE season_id = ? AND name = ?').get(seasonId, clubName).id;
}

function ensurePlayer(database, item, seasonId, clubId, providerId, now, result) {
  const existing = database.prepare(`
    SELECT id, club_id, role FROM players WHERE season_id = ? AND full_name = ?
  `).get(seasonId, item.fullName);

  if (!existing) {
    const inserted = database.prepare(`
      INSERT INTO players (season_id, club_id, full_name, role, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(seasonId, clubId, item.fullName, item.role, now, now);
    result.playersCreated += 1;
    recordChange(database, 'player', Number(inserted.lastInsertRowid), 'full_name', null, item.fullName, providerId, item.sourceReference, now);
    return Number(inserted.lastInsertRowid);
  }

  if (existing.club_id !== clubId) {
    const oldClub = database.prepare('SELECT name FROM clubs WHERE id = ?').get(existing.club_id)?.name ?? null;
    const newClub = database.prepare('SELECT name FROM clubs WHERE id = ?').get(clubId).name;
    recordChange(database, 'player', existing.id, 'club_name', oldClub, newClub, providerId, item.sourceReference, now);
  }
  if (existing.role !== item.role) {
    recordChange(database, 'player', existing.id, 'role', existing.role, item.role, providerId, item.sourceReference, now);
  }
  if (existing.club_id !== clubId || existing.role !== item.role) {
    database.prepare('UPDATE players SET club_id = ?, role = ?, updated_at = ? WHERE id = ?').run(
      clubId,
      item.role,
      now,
      existing.id,
    );
  }
  return existing.id;
}

function upsertFact(database, item, playerId, providerId, now, result) {
  const sourceHash = createHash('sha256')
    .update(JSON.stringify([playerId, item.factType, item.observedAt, item.sourceReference]))
    .digest('hex');
  const existing = database.prepare('SELECT id, fact_value, confidence FROM player_facts WHERE source_hash = ?').get(sourceHash);

  if (!existing) {
    const inserted = database.prepare(`
      INSERT INTO player_facts (
        player_id, fact_type, fact_value, observed_at, source_provider_id,
        source_reference, confidence, created_at, updated_at, source_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      playerId,
      item.factType,
      item.factValue,
      item.observedAt,
      providerId,
      item.sourceReference,
      item.confidence,
      now,
      now,
      sourceHash,
    );
    const factId = Number(inserted.lastInsertRowid);
    result.factsCreated += 1;
    recordChange(database, 'player_fact', factId, 'fact_value', null, item.factValue, providerId, item.sourceReference, now);
    if (item.confidence !== null) {
      recordChange(database, 'player_fact', factId, 'confidence', null, String(item.confidence), providerId, item.sourceReference, now);
    }
    return;
  }

  let changed = false;
  if (existing.fact_value !== item.factValue) {
    recordChange(database, 'player_fact', existing.id, 'fact_value', existing.fact_value, item.factValue, providerId, item.sourceReference, now);
    changed = true;
  }
  if (existing.confidence !== item.confidence) {
    recordChange(
      database,
      'player_fact',
      existing.id,
      'confidence',
      existing.confidence === null ? null : String(existing.confidence),
      item.confidence === null ? null : String(item.confidence),
      providerId,
      item.sourceReference,
      now,
    );
    changed = true;
  }
  if (changed) {
    database.prepare(`
      UPDATE player_facts SET fact_value = ?, confidence = ?, updated_at = ? WHERE id = ?
    `).run(item.factValue, item.confidence, now, existing.id);
    result.factsUpdated += 1;
  }
}

function recordChange(database, entityType, entityId, fieldName, oldValue, newValue, sourceProviderId, sourceReference, changedAt) {
  database.prepare(`
    INSERT INTO data_changes (
      entity_type, entity_id, field_name, old_value, new_value, change_type,
      source_provider_id, source_reference, changed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    entityType,
    entityId,
    fieldName,
    oldValue,
    newValue,
    oldValue === null ? 'insert' : 'import',
    sourceProviderId,
    sourceReference,
    changedAt,
  );
}
