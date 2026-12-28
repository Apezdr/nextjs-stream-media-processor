/**
 * Episodes whose details changed on TMDB, or whose picture was deleted:
 * fixture library on disk → scanTVShows → the real generator → real SQLite →
 * the /media/tv builder.
 *
 * What it pins:
 *
 *   - a guest star TMDB added reaches the episode's file, its row and its
 *     published metadata URL in one scan, and only that episode is fetched;
 *   - the newest season of a running show is asked about daily, an older one
 *     every 60 days, and an answer that changes nothing writes nothing;
 *   - a picture deleted with the video it belonged to comes back in the scan
 *     that sees the new video, or in the next one;
 *   - a changed folder no longer rewrites or downloads what is up to date;
 *   - a show whose tmdb.config was edited waits for its full refresh;
 *   - one scan asks about ten seasons, and the first failure ends the asking.
 *
 * TMDB, the media tools and the image downloads are mocked.
 */

import { describe, it, expect, jest, beforeAll, beforeEach, afterAll } from '@jest/globals';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID } from 'crypto';

const tmpRoot = join(tmpdir(), `season-details-refresh-${randomUUID()}`);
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

/** What TMDB says now: `${season}|${episode}` → the episode. */
const tmdb = new Map();
const getSeasonDetails = jest.fn();
const getEpisodeDetails = jest.fn();
const fetchComprehensiveMediaDetails = jest.fn();
class TmdbNoMatchError extends Error {}
jest.unstable_mockModule('../../utils/tmdb.mjs', () => ({
  fetchComprehensiveMediaDetails, getSeasonDetails, getEpisodeDetails, TmdbNoMatchError,
}));

const downloadEpisodeThumbnail = jest.fn();
jest.unstable_mockModule('../../utils/imageDownloader.mjs', () => ({
  downloadMediaImages: jest.fn(async () => ({})),
  downloadSeasonPoster: jest.fn(async () => null),
  downloadEpisodeThumbnail,
}));

const { scanTVShows } = await import('../../components/media-scanner/domain/tv-scanner.mjs');
const { MetadataGenerator } = await import('../../lib/metadataGenerator.mjs');
const { getEpisodeMetadataPath, getEpisodeThumbnailPath } = await import('../../utils/fileUtils.mjs');
const repo = await import('../../components/media-scanner/data-access/scanner-repository.mjs');
const sqliteDb = await import('../../sqliteDatabase.mjs');
const { buildTvPayloadEntry } = await import('../../lib/mediaPayload.mjs');

const TV = join(MEDIA, 'tv');
const people = (count) => Array.from({ length: count }, (_, i) => ({ id: i + 1, name: `Person ${i + 1}`, credit_id: `c${i + 1}` }));
const seasonDir = (show, season) => join(TV, show, `Season ${season}`);
const readEpisode = async (show, season, episode) =>
  JSON.parse(await fs.readFile(getEpisodeMetadataPath(seasonDir(show, season), episode), 'utf8'));
const picture = (show, season, episode) => getEpisodeThumbnailPath(seasonDir(show, season), episode);
const exists = (path) => fs.access(path).then(() => true, () => false);
const row = async (show, season, episode) => {
  const { seasons } = await sqliteDb.getTVShowByName(show);
  return Object.values(seasons[`Season ${season}`].episodes).find((ep) => ep.episodeNumber === episode);
};
const publishedMetadata = async (show, season, episode) => {
  const entry = buildTvPayloadEntry(await sqliteDb.getTVShowByName(show));
  return JSON.stringify(entry).match(new RegExp(`[^"]*Season%20${season}/0${episode}_metadata\\.json[^"]*`))?.[0];
};

let db;
/** As the scan's own wiring: the generator, run for one show. */
const generate = jest.fn(async ({ showName, fullScan = false }) =>
  (await MetadataGenerator.create({ basePath: MEDIA, forceRefresh: fullScan })).generateForShow(showName));
const scan = () => scanTVShows(db, TV, '/media', MEDIA, {}, false, generate);
const askedSeasons = () => getSeasonDetails.mock.calls.map(([, season]) => season);
const fetched = () => getEpisodeDetails.mock.calls.map(([, season, episode]) => `${season}|${episode}`);

