/**
 * A film whose details changed on TMDB while nothing changed in its folder:
 * fixture library on disk → scanMovies → real SQLite → the /media/movies builder.
 *
 * What it pins:
 *
 *   - a longer cast reaches metadata.json, the row and the published metadata
 *     URL in the same scan, and the film is then left until it is due again;
 *   - an answer that changes nothing writes nothing: no file, no row, and no
 *     generation, so the cached /media bodies stay;
 *   - one scan asks about ten films and the next goes on from there;
 *   - the first failure ends the asking for that scan, though several films are
 *     in progress at once; a film TMDB removed does not;
 *   - art is the generator's: it runs for a refreshed film only when art is
 *     missing, and the refresh's own payload is still stored.
 *
 * TMDB and the media tools are mocked, and so is the generator.
 */

import { describe, it, expect, jest, beforeAll, beforeEach, afterAll } from '@jest/globals';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID } from 'crypto';

const tmpRoot = join(tmpdir(), `movie-details-refresh-${randomUUID()}`);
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
jest.unstable_mockModule('../../utils/tmdb.mjs', () => ({ fetchComprehensiveMediaDetails }));

const { scanMovies } = await import('../../components/media-scanner/domain/movie-scanner.mjs');
const repo = await import('../../components/media-scanner/data-access/scanner-repository.mjs');
const sqliteDb = await import('../../sqliteDatabase.mjs');
const { buildMoviePayloadEntry } = await import('../../lib/mediaPayload.mjs');

const MOVIES = join(MEDIA, 'movies');
const people = (count) => Array.from({ length: count }, (_, i) => ({ id: i + 1, name: `Person ${i + 1}` }));
const detailsOf = (title, changes = {}) => ({ id: 1, title, release_date: '1999-01-01', cast: people(2), ...changes });
const metadataFile = (name) => join(MOVIES, name, 'metadata.json');
const readDetails = async (name) => JSON.parse(await fs.readFile(metadataFile(name), 'utf8'));

let db;
const generator = jest.fn(async () => ({}));
const scan = () => scanMovies(db, MOVIES, '/media', MEDIA, {}, INFO_VERSION, false, generator);
const asked = () => fetchComprehensiveMediaDetails.mock.calls.map(([name]) => name);
const column = async (name, field) => (await db.get(`SELECT ${field} FROM movies WHERE name = ?`, [name]))[field];

