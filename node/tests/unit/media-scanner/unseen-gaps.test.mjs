/**
 * unseen-gaps.mjs: which titles the once-per-library step gives a gap record,
 * and what "once" means. The sidecars, folders and marker are real (a temp
 * library); the database is a stand-in, so a failed read can be staged.
 * tests/integration/unseen-gaps.test.mjs runs the same step through the real
 * scanners and SQLite.
 *
 * What these pin:
 *
 *   - movies: only a folder the last scan published without a video, that
 *     holds none now and has no record. A folder its row published a video for
 *     is left to its own scan, which knows the files that went;
 *   - episodes: only what a show's sidecar knows and its row does not publish;
 *     a show whose row does not say which episodes it lacks is left alone;
 *   - once: the marker in the library folder is written before any record,
 *     and a library whose marker OR database row says the step has run is not
 *     looked at again. Not for the titles the run could not look at, not for
 *     a record it could not write, and not for a title that loses its video
 *     afterwards. Whichever of the two is missing is written again;
 *   - the step waits, recording nothing and leaving neither, while the
 *     library is not there: no rows yet, a library folder that is missing or
 *     holds none of the folders the database knows, a volume that takes no
 *     write at all;
 *   - a library folder that takes no marker while its title folders take
 *     records has the database as its only record;
 *   - the step failing does not fail the scan.
 */

import { describe, it, expect, jest, beforeEach, afterEach, afterAll } from '@jest/globals';
import { promises as fs } from 'fs';
import { join } from 'path';
import os from 'os';
import { randomUUID } from 'crypto';

// library_state, as far as the step uses it.
const state = new Map();
const repository = {
  libraryStepRecord: jest.fn(),
  markLibraryStepDone: jest.fn(),
  getExistingTVShows: jest.fn(),
};
jest.unstable_mockModule('../../../components/media-scanner/data-access/scanner-repository.mjs', () => repository);

const {
  recordUnseenMovieGapsOnce,
  recordUnseenEpisodeGapsOnce,
  UNSEEN_GAPS_MARKER,
  UNSEEN_MOVIE_GAPS_STEP,
  UNSEEN_EPISODE_GAPS_STEP,
} = await import('../../../components/media-scanner/domain/unseen-gaps.mjs');
const { resolveMediaIdentity, recordEpisodeChanges, IDENTITY_SIDECAR } = await import('../../../utils/mediaIdentity.mjs');

const OLD_DATE = '2026-01-01T00:00:00.000Z';
const ISO = expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/);
const ran = (counts) => ({ at: ISO, recorded: 0, failed: 0, skipped: 0, ...counts });

const tmpRoots = [];
let tmpRoot;
let MOVIES;
let TV;

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(join(os.tmpdir(), `unseen-gaps-step-${randomUUID()}-`));
  tmpRoots.push(tmpRoot);
  MOVIES = join(tmpRoot, 'movies');
  TV = join(tmpRoot, 'tv');
  await fs.mkdir(MOVIES, { recursive: true });
  await fs.mkdir(TV, { recursive: true });
  state.clear();
  repository.libraryStepRecord.mockReset().mockImplementation(async (step) => state.get(step) ?? null);
  repository.markLibraryStepDone.mockReset().mockImplementation(async (step, value) => {
    state.set(step, value);
    return true;
  });
  repository.getExistingTVShows.mockReset().mockResolvedValue([]);
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(async () => {
  for (const root of tmpRoots) await fs.rm(root, { recursive: true, force: true });
});

const sidecarPath = (dir) => join(dir, IDENTITY_SIDECAR);
const sidecarOf = async (dir) => JSON.parse(await fs.readFile(sidecarPath(dir), 'utf8'));
const markerPath = (libraryDir) => join(libraryDir, UNSEEN_GAPS_MARKER);
const markerOf = async (libraryDir) => JSON.parse(await fs.readFile(markerPath(libraryDir), 'utf8'));
const hasMarker = (libraryDir) => fs.access(markerPath(libraryDir)).then(() => true, () => false);

