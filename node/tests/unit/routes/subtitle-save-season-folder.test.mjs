/**
 * POST /api/admin/subtitles/save for an episode whose files are in another
 * show's folder: the edited subtitle is written beside the video, not looked
 * for under the show the episode is published with. Runs the real router, auth
 * middleware and file writes; only the session lookup and the place of the
 * season are mocked.
 */

import { describe, it, expect, jest, beforeAll, afterAll } from '@jest/globals';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

jest.unstable_mockModule('../../../middleware/sessionCache.mjs', () => ({
  sessionManager: { getSession: async () => ({ id: 'a', email: 'admin@test', admin: true, approved: true }) },
}));
const locateSeason = jest.fn(async (showName, season) =>
  showName === 'Tides: One & Two' && season === '2' ? { showName: 'Tides Again', season: '1' } : { showName, season: String(season) });
jest.unstable_mockModule('../../../lib/locateSeason.mjs', () => ({ locateSeason }));

const library = await fs.mkdtemp(path.join(os.tmpdir(), 'subtitle-save-'));
process.env.BASE_PATH = library;
const seasonDir = (show) => path.join(library, 'tv', show, 'Season 1');

let server;
beforeAll(async () => {
  for (const show of ['Tides- One & Two', 'Tides Again']) {
    await fs.mkdir(seasonDir(show), { recursive: true });
    await fs.writeFile(path.join(seasonDir(show), 'Video - S01E03.mkv'), 'x');
  }
  const { setupAdminRoutes } = await import('../../../routes/admin.mjs');
  const express = (await import('express')).default;
  const app = express().use(express.json()).use('/api/admin', setupAdminRoutes());
  await new Promise((resolve) => { server = app.listen(0, resolve); });
});
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(library, { recursive: true, force: true });
});

const save = (mediaTitle, season) => fetch(`http://127.0.0.1:${server.address().port}/api/admin/subtitles/save`, {
  method: 'POST',
  headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
  body: JSON.stringify({ mediaType: 'tv', mediaTitle, language: 'English', season, episode: '3', subtitleContent: '1\n00:00:01,000 --> 00:00:02,000\nHello\n' }),
});

describe('POST /api/admin/subtitles/save, a season in another show\'s folder', () => {
  it('writes beside the video', async () => {
    const res = await save(encodeURIComponent('Tides: One & Two'), '2');
    expect(res.status).toBe(200);
    expect(await fs.readdir(seasonDir('Tides Again'))).toContain('Video - S01E03.en.srt');
    expect(await fs.readdir(seasonDir('Tides- One & Two'))).toEqual(['Video - S01E03.mkv']);
  });

  it('a season of the show\'s own is written where it always was', async () => {
    expect((await save('Tides- One & Two', '1')).status).toBe(200);
    expect(await fs.readdir(seasonDir('Tides- One & Two'))).toContain('Video - S01E03.en.srt');
  });
});
