/**
 * The library-add date through the real scanners: fixture library on disk →
 * scanMovies / scanTVShows → real SQLite → the /media/movies and /media/tv
 * builders that publish `mediaIdentity.firstSeen`.
 *
 * What it pins (utils/mediaIdentity.mjs, the table at the top):
 *
 *   - a movie folder found without a video has the start of its gap, and the
 *     files that went, recorded in its sidecar by the scan that sees them go;
 *   - a DIFFERENT file found after the grace period is an arrival: the title
 *     is dated that scan, the published date moves with it, and the date it
 *     replaced is published beside it (`mediaIdentity.replacedFirstSeen`);
 *   - a different file inside the grace period (an upgrade caught mid-swap)
 *     and the SAME file back after it (a mount that returned) move nothing;
 *   - a gap no scan saw the start of (a folder that was already empty) is not
 *     recorded, and a gap record the row does not agree with (a sidecar
 *     restored from a backup) is never the gap a date moves on: found with
 *     its video it ends, found without it the gap starts again at that scan;
 *   - a scan that dies between the sidecar write and the row save loses
 *     nothing, and a sidecar write that fails moves nothing;
 *   - episodes follow the same rule through the show sidecar's maps, one
 *     episode at a time, and the show's other episodes are not touched; a
 *     coordinate two season folders hold is never an arrival.
 *
 * Time is moved by back-dating the gap record in the sidecar, which the
 * directory hash does not cover. The ffprobe/mediainfo boundary is mocked, as
 * in credits-sidecar.test.mjs.
 */

import { describe, it, expect, jest, beforeAll, afterAll } from '@jest/globals';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID } from 'crypto';

const tmpRoot = join(tmpdir(), `first-seen-arrival-${randomUUID()}`);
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
const sqliteDb = await import('../../sqliteDatabase.mjs');
const { initializeDatabase, releaseDatabase, getMovies, getTVShows } = sqliteDb;
const { buildMoviePayloadEntry, buildTvPayloadEntry, buildPayloadMap } = await import('../../lib/mediaPayload.mjs');
const { serializeKeyedList } = await import('../../lib/mediaPayloadCache.mjs');
const { titleHash } = await import('../../lib/mediaManifest.mjs');
const { IDENTITY_SIDECAR, resolveMediaIdentity, recordEpisodeChanges } = await import('../../utils/mediaIdentity.mjs');

// ---------------------------------------------------------------- fixtures

const PREFIX = '/media';
const MOVIES = join(MEDIA, 'movies');
const TV = join(MEDIA, 'tv');
const FROZEN = JSON.stringify({ update_metadata: false });
const DAY = 24 * 60 * 60 * 1000;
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
const daysAgo = (days) => new Date(Date.now() - days * DAY).toISOString();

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

/** Every published episode of a show that carries a coordinate, whatever season folder it is in. */
async function episodesAt(show, key) {
  const seasons = (await tvPayload())[show].seasons;
  return Object.values(seasons).flatMap((season) => Object.values(season.episodes))
    .filter((episode) => episode.mediaIdentity?.id.endsWith(`:${key}`));
}

const movieDir = (name) => join(MOVIES, name);
const movieIdentity = async (name) => (await moviePayload())[name].mediaIdentity;
const movieFirstSeen = async (name) => (await movieIdentity(name)).firstSeen;
const episodeFirstSeen = async (show, key) =>
  (await tvPayload())[show].seasons['Season 1'].episodes[key]?.mediaIdentity.firstSeen;

const MOVIE_NAMES = [
  'Arrived Movie', 'Swapped Movie', 'Returned Movie', 'New Empty Movie', 'Old Empty Movie', 'Restored Sidecar Movie',
  'Interrupted Movie', 'Restored Empty Movie',
];
const initialMovieDates = {};
const initialEpisodeDates = {};
const GAP_SHOW = join(TV, 'Gap Show');
const OLD_GAP_SHOW = join(TV, 'Old Gap Show');
const OLD_EPISODE_DATE = '2026-01-01T00:00:00.000Z';