/** Fail every write to one path, as a volume or a folder that is read-only would. */
function failWritesTo(...paths) {
  const real = fs.writeFile;
  return jest.spyOn(fs, 'writeFile').mockImplementation(async (path, ...rest) => {
    if (paths.includes(String(path))) {
      throw Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' });
    }
    return real.call(fs, path, ...rest);
  });
}

/** A movie folder with a sidecar that says nothing about a gap, holding `files`. */
async function movieFolder(name, files = []) {
  const dir = join(MOVIES, name);
  await fs.mkdir(dir, { recursive: true });
  await resolveMediaIdentity({
    dir,
    libraryRelativePath: `movies/${name}`,
    firstSeenHint: OLD_DATE,
    videoFiles: ['placeholder.mkv'],
  });
  for (const file of files) await fs.writeFile(join(dir, file), 'x'.repeat(10));
  return dir;
}

/** A show whose sidecar knows `keys`, all dated OLD_DATE. */
async function showFolder(name, keys) {
  const dir = join(TV, name);
  await fs.mkdir(dir, { recursive: true });
  await resolveMediaIdentity({ dir, libraryRelativePath: `tv/${name}`, firstSeenHint: OLD_DATE });
  await recordEpisodeChanges({ dir, added: Object.fromEntries(keys.map((key) => [key, OLD_DATE])) });
  return dir;
}

/** A row as getExistingMovies returns it: `sources` is what it published. */
const row = (name, { mp4 = null, sources = undefined } = {}) => ({
  name,
  urls: { ...(mp4 ? { mp4 } : {}), ...(sources ? { sources } : {}) },
});
const PUBLISHED = { mp4: '/media/movies/x/first.mkv', sources: [{ filename: 'first.mkv', size: 100 }] };
const publishes = (...keys) => () => new Map(keys.map((key) => [key, []]));

