import { afterEach, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { openDatabase } from '../src/server/db.js';
import { createApp } from '../src/server/app.js';
import { BackgroundScheduler } from '../src/server/scheduler.js';

let database;
let server;

afterEach(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  server = undefined;
  database?.close();
  database = undefined;
});

async function startTestServer(options = {}) {
  database = await openDatabase(':memory:');
  const scheduler = new BackgroundScheduler({ database });
  server = createServer(createApp({ database, scheduler, ...options }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

describe('backend API', () => {
  it('reports scheduler and import state without inventing configured feeds', async () => {
    const baseUrl = await startTestServer();
    const health = await fetch(`${baseUrl}/healthz`).then((response) => response.json());
    const status = await fetch(`${baseUrl}/api/status`).then((response) => response.json());
    const template = await fetch(`${baseUrl}/api/imports/template.csv`).then((response) => response.text());

    expect(health).toEqual({ status: 'ok', schedulerRunning: false });
    expect(status.feedSummary.total).toBe(0);
    expect(status.scheduler.lastTickAt).toBeNull();
    expect(template).toMatch(/^season,full_name,role,club_name,/);
  });

  it('accepts a manual CSV import and returns explicit validation errors', async () => {
    const baseUrl = await startTestServer();
    const validCsv = [
      'season,full_name,role,club_name,fact_type,fact_value,observed_at,confidence,source_reference',
      '2026/27,Calciatore,A,Inter,goals,2,2026-10-01,0.7,manual:1',
    ].join('\n');
    const imported = await fetch(`${baseUrl}/api/imports/csv`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filename: 'rosa.csv', csv: validCsv }),
    });
    expect(imported.status).toBe(201);
    expect((await imported.json()).factsCreated).toBe(1);

    const invalid = await fetch(`${baseUrl}/api/imports/csv`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ csv: validCsv.replace(',A,Inter,', ',X,Inter,') }),
    });
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).error).toContain('Riga 2');
  });

  it('allows only the configured frontend origin for API requests', async () => {
    const baseUrl = await startTestServer({ frontendOrigin: 'https://nexsiteyro.github.io' });
    const allowed = await fetch(`${baseUrl}/api/status`, {
      headers: { Origin: 'https://nexsiteyro.github.io' },
    });
    const allowedPreflight = await fetch(`${baseUrl}/api/status`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://nexsiteyro.github.io',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type,authorization',
      },
    });
    const blockedPreflight = await fetch(`${baseUrl}/api/status`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://example.com',
        'Access-Control-Request-Method': 'POST',
      },
    });

    expect(allowed.headers.get('access-control-allow-origin')).toBe('https://nexsiteyro.github.io');
    expect(allowedPreflight.status).toBe(204);
    expect(allowedPreflight.headers.get('access-control-allow-origin')).toBe('https://nexsiteyro.github.io');
    expect(allowedPreflight.headers.get('access-control-allow-headers')).toContain('Authorization');
    expect(blockedPreflight.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('protects API routes with a bearer token while keeping health checks public', async () => {
    const baseUrl = await startTestServer({ apiAccessToken: 'test-token-for-api-access-123456' });
    const unauthenticated = await fetch(`${baseUrl}/api/status`);
    const health = await fetch(`${baseUrl}/healthz`);
    const authenticated = await fetch(`${baseUrl}/api/status`, {
      headers: { Authorization: 'Bearer test-token-for-api-access-123456' },
    });

    expect(unauthenticated.status).toBe(401);
    expect((await unauthenticated.json()).error).toContain('Token API');
    expect(health.status).toBe(200);
    expect(authenticated.status).toBe(200);
  });
});
