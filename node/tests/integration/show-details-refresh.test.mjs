/**
 * A show whose details changed on TMDB while nothing changed in its folder:
 * fixture library on disk → scanTVShows → real SQLite → the /media/tv builder.
 *
 * What it pins:
 *
 *   - a running show is asked about once a day, and a longer cast reaches
 *     metadata.json, the row and the published metadata URL in that same scan;
 *   - an answer that changes nothing writes nothing: no file, no row, and no
 *     generation, so the cached /media bodies stay;
 *   - one scan asks about a few shows and the next goes on from there;
 *   - the first failure ends the asking for that scan, and the failed show
 *     waits its day while the others go ahead;
 *   - a metadata.json older than its tmdb.config is left to the full refresh.
 *
 * TMDB and the media tools are mocked. The generator is too: nothing here has a
 * reason to run it once a show is stored.
 */

import { describe, it, expect, jest, beforeAll, beforeEach, afterAll } from '@jest/globals';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID } from 'crypto';

const tmpRoot = join(tmpdir(), `show-details-refresh-${randomUUID()}`);
const MEDIA = join(tmpRoot, 'media');
process.env.MEDIA_DB_DIRECTORY = join(tmpRoot, 'db');

const INFO_VERSION = 1.0011;
jest.unstable_mockModule('../../infoManager.mjs', () => ({
  CURRENT_VERSION: INFO_VERSION,
  getInfo: jest.fn(async (filePath) => ({
    uuid: `uuid-${filePath.split(/[\\/]/).pop()}`, length: 1200000, dimensions: '1920x1080', hdr: null,
    mediaQuality: { isHDR: false },
    additionalMetadata: {
      format: { formatName: 'matroska,webm' },
      video: [{ codec: 'h264', pix_fmt: 'yuv420p', field_order: 'progressive' }],
      audio: [{ codec: 'aac', languageTag: 'eng' }],
    },
  })),
  writeInfo: jest.fn(async () => {}),
}));
jest.unstable_mockModule('../../ffmpeg/ffprobe.mjs', () => ({
  chapterInfo: jest.fn(async () => null),
  isVideoHDR: jest.fn(async () => false),
  getVideoDuration: jest.fn(async () => 0),
  getVideoCodec: jest.fn(async () => 'h264'),
  getAudioTracks: jest.fn(async () => []),
}));
jest.unstable_mockModule('../../chapter-generator.mjs', () => ({
  syncChapterFile: jest.fn(async () => {}),
}));
jest.unstable_mockModule('../../utils/backdropFocalDetector.mjs', () => ({
  detectBackdropFocal: jest.fn(async () => null),
}));
jest.unstable_mockModule('../../components/caption-generator/data-access/caption-config.mjs', () => ({
  getAutoCaptionsConfigCached: jest.fn(async () => ({ enabled: false, languages: [] })),
}));
jest.unstable_mockModule('../../lib/metadataGenerator.mjs', () => ({
  isFrozenReason: jest.fn(() => false),
  refreshMissingEpisodes: jest.fn(async () => []),
  MetadataGenerator: class {},
}));
const fetchComprehensiveMediaDetails = jest.fn();
const getSeasonDetails = jest.fn();
jest.unstable_mockModule('../../utils/tmdb.mjs', () => ({
  fetchComprehensiveMediaDetails, getSeasonDetails, getEpisodeDetails: jest.fn(),
}));

const { scanTVShows } = await import('../../components/media-scanner/domain/tv-scanner.mjs');
const repo = await import('../../components/media-scanner/data-access/scanner-repository.mjs');
const sqliteDb = await import('../../sqliteDatabase.mjs');
const { buildTvPayloadEntry } = await import('../../lib/mediaPayload.mjs');

const TV = join(MEDIA, 'tv');
const daysAgo = (days) => new Date(Date.now() - days * 86400_000).toISOString();
const people = (count) => Array.from({ length: count }, (_, i) => ({ id: i + 1, name: `Person ${i + 1}` }));
const detailsOf = (name, changes = {}) => ({
  id: 1, name, status: 'Returning Series', last_updated: daysAgo(30), cast: people(2), ...changes,
});
const metadataFile = (name) => join(TV, name, 'metadata.json');
const readDetails = async (name) => JSON.parse(await fs.readFile(metadataFile(name), 'utf8'));

let db;
const generator = jest.fn(async () => ({}));
const scan = () => scanTVShows(db, TV, '/media', MEDIA, {}, false, generator);
const asked = () => fetchComprehensiveMediaDetails.mock.calls.map(([name]) => name);

/** A show with its art, one episode and month-old details, so nothing on disk is missing. */
async function addShow(name, changes = {}) {
  const season = join(TV, name, 'Season 1');
  await fs.mkdir(season, { recursive: true });
  await fs.writeFile(join(TV, name, 'tmdb.config'), JSON.stringify({ tmdb_id: 1 }));
  await fs.writeFile(join(season, `${name} - S01E01.mkv`), 'x'.repeat(64));
  await fs.writeFile(join(season, `${name} - S01E01.mkv.info`), JSON.stringify({ version: INFO_VERSION }));
  await fs.writeFile(metadataFile(name), JSON.stringify(detailsOf(name, changes)));
  for (const art of ['show_poster.jpg', 'show_backdrop.jpg', 'show_logo.png']) {
    await fs.writeFile(join(TV, name, art), art);
    await fs.writeFile(join(TV, name, `${art}.blurhash`), 'hash');
  }
  // Older than everything the scan compares it with.
  const past = new Date(Date.now() - 3600_000);
  await fs.utimes(join(TV, name, 'tmdb.config'), past, past);
}

