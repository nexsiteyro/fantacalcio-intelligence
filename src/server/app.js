import { existsSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import express from 'express';
import { resolve } from 'node:path';
import { analyzePlayers, comparePlayers, PlayerAnalysisError } from './analysis.js';
import { BacktestError, runWalkForwardBacktest } from './backtest.js';
import { csvTemplate, importPlayerFactsCsv } from './imports.js';
import { analyzeRoster, getRoster, listRosters, RosterError, saveRoster } from './rosters.js';
import { getSystemStatus } from './status.js';

export function createApp({
  database,
  scheduler,
  frontendOrigin = process.env.FRONTEND_ORIGIN,
  apiAccessToken = process.env.API_ACCESS_TOKEN,
}) {
  if (process.env.NODE_ENV === 'production' && !apiAccessToken) {
    throw new Error('API_ACCESS_TOKEN è obbligatorio in produzione.');
  }
  const app = express();
  app.use((request, response, next) => {
    const origin = request.get('origin');
    if (frontendOrigin && origin === frontendOrigin) {
      response.set('Access-Control-Allow-Origin', frontendOrigin);
      response.set('Vary', 'Origin');
      response.set('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
      response.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      if (request.method === 'OPTIONS') {
        response.sendStatus(204);
        return;
      }
    }
    next();
  });
  if (apiAccessToken) {
    app.use('/api', (request, response, next) => {
      const authorization = request.get('authorization') ?? '';
      const match = /^Bearer ([^\s]+)$/.exec(authorization);
      if (!match || !safeTokenMatch(match[1], apiAccessToken)) {
        response.status(401).json({ error: 'Token API mancante o non valido.' });
        return;
      }
      next();
    });
  }
  app.use(express.json({ limit: '2mb' }));

  app.get('/healthz', (_request, response) => {
    response.json({ status: 'ok', schedulerRunning: scheduler.getStatus().running });
  });

  app.get('/api/status', (_request, response) => {
    response.json(getSystemStatus(database, scheduler));
  });

  app.get('/api/seasons', (_request, response) => {
    const seasons = database.prepare(`
      SELECT seasons.id, seasons.name, seasons.starts_on AS startsOn, seasons.ends_on AS endsOn,
        COUNT(players.id) AS playerCount
      FROM seasons
      LEFT JOIN players ON players.season_id = seasons.id AND players.active = 1
      GROUP BY seasons.id, seasons.name
      ORDER BY seasons.name DESC
    `).all();
    response.json({ seasons });
  });

  app.get('/api/imports/template.csv', (_request, response) => {
    response.type('text/csv; charset=utf-8');
    response.set('Content-Disposition', 'attachment; filename="fantacalcio-import.csv"');
    response.send(csvTemplate());
  });

  app.get('/api/imports', (_request, response) => {
    const batches = database.prepare(`
      SELECT id, filename, started_at AS startedAt, finished_at AS finishedAt, rows_seen AS rowsSeen,
        players_created AS playersCreated, facts_created AS factsCreated, facts_updated AS factsUpdated,
        status, error_message AS error
      FROM import_batches ORDER BY started_at DESC, id DESC LIMIT 50
    `).all();
    response.json({ batches });
  });

  app.get('/api/players', (request, response, next) => {
    try {
      const seasonId = Number(request.query.seasonId);
      if (!Number.isSafeInteger(seasonId) || seasonId <= 0) {
        response.status(400).json({ error: 'seasonId deve essere un intero positivo.' });
        return;
      }
      response.json({ players: analyzePlayers(database, { seasonId }) });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/players/:playerId/analysis', (request, response, next) => {
    try {
      const playerId = Number(request.params.playerId);
      const seasonId = Number(request.query.seasonId);
      if (!Number.isSafeInteger(playerId) || playerId <= 0 || !Number.isSafeInteger(seasonId) || seasonId <= 0) {
        response.status(400).json({ error: 'playerId e seasonId devono essere interi positivi.' });
        return;
      }
      const [player] = analyzePlayers(database, { seasonId, playerIds: [playerId] });
      response.json(player);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/players/compare', (request, response, next) => {
    try {
      response.json(comparePlayers(database, request.body ?? {}));
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/backtest', (request, response, next) => {
    try {
      response.json(runWalkForwardBacktest(database, request.body ?? {}));
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/rosters', (_request, response) => {
    response.json({ rosters: listRosters(database) });
  });

  app.post('/api/rosters', (request, response, next) => {
    try {
      response.status(201).json(saveRoster(database, request.body));
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/rosters/:rosterId', (request, response, next) => {
    try {
      response.json(getRoster(database, Number(request.params.rosterId)));
    } catch (error) {
      next(error);
    }
  });

  app.put('/api/rosters/:rosterId', (request, response, next) => {
    try {
      response.json(saveRoster(database, request.body, Number(request.params.rosterId)));
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/rosters/:rosterId/analysis', (request, response, next) => {
    try {
      response.json(analyzeRoster(database, Number(request.params.rosterId), {
        asOf: request.query.asOf ? new Date(String(request.query.asOf)) : new Date(),
      }));
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/imports/csv', (request, response, next) => {
    try {
      if (typeof request.body?.csv !== 'string') {
        response.status(400).json({ error: 'Il campo "csv" deve contenere il testo del file CSV.' });
        return;
      }
      const filename = typeof request.body.filename === 'string'
        ? request.body.filename.slice(0, 255)
        : 'import.csv';
      const result = importPlayerFactsCsv(database, request.body.csv, { filename });
      response.status(201).json(result);
    } catch (error) {
      if (error.name === 'CsvImportError') {
        response.status(400).json({ error: error.message, rowNumber: error.rowNumber });
        return;
      }
      if (error instanceof PlayerAnalysisError || error instanceof RosterError || error instanceof BacktestError
        || error.name === 'PlayerAnalysisError' || error.name === 'RosterError') {
        const statusCode = error instanceof RosterError ? error.status : 400;
        response.status(statusCode).json({ error: error.message });
        return;
      }
      next(error);
    }
  });

  const clientDist = resolve(process.cwd(), 'dist');
  if (existsSync(clientDist)) {
    app.use(express.static(clientDist));
    app.use((request, response, next) => {
      if (request.method !== 'GET' || request.path.startsWith('/api') || request.path === '/healthz') {
        next();
        return;
      }
      response.sendFile(resolve(clientDist, 'index.html'), (error) => {
        if (error) next(error);
      });
    });
  }

  app.use((error, _request, response, _next) => {
    if (response.headersSent) return;
    if (error.type === 'entity.too.large') {
      response.status(413).json({ error: 'Il contenuto della richiesta supera il limite di 2 MB.' });
      return;
    }
    if (error.type === 'entity.parse.failed') {
      response.status(400).json({ error: 'Il corpo JSON della richiesta non è valido.' });
      return;
    }
    response.status(500).json({ error: 'Errore interno del server.' });
  });

  return app;
}

function safeTokenMatch(candidate, expected) {
  const candidateBuffer = Buffer.from(candidate);
  const expectedBuffer = Buffer.from(expected);
  return candidateBuffer.length === expectedBuffer.length
    && timingSafeEqual(candidateBuffer, expectedBuffer);
}