describe('the movie half', () => {
  it('records a gap for each folder the last scan published without a video and that still holds none', async () => {
    const empty = await movieFolder('Empty');
    const discImage = await movieFolder('Disc Image', ['disc.iso', 'poster.jpg']);

    const summary = await recordUnseenMovieGapsOnce({
      moviesDir: MOVIES,
      movies: [row('Empty'), row('Disc Image')],
    });

    expect(summary).toEqual(ran({ recorded: 2 }));
    expect((await sidecarOf(empty)).videoGone).toEqual({ since: summary.at, lost: [] });
    expect((await sidecarOf(discImage)).videoGone).toEqual({ since: summary.at, lost: [] });
    // The marker says what it is and what the run did, and so does the database.
    expect(await markerOf(MOVIES)).toEqual({ about: expect.stringContaining('media processor'), ...summary });
    expect(state.get(UNSEEN_MOVIE_GAPS_STEP)).toEqual(summary);
    expect(state.has(UNSEEN_EPISODE_GAPS_STEP)).toBe(false);
  });

  it('leaves every other folder as it is', async () => {
    const dirs = {
      // Its row published a video: its own scan starts the gap, with the file that went.
      'Published Then Gone': await movieFolder('Published Then Gone'),
      // Its row published a video whose size is not on record.
      'Published Unknown': await movieFolder('Published Unknown'),
      // A video is there now: for its own scan to judge.
      'Holds A Video': await movieFolder('Holds A Video', ['real.mkv']),
      // In the library with a video all along.
      'Never Empty': await movieFolder('Never Empty', ['first.mkv']),
    };
    const before = {};
    for (const [name, dir] of Object.entries(dirs)) before[name] = await sidecarOf(dir);

    const summary = await recordUnseenMovieGapsOnce({
      moviesDir: MOVIES,
      movies: [
        row('Published Then Gone', PUBLISHED),
        row('Published Unknown', { mp4: '/media/movies/x/first.mkv' }),
        row('Holds A Video'),
        row('Never Empty', PUBLISHED),
      ],
    });

    expect(summary).toEqual(ran());
    for (const [name, dir] of Object.entries(dirs)) expect(await sidecarOf(dir)).toEqual(before[name]);
  });

  it('keeps a record that is there, and does not count it', async () => {
    const recorded = await movieFolder('Has A Record');
    const record = { since: '2026-11-01T00:00:00.000Z', lost: [{ name: 'first.mkv', size: 100 }] };
    await fs.writeFile(sidecarPath(recorded), JSON.stringify({ ...(await sidecarOf(recorded)), videoGone: record }));

    const summary = await recordUnseenMovieGapsOnce({ moviesDir: MOVIES, movies: [row('Has A Record')] });

    expect(summary).toEqual(ran());
    expect((await sidecarOf(recorded)).videoGone).toEqual(record);
  });

  it('counts a sidecar that could not be written, records the rest, and has run', async () => {
    const unwritable = await movieFolder('Unwritable');
    const fine = await movieFolder('Writable');
    const before = await sidecarOf(unwritable);
    failWritesTo(sidecarPath(unwritable));

    const summary = await recordUnseenMovieGapsOnce({
      moviesDir: MOVIES,
      movies: [row('Unwritable'), row('Writable')],
    });

    expect(summary).toEqual(ran({ recorded: 1, failed: 1 }));
    expect(await sidecarOf(unwritable)).toEqual(before);
    expect((await sidecarOf(fine)).videoGone).toEqual({ since: summary.at, lost: [] });
    expect(await markerOf(MOVIES)).toMatchObject(summary);
  });

  it('leaves a title it cannot look at exactly as it is, counts it, and records the rest', async () => {
    const fine = await movieFolder('A Fine');
    const bare = join(MOVIES, 'No Sidecar');
    await fs.mkdir(bare);
    const torn = join(MOVIES, 'Torn Sidecar');
    await fs.mkdir(torn);
    await fs.writeFile(sidecarPath(torn), '{"v":1,"id":"mid:');
    const unreadable = await movieFolder('Unreadable');
    const beforeUnreadable = await sidecarOf(unreadable);
    const real = fs.readdir;
    jest.spyOn(fs, 'readdir').mockImplementation(async (path, ...rest) => {
      if (String(path) === unreadable) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return real.call(fs, path, ...rest);
    });

    const summary = await recordUnseenMovieGapsOnce({
      moviesDir: MOVIES,
      movies: [row('A Fine'), row('No Sidecar'), row('Torn Sidecar'), row('Unreadable'), row('Folder Gone')],
    });
    jest.restoreAllMocks();

    // Folder Gone is in the rows and not in the library
    expect(summary).toEqual(ran({ recorded: 1, skipped: 4 }));
    expect((await sidecarOf(fine)).videoGone).toEqual({ since: summary.at, lost: [] });
    expect(await fs.readdir(bare)).toEqual([]);
    expect(await fs.readFile(sidecarPath(torn), 'utf8')).toBe('{"v":1,"id":"mid:');
    expect(await sidecarOf(unreadable)).toEqual(beforeUnreadable);
    expect(await markerOf(MOVIES)).toMatchObject(summary);
  });
});