beforeAll(async () => {
  db = await sqliteDb.initializeDatabase('main');
});
beforeEach(async () => {
  await fs.rm(TV, { recursive: true, force: true });
  await fs.mkdir(TV, { recursive: true });
  await scan(); // clears the previous test's shows out of the database
  generator.mockClear();
  // The seasons are season-details-refresh.test.mjs': here TMDB lists nothing.
  getSeasonDetails.mockReset().mockResolvedValue({ episodes: [] });
  // TMDB's answer unless a test says otherwise: what is already stored.
  fetchComprehensiveMediaDetails.mockReset()
    .mockImplementation(async (name) => detailsOf(name, { last_updated: new Date().toISOString(), popularity: 5 }));
});
afterAll(async () => {
  await sqliteDb.closeAllDatabaseConnections();
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe('details that changed on TMDB with nothing new on disk', () => {
  it('reach the file, the row and the published URL in one scan, and are asked for once a day', async () => {
    await addShow('Running Show');
    await addShow('Finished Show', { status: 'Ended', last_air_date: '2001-01-01' });
    await scan();
    expect(asked()).toEqual([]); // the folder itself was new: the generator's turn
    const before = await sqliteDb.getTVShowByName('Running Show');
    generator.mockClear();

    fetchComprehensiveMediaDetails.mockImplementation(async (name) =>
      detailsOf(name, { last_updated: new Date().toISOString(), cast: people(5) }));
    const second = await scan();

    expect(asked()).toEqual(['Running Show']);
    expect(second).toMatchObject({ reprocessed: 1, error: null });
    expect((await readDetails('Running Show')).cast).toHaveLength(5);

    const after = await sqliteDb.getTVShowByName('Running Show');
    expect(JSON.parse(after.metadata).cast).toHaveLength(5);
    expect(buildTvPayloadEntry(after).metadata).not.toBe(buildTvPayloadEntry(before).metadata);
    expect(after.seasons).toEqual(before.seasons);
    const { pristine_metadata } = await db.get('SELECT pristine_metadata FROM tv_shows WHERE name = ?', ['Running Show']);
    expect(JSON.parse(pristine_metadata).cast).toHaveLength(5);

    // The rewrite is the scanner's own: it must not read as a changed folder.
    const third = await scan();
    expect(third.reprocessed).toBe(0);
    expect(asked()).toHaveLength(1);
    expect(generator).not.toHaveBeenCalled();
  });

  it('an answer that changes nothing writes nothing', async () => {
    await addShow('Quiet Show');
    await scan();
    const stat = await fs.stat(metadataFile('Quiet Show'));
    const generation = sqliteDb.getMediaTableGeneration('tv_shows');

    expect((await scan()).reprocessed).toBe(0);
    await scan();

    expect(asked()).toEqual(['Quiet Show']);
    expect((await fs.stat(metadataFile('Quiet Show'))).mtimeMs).toBe(stat.mtimeMs);
    expect(sqliteDb.getMediaTableGeneration('tv_shows')).toBe(generation);
  });
});

describe('how much one scan asks for', () => {
  const names = Array.from({ length: 7 }, (_, i) => `Show ${i + 1}`);

  it('five shows, and the next scan goes on with the rest', async () => {
    for (const name of names) await addShow(name);
    await scan();

    await scan();
    expect(asked()).toEqual(names.slice(0, 5));
    await scan();
    expect(asked()).toEqual(names);
    await scan();
    expect(asked()).toHaveLength(7);
  });

  it('stops at the first failure; the failed show waits its day and the others go ahead', async () => {
    for (const name of names.slice(0, 3)) await addShow(name);
    await scan();
    const answer = fetchComprehensiveMediaDetails.getMockImplementation();
    fetchComprehensiveMediaDetails.mockImplementation(async () => { throw new Error('TMDB is down'); });

    expect((await scan()).error).toBe(null);
    expect(asked()).toEqual(['Show 1']);
    expect((await repo.getShowDetailsChecks()).get('Show 1')).toEqual({ lastAttempt: expect.any(String), checkedAt: null });

    fetchComprehensiveMediaDetails.mockImplementation(answer);
    await scan();
    expect(asked()).toEqual(['Show 1', 'Show 2', 'Show 3']);
  });
});

it('a metadata.json older than tmdb.config is left to the full refresh, whose retry is still waiting', async () => {
  await addShow('Repointed Show');
  await scan();
  // The id was edited and the full refresh that edit calls for failed: the
  // folder is stored as seen, the file is still stale, the 24 h cooldown runs.
  const future = new Date(Date.now() + 60_000);
  await fs.utimes(join(TV, 'Repointed Show', 'tmdb.config'), future, future);
  for (const art of ['show_poster.jpg', 'show_backdrop.jpg', 'show_logo.png']) {
    await fs.utimes(join(TV, 'Repointed Show', art), new Date(future.getTime() + 1000), new Date(future.getTime() + 1000));
  }
  await scan();
  expect(generator).toHaveBeenLastCalledWith(expect.objectContaining({ fullScan: true }));
  generator.mockClear();

  await scan();

  expect(generator).not.toHaveBeenCalled();
  expect(asked()).toEqual([]);
});

it('a show that leaves the library takes its record with it', async () => {
  await addShow('Leaving Show');
  await scan();
  await scan();
  expect((await repo.getShowDetailsChecks()).has('Leaving Show')).toBe(true);

  await fs.rm(join(TV, 'Leaving Show'), { recursive: true });
  await scan();

  expect((await repo.getShowDetailsChecks()).size).toBe(0);
});
