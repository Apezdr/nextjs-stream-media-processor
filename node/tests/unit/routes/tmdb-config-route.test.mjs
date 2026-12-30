/**
 * PUT /api/admin/metadata/config with season links: a wrong one is the
 * request's fault, says what is wrong, and leaves the file as it was. Runs the
 * real router, auth middleware and config module; the session lookup and
 * the library database, which this route does not use, are mocked.
 */

import { describe, it, expect, jest, beforeAll, afterAll } from '@jest/globals';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

jest.unstable_mockModule('../../../middleware/sessionCache.mjs', () => ({
  sessionManager: { getSession: async () => ({ id: 'a', email: 'admin@test', admin: true, approved: true }) },
}));
jest.unstable_mockModule('../../../lib/locateSeason.mjs', () => ({ locateSeason: jest.fn() }));

const library = await fs.mkdtemp(path.join(os.tmpdir(), 'tmdb-config-route-'));
process.env.BASE_PATH = library;
const file = path.join(library, 'tv', 'Show', 'tmdb.config');
const stored = async () => JSON.parse(await fs.readFile(file, 'utf8'));

let server;
beforeAll(async () => {
  const { setupAdminRoutes } = await import('../../../routes/admin.mjs');
  const express = (await import('express')).default;
  const app = express().use(express.json()).use('/api/admin', setupAdminRoutes());
  await new Promise((resolve) => { server = app.listen(0, resolve); });
});
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(library, { recursive: true, force: true });
});

const put = (config) => fetch(`http://127.0.0.1:${server.address().port}/api/admin/metadata/config`, {
  method: 'PUT',
  headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
  body: JSON.stringify({ mediaType: 'tv', mediaName: 'Show', config }),
});

describe('PUT /api/admin/metadata/config', () => {
  it('stores season links as sent', async () => {
    const seasons = { 3: { tmdb_id: 33, season: 1, name: 'A Story' }, 4: { tmdb_id: 44, season: 2, folder: 'Other Show' } };
    expect((await put({ tmdb_id: 10, seasons })).status).toBe(200);
    expect((await stored()).seasons).toEqual(seasons);
  });

  it('refuses a wrong one with the reason, and keeps the file', async () => {
    const before = await stored();
    const res = await put({ tmdb_id: 10, seasons: { 3: { tmdb_id: 33 } } });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('season 3 needs the season it is in TMDB series 33');
    expect(await stored()).toEqual(before);
  });
});