const addVideo = async (show, season, episode, tag = 'v1') => {
  const video = join(seasonDir(show, season), `${show} - S0${season}E0${episode} ${tag}.mkv`);
  await fs.mkdir(seasonDir(show, season), { recursive: true });
  await fs.writeFile(video, 'x'.repeat(64));
  await fs.writeFile(`${video}.info`, JSON.stringify({ version: INFO_VERSION }));
  return video;
};

/** A show with its art and a video for each episode; TMDB knows them all, with one guest each. */
async function addShow(show, seasons, status = 'Returning Series') {
  for (const [season, episodes] of Object.entries(seasons)) {
    for (let episode = 1; episode <= episodes; episode++) {
      await addVideo(show, season, episode);
      tmdb.set(`${season}|${episode}`, {
        id: season * 100 + episode, season_number: Number(season), episode_number: episode, name: `Title ${episode}`,
        overview: 'What happens', still_path: `/s${season}e${episode}.jpg`, vote_count: 1, guest_stars: people(1), crew: [],
      });
    }
  }
  await fs.writeFile(join(TV, show, 'tmdb.config'), JSON.stringify({ tmdb_id: 1 }));
  for (const art of ['show_poster.jpg', 'show_backdrop.jpg', 'show_logo.png']) {
    await fs.writeFile(join(TV, show, art), art);
    await fs.writeFile(join(TV, show, `${art}.blurhash`), 'hash');
  }
  const past = new Date(Date.now() - 3600_000);
  await fs.utimes(join(TV, show, 'tmdb.config'), past, past);
  fetchComprehensiveMediaDetails.mockImplementation(async (name) => ({
    id: 1, name, status, last_air_date: '2001-01-01', last_updated: new Date().toISOString(), cast: [],
  }));
}

/** Add the show, let the generator fill its folder, and let the season check find nothing to do. */
async function settle(show, seasons, status) {
  await addShow(show, seasons, status);
  await scan();
  await scan();
  await scan();
  for (const mock of [generate, getSeasonDetails, getEpisodeDetails, downloadEpisodeThumbnail]) mock.mockClear();
}
/** Move every season's last check into the past. */
const checkedDaysAgo = (days) => {
  const date = new Date(Date.now() - days * 86400_000).toISOString();
  return db.run('UPDATE season_details_checks SET last_attempt = ?, checked_at = ?', [date, date]);
};
const addGuests = (key, count) => tmdb.set(key, { ...tmdb.get(key), guest_stars: people(count) });

