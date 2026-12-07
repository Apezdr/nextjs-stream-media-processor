/**
 * The once-per-library gap step (components/media-scanner/domain/unseen-gaps.mjs)
 * through the real scanners: fixture library on disk → scanMovies / scanTVShows
 * → real SQLite → the /media/movies and /media/tv builders.
 *
 * The library is first scanned into a new database, then put into the state a
 * processor from before the arrival rule would have left it in: titles without
 * a video and with no gap record, and nothing saying the step has run: no
 * marker in the library folders, no row in the database. The scan after that
 * is the upgrade.
 *
 * What it pins:
 *
 *   - a new database: the step waits at the first scan, which has no rows to
 *     go by, and at the second has nothing to record and has run;
 *   - the upgrade scan gives a record to every movie folder its row published
 *     without a video and that holds none, and to every episode a show's
 *     sidecar knows that its row does not publish. It moves no date and no
 *     manifest hash;
 *   - it leaves alone a title that has a record, a title whose row published a
 *     video (its own scan records the files that went), a folder that holds a
 *     video now, and a title with no row;
 *   - a video that lands after the grace period is then an arrival, the file
 *     that went included: a record with no file in it cannot tell the two
 *     apart, which is why the step runs once. Inside the grace period it is
 *     not, and a file that was there before the record began never is;
 *   - a sidecar that could not be written does not fail the scan and is not
 *     tried again, and nothing that reaches the same state later is recorded;
 *   - a library that loses its marker (its titles moved to another folder)
 *     does not run the step again: the database says it ran. A database that
 *     is rebuilt does not either: the marker is on the media volume, with the
 *     records. Each puts the other back.
 *
 * Time is moved by back-dating the gap record in the sidecar, which the
 * directory hash does not cover. The ffprobe/mediainfo boundary is mocked, as
 * in first-seen-arrival.test.mjs.
 */

import { describe, it, expect, jest, beforeAll, afterAll } from '@jest/globals';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID } from 'crypto';

const tmpRoot = join(tmpdir(), `unseen-gaps-${randomUUID()}`);
const MEDIA = join(tmpRoot, 'media');
const DB_DIR = join(tmpRoot, 'db');

process.env.MEDIA_DB_DIRECTORY = DB_DIR;
delete process.env.VIDEO_RETURN_GRACE_HOURS;

// ---------------------------------------------------------------- mocks

const INFO_VERSION = 1.0011;
const probeFor = (name) => ({
  uuid: `uuid-${name}`, length: 1200000, dimensions: '1920x1080', hdr: null,
  mediaQuality: { isHDR: false },
  additionalMetadata: {
    format: { formatName: 'matroska,webm' },
    video: [{ codec: 'h264', pix_fmt: 'yuv420p', field_order: 'progressive' }],
    audio: [{ codec: 'aac', languageTag: 'eng' }],
  },
});

jest.unstable_mockModule('../../infoManager.mjs', () => ({
  CURRENT_VERSION: INFO_VERSION,
  getInfo: jest.fn(async (filePath) => probeFor(filePath.split(/[\\/]/).pop())),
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
  refreshMissingEpisodes: jest.fn(async () => 0),
  MetadataGenerator: class {},
}));

const { scanMovies } = await import('../../components/media-scanner/domain/movie-scanner.mjs');
const { scanTVShows } = await import('../../components/media-scanner/domain/tv-scanner.mjs');
const { UNSEEN_GAPS_MARKER, UNSEEN_MOVIE_GAPS_STEP, UNSEEN_EPISODE_GAPS_STEP } = await import(
  '../../components/media-scanner/domain/unseen-gaps.mjs'
);
const sqliteDb = await import('../../sqliteDatabase.mjs');
const { initializeDatabase, releaseDatabase, getMovies, getTVShows, getLibraryState } = sqliteDb;
const { buildMoviePayloadEntry, buildTvPayloadEntry, buildPayloadMap } = await import('../../lib/mediaPayload.mjs');
const { serializeKeyedList } = await import('../../lib/mediaPayloadCache.mjs');
const { titleHash } = await import('../../lib/mediaManifest.mjs');
const { IDENTITY_SIDECAR } = await import('../../utils/mediaIdentity.mjs');

// ---------------------------------------------------------------- fixtures