beforeAll(async () => {
  for (const name of [
    'Arrived Movie', 'Swapped Movie', 'Returned Movie', 'Restored Sidecar Movie', 'Interrupted Movie', 'Restored Empty Movie',
  ]) {
    await writeVideo(movieDir(name), 'first.mkv');
  }
  // Folders with no video in them yet.
  for (const name of ['New Empty Movie', 'Old Empty Movie']) {
    await fs.mkdir(movieDir(name), { recursive: true });
    await fs.writeFile(join(movieDir(name), 'tmdb.config'), FROZEN);
  }

  for (const episode of ['S01E01', 'S01E02', 'S01E03', 'S01E04']) {
    await writeVideo(join(GAP_SHOW, 'Season 1'), `Gap Show - ${episode}.mkv`);
  }
  await writeVideo(join(OLD_GAP_SHOW, 'Season 1'), 'Old Gap Show - S01E01.mkv');
  for (const show of ['Stale Show', 'Interrupted Show', 'Unwritable Show', 'Late Twin Show', 'Late Twin Show B']) {
    await writeVideo(join(TV, show, 'Season 1'), `${show} - S01E01.mkv`);
    await writeVideo(join(TV, show, 'Season 1'), `${show} - S01E02.mkv`);
  }
  // One coordinate in two season folders from the start.
  await writeVideo(join(TV, 'Twin Show', 'Season 1'), 'Twin Show - S01E01.mkv');
  await writeVideo(join(TV, 'Twin Show', 'Season 1'), 'Twin Show - S01E05.mkv', 64);
  await writeVideo(join(TV, 'Twin Show', 'Season 01'), 'Twin Show - S01E05.1080p.mkv', 96);

  await fs.mkdir(DB_DIR, { recursive: true });
  db = await initializeDatabase();
  await scanMoviesOnce();
  await scanShowsOnce();
  // The unseen-gaps step (media-scanner/domain/unseen-gaps.mjs) runs once per
  // library, at its first scan with rows to look at. That is this second scan,
  // which finds every folder without a video already holding a record. So what
  // follows is a library the step is done with, and a gap nobody saw start
  // stays unrecorded there.
  await scanMoviesOnce();
  await scanShowsOnce();

  for (const name of MOVIE_NAMES) initialMovieDates[name] = await movieFirstSeen(name);
  for (const key of ['S01E01', 'S01E02', 'S01E03', 'S01E04']) {
    initialEpisodeDates[key] = await episodeFirstSeen('Gap Show', key);
  }

  // A sidecar from before the gap record existed: a folder that is empty and
  // says nothing about it, and a show that knows an episode it does not hold.
  // No scan saw either gap start.
  const oldEmpty = await readSidecar(movieDir('Old Empty Movie'));
  delete oldEmpty.videoGone;
  await writeSidecar(movieDir('Old Empty Movie'), oldEmpty);
  const oldShow = await readSidecar(OLD_GAP_SHOW);
  oldShow.episodes.s01e02 = OLD_EPISODE_DATE;
  await writeSidecar(OLD_GAP_SHOW, oldShow);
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

// ---------------------------------------------------------------- movies

describe('a movie folder that loses its video', () => {
  it('publishes a date for every title and no replaced date, and a new folder with no video starts its gap', async () => {
    for (const name of MOVIE_NAMES) {
      expect(initialMovieDates[name]).toEqual(expect.any(String));
      expect(await movieIdentity(name)).not.toHaveProperty('replacedFirstSeen');
    }
    expect((await readSidecar(movieDir('New Empty Movie'))).videoGone).toEqual({
      since: initialMovieDates['New Empty Movie'],
      lost: [],
    });
    expect((await readSidecar(movieDir('Arrived Movie'))).videoGone).toBeUndefined();
  });

  it('records the gap and the files that went, and keeps publishing the same date', async () => {
    for (const name of ['Arrived Movie', 'Swapped Movie', 'Returned Movie']) {
      await removeVideo(movieDir(name), 'first.mkv');
    }
    await scanMoviesOnce();

    for (const name of ['Arrived Movie', 'Swapped Movie', 'Returned Movie']) {
      const sidecar = await readSidecar(movieDir(name));
      expect(sidecar.videoGone.lost).toEqual([{ name: 'first.mkv', size: 64 }]);
      expect(sidecar.firstSeen).toBe(initialMovieDates[name]);
      expect(await movieFirstSeen(name)).toBe(initialMovieDates[name]);
    }
    // A folder that was already empty, whose gap no scan saw start, gets no record.
    expect((await readSidecar(movieDir('Old Empty Movie'))).videoGone).toBeUndefined();
  });

  it('dates an ARRIVAL the scan that finds it, and moves nothing else', async () => {
    const hashesBefore = await movieManifestHashes();
    // Three days pass for every gap but the swapped folder's.
    for (const name of ['Arrived Movie', 'Returned Movie', 'New Empty Movie']) {
      await backdateMovieGap(movieDir(name), 3);
    }
    // A sidecar restored from a backup: it carries a gap that is not this
    // folder's, which has had its video all along.
    const restored = await readSidecar(movieDir('Restored Sidecar Movie'));
    await writeSidecar(movieDir('Restored Sidecar Movie'), {
      ...restored,
      videoGone: { since: daysAgo(30), lost: [{ name: 'long-gone.mkv', size: 999 }] },
    });

    await writeVideo(movieDir('Arrived Movie'), 'second.mkv', 128); // a different file
    await writeVideo(movieDir('Swapped Movie'), 'second.mkv', 128); // a different file, minutes later
    await writeVideo(movieDir('Returned Movie'), 'first.mkv', 64); // the file that went
    await writeVideo(movieDir('New Empty Movie'), 'first.mkv', 64); // its first video ever
    await writeVideo(movieDir('Old Empty Movie'), 'first.mkv', 64); // a video, after a gap nobody saw start
    await writeVideo(movieDir('Restored Sidecar Movie'), 'second.mkv', 128); // an upgrade beside the first file
    await scanMoviesOnce();

    for (const name of ['Arrived Movie', 'New Empty Movie']) {
      const identity = await movieIdentity(name);
      expect(Date.parse(identity.firstSeen)).toBeGreaterThan(Date.parse(initialMovieDates[name]));
      // The date it replaced is published beside it.
      expect(identity.replacedFirstSeen).toBe(initialMovieDates[name]);
      const sidecar = await readSidecar(movieDir(name));
      expect(sidecar.firstSeen).toBe(identity.firstSeen);
      expect(sidecar.previousFirstSeen).toEqual([initialMovieDates[name]]);
      expect(sidecar.videoGone).toBeUndefined();
    }
    for (const name of ['Swapped Movie', 'Returned Movie', 'Old Empty Movie', 'Restored Sidecar Movie']) {
      const identity = await movieIdentity(name);
      expect(identity.firstSeen).toBe(initialMovieDates[name]);
      expect(identity).not.toHaveProperty('replacedFirstSeen');
      const sidecar = await readSidecar(movieDir(name));
      expect(sidecar.videoGone).toBeUndefined();
      expect(sidecar.previousFirstSeen).toBeUndefined();
    }
    // Every one of them publishes a video again, and an arrival moves the
    // title's manifest hash, which is what a consumer watches.
    const payload = await moviePayload();
    for (const name of MOVIE_NAMES) expect(payload[name].urls.mp4).toEqual(expect.any(String));
    const hashesAfter = await movieManifestHashes();
    expect(hashesAfter['Arrived Movie']).not.toBe(hashesBefore['Arrived Movie']);
  });

  it('holds the new date, and the date it replaced, through later scans and a later upgrade', async () => {
    const arrived = await movieIdentity('Arrived Movie');
    await scanMoviesOnce();
    await writeVideo(movieDir('Arrived Movie'), 'third.mkv', 256);
    await scanMoviesOnce();
    expect(await movieIdentity('Arrived Movie')).toEqual(arrived);
  });

  it('stops publishing the replaced date once the folder is found without a video, and a swap does not bring it back', async () => {
    // The arrival is weeks old. A consumer that did not take it then must not
    // be handed it by an upgrade that a scan happens to catch mid-swap.
    const { firstSeen } = await movieIdentity('Arrived Movie');
    await removeVideo(movieDir('Arrived Movie'), 'second.mkv');
    await removeVideo(movieDir('Arrived Movie'), 'third.mkv');
    await scanMoviesOnce();

    const empty = await movieIdentity('Arrived Movie');
    expect(empty.firstSeen).toBe(firstSeen);
    expect(empty).not.toHaveProperty('replacedFirstSeen');

    await writeVideo(movieDir('Arrived Movie'), 'remux.mkv', 512); // minutes later: a swap
    await scanMoviesOnce();
    const swapped = await movieIdentity('Arrived Movie');
    expect((await moviePayload())['Arrived Movie'].urls.mp4).toMatch(/remux/);
    expect(swapped.firstSeen).toBe(firstSeen);
    expect(swapped).not.toHaveProperty('replacedFirstSeen');
    // The lasting record of the move is still in the sidecar.
    expect((await readSidecar(movieDir('Arrived Movie'))).previousFirstSeen).toEqual([initialMovieDates['Arrived Movie']]);
  });

  it('publishes the moved date and the date it replaced when the scan that found the arrival died before saving the row', async () => {
    const dir = movieDir('Interrupted Movie');
    const initial = initialMovieDates['Interrupted Movie'];
    await removeVideo(dir, 'first.mkv');
    await scanMoviesOnce();
    await backdateMovieGap(dir, 3);

    // The scan that finds the new file moves the date in the sidecar, and
    // then fails before it reaches the row (anything between the two can
    // throw while a library manager is still writing into the folder). This
    // is that scan's identity step, alone: the row still says "no video".
    await writeVideo(dir, 'second.mkv', 128);
    const interrupted = await resolveMediaIdentity({
      dir,
      libraryRelativePath: 'movies/Interrupted Movie',
      firstSeenHint: initial,
      videoFiles: ['second.mkv'],
      lastPublished: { videos: [] },
    });
    expect(interrupted.arrived).toBe(true);
    expect((await moviePayload())['Interrupted Movie'].urls.mp4).toBeUndefined();

    // The next scan has only the sidecar to go on, and says the same thing.
    await scanMoviesOnce();
    const identity = await movieIdentity('Interrupted Movie');
    expect(identity.firstSeen).toBe(interrupted.firstSeen);
    expect(Date.parse(identity.firstSeen)).toBeGreaterThan(Date.parse(initial));
    expect(identity.replacedFirstSeen).toBe(initial);
    expect((await moviePayload())['Interrupted Movie'].urls.mp4).toEqual(expect.any(String));
  });

  it('starts the gap again when a folder with an old record is found empty: an upgrade caught mid-swap stays an upgrade', async () => {
    // A sidecar restored from a backup taken during an old gap, in a folder
    // that has had its video all along. The next scan to read the folder
    // catches an upgrade with the folder empty.
    const dir = movieDir('Restored Empty Movie');
    const initial = initialMovieDates['Restored Empty Movie'];
    await writeSidecar(dir, {
      ...(await readSidecar(dir)),
      videoGone: { since: daysAgo(30), lost: [{ name: 'long-gone.mkv', size: 999 }] },
    });
    await removeVideo(dir, 'first.mkv');
    const before = Date.now();
    await scanMoviesOnce();

    const restarted = (await readSidecar(dir)).videoGone;
    expect(Date.parse(restarted.since)).toBeGreaterThanOrEqual(before);
    expect(restarted.lost).toEqual([{ name: 'first.mkv', size: 64 }]);

    await writeVideo(dir, 'second.mkv', 128); // minutes later
    await scanMoviesOnce();
    const identity = await movieIdentity('Restored Empty Movie');
    expect(identity.firstSeen).toBe(initial);
    expect(identity).not.toHaveProperty('replacedFirstSeen');
    expect((await readSidecar(dir)).videoGone).toBeUndefined();
  });
});

// ---------------------------------------------------------------- episodes

describe('an episode that loses its video', () => {
  const season = join(GAP_SHOW, 'Season 1');

  it('records the gap of each episode a scan sees go, with its files, and of no other', async () => {
    for (const episode of ['S01E02', 'S01E03', 'S01E04']) {
      await removeVideo(season, `Gap Show - ${episode}.mkv`);
    }
    // Reprocess the other show too: its sidecar knows an episode its row never held.
    await fs.writeFile(join(OLD_GAP_SHOW, 'Season 1', 'note.nfo'), 'x');
    await scanShowsOnce();

    const sidecar = await readSidecar(GAP_SHOW);
    expect(Object.keys(sidecar.episodesGone)).toEqual(['s01e02', 's01e03', 's01e04']);
    expect(sidecar.episodesGone.s01e02.lost).toEqual([{ name: 'Gap Show - S01E02.mkv', size: 64 }]);
    // The dates stay in the map while the episodes are gone.
    expect(sidecar.episodes.s01e02).toBe(initialEpisodeDates.S01E02);
    expect(await episodeFirstSeen('Gap Show', 'S01E02')).toBeUndefined();

    // No scan saw that episode go, so its gap is not recorded.
    const oldShow = await readSidecar(OLD_GAP_SHOW);
    expect(oldShow.episodesGone).toBeUndefined();
    expect(oldShow.episodes.s01e02).toBe(OLD_EPISODE_DATE);
  });

  it('dates an ARRIVAL the scan that finds it, and moves nothing else', async () => {
    await backdateEpisodeGap(GAP_SHOW, 's01e02', 3);
    await backdateEpisodeGap(GAP_SHOW, 's01e03', 3);
    // A gap record for an episode the show still holds (a restored sidecar).
    const restored = await readSidecar(GAP_SHOW);
    restored.episodesGone.s01e01 = { since: daysAgo(30), lost: [{ name: 'long-gone.mkv', size: 999 }] };
    await writeSidecar(GAP_SHOW, restored);

    await writeVideo(season, 'Gap Show - S01E02.1080p.mkv', 128); // a different file, three days later
    await writeVideo(season, 'Gap Show - S01E03.mkv', 64); // the file that went
    await writeVideo(season, 'Gap Show - S01E04.1080p.mkv', 128); // a different file, minutes later
    await writeVideo(join(OLD_GAP_SHOW, 'Season 1'), 'Old Gap Show - S01E02.mkv', 64); // after a gap nobody saw start
    await scanShowsOnce();

    const arrived = await episodeFirstSeen('Gap Show', 'S01E02');
    expect(Date.parse(arrived)).toBeGreaterThan(Date.parse(initialEpisodeDates.S01E02));
    expect(await episodeFirstSeen('Gap Show', 'S01E01')).toBe(initialEpisodeDates.S01E01);
    expect(await episodeFirstSeen('Gap Show', 'S01E03')).toBe(initialEpisodeDates.S01E03);
    expect(await episodeFirstSeen('Gap Show', 'S01E04')).toBe(initialEpisodeDates.S01E04);

    const sidecar = await readSidecar(GAP_SHOW);
    expect(sidecar.episodes.s01e02).toBe(arrived);
    expect(sidecar.episodesReplaced).toEqual({ s01e02: initialEpisodeDates.S01E02 });
    expect(sidecar.episodesGone).toBeUndefined();

    expect(await episodeFirstSeen('Old Gap Show', 'S01E02')).toBe(OLD_EPISODE_DATE);
    expect((await readSidecar(OLD_GAP_SHOW)).episodesReplaced).toBeUndefined();
  });

  it('holds the new date when the show is read again', async () => {
    const arrived = await episodeFirstSeen('Gap Show', 'S01E02');
    // A changed directory, so the scan walks the show instead of skipping it.
    await writeVideo(season, 'Gap Show - S01E05.mkv');
    const { reprocessed } = await scanShowsOnce();
    expect(reprocessed).toBeGreaterThan(0);
    expect(await episodeFirstSeen('Gap Show', 'S01E05')).toEqual(expect.any(String));
    expect(await episodeFirstSeen('Gap Show', 'S01E02')).toBe(arrived);
  });
});

describe('an episode gap record and the row', () => {
  const seasonOf = (show) => join(TV, show, 'Season 1');
  const initialOf = async (show) => (await readSidecar(join(TV, show))).episodes.s01e02;

  it('starts the gap again when an episode with an old record goes: an upgrade caught mid-swap stays an upgrade', async () => {
    const show = join(TV, 'Stale Show');
    const initial = await initialOf('Stale Show');
    // A record from a restored sidecar, for an episode the show still holds.
    const restored = await readSidecar(show);
    await writeSidecar(show, {
      ...restored,
      episodesGone: { s01e02: { since: daysAgo(30), lost: [{ name: 'long-gone.mkv', size: 999 }] } },
    });
    await removeVideo(seasonOf('Stale Show'), 'Stale Show - S01E02.mkv');
    const before = Date.now();
    await scanShowsOnce();

    const restarted = (await readSidecar(show)).episodesGone.s01e02;
    expect(Date.parse(restarted.since)).toBeGreaterThanOrEqual(before);
    expect(restarted.lost).toEqual([{ name: 'Stale Show - S01E02.mkv', size: 64 }]);

    await writeVideo(seasonOf('Stale Show'), 'Stale Show - S01E02.1080p.mkv', 128); // minutes later
    await scanShowsOnce();
    expect(await episodeFirstSeen('Stale Show', 'S01E02')).toBe(initial);
    expect((await readSidecar(show)).episodesGone).toBeUndefined();
  });

  it('publishes the moved date when the scan that found the arrival died before saving the row', async () => {
    const show = join(TV, 'Interrupted Show');
    const initial = await initialOf('Interrupted Show');
    await removeVideo(seasonOf('Interrupted Show'), 'Interrupted Show - S01E02.mkv');
    await scanShowsOnce();
    expect((await readSidecar(show)).episodesGone.s01e02).toBeDefined();

    // The scan that finds the new file writes the sidecar and then fails
    // before it saves the show. This is that write, alone.
    await writeVideo(seasonOf('Interrupted Show'), 'Interrupted Show - S01E02.1080p.mkv', 128);
    const moved = new Date().toISOString();
    expect(await recordEpisodeChanges({ dir: show, arrived: { s01e02: moved } })).toBe(true);
    expect(await episodeFirstSeen('Interrupted Show', 'S01E02')).toBeUndefined();

    await scanShowsOnce();
    expect(await episodeFirstSeen('Interrupted Show', 'S01E02')).toBe(moved);
    expect(Date.parse(moved)).toBeGreaterThan(Date.parse(initial));
    expect(await episodeFirstSeen('Interrupted Show', 'S01E01')).toBe((await readSidecar(show)).episodes.s01e01);
  });

  it('publishes the date that is on disk when the sidecar cannot be written, and does not move it later', async () => {
    const show = join(TV, 'Unwritable Show');
    const initial = await initialOf('Unwritable Show');
    await removeVideo(seasonOf('Unwritable Show'), 'Unwritable Show - S01E02.mkv');
    await scanShowsOnce();
    await backdateEpisodeGap(show, 's01e02', 3);
    await writeVideo(seasonOf('Unwritable Show'), 'Unwritable Show - S01E02.1080p.mkv', 128);

    // An arrival by every test, in a show whose sidecar cannot be written.
    const restore = failSidecarWritesOf(show);
    try {
      await scanShowsOnce();
    } finally {
      restore();
    }
    expect(await episodeFirstSeen('Unwritable Show', 'S01E02')).toBe(initial);
    const sidecar = await readSidecar(show);
    expect(sidecar.episodes.s01e02).toBe(initial);
    expect(sidecar.episodesGone.s01e02).toBeDefined();

    // That scan saved the show with the episode, so the record is no longer
    // agreed with. The next read ends it; the date stays where it was.
    await writeVideo(seasonOf('Unwritable Show'), 'Unwritable Show - S01E03.mkv');
    await scanShowsOnce();
    expect(await episodeFirstSeen('Unwritable Show', 'S01E02')).toBe(initial);
    expect((await readSidecar(show)).episodesGone).toBeUndefined();
  });
});

describe('a coordinate that two season folders hold', () => {
  it('starts no gap when both files go, so neither coming back is an arrival', async () => {
    const show = join(TV, 'Twin Show');
    const initial = (await readSidecar(show)).episodes.s01e05;
    expect(await episodesAt('Twin Show', 's01e05')).toHaveLength(2);

    await removeVideo(join(show, 'Season 1'), 'Twin Show - S01E05.mkv');
    await removeVideo(join(show, 'Season 01'), 'Twin Show - S01E05.1080p.mkv');
    await scanShowsOnce();
    // Which of the two files was the episode is not on record.
    expect((await readSidecar(show)).episodesGone).toBeUndefined();

    await writeVideo(join(show, 'Season 1'), 'Twin Show - S01E05.mkv', 64);
    await scanShowsOnce();
    const back = await episodesAt('Twin Show', 's01e05');
    expect(back).toHaveLength(1);
    expect(back[0].mediaIdentity.firstSeen).toBe(initial);
  });

  // The season folders are walked concurrently, so which file the decision
  // first sees is not fixed. One of these two cases puts the new file in the
  // folder that is read first, and that one is an arrival that has to be
  // taken back; the other never becomes one.
  it.each([
    ['Late Twin Show', 'Season 1', 'Season 01'],
    ['Late Twin Show B', 'Season 01', 'Season 1'],
  ])('takes an arrival back when a second folder holds the coordinate too: %s (new file in %s, the old one in %s)', async (name, newIn, oldIn) => {
    const show = join(TV, name);
    const initial = (await readSidecar(show)).episodes.s01e02;
    await removeVideo(join(show, 'Season 1'), `${name} - S01E02.mkv`);
    await scanShowsOnce();
    await backdateEpisodeGap(show, 's01e02', 3);

    // Three days later: a different file in one folder, and the file that
    // went in another folder that maps to the same season.
    await writeVideo(join(show, newIn), `${name} - S01E02.1080p.mkv`, 128);
    await writeVideo(join(show, oldIn), `${name} - S01E02.mkv`, 64);
    await scanShowsOnce();

    const published = await episodesAt(name, 's01e02');
    expect(published).toHaveLength(2);
    for (const episode of published) expect(episode.mediaIdentity.firstSeen).toBe(initial);
    const sidecar = await readSidecar(show);
    expect(sidecar.episodes.s01e02).toBe(initial);
    expect(sidecar.episodesGone).toBeUndefined();
    expect(sidecar.episodesReplaced).toBeUndefined();
  });
});