beforeAll(async () => {
  db = await sqliteDb.initializeDatabase('main');
});
beforeEach(async () => {
  await fs.rm(TV, { recursive: true, force: true });
  await fs.mkdir(TV, { recursive: true });
  await scan(); // clears the previous test's shows out of the database
  tmdb.clear();
  jest.clearAllMocks();
  getSeasonDetails.mockImplementation(async (_, season) => ({
    episodes: [...tmdb.values()].filter((e) => e.season_number === Number(season)).map((e) => ({ ...e, show_id: 1 })),
  }));
  getEpisodeDetails.mockImplementation(async (_, season, episode) => ({
    ...tmdb.get(`${season}|${episode}`), last_updated: new Date().toISOString(),
  }));
  downloadEpisodeThumbnail.mockImplementation(async (url, dir, episode) => {
    await fs.writeFile(getEpisodeThumbnailPath(dir, episode), url);
    return { success: true, outcome: 'downloaded' };
  });
});
afterAll(async () => {
  await sqliteDb.closeAllDatabaseConnections();
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe('guest stars TMDB added with nothing new on disk', () => {
  it('reach the file, the row and the published URL in one scan; only that episode is fetched', async () => {
    await settle('Running Show', { 1: 3 });
    const before = await publishedMetadata('Running Show', 1, 2);
    const other = await publishedMetadata('Running Show', 1, 1);
    expect(before).toBeTruthy();

    addGuests('1|2', 4);
    await checkedDaysAgo(1.1);
    expect(await scan()).toMatchObject({ reprocessed: 1, error: null });

    expect(askedSeasons()).toEqual([1]);
    expect(fetched()).toEqual(['1|2']);
    expect((await readEpisode('Running Show', 1, 2)).guest_stars).toHaveLength(4);
    expect(await publishedMetadata('Running Show', 1, 2)).not.toBe(before);
    expect(await publishedMetadata('Running Show', 1, 1)).toBe(other);

    // The rewrite is the scanner's own: it must not read as a changed folder.
    expect((await scan()).reprocessed).toBe(0);
    expect(askedSeasons()).toHaveLength(1);
    expect(generate).not.toHaveBeenCalled();
  });

  it('the newest season is asked about daily, an older one every 60 days', async () => {
    await settle('Long Show', { 1: 1, 2: 1 });
    await scan();
    expect(askedSeasons()).toEqual([]);
    await checkedDaysAgo(1.1);
    await scan();
    expect(askedSeasons()).toEqual([2]);
    await checkedDaysAgo(61);
    await scan();
    expect(askedSeasons()).toEqual([2, 2, 1]);
  });

  it('an answer that changes nothing writes nothing', async () => {
    await settle('Quiet Show', { 1: 2 });
    const file = getEpisodeMetadataPath(seasonDir('Quiet Show', 1), 1);
    const { mtimeMs } = await fs.stat(file);
    const generation = sqliteDb.getMediaTableGeneration('tv_shows');
    tmdb.set('1|1', { ...tmdb.get('1|1'), vote_count: 50, still_path: '/another.jpg' });

    await checkedDaysAgo(1.1);
    expect((await scan()).reprocessed).toBe(0);

    expect(askedSeasons()).toEqual([1]);
    expect(fetched()).toEqual([]);
    expect(downloadEpisodeThumbnail).not.toHaveBeenCalled();
    expect((await fs.stat(file)).mtimeMs).toBe(mtimeMs);
    expect(sqliteDb.getMediaTableGeneration('tv_shows')).toBe(generation);
  });
});

describe('a picture deleted with the video it belonged to', () => {
  /** What Sonarr does on an upgrade: a new video in, the old one out with its picture. */
  const upgrade = async (show, season, episode) => {
    await addVideo(show, season, episode, 'v2');
    const old = join(seasonDir(show, season), `${show} - S0${season}E0${episode} v1.mkv`);
    await fs.rm(old);
    await fs.rm(`${old}.info`);
    await fs.rm(picture(show, season, episode));
  };

  it('comes back in the scan that sees the new video, and nothing else is fetched again', async () => {
    await settle('Upgraded Show', { 1: 3 });
    await upgrade('Upgraded Show', 1, 2);

    await scan();

    expect(generate).toHaveBeenCalledTimes(1);
    expect(downloadEpisodeThumbnail.mock.calls.map(([url]) => url)).toEqual(['https://image.tmdb.org/t/p/original/s1e2.jpg']);
    expect(fetched()).toEqual([]);
    expect((await row('Upgraded Show', 1, 2)).thumbnail).toBeTruthy();
  });

  it('comes back in the next scan when it was deleted after that one, and is published', async () => {
    await settle('Late Show', { 1: 2 });
    // The folder as stored, minus the picture: the scan that saw it go could not fetch it.
    downloadEpisodeThumbnail.mockResolvedValueOnce({ success: false, outcome: 'failed' })
      .mockResolvedValueOnce({ success: false, outcome: 'failed' });
    await upgrade('Late Show', 1, 2);
    await scan();
    expect((await row('Late Show', 1, 2)).thumbnail).toBeFalsy();
    expect(await exists(picture('Late Show', 1, 2))).toBe(false);

    await scan(); // still cooling down
    expect(await exists(picture('Late Show', 1, 2))).toBe(false);

    await db.run('UPDATE episode_metadata_missing SET last_attempt = ?', [new Date(Date.now() - 4 * 86400_000).toISOString()]);
    expect((await scan()).reprocessed).toBe(1);
    expect(await exists(picture('Late Show', 1, 2))).toBe(true);
    expect((await row('Late Show', 1, 2)).thumbnail).toBeTruthy();
    expect(await repo.getEpisodeRetryRows('Late Show')).toEqual([]);
  });
});

it('a new episode in the folder is fetched, and the others are left as they are', async () => {
  await settle('Growing Show', { 1: 2 });
  const old = await fs.stat(getEpisodeMetadataPath(seasonDir('Growing Show', 1), 1));
  tmdb.set('1|3', { ...tmdb.get('1|2'), id: 103, episode_number: 3, name: 'Title 3', still_path: '/s1e3.jpg' });
  await addVideo('Growing Show', 1, 3);

  await scan();

  expect(fetched()).toEqual(['1|3']);
  expect(downloadEpisodeThumbnail).toHaveBeenCalledTimes(1);
  expect((await row('Growing Show', 1, 3)).thumbnail).toBeTruthy();
  expect((await fs.stat(getEpisodeMetadataPath(seasonDir('Growing Show', 1), 1))).mtimeMs).toBe(old.mtimeMs);
});

describe('how much one scan asks for', () => {
  const seasons = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [i + 1, 1]));

  it('ten seasons over all shows, and the next scan goes on with the rest', async () => {
    await addShow('A Show', seasons, 'Ended');
    await addShow('B Show', seasons, 'Ended');
    await scan();
    getSeasonDetails.mockClear();

    await scan();
    expect(askedSeasons()).toEqual([9, 8, 7, 6, 5, 4, 3, 2, 1, 9]);
    await scan();
    expect(askedSeasons()).toHaveLength(18);
    await scan();
    expect(askedSeasons()).toHaveLength(18);
  });

  it('stops at the first failure; that season waits a day and the others go ahead', async () => {
    await addShow('A Show', { 1: 1, 2: 1 }, 'Ended');
    await addShow('B Show', { 1: 1 }, 'Ended');
    await scan();
    getSeasonDetails.mockClear();
    const answer = getSeasonDetails.getMockImplementation();
    getSeasonDetails.mockImplementation(async () => { throw new Error('TMDB is down'); });

    expect((await scan()).error).toBe(null);
    expect(askedSeasons()).toEqual([2]);
    expect((await repo.getSeasonDetailsChecks()).get('A Show')).toEqual(
      new Map([[2, { lastAttempt: expect.any(String), checkedAt: null }]]));

    getSeasonDetails.mockImplementation(answer);
    await scan();
    expect(askedSeasons()).toEqual([2, 1, 1]);
  });
});