describe('once per library', () => {
  it('reads no title and records nothing when the library has its marker, and tells a database that does not know', async () => {
    // A rebuilt database: the marker is on the media volume, with the records.
    const dir = await movieFolder('Empty');
    const show = await showFolder('Missing One', ['s01e01', 's01e02']);
    const before = { dir: await sidecarOf(dir), show: await sidecarOf(show) };
    await fs.writeFile(markerPath(MOVIES), JSON.stringify({ about: 'x', at: OLD_DATE, recorded: 3, failed: 0, skipped: 0 }));
    await fs.writeFile(markerPath(TV), 'not json');
    repository.getExistingTVShows.mockResolvedValue([{ name: 'Missing One' }]);
    const readdir = jest.spyOn(fs, 'readdir');
    const writeFile = jest.spyOn(fs, 'writeFile');

    expect(await recordUnseenMovieGapsOnce({ moviesDir: MOVIES, movies: [row('Empty')] })).toBeNull();
    expect(await recordUnseenEpisodeGapsOnce({ tvDir: TV, publishedOf: publishes('s01e01') })).toBeNull();

    expect(readdir).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
    expect(repository.getExistingTVShows).not.toHaveBeenCalled();
    expect(await sidecarOf(dir)).toEqual(before.dir);
    expect(await sidecarOf(show)).toEqual(before.show);
    // The database is told, from what the marker says
    expect(state.get(UNSEEN_MOVIE_GAPS_STEP)).toEqual({ at: OLD_DATE, recorded: 3, failed: 0, skipped: 0, restoredFrom: 'marker' });
    expect(state.get(UNSEEN_EPISODE_GAPS_STEP)).toEqual({ restoredFrom: 'marker' });
  });

  it('reads no title and records nothing when only the database says it has run, and puts the marker back', async () => {
    // A library whose titles were moved to another folder: the marker stayed behind.
    const dir = await movieFolder('Empty');
    const before = await sidecarOf(dir);
    const ranBefore = { at: OLD_DATE, recorded: 3, failed: 0, skipped: 0 };
    state.set(UNSEEN_MOVIE_GAPS_STEP, ranBefore);

    expect(await recordUnseenMovieGapsOnce({ moviesDir: MOVIES, movies: [row('Empty')] })).toBeNull();

    expect(await sidecarOf(dir)).toEqual(before);
    expect(await markerOf(MOVIES)).toEqual({ about: expect.any(String), ...ranBefore });
    // And the other library is its own
    expect(await hasMarker(TV)).toBe(false);
  });

  it('does not run again when its marker is lost after the run, for a title that has lost its video since', async () => {
    await movieFolder('Never Empty', ['first.mkv']);
    await movieFolder('Later Movie', ['first.mkv']);
    const movies = [row('Never Empty', PUBLISHED), row('Later Movie', PUBLISHED)];
    expect(await recordUnseenMovieGapsOnce({ moviesDir: MOVIES, movies })).toEqual(ran());

    // The library is moved with a glob: every title folder, and not the marker.
    await fs.rm(markerPath(MOVIES));
    // Later Movie's video goes and its gap could not be recorded.
    await fs.rm(join(MOVIES, 'Later Movie', 'first.mkv'));
    const before = await sidecarOf(join(MOVIES, 'Later Movie'));

    expect(
      await recordUnseenMovieGapsOnce({ moviesDir: MOVIES, movies: [row('Never Empty', PUBLISHED), row('Later Movie')] })
    ).toBeNull();
    expect(await sidecarOf(join(MOVIES, 'Later Movie'))).toEqual(before);
    expect(await hasMarker(MOVIES)).toBe(true);
  });

  it('has run after a run that looked at the library and found nothing to record', async () => {
    await movieFolder('Never Empty', ['first.mkv']);
    const movies = [row('Never Empty', PUBLISHED)];

    expect(await recordUnseenMovieGapsOnce({ moviesDir: MOVIES, movies })).toEqual(ran());
    expect(await hasMarker(MOVIES)).toBe(true);
    expect(await recordUnseenMovieGapsOnce({ moviesDir: MOVIES, movies })).toBeNull();
  });

  it('writes the marker before any record', async () => {
    const dir = await movieFolder('Empty');
    const writes = jest.spyOn(fs, 'writeFile');

    await recordUnseenMovieGapsOnce({ moviesDir: MOVIES, movies: [row('Empty')] });

    const written = writes.mock.calls.map(([path]) => String(path));
    expect(written.slice(0, 2)).toEqual([markerPath(MOVIES), sidecarPath(dir)]);
  });

  it('does not come back for a movie that loses its video after the run, though a title was left unlooked at', async () => {
    // A folder from before the sidecars: the run cannot look at it, and has still run.
    await fs.mkdir(join(MOVIES, 'No Sidecar'));
    await movieFolder('Later Movie', ['first.mkv']);
    expect(
      await recordUnseenMovieGapsOnce({ moviesDir: MOVIES, movies: [row('No Sidecar'), row('Later Movie', PUBLISHED)] })
    ).toEqual(ran({ skipped: 1 }));

    // Later Movie's video goes, and the scan that saw it go could not write the
    // record: a gap nothing recorded, with a row that now publishes no video.
    await fs.rm(join(MOVIES, 'Later Movie', 'first.mkv'));
    const before = await sidecarOf(join(MOVIES, 'Later Movie'));

    expect(
      await recordUnseenMovieGapsOnce({ moviesDir: MOVIES, movies: [row('No Sidecar'), row('Later Movie')] })
    ).toBeNull();
    expect(await sidecarOf(join(MOVIES, 'Later Movie'))).toEqual(before);
  });

  it('does not come back for an episode that goes after the run, though a show was left unlooked at', async () => {
    // A show with its one file outside a season folder: its row publishes nothing.
    const rootShow = await showFolder('Root Show', ['s01e01']);
    await fs.writeFile(join(rootShow, 'Root Show - S01E01.mkv'), 'x'.repeat(10));
    const twin = await showFolder('Twin Show', ['s01e01', 's01e05']);
    const rows = [{ name: 'Root Show', keys: [] }, { name: 'Twin Show', keys: ['s01e01', 's01e05'] }];
    repository.getExistingTVShows.mockResolvedValue(rows);
    const publishedOf = (show) => new Map(show.keys.map((key) => [key, []]));

    expect(await recordUnseenEpisodeGapsOnce({ tvDir: TV, publishedOf })).toEqual(ran({ skipped: 1 }));

    // s01e05 goes with no gap started (two season folders held it): not this step's.
    rows[1].keys = ['s01e01'];
    const before = await sidecarOf(twin);

    expect(await recordUnseenEpisodeGapsOnce({ tvDir: TV, publishedOf })).toBeNull();
    expect(await sidecarOf(twin)).toEqual(before);
  });

  it('keeps its marker when what the run did cannot be added to it, and has run', async () => {
    const dir = await movieFolder('Empty');
    const real = fs.writeFile;
    let markerWrites = 0;
    jest.spyOn(fs, 'writeFile').mockImplementation(async (path, ...rest) => {
      if (String(path) === markerPath(MOVIES) && ++markerWrites > 1) {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      return real.call(fs, path, ...rest);
    });

    const summary = await recordUnseenMovieGapsOnce({ moviesDir: MOVIES, movies: [row('Empty')] });
    jest.restoreAllMocks();

    expect(summary).toEqual(ran({ recorded: 1 }));
    expect((await sidecarOf(dir)).videoGone).toEqual({ since: summary.at, lost: [] });
    // The marker says only that the run started; the database has what it did
    expect(await markerOf(MOVIES)).toEqual({ about: expect.any(String), started: summary.at });
    expect(state.get(UNSEEN_MOVIE_GAPS_STEP)).toEqual(summary);
    expect(await recordUnseenMovieGapsOnce({ moviesDir: MOVIES, movies: [row('Empty')] })).toBeNull();
  });

  it('runs with the database as its only record when the library folder takes no marker and its title folders take records', async () => {
    const dir = await movieFolder('Empty');
    failWritesTo(markerPath(MOVIES));

    const summary = await recordUnseenMovieGapsOnce({ moviesDir: MOVIES, movies: [row('Empty')] });

    expect(summary).toEqual(ran({ recorded: 1 }));
    expect((await sidecarOf(dir)).videoGone).toEqual({ since: summary.at, lost: [] });
    expect(await hasMarker(MOVIES)).toBe(false);
    expect(state.get(UNSEEN_MOVIE_GAPS_STEP)).toEqual(summary);
    expect(await recordUnseenMovieGapsOnce({ moviesDir: MOVIES, movies: [row('Empty')] })).toBeNull();
  });

  it('has run with nothing to record though the library folder takes no marker', async () => {
    await movieFolder('Never Empty', ['first.mkv']);
    failWritesTo(markerPath(MOVIES));

    const summary = await recordUnseenMovieGapsOnce({ moviesDir: MOVIES, movies: [row('Never Empty', PUBLISHED)] });

    expect(summary).toEqual(ran());
    expect(state.get(UNSEEN_MOVIE_GAPS_STEP)).toEqual(summary);
  });

  describe('waits for a later scan, recording nothing and leaving neither record of a run', () => {
    const waits = async (params) => {
      await expect(recordUnseenMovieGapsOnce(params)).resolves.toBeNull();
      expect(await hasMarker(params.moviesDir)).toBe(false);
      expect(state.size).toBe(0);
    };

    it('while the database has no movie rows: new, and filled by the scan the step would run in', async () => {
      const dir = await movieFolder('Empty');
      const before = await sidecarOf(dir);

      await waits({ moviesDir: MOVIES, movies: [] });
      expect(await sidecarOf(dir)).toEqual(before);

      // The scan after it has the rows
      const summary = await recordUnseenMovieGapsOnce({ moviesDir: MOVIES, movies: [row('Empty')] });
      expect(summary).toEqual(ran({ recorded: 1 }));
    });

    it('while the library folder is missing or holds none of the folders the database knows: a mount that is not up, a disk being restored', async () => {
      const unmounted = join(tmpRoot, 'not-mounted');
      await fs.mkdir(unmounted);
      await waits({ moviesDir: unmounted, movies: [row('Empty'), row('Never Empty', PUBLISHED)] });
      // A new disk has its lost+found before it has a title
      await fs.mkdir(join(unmounted, 'lost+found'));
      await fs.writeFile(join(unmounted, 'note.txt'), 'x');
      await waits({ moviesDir: unmounted, movies: [row('Empty')] });
      await waits({ moviesDir: join(tmpRoot, 'no-such-folder'), movies: [row('Empty')] });

      // The mount comes up: the same rows, and now the folders
      const dir = await movieFolder('Empty');
      const summary = await recordUnseenMovieGapsOnce({ moviesDir: MOVIES, movies: [row('Empty')] });
      expect(summary).toEqual(ran({ recorded: 1 }));
      expect((await sidecarOf(dir)).videoGone).toEqual({ since: summary.at, lost: [] });
    });

    it('while the volume takes no write at all, and then not at every scan', async () => {
      const dir = await movieFolder('Empty');
      const before = await sidecarOf(dir);
      const params = { moviesDir: MOVIES, movies: [row('Empty')] };
      const writes = failWritesTo(markerPath(MOVIES), sidecarPath(dir));

      await waits(params);
      expect(await sidecarOf(dir)).toEqual(before);

      // The next scan, minutes later, does not try the writes again
      writes.mockClear();
      await waits(params);
      expect(writes).not.toHaveBeenCalled();

      // An hour on, the volume takes writes again
      jest.restoreAllMocks();
      const later = Date.now() + 61 * 60 * 1000;
      jest.spyOn(Date, 'now').mockReturnValue(later);
      const summary = await recordUnseenMovieGapsOnce(params);
      expect(summary).toEqual(ran({ recorded: 1 }));
      expect(await markerOf(MOVIES)).toMatchObject(summary);
    });

    it('while the marker cannot be read and the database does not know', async () => {
      const dir = await movieFolder('Empty');
      const before = await sidecarOf(dir);
      const real = fs.readFile;
      jest.spyOn(fs, 'readFile').mockImplementation(async (path, ...rest) => {
        if (String(path) === markerPath(MOVIES)) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        return real.call(fs, path, ...rest);
      });

      await expect(recordUnseenMovieGapsOnce({ moviesDir: MOVIES, movies: [row('Empty')] })).resolves.toBeNull();
      jest.restoreAllMocks();

      expect(await hasMarker(MOVIES)).toBe(false);
      expect(state.size).toBe(0);
      expect(await sidecarOf(dir)).toEqual(before);
    });

    it('while the database cannot be asked, without failing the scan', async () => {
      const dir = await movieFolder('Empty');
      const before = await sidecarOf(dir);
      repository.libraryStepRecord.mockRejectedValue(new Error('SQLITE_BUSY: database is locked'));

      await expect(recordUnseenMovieGapsOnce({ moviesDir: MOVIES, movies: [row('Empty')] })).resolves.toBeNull();

      expect(await hasMarker(MOVIES)).toBe(false);
      expect(await sidecarOf(dir)).toEqual(before);
    });
  });
});

describe('the episode half', () => {
  it('records a gap for each episode a sidecar knows and its row does not publish', async () => {
    const missing = await showFolder('Missing One', ['s01e01', 's01e02', 's01e03']);
    const complete = await showFolder('Complete', ['s01e01']);
    const unsure = await showFolder('Row Cannot Say', ['s01e01', 's01e02']);
    const before = { complete: await sidecarOf(complete), unsure: await sidecarOf(unsure) };
    repository.getExistingTVShows.mockResolvedValue([
      { name: 'Missing One', published: ['s01e01', 's01e03'] },
      { name: 'Complete', published: ['s01e01'] },
      // A row that cannot say which episodes it holds: nothing is decided on it.
      { name: 'Row Cannot Say', published: null },
    ]);
    const publishedOf = jest.fn((show) => (show.published ? new Map(show.published.map((key) => [key, []])) : null));

    const summary = await recordUnseenEpisodeGapsOnce({ tvDir: TV, publishedOf });

    expect(summary).toEqual(ran({ recorded: 1, skipped: 1 }));
    expect((await sidecarOf(missing)).episodesGone).toEqual({ s01e02: { since: summary.at, lost: [] } });
    expect(await sidecarOf(complete)).toEqual(before.complete);
    expect(await sidecarOf(unsure)).toEqual(before.unsure);
    expect(await markerOf(TV)).toEqual({ about: expect.any(String), ...summary });
    expect(state.get(UNSEEN_EPISODE_GAPS_STEP)).toEqual(summary);
    expect(state.has(UNSEEN_MOVIE_GAPS_STEP)).toBe(false);
  });

  it('counts the episodes of a show whose sidecar could not be written, and has run', async () => {
    const dir = await showFolder('Unwritable Show', ['s01e01', 's01e02', 's01e03']);
    const before = await sidecarOf(dir);
    repository.getExistingTVShows.mockResolvedValue([{ name: 'Unwritable Show' }]);
    failWritesTo(sidecarPath(dir));

    const summary = await recordUnseenEpisodeGapsOnce({ tvDir: TV, publishedOf: publishes('s01e01') });

    expect(summary).toEqual(ran({ failed: 2 }));
    expect(await sidecarOf(dir)).toEqual(before);
    expect(await markerOf(TV)).toMatchObject(summary);
  });

  it('records every episode of a show that holds none any more', async () => {
    // Every file was deleted and the folder kept: the row publishes nothing, and that is so
    const dir = await showFolder('Emptied Show', ['s01e01', 's01e02']);
    await fs.mkdir(join(dir, 'Season 1'));
    await fs.writeFile(join(dir, 'Season 1', 'season_poster.jpg'), 'x');
    repository.getExistingTVShows.mockResolvedValue([{ name: 'Emptied Show' }]);

    const summary = await recordUnseenEpisodeGapsOnce({ tvDir: TV, publishedOf: () => new Map() });

    expect(summary).toEqual(ran({ recorded: 2 }));
    expect(Object.keys((await sidecarOf(dir)).episodesGone)).toEqual(['s01e01', 's01e02']);
  });

  it.each([
    ['in a season folder', ['Season 1', 'Show - S01E01.mkv']],
    ['in the show folder itself', ['Show - S01E01.mkv']],
  ])('leaves a show whose row publishes no episode while its folder holds a video %s', async (_where, path) => {
    // The row does not describe the folder: every episode it has would be taken for one it lacks
    const dir = await showFolder('Unread Row Show', ['s01e01', 's01e02']);
    await fs.mkdir(join(dir, ...path.slice(0, -1)), { recursive: true });
    await fs.writeFile(join(dir, ...path), 'x'.repeat(10));
    const other = await showFolder('Missing One', ['s01e01', 's01e02']);
    const before = await sidecarOf(dir);
    repository.getExistingTVShows.mockResolvedValue([
      { name: 'Unread Row Show', keys: [] },
      { name: 'Missing One', keys: ['s01e01'] },
    ]);

    const summary = await recordUnseenEpisodeGapsOnce({
      tvDir: TV,
      publishedOf: (show) => new Map(show.keys.map((key) => [key, []])),
    });

    expect(summary).toEqual(ran({ recorded: 1, skipped: 1 }));
    expect(await sidecarOf(dir)).toEqual(before);
    expect((await sidecarOf(other)).episodesGone).toEqual({ s01e02: { since: summary.at, lost: [] } });
  });

  it('leaves a show with no sidecar that can be read, or no folder, and records the rest', async () => {
    const there = await showFolder('Missing One', ['s01e01', 's01e02']);
    await fs.mkdir(join(TV, 'No Sidecar Show'));
    repository.getExistingTVShows.mockResolvedValue([
      { name: 'Missing One' },
      { name: 'No Sidecar Show' },
      { name: 'Folder Gone' },
    ]);

    const summary = await recordUnseenEpisodeGapsOnce({ tvDir: TV, publishedOf: publishes('s01e01') });

    expect(summary).toEqual(ran({ recorded: 1, skipped: 2 }));
    expect((await sidecarOf(there)).episodesGone).toEqual({ s01e02: { since: summary.at, lost: [] } });
    expect(await fs.readdir(join(TV, 'No Sidecar Show'))).toEqual([]);
  });

  describe('waits for a later scan, recording nothing and leaving neither record of a run', () => {
    const waits = async (params) => {
      await expect(recordUnseenEpisodeGapsOnce(params)).resolves.toBeNull();
      expect(await hasMarker(params.tvDir)).toBe(false);
      expect(state.size).toBe(0);
    };

    it('while the database has no show rows', async () => {
      const dir = await showFolder('Missing One', ['s01e01', 's01e02']);
      const before = await sidecarOf(dir);

      await waits({ tvDir: TV, publishedOf: publishes('s01e01') });
      expect(await sidecarOf(dir)).toEqual(before);
    });

    it('while the library folder is missing or holds none of the shows the database knows', async () => {
      repository.getExistingTVShows.mockResolvedValue([{ name: 'Missing One' }]);
      await fs.mkdir(join(TV, 'lost+found'));
      await waits({ tvDir: TV, publishedOf: publishes('s01e01') });
      await waits({ tvDir: join(tmpRoot, 'no-such-folder'), publishedOf: publishes('s01e01') });
    });

    it('while the show rows cannot be read, without failing the scan', async () => {
      const dir = await showFolder('Missing One', ['s01e01', 's01e02']);
      const before = await sidecarOf(dir);
      repository.getExistingTVShows.mockRejectedValue(new Error('SQLITE_BUSY: database is locked'));

      await waits({ tvDir: TV, publishedOf: publishes('s01e01') });
      expect(await sidecarOf(dir)).toEqual(before);

      // The next scan reads them
      repository.getExistingTVShows.mockResolvedValue([{ name: 'Missing One' }]);
      const summary = await recordUnseenEpisodeGapsOnce({ tvDir: TV, publishedOf: publishes('s01e01') });
      expect(summary).toEqual(ran({ recorded: 1 }));
    });
  });
});