const PREFIX = '/media';
const MOVIES = join(MEDIA, 'movies');
const TV = join(MEDIA, 'tv');
const FROZEN = JSON.stringify({ update_metadata: false });
const DAY = 24 * 60 * 60 * 1000;
const OLD_EPISODE_DATE = '2026-01-01T00:00:00.000Z';
const ISO = expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/);
let db;

/** A video of `size` bytes with a current `.info`, so its folder is not re-read for the info file. */
async function writeVideo(dir, name, size = 64) {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(join(dir, name), 'x'.repeat(size));
  await fs.writeFile(join(dir, `${name}.info`), JSON.stringify({ version: INFO_VERSION }));
}

async function removeVideo(dir, name) {
  await fs.rm(join(dir, name));
  await fs.rm(join(dir, `${name}.info`), { force: true });
}

const sidecarPath = (dir) => join(dir, IDENTITY_SIDECAR);
const readSidecar = async (dir) => JSON.parse(await fs.readFile(sidecarPath(dir), 'utf8'));
const writeSidecar = (dir, data) => fs.writeFile(sidecarPath(dir), `${JSON.stringify(data, null, 2)}\n`);

/** What the step's marker in a library folder says it did, or null when the folder has none. */
async function stepMarker(libraryDir) {
  try {
    const { about, ...summary } = JSON.parse(await fs.readFile(join(libraryDir, UNSEEN_GAPS_MARKER), 'utf8'));
    expect(about).toEqual(expect.any(String));
    return summary;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/** Take away what says the step has run: the marker in each library folder, its rows in the database. */
async function forgetTheStepRan({ marker = false, database = false }) {
  if (marker) {
    await fs.rm(join(MOVIES, UNSEEN_GAPS_MARKER));
    await fs.rm(join(TV, UNSEEN_GAPS_MARKER));
  }
  if (database) {
    await db.run('DELETE FROM library_state WHERE key IN (?, ?)', [UNSEEN_MOVIE_GAPS_STEP, UNSEEN_EPISODE_GAPS_STEP]);
  }
}

/** Take a movie folder's gap record away, as a sidecar from before the rule has none. */
async function forgetMovieGap(dir) {
  const data = await readSidecar(dir);
  delete data.videoGone;
  await writeSidecar(dir, data);
}

/** Make a show's sidecar know an episode it held long ago and says nothing more about. */
async function rememberEpisode(dir, key) {
  const data = await readSidecar(dir);
  data.episodes[key] = OLD_EPISODE_DATE;
  await writeSidecar(dir, data);
}

/** Move the start of a movie folder's gap `days` into the past. */
async function backdateMovieGap(dir, days) {
  const data = await readSidecar(dir);
  data.videoGone.since = new Date(Date.parse(data.videoGone.since) - days * DAY).toISOString();
  await writeSidecar(dir, data);
}

/** Move the start of one episode's gap `days` into the past. */
async function backdateEpisodeGap(dir, key, days) {
  const data = await readSidecar(dir);
  data.episodesGone[key].since = new Date(Date.parse(data.episodesGone[key].since) - days * DAY).toISOString();
  await writeSidecar(dir, data);
}

/** Change a folder without touching a video, so the next scan reads it again. */
const touch = (dir) => fs.writeFile(join(dir, 'note.nfo'), String(Date.now()));

const scanMoviesOnce = () => scanMovies(db, MOVIES, PREFIX, MEDIA, {}, INFO_VERSION, false, async () => {});
const scanShowsOnce = () => scanTVShows(db, TV, PREFIX, MEDIA, {}, false, async () => {});
const moviePayload = async () => buildPayloadMap(await getMovies(), buildMoviePayloadEntry);
const tvPayload = async () => buildPayloadMap(await getTVShows(), buildTvPayloadEntry);

/** The manifest hash of each movie, over the entry bytes the builder produces. */
async function movieManifestHashes() {
  const { titles } = await serializeKeyedList({
    kind: 'movies', rows: await getMovies(), builder: buildMoviePayloadEntry, version: 1.0001,
  });
  return Object.fromEntries(titles.map((t) => [t.name, titleHash(t.hash)]));
}

/**
 * Make every write of one folder's sidecar fail until the returned function
 * is called, as a volume that went read-only would. The scanners and this
 * file share one `fs.promises`, so the spy reaches their writes.
 */
function failSidecarWritesOf(dir) {
  const real = fs.writeFile;
  const target = sidecarPath(dir);
  const spy = jest.spyOn(fs, 'writeFile').mockImplementation(async (path, ...rest) => {
    if (String(path) === target) throw Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' });
    return real.call(fs, path, ...rest);
  });
  return () => spy.mockRestore();
}

const movieDir = (name) => join(MOVIES, name);
const showDir = (name) => join(TV, name);
const seasonOf = (name) => join(TV, name, 'Season 1');
const episodeFile = (name, episode) => `${name} - ${episode}.mkv`;
const movieIdentity = async (name) => (await moviePayload())[name].mediaIdentity;
const episodeFirstSeen = async (show, key) =>
  (await tvPayload())[show].seasons['Season 1'].episodes[key]?.mediaIdentity.firstSeen;

// Movies. What each is when the upgrade scan runs:
const RECORDED_BY_THE_STEP = [
  'Placeholder Movie', // never held a video
  'Disc Image Movie', // holds a file that is not a video
  'Lost Before Movie', // lost its video while no rule recorded it
  'Grace Movie', // as the placeholder; its video lands inside the grace period
];
const LEFT_ALONE = [
  'Published Movie', // holds its video
  'Recorded Movie', // lost its video and has the record of it
  'Just Emptied Movie', // its row published a video, which went since the last scan
  'Just Filled Movie', // its row published none, and a video landed since the last scan
  'No Row Movie', // a sidecar and no video, in a database that does not know the folder
  'After Step Movie', // has a record, which it loses after the step has run
];
const UNWRITABLE_MOVIE = 'Unwritable Movie'; // as the placeholder, on a volume that cannot be written
const MOVIE_NAMES = [...RECORDED_BY_THE_STEP, ...LEFT_ALONE, UNWRITABLE_MOVIE];

const SHOWS_WITH_A_KNOWN_MISSING_EPISODE = [
  'Known Episode Show', // its return after the grace period is an arrival
  'Grace Show', // its return inside the grace period is not
  'Just Landed Show', // its file landed since the last scan
  'No Row Show', // in a database that does not know the show
  'Unwritable Episode Show', // on a volume that cannot be written
];
const SHOW_NAMES = [
  ...SHOWS_WITH_A_KNOWN_MISSING_EPISODE,
  'Complete Show', // holds every episode its sidecar knows
  'Recorded Episode Show', // lost an episode and has the record of it
  'Just Emptied Show', // its row published an episode that went since the last scan
  'After Step Show', // comes to know a missing episode after the step has run
];

const initialMovieDates = {};
const firstScan = {};
const secondScan = {};
const recordedGap = {};

beforeAll(async () => {
  for (const name of ['Published Movie', 'Lost Before Movie', 'Recorded Movie', 'Just Emptied Movie']) {
    await writeVideo(movieDir(name), 'first.mkv');
  }
  for (const name of MOVIE_NAMES.filter((name) => !['Published Movie', 'Lost Before Movie', 'Recorded Movie', 'Just Emptied Movie'].includes(name))) {
    await fs.mkdir(movieDir(name), { recursive: true });
    await fs.writeFile(join(movieDir(name), 'tmdb.config'), FROZEN);
  }
  await fs.writeFile(join(movieDir('Disc Image Movie'), 'movie.iso'), 'x'.repeat(256));

  for (const name of SHOW_NAMES) await writeVideo(seasonOf(name), episodeFile(name, 'S01E01'));
  for (const name of ['Recorded Episode Show', 'Just Emptied Show']) {
    await writeVideo(seasonOf(name), episodeFile(name, 'S01E02'));
  }

  // A new database.
  await fs.mkdir(DB_DIR, { recursive: true });
  db = await initializeDatabase();
  await scanMoviesOnce();
  await scanShowsOnce();
  firstScan.movies = await stepMarker(MOVIES);
  firstScan.tv = await stepMarker(TV);

  // Videos that go while the rule is watching: each has its gap recorded with
  // the file that went.
  await removeVideo(movieDir('Lost Before Movie'), 'first.mkv');
  await removeVideo(movieDir('Recorded Movie'), 'first.mkv');
  await removeVideo(seasonOf('Recorded Episode Show'), episodeFile('Recorded Episode Show', 'S01E02'));
  await scanMoviesOnce();
  await scanShowsOnce();
  secondScan.movies = await stepMarker(MOVIES);
  secondScan.tv = await stepMarker(TV);
  secondScan.database = {
    movies: await getLibraryState(UNSEEN_MOVIE_GAPS_STEP),
    tv: await getLibraryState(UNSEEN_EPISODE_GAPS_STEP),
  };
  recordedGap.movie = (await readSidecar(movieDir('Recorded Movie'))).videoGone;
  recordedGap.episode = (await readSidecar(showDir('Recorded Episode Show'))).episodesGone;
  for (const name of MOVIE_NAMES) initialMovieDates[name] = (await movieIdentity(name)).firstSeen;

  // The library as a processor from before the rule left it: no gap record on
  // a title without a video, a show that knows an episode it does not hold,
  // and nothing that says the step has run.
  for (const name of [...RECORDED_BY_THE_STEP, 'Just Filled Movie', 'No Row Movie', UNWRITABLE_MOVIE]) {
    await forgetMovieGap(movieDir(name));
  }
  for (const name of SHOWS_WITH_A_KNOWN_MISSING_EPISODE) await rememberEpisode(showDir(name), 's01e02');
  await db.run('DELETE FROM movies WHERE name = ?', ['No Row Movie']);
  await db.run('DELETE FROM tv_shows WHERE name = ?', ['No Row Show']);
  await forgetTheStepRan({ marker: true, database: true });

  // What changed on disk since the last scan, for the upgrade scan to find.
  await removeVideo(movieDir('Just Emptied Movie'), 'first.mkv');
  await writeVideo(movieDir('Just Filled Movie'), 'first.mkv');
  await removeVideo(seasonOf('Just Emptied Show'), episodeFile('Just Emptied Show', 'S01E02'));
  await writeVideo(seasonOf('Just Landed Show'), episodeFile('Just Landed Show', 'S01E02'));
});

afterAll(async () => {
  if (db) await releaseDatabase(db);
  await sqliteDb.closeAllDatabaseConnections();
  try {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  } catch {
    // Windows may still hold the sqlite file; the temp dir is the OS's to reclaim.
  }
});

// ---------------------------------------------------------------- the step

describe('a new database', () => {
  it('does not run the step at its first scan, which has no rows to go by, and has run after the next', () => {
    expect(firstScan.movies).toBeNull();
    expect(firstScan.tv).toBeNull();
    // The second scan: every folder that is without a video got its record
    // from the scan that first saw it, so there was nothing to add
    expect(secondScan.movies).toEqual({ at: ISO, recorded: 0, failed: 0, skipped: 0 });
    expect(secondScan.tv).toEqual({ at: ISO, recorded: 0, failed: 0, skipped: 0 });
    expect(secondScan.database).toEqual({ movies: secondScan.movies, tv: secondScan.tv });
  });
});

describe('the first movie scan of a library from before the rule', () => {
  let summary;

  it('records a gap for each folder its row published without a video and that holds none, and moves nothing', async () => {
    const hashesBefore = await movieManifestHashes();
    const sidecarsBefore = {};
    for (const name of ['Published Movie', 'Recorded Movie', 'After Step Movie', UNWRITABLE_MOVIE]) {
      sidecarsBefore[name] = await readSidecar(movieDir(name));
    }

    const restore = failSidecarWritesOf(movieDir(UNWRITABLE_MOVIE));
    try {
      await scanMoviesOnce();
    } finally {
      restore();
    }

    summary = await stepMarker(MOVIES);
    expect(summary).toEqual({ at: ISO, recorded: RECORDED_BY_THE_STEP.length, failed: 1, skipped: 0 });
    for (const name of RECORDED_BY_THE_STEP) {
      expect((await readSidecar(movieDir(name))).videoGone).toEqual({ since: summary.at, lost: [] });
    }

    // Left exactly as they were: the folder with its video, the two that
    // have a record, and the one whose sidecar could not be written.
    for (const [name, before] of Object.entries(sidecarsBefore)) {
      expect(await readSidecar(movieDir(name))).toEqual(before);
    }
    expect((await readSidecar(movieDir('Recorded Movie'))).videoGone).toEqual(recordedGap.movie);
    expect(recordedGap.movie.lost).toEqual([{ name: 'first.mkv', size: 64 }]);

    // Its row published a video: its own scan starts the gap, with the file that went.
    expect((await readSidecar(movieDir('Just Emptied Movie'))).videoGone).toEqual({
      since: ISO,
      lost: [{ name: 'first.mkv', size: 64 }],
    });
    // A video is there, and nothing says the folder was without one: no
    // record, and so no arrival.
    expect((await readSidecar(movieDir('Just Filled Movie'))).videoGone).toBeUndefined();
    expect((await moviePayload())['Just Filled Movie'].urls.mp4).toEqual(expect.any(String));
    // No row: the database cannot say what the folder published.
    expect((await readSidecar(movieDir('No Row Movie'))).videoGone).toBeUndefined();

    // No date moved, and no title the scan did not otherwise read changed in
    // the manifest.
    for (const name of MOVIE_NAMES) {
      const identity = await movieIdentity(name);
      expect(identity.firstSeen).toBe(initialMovieDates[name]);
      expect(identity).not.toHaveProperty('replacedFirstSeen');
    }
    const hashesAfter = await movieManifestHashes();
    for (const name of [...RECORDED_BY_THE_STEP, 'Published Movie', 'Recorded Movie', 'After Step Movie', UNWRITABLE_MOVIE]) {
      expect(hashesAfter[name]).toBe(hashesBefore[name]);
    }
  });

  it('makes the first video after the grace period an arrival, whatever the file, and none inside it', async () => {
    // Three days pass for two of them.
    await backdateMovieGap(movieDir('Placeholder Movie'), 3);
    await backdateMovieGap(movieDir('Lost Before Movie'), 3);
    await writeVideo(movieDir('Placeholder Movie'), 'first.mkv', 64); // its first video ever
    // The file that went. The record names no file, so this is an arrival
    // too: the price of a gap recorded without its start.
    await writeVideo(movieDir('Lost Before Movie'), 'first.mkv', 64);
    await writeVideo(movieDir('Grace Movie'), 'first.mkv', 64); // minutes after the record began
    await touch(movieDir('Disc Image Movie')); // read again, still without a video
    await scanMoviesOnce();

    for (const name of ['Placeholder Movie', 'Lost Before Movie']) {
      const identity = await movieIdentity(name);
      expect(Date.parse(identity.firstSeen)).toBeGreaterThan(Date.parse(initialMovieDates[name]));
      expect(identity.replacedFirstSeen).toBe(initialMovieDates[name]);
      const sidecar = await readSidecar(movieDir(name));
      expect(sidecar.firstSeen).toBe(identity.firstSeen);
      expect(sidecar.previousFirstSeen).toEqual([initialMovieDates[name]]);
      expect(sidecar.videoGone).toBeUndefined();
    }

    const inGrace = await movieIdentity('Grace Movie');
    expect(inGrace.firstSeen).toBe(initialMovieDates['Grace Movie']);
    expect(inGrace).not.toHaveProperty('replacedFirstSeen');
    expect((await readSidecar(movieDir('Grace Movie'))).videoGone).toBeUndefined();
    expect((await moviePayload())['Grace Movie'].urls.mp4).toEqual(expect.any(String));

    // Still empty: the record stands as the step wrote it.
    expect((await readSidecar(movieDir('Disc Image Movie'))).videoGone).toEqual({ since: summary.at, lost: [] });
  });

  it('runs once: a sidecar that could not be written is not tried again, and a later folder in the same state is not recorded', async () => {
    // A folder that comes to be without a video and without a record after
    // the step has run (its record was lost).
    await forgetMovieGap(movieDir('After Step Movie'));
    await touch(movieDir('After Step Movie'));
    await touch(movieDir(UNWRITABLE_MOVIE));
    await scanMoviesOnce();

    expect((await readSidecar(movieDir('After Step Movie'))).videoGone).toBeUndefined();
    expect((await readSidecar(movieDir(UNWRITABLE_MOVIE))).videoGone).toBeUndefined();
    expect(await stepMarker(MOVIES)).toEqual(summary);

    // So its first video moves nothing.
    await writeVideo(movieDir('After Step Movie'), 'first.mkv', 64);
    await scanMoviesOnce();
    const identity = await movieIdentity('After Step Movie');
    expect(identity.firstSeen).toBe(initialMovieDates['After Step Movie']);
    expect(identity).not.toHaveProperty('replacedFirstSeen');
  });
});

describe('the first TV scan of a library from before the rule', () => {
  let summary;

  it('records a gap for each episode a sidecar knows and its row does not publish, and moves nothing', async () => {
    const untouched = ['Known Episode Show', 'Grace Show', 'Complete Show', 'Recorded Episode Show', 'Unwritable Episode Show', 'After Step Show'];
    const payloadBefore = await tvPayload();
    const sidecarsBefore = {};
    for (const name of ['Complete Show', 'Recorded Episode Show', 'Unwritable Episode Show', 'After Step Show']) {
      sidecarsBefore[name] = await readSidecar(showDir(name));
    }

    const restore = failSidecarWritesOf(showDir('Unwritable Episode Show'));
    let result;
    try {
      result = await scanShowsOnce();
    } finally {
      restore();
    }
    expect(result.error).toBeNull();

    // Known Episode Show, Grace Show and Just Landed Show; the fourth could not be written.
    summary = await stepMarker(TV);
    expect(summary).toEqual({ at: ISO, recorded: 3, failed: 1, skipped: 0 });
    for (const name of ['Known Episode Show', 'Grace Show']) {
      const sidecar = await readSidecar(showDir(name));
      expect(sidecar.episodesGone).toEqual({ s01e02: { since: summary.at, lost: [] } });
      expect(sidecar.episodes.s01e02).toBe(OLD_EPISODE_DATE);
    }

    // Left exactly as they were.
    for (const [name, before] of Object.entries(sidecarsBefore)) {
      expect(await readSidecar(showDir(name))).toEqual(before);
    }
    expect((await readSidecar(showDir('Recorded Episode Show'))).episodesGone).toEqual(recordedGap.episode);
    expect(recordedGap.episode.s01e02.lost).toEqual([{ name: episodeFile('Recorded Episode Show', 'S01E02'), size: 64 }]);

    // Its row published the episode: the show's own scan starts the gap, with the file that went.
    expect((await readSidecar(showDir('Just Emptied Show'))).episodesGone).toEqual({
      s01e02: { since: ISO, lost: [{ name: episodeFile('Just Emptied Show', 'S01E02'), size: 64 }] },
    });
    // Its file landed before the record began, so the show's own scan ended
    // the gap at once, and the episode keeps the date the sidecar had for it.
    const landed = await readSidecar(showDir('Just Landed Show'));
    expect(landed.episodesGone).toBeUndefined();
    expect(landed.episodesReplaced).toBeUndefined();
    expect(await episodeFirstSeen('Just Landed Show', 'S01E02')).toBe(OLD_EPISODE_DATE);
    // No row: the database cannot say which episodes the show held.
    const noRow = await readSidecar(showDir('No Row Show'));
    expect(noRow.episodesGone).toBeUndefined();
    expect(noRow.episodes.s01e02).toBe(OLD_EPISODE_DATE);

    // Nothing a consumer reads moved for a show the scan did not otherwise read.
    const payloadAfter = await tvPayload();
    for (const name of untouched) expect(payloadAfter[name]).toEqual(payloadBefore[name]);
  });

  it('makes the return of such an episode after the grace period an arrival, and none inside it', async () => {
    const siblingBefore = await episodeFirstSeen('Known Episode Show', 'S01E01');
    await backdateEpisodeGap(showDir('Known Episode Show'), 's01e02', 3);
    await writeVideo(seasonOf('Known Episode Show'), episodeFile('Known Episode Show', 'S01E02')); // three days later
    await writeVideo(seasonOf('Grace Show'), episodeFile('Grace Show', 'S01E02')); // minutes after the record began
    const { error } = await scanShowsOnce();
    expect(error).toBeNull();

    const arrived = await episodeFirstSeen('Known Episode Show', 'S01E02');
    expect(Date.parse(arrived)).toBeGreaterThan(Date.parse(OLD_EPISODE_DATE));
    expect(await episodeFirstSeen('Known Episode Show', 'S01E01')).toBe(siblingBefore);
    const sidecar = await readSidecar(showDir('Known Episode Show'));
    expect(sidecar.episodes.s01e02).toBe(arrived);
    expect(sidecar.episodesReplaced).toEqual({ s01e02: OLD_EPISODE_DATE });
    expect(sidecar.episodesGone).toBeUndefined();

    expect(await episodeFirstSeen('Grace Show', 'S01E02')).toBe(OLD_EPISODE_DATE);
    const inGrace = await readSidecar(showDir('Grace Show'));
    expect(inGrace.episodesGone).toBeUndefined();
    expect(inGrace.episodesReplaced).toBeUndefined();
  });

  it('runs once: a sidecar that could not be written is not tried again, and a later episode in the same state is not recorded', async () => {
    // A show that comes to know an episode it does not hold after the step
    // has run (its record was lost).
    await rememberEpisode(showDir('After Step Show'), 's01e02');
    await touch(seasonOf('After Step Show'));
    await touch(seasonOf('Unwritable Episode Show'));
    const { error } = await scanShowsOnce();
    expect(error).toBeNull();

    expect((await readSidecar(showDir('After Step Show'))).episodesGone).toBeUndefined();
    expect((await readSidecar(showDir('Unwritable Episode Show'))).episodesGone).toBeUndefined();
    expect(await stepMarker(TV)).toEqual(summary);

    // So its return moves nothing.
    await writeVideo(seasonOf('After Step Show'), episodeFile('After Step Show', 'S01E02'));
    await scanShowsOnce();
    expect(await episodeFirstSeen('After Step Show', 'S01E02')).toBe(OLD_EPISODE_DATE);
    expect((await readSidecar(showDir('After Step Show'))).episodesReplaced).toBeUndefined();
  });
});

describe('a library that loses one of its two records of the step', () => {
  /** Two scans of each library: the second is the one a step that had forgotten it ran would run again in. */
  async function scanTwice() {
    for (let scan = 0; scan < 2; scan++) {
      await scanMoviesOnce();
      const { error } = await scanShowsOnce();
      expect(error).toBeNull();
    }
  }

  /** Without a video and without a record before, and after. */
  async function expectNothingNewRecorded() {
    expect((await readSidecar(movieDir(UNWRITABLE_MOVIE))).videoGone).toBeUndefined();
    expect((await readSidecar(showDir('Unwritable Episode Show'))).episodesGone).toBeUndefined();
  }

  it('does not run the step again when the markers are lost: titles moved to another folder leave them behind', async () => {
    const markers = { movies: await stepMarker(MOVIES), tv: await stepMarker(TV) };
    await forgetTheStepRan({ marker: true });

    await scanTwice();

    await expectNothingNewRecorded();
    // The database said it ran, and the markers are back
    expect(await stepMarker(MOVIES)).toEqual(markers.movies);
    expect(await stepMarker(TV)).toEqual(markers.tv);
  });

  it('does not run the step again when the database is rebuilt, and the file that went is still a return', async () => {
    const markers = { movies: await stepMarker(MOVIES), tv: await stepMarker(TV) };
    // The rows go, as a rebuild leaves them, and the database's word that the
    // step ran with them. The sidecars and the markers are on the media volume.
    await db.run('DELETE FROM movies');
    await db.run('DELETE FROM tv_shows');
    await db.run('DELETE FROM media_identity_index');
    await forgetTheStepRan({ database: true });

    // The first scan fills the rows.
    await scanTwice();

    await expectNothingNewRecorded();
    expect(await stepMarker(MOVIES)).toEqual(markers.movies);
    expect(await stepMarker(TV)).toEqual(markers.tv);
    // The new database has been told
    expect(await getLibraryState(UNSEEN_MOVIE_GAPS_STEP)).toEqual({ ...markers.movies, restoredFrom: 'marker' });
    expect(await getLibraryState(UNSEEN_EPISODE_GAPS_STEP)).toEqual({ ...markers.tv, restoredFrom: 'marker' });
    // No row vouches any more for the gap that named its file, and nothing
    // puts a record that names none in its place.
    expect((await readSidecar(movieDir('Recorded Movie'))).videoGone).toBeUndefined();

    // So the file that went, copied back, moves nothing.
    await writeVideo(movieDir('Recorded Movie'), 'first.mkv', 64);
    await scanMoviesOnce();
    const identity = await movieIdentity('Recorded Movie');
    expect(identity.firstSeen).toBe(initialMovieDates['Recorded Movie']);
    expect(identity).not.toHaveProperty('replacedFirstSeen');
  });
});
