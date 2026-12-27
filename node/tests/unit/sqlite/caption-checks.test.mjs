/**
 * The record of the caption check, in a real database file of its own.
 */

import { describe, it, expect, jest, beforeAll, afterAll } from '@jest/globals';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// Both start things that keep the Jest process alive; neither is used here.
jest.unstable_mockModule('../../../utils/utils.mjs', () => ({
  fileExists: async (path) => fs.access(path).then(() => true, () => false),
}));
jest.unstable_mockModule('../../../lib/mongo.mjs', () => ({ mongoClient: {} }));

const dir = await fs.mkdtemp(join(tmpdir(), 'caption-checks-'));
process.env.MEDIA_DB_DIRECTORY = dir;

const check = {
  path: 'tv/A Show/Season 1/a.en.srt',
  mediaType: 'tv',
  title: 'A Show',
  season: 1,
  episode: 2,
  language: 'en',
  modified: '2026-12-01T00:00:00.000Z',
  verdict: 'shifted',
  summary: 'It is 14 seconds late all the way through',
  points: [{ at: 60, usable: true, offset: 14 }],
  attempts: 1,
  checkedAt: '2026-12-01T00:20:00.000Z',
};

describe('the caption checks on record', () => {
  let store;
  let database;
  beforeAll(async () => {
    database = await import('../../../sqliteDatabase.mjs');
    store = await import('../../../sqlite/captionChecks.mjs');
  });
  afterAll(async () => {
    await database.closeAllDatabaseConnections();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('gives back what was saved, the latest first, one per file', async () => {
    const film = {
      ...check, path: 'movies/A Film/f.es.srt', mediaType: 'movie', title: 'A Film', season: null, episode: null,
      points: null, checkedAt: '2026-12-02T00:00:00.000Z',
    };
    await store.saveCheck(check);
    await store.saveCheck(film);
    expect(await store.listChecks()).toEqual([film, check]);

    const again = { ...check, verdict: 'fits', attempts: 2, checkedAt: '2026-12-03T00:00:00.000Z' };
    await store.saveCheck(again);
    expect(await store.listChecks()).toEqual([again, film]);

    await store.deleteCheck(film.path);
    expect(await store.listChecks()).toEqual([again]);
  });

  it('remembers since when it is checking, until it is not', async () => {
    expect(await store.getCheckingSince()).toBeNull();
    await store.setCheckingSince('2026-12-01T00:00:00.000Z');
    expect(await store.getCheckingSince()).toBe('2026-12-01T00:00:00.000Z');
    await store.setCheckingSince(null);
    expect(await store.getCheckingSince()).toBeNull();
  });

  it('keeps them out of the media database', async () => {
    expect(await fs.readdir(dir)).toContain('caption_checks.db');
  });
});