/** A film with its video, details and art, so nothing on disk is missing. */
async function addMovie(name, { art = ['poster.jpg', 'backdrop.jpg', 'logo.png'] } = {}) {
  const dir = join(MOVIES, name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(join(dir, 'tmdb.config'), JSON.stringify({ tmdb_id: 1 }));
  await fs.writeFile(join(dir, `${name}.mkv`), 'x'.repeat(64));
  await fs.writeFile(join(dir, `${name}.mkv.info`), JSON.stringify({ version: INFO_VERSION }));
  await fs.writeFile(metadataFile(name), JSON.stringify(detailsOf(name)));
  for (const image of art) {
    await fs.writeFile(join(dir, image), image);
    await fs.writeFile(join(dir, `${image}.blurhash`), 'hash');
  }
  // Older than everything the scan compares it with.
  const past = new Date(Date.now() - 3600_000);
  await fs.utimes(join(dir, 'tmdb.config'), past, past);
}

beforeAll(async () => {
  db = await sqliteDb.initializeDatabase('main');
});
beforeEach(async () => {
  await fs.rm(MOVIES, { recursive: true, force: true });
  await fs.mkdir(MOVIES, { recursive: true });
  await scan(); // clears the previous test's films out of the database
  generator.mockReset().mockResolvedValue({});
  // TMDB's answer unless a test says otherwise: what is already stored.
  fetchComprehensiveMediaDetails.mockReset()
    .mockImplementation(async (name) => detailsOf(name, { last_updated: new Date().toISOString(), popularity: 5 }));
});
afterAll(async () => {
  await sqliteDb.closeAllDatabaseConnections();
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

const longerCast = async (name) => detailsOf(name, { last_updated: new Date().toISOString(), cast: people(5) });

describe('details that changed on TMDB with nothing new on disk', () => {
  it('reach the file, the row and the published URL in one scan, and are not asked for again', async () => {
    await addMovie('A Film');
    await scan();
    expect(asked()).toEqual([]); // the folder itself was new: the generator's turn
    const before = buildMoviePayloadEntry(await sqliteDb.getMovieByName('A Film'));
    generator.mockClear();

    fetchComprehensiveMediaDetails.mockImplementation(longerCast);
    expect((await scan()).reprocessed).toBe(1);

    expect((await readDetails('A Film')).cast).toHaveLength(5);
    expect(JSON.parse(await column('A Film', 'metadata')).cast).toHaveLength(5);
    expect(JSON.parse(await column('A Film', 'pristine_metadata')).cast).toHaveLength(5);
    const after = buildMoviePayloadEntry(await sqliteDb.getMovieByName('A Film'));
    expect(after.urls.metadata).not.toBe(before.urls.metadata);
    expect({ ...after.urls, metadata: null }).toEqual({ ...before.urls, metadata: null });

    // The rewrite is the scanner's own: it must not read as a changed folder.
    expect((await scan()).reprocessed).toBe(0);
    expect(asked()).toEqual(['A Film']);
    expect(generator).not.toHaveBeenCalled();
  });

  it('an answer that changes nothing writes nothing', async () => {
    await addMovie('A Film');
    await scan();
    const { mtimeMs } = await fs.stat(metadataFile('A Film'));
    const generation = sqliteDb.getMediaTableGeneration('movies');

    expect((await scan()).reprocessed).toBe(0);
    await scan();

    expect(asked()).toEqual(['A Film']);
    expect((await fs.stat(metadataFile('A Film'))).mtimeMs).toBe(mtimeMs);
    expect(sqliteDb.getMediaTableGeneration('movies')).toBe(generation);
  });

  it('let the generator look for art that is missing, and still store what TMDB said', async () => {
    await addMovie('No Logo', { art: ['poster.jpg', 'backdrop.jpg'] });
    await scan();
    generator.mockClear();
    fetchComprehensiveMediaDetails.mockImplementation(longerCast);

    await scan();

    expect(generator).toHaveBeenCalledTimes(1);
    expect(generator).toHaveBeenCalledWith(expect.objectContaining({ movieName: 'No Logo', fullScan: false }));
    expect(JSON.parse(await column('No Logo', 'pristine_metadata')).cast).toHaveLength(5);
  });
});

describe('how much one scan asks for', () => {
  const names = Array.from({ length: 12 }, (_, i) => `Film ${String(i + 1).padStart(2, '0')}`);
  const addAll = async (list) => {
    for (const name of list) await addMovie(name);
    await scan();
  };

  it('ten films, and the next scan goes on with the rest', async () => {
    await addAll(names);
    await scan();
    expect(asked()).toHaveLength(10);
    await scan();
    expect(asked().sort()).toEqual(names);
    await scan();
    expect(asked()).toHaveLength(12);
  });

  it('stops at the first failure; the failed film waits its day and the others go ahead', async () => {
    await addAll(names.slice(0, 5));
    const answer = fetchComprehensiveMediaDetails.getMockImplementation();
    fetchComprehensiveMediaDetails.mockImplementation(async () => { throw new Error('TMDB is down'); });

    await scan();
    const [failed, ...others] = asked();
    expect(others).toEqual([]);
    expect((await repo.getMovieDetailsChecks()).get(failed)).toEqual({ lastAttempt: expect.any(String), checkedAt: null });

    fetchComprehensiveMediaDetails.mockImplementation(answer);
    await scan();
    expect(asked().sort()).toEqual(names.slice(0, 5));
  });

  it('goes on past a film TMDB removed', async () => {
    await addAll(names.slice(0, 3));
    fetchComprehensiveMediaDetails.mockImplementation(async () => { throw Object.assign(new Error('gone'), { status: 404 }); });
    await scan();
    expect(asked().sort()).toEqual(names.slice(0, 3));
    expect((await readDetails(names[0])).cast).toHaveLength(2);
  });
});

it('a check that breaks costs the film its check, never the scan', async () => {
  await addMovie('Bad Config');
  await addMovie('Good Film');
  await fs.writeFile(join(MOVIES, 'Bad Config', 'tmdb.config'), '{ not json');
  const past = new Date(Date.now() - 3600_000);
  await fs.utimes(join(MOVIES, 'Bad Config', 'tmdb.config'), past, past);
  await scan();

  expect(await scan()).toEqual({ titles: 2, reprocessed: 0 });
  expect(asked()).toEqual(['Good Film']);
});

it('a film that leaves the library takes its record with it', async () => {
  await addMovie('Leaving Film');
  await scan();
  await scan();
  expect((await repo.getMovieDetailsChecks()).has('Leaving Film')).toBe(true);

  await fs.rm(join(MOVIES, 'Leaving Film'), { recursive: true });
  await scan();

  expect((await repo.getMovieDetailsChecks()).size).toBe(0);
});