it('a show whose tmdb.config was edited is left to the full refresh, whose retry is still waiting', async () => {
  await settle('Repointed Show', { 1: 1 });
  // The id was edited and the refresh it calls for failed. Its episodes may be
  // another show's, so they are not compared until that has run.
  const future = new Date(Date.now() + 60_000);
  for (const file of ['tmdb.config', 'show_poster.jpg', 'show_backdrop.jpg', 'show_logo.png']) {
    await fs.utimes(join(TV, 'Repointed Show', file), future, future);
  }
  generate.mockResolvedValueOnce({ success: false, reason: 'transient-error' });
  await scan();
  expect(generate).toHaveBeenLastCalledWith(expect.objectContaining({ fullScan: true }));
  generate.mockClear();
  await checkedDaysAgo(61);

  await scan();

  expect(generate).not.toHaveBeenCalled();
  expect(askedSeasons()).toEqual([]);
});

it('a frozen show is not asked about, and a departed one takes its record with it', async () => {
  await settle('Leaving Show', { 1: 1 });
  expect((await repo.getSeasonDetailsChecks()).has('Leaving Show')).toBe(true);
  await fs.writeFile(join(TV, 'Leaving Show', 'tmdb.config'), JSON.stringify({ tmdb_id: 1, update_metadata: false }));
  await checkedDaysAgo(61);
  await scan();
  await scan();
  expect(askedSeasons()).toEqual([]);

  await fs.rm(join(TV, 'Leaving Show'), { recursive: true });
  await scan();
  expect((await repo.getSeasonDetailsChecks()).size).toBe(0);
});
