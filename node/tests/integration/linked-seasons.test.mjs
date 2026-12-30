/**
 * A show whose seasons are several series on TMDB (`seasons` in tmdb.config):
 * fixture library on disk → scanTVShows → the real generator → the real TMDB
 * client → real SQLite → the /media/tv builder. Only the network, the media
 * tools and the image downloads are mocked.
 *
 * What it pins:
 *
 *   - every season's episodes come from the entry its link names, carry the
 *     season's number here, and the show's own entry is never asked for them;
 *   - links added to a show that was filled from the wrong entry put it right in
 *     one scan;
 *   - the later checks (new guest stars, a thin episode) go by the links too;
 *   - a link that cannot be used, or an entry TMDB removed, changes nothing on
 *     disk and holds up no other show;
 *   - a season whose files are in another show's folder is published with this
 *     show, found by that address, and given back when its link goes.
 */

import { describe, it, expect, jest, beforeAll, beforeEach, afterAll } from '@jest/globals';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID } from 'crypto';

const tmpRoot = join(tmpdir(), `linked-seasons-${randomUUID()}`);
const MEDIA = join(tmpRoot, 'media');
process.env.MEDIA_DB_DIRECTORY = join(tmpRoot, 'db');
process.env.TMDB_API_KEY = 'test-key';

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
jest.unstable_mockModule('../../chapter-generator.mjs', () => ({ syncChapterFile: jest.fn(async () => {}) }));
jest.unstable_mockModule('../../utils/backdropFocalDetector.mjs', () => ({ detectBackdropFocal: jest.fn(async () => null) }));
jest.unstable_mockModule('../../components/caption-generator/data-access/caption-config.mjs', () => ({
  getAutoCaptionsConfigCached: jest.fn(async () => ({ enabled: false, languages: [] })),
}));
const downloadSeasonPoster = jest.fn();
const downloadEpisodeThumbnail = jest.fn();
jest.unstable_mockModule('../../utils/imageDownloader.mjs', () => ({
  downloadMediaImages: jest.fn(async () => ({})), downloadSeasonPoster, downloadEpisodeThumbnail,
}));

const get = jest.fn();
jest.unstable_mockModule('axios', () => ({ default: { get } }));

const { scanTVShows } = await import('../../components/media-scanner/domain/tv-scanner.mjs');
const { MetadataGenerator } = await import('../../lib/metadataGenerator.mjs');
const { getEpisodeMetadataPath, getEpisodeThumbnailPath } = await import('../../utils/fileUtils.mjs');
const sqliteDb = await import('../../sqliteDatabase.mjs');
const { buildTvPayloadEntry, buildPayloadMap } = await import('../../lib/mediaPayload.mjs');
const { placeSeasonFolders } = await import('../../utils/seasonFolders.mjs');
const { locateSeason, inSeasonFolder } = await import('../../lib/locateSeason.mjs');

const TV = join(MEDIA, 'tv');
const seasonDir = (show, season) => join(TV, show, `Season ${season}`);
const configFile = (show) => join(TV, show, 'tmdb.config');
const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));
const details = (show) => readJson(join(TV, show, 'metadata.json'));
const readEpisode = (show, season, episode) => readJson(getEpisodeMetadataPath(seasonDir(show, season), episode));

/** What TMDB has: series id → { name, seasons: { number: { name, episodes, people } } }. */
let tmdb;
const person = (id) => ({ id, name: `Person ${id}`, credit_id: `c${id}` });
const entry = (id, name, seasons, more = {}) => {
  tmdb[id] = { name, seasons, status: 'Ended', ...more };
};
/** One season whose titles say which series and season they are from. */
const story = (id, season, episodes, people, name = `Season ${season}`) => ({
  name, people, episodes: Array.from({ length: episodes }, (_, i) => ({
    id: id * 1000 + season * 100 + i + 1, show_id: id, season_number: season, episode_number: i + 1, name: `Series ${id} S${season}E${i + 1}`,
    overview: 'What happens', still_path: `/${id}-${season}-${i + 1}.jpg`, air_date: `20${10 + season}-01-0${i + 1}`, guest_stars: [person(1)], crew: [],
  })),
});
const credits = (seasons) => ({
  cast: seasons.flatMap(({ people, episodes }) => people.map((id) => ({
    id, name: `Person ${id}`, total_episode_count: episodes.length, roles: [{ character: `Role ${id}`, episode_count: episodes.length }],
  }))),
});

function answer(path) {
  const [, id, rest = ''] = path.match(/^\/tv\/(\d+)\/?(.*)$/) ?? [];
  const show = tmdb[id];
  const [, number, more = ''] = rest.match(/^season\/(\d+)\/?(.*)$/) ?? [];
  const season = show?.seasons[number];
  const listed = Object.entries(show?.seasons ?? {});
  if (show && !rest) {
    return {
      id: Number(id), name: show.name, status: show.status, last_air_date: '2001-01-01', overview: `About ${show.name}`,
      seasons: listed.map(([n, s]) => ({ season_number: Number(n), name: s.name, episode_count: s.episodes.length, air_date: s.episodes[0].air_date, poster_path: `/p${id}-${n}.jpg` })),
    };
  }
  if (show && rest === 'aggregate_credits') return credits(Object.values(show.seasons));
  if (show && /^(videos|images|content_ratings)$/.test(rest)) return { results: [] };
  if (season && !more) return { id: 1, name: season.name, poster_path: `/p${id}-${number}.jpg`, episodes: season.episodes };
  if (season && more === 'aggregate_credits') return credits([season]);
  if (season) {
    const { show_id: _showId, ...page } = season.episodes.find((e) => `episode/${e.episode_number}` === more) ?? {};
    if (page.id) return page;
  }
  throw Object.assign(new Error('Request failed with status code 404'), { response: { status: 404, headers: {} } });
}
/** The TMDB paths asked for since the last clear, each once. */
const asked = () => [...new Set(get.mock.calls.map(([url]) => url.replace('https://api.themoviedb.org/3', '')))];

let db;
const generate = jest.fn(async ({ showName, fullScan = false }) =>
  (await MetadataGenerator.create({ basePath: MEDIA, forceRefresh: fullScan })).generateForShow(showName));
const scan = () => scanTVShows(db, TV, '/media', MEDIA, {}, false, generate);
const clear = () => { for (const mock of [get, generate, downloadSeasonPoster, downloadEpisodeThumbnail]) mock.mockClear(); };

/** Write tmdb.config as an edit: newer than anything the generator wrote. */
const edit = async (show, config, inSeconds = 0) => {
  await fs.writeFile(configFile(show), JSON.stringify(config));
  const time = new Date(Date.now() + inSeconds * 1000);
  await fs.utimes(configFile(show), time, time);
};
async function addShow(show, seasons, config) {
  for (const [season, episodes] of Object.entries(seasons)) {
    await fs.mkdir(seasonDir(show, season), { recursive: true });
    for (let episode = 1; episode <= episodes; episode++) {
      const video = join(seasonDir(show, season), `${show} - S0${season}E0${episode}.mkv`);
      await fs.writeFile(video, 'x'.repeat(64));
      await fs.writeFile(`${video}.info`, JSON.stringify({ version: INFO_VERSION }));
    }
  }
  for (const art of ['show_poster.jpg', 'show_backdrop.jpg', 'show_logo.png']) {
    await fs.writeFile(join(TV, show, art), art);
    await fs.writeFile(join(TV, show, `${art}.blurhash`), 'hash');
  }
  await edit(show, config, -3600);
}
const settle = async () => { await scan(); await scan(); await scan(); clear(); };
const forgetReplies = () => sqliteDb.withWriteTx('tmdbCache', (cache) => cache.run('DELETE FROM tmdb_cache'));
/** Put every check and every stored answer in the past. What TMDB says is changed after this. */
const daysPass = async (days) => {
  const date = new Date(Date.now() - days * 86400_000).toISOString();
  for (const { name } of (await fs.readdir(TV, { withFileTypes: true })).filter((item) => item.isDirectory())) {
    const file = join(TV, name, 'metadata.json');
    await fs.writeFile(file, JSON.stringify({ ...(await readJson(file)), last_updated: date }));
  }
  await scan(); // takes in the files just written, which count as a changed folder
  for (const table of ['season_details_checks', 'show_details_checks']) await db.run(`UPDATE ${table} SET last_attempt = ?, checked_at = ?`, [date, date]);
  await sqliteDb.withWriteTx('tmdbCache', (cache) => cache.run('UPDATE tmdb_cache SET last_accessed = ?', [date]));
  clear();
};

beforeAll(async () => {
  db = await sqliteDb.initializeDatabase('main');
});
beforeEach(async () => {
  await fs.rm(TV, { recursive: true, force: true });
  await fs.mkdir(TV, { recursive: true });
  await scan(); // clears the previous test's shows out of the database
  await forgetReplies();
  tmdb = {};
  jest.clearAllMocks();
  get.mockImplementation(async (url) => ({ status: 200, headers: {}, data: structuredClone(answer(url.replace('https://api.themoviedb.org/3', ''))) }));
  downloadSeasonPoster.mockResolvedValue({ success: true, outcome: 'downloaded' });
  downloadEpisodeThumbnail.mockImplementation(async (url, dir, episode) => {
    await fs.writeFile(getEpisodeThumbnailPath(dir, episode), url);
    return { success: true, outcome: 'downloaded' };
  });
});
afterAll(async () => {
  await sqliteDb.closeAllDatabaseConnections();
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe('a show whose third season is a series of its own', () => {
  const config = { tmdb_id: 10, seasons: { 3: { tmdb_id: 33, season: 1 } } };
  beforeEach(() => {
    entry(10, 'The Dread', { 1: story(10, 1, 2, [1, 2]), 2: story(10, 2, 2, [3]) });
    entry(33, 'The Dread: Salt and Ash', { 1: story(33, 1, 2, [4, 5], 'Miniseries') });
  });

  it('is one show: every season, its episodes numbered as they are here, and everyone in it', async () => {
    await addShow('The Dread', { 1: 2, 2: 2, 3: 2 }, config);
    expect((await scan()).error).toBe(null);

    const show = await details('The Dread');
    expect(show.seasons.map((s) => [s.season_number, s.name])).toEqual([[1, 'Season 1'], [2, 'Season 2'], [3, 'Salt and Ash']]);
    expect(show.cast.map((p) => p.id)).toEqual([1, 4, 2, 5, 3]);
    expect(await readEpisode('The Dread', 2, 1)).toMatchObject({ name: 'Series 10 S2E1', season_number: 2 });
    expect(await readEpisode('The Dread', 3, 2)).toMatchObject({ name: 'Series 33 S1E2', season_number: 3, episode_number: 2 });
    expect(downloadSeasonPoster).toHaveBeenCalledWith('https://image.tmdb.org/t/p/original/p33-1.jpg', seasonDir('The Dread', 3), expect.any(Object));
    expect(asked().filter((path) => path.startsWith('/tv/10/season/3'))).toEqual([]);
  });

  it('settles: the next scans ask for nothing and write nothing', async () => {
    await addShow('The Dread', { 1: 2, 2: 2, 3: 2 }, config);
    await settle();
    expect((await scan()).reprocessed).toBe(0);
    expect(asked()).toEqual([]);
  });

  it('a guest star added to that season reaches its file and its published address', async () => {
    await addShow('The Dread', { 1: 2, 2: 2, 3: 2 }, config);
    await settle();
    const address = async () => JSON.stringify(buildTvPayloadEntry(await sqliteDb.getTVShowByName('The Dread'))).match(/[^"]*Season%203\/01_metadata\.json[^"]*/)[0];
    await daysPass(61);
    const before = await address();
    tmdb[33].seasons[1].episodes[0].guest_stars.push(person(2));

    expect((await scan()).reprocessed).toBe(1);

    expect((await readEpisode('The Dread', 3, 1)).guest_stars).toHaveLength(2);
    expect(await address()).not.toBe(before);
    expect(asked().filter((path) => path.includes('/episode/'))).toEqual(['/tv/33/season/1/episode/1']);
  });

  it('someone added to that season\'s cast joins the show\'s', async () => {
    tmdb[33].status = 'Returning Series';
    await addShow('The Dread', { 1: 2, 2: 2, 3: 2 }, config);
    await settle();
    await daysPass(2);
    tmdb[33].seasons[1].people.push(6);

    expect((await scan()).reprocessed).toBe(1);
    expect(generate).not.toHaveBeenCalled();
    expect((await details('The Dread')).cast.map((p) => p.id)).toEqual([1, 4, 2, 5, 3, 6]);
  });

  it('an episode of it that had no picture yet is asked for where it is', async () => {
    const [first] = tmdb[33].seasons[1].episodes;
    const complete = { ...first };
    Object.assign(first, { still_path: null, overview: '', air_date: new Date(Date.now() - 5 * 86400_000).toISOString().slice(0, 10) });
    await addShow('The Dread', { 1: 2, 2: 2, 3: 2 }, config);
    await scan(); // a new show's thin episode is tried again in the same scan
    expect(asked().filter((path) => path.startsWith('/tv/10/season/3'))).toEqual([]);
    await settle();
    Object.assign(first, { still_path: complete.still_path, overview: complete.overview });
    await db.run('UPDATE episode_metadata_missing SET last_attempt = ?', [new Date(Date.now() - 4 * 86400_000).toISOString()]);

    await scan();

    expect(asked()).toEqual(['/tv/33/season/1/episode/1']);
    expect(await readEpisode('The Dread', 3, 1)).toMatchObject({ overview: 'What happens', season_number: 3 });
  });

  it('an entry TMDB removed changes nothing, and the other shows are still asked about', async () => {
    entry(50, 'Another', { 1: story(50, 1, 1, [9]) }, { status: 'Returning Series' });
    tmdb[33].status = 'Returning Series';
    await addShow('A Dread', { 1: 2, 2: 2, 3: 2 }, config);
    await addShow('Z Show', { 1: 1 }, { tmdb_id: 50 });
    await settle();
    await daysPass(2);
    const before = await details('A Dread');
    delete tmdb[33];
    tmdb[50].seasons[1].people.push(10);

    expect((await scan()).error).toBe(null);

    expect(asked()).toContain('/tv/33');
    expect(await details('A Dread')).toEqual(before);
    expect(await readEpisode('A Dread', 3, 1)).toMatchObject({ name: 'Series 33 S1E1' });
    expect((await details('Z Show')).cast).toHaveLength(2);
  });
});

describe('a show matched to its newest story', () => {
  // The folder's first season got the newest story's episodes, and the others nothing.
  beforeEach(async () => {
    entry(101, 'FIRST - Fiend: The First Story', { 1: story(101, 1, 2, [1], 'Miniseries') });
    entry(303, 'Fiend: The Second Story', { 1: story(303, 1, 2, [3], 'Miniseries') });
    await addShow('Fiend', { 1: 2, 2: 2 }, { tmdb_id: 303, tmdb_id_source: 'sonarr' });
    await settle();
    expect(await readEpisode('Fiend', 1, 1)).toMatchObject({ name: 'Series 303 S1E1' });
  });
  const links = { 1: { tmdb_id: 101, season: 1 }, 2: { tmdb_id: 303, season: 1 } };

  it('is put right in one scan once its seasons are linked', async () => {
    await edit('Fiend', { tmdb_id: 303, tmdb_id_source: 'sonarr', metadata: { name: 'Fiend' }, seasons: links }, 5);

    expect((await scan()).error).toBe(null);

    expect(generate).toHaveBeenCalledWith(expect.objectContaining({ fullScan: true }));
    const show = await details('Fiend');
    expect(show).toMatchObject({ id: 303, name: 'Fiend', number_of_seasons: 2, number_of_episodes: 4 });
    expect(show.seasons.map((s) => s.name)).toEqual(['The First Story', 'The Second Story']);
    expect(show.cast.map((p) => p.id)).toEqual([1, 3]);
    expect(await readEpisode('Fiend', 1, 2)).toMatchObject({ name: 'Series 101 S1E2', season_number: 1 });
    expect(await readEpisode('Fiend', 2, 2)).toMatchObject({ name: 'Series 303 S1E2', season_number: 2 });
    expect(await fs.readFile(getEpisodeThumbnailPath(seasonDir('Fiend', 1), 1), 'utf8')).toContain('/101-1-1.jpg');
  });

  it('is left as it was by a link that says nothing usable, and holds up no other show', async () => {
    entry(50, 'Another', { 1: story(50, 1, 1, [9]) });
    const before = await details('Fiend');
    await edit('Fiend', { tmdb_id: 303, seasons: { ...links, 1: { tmdb_id: 101 } } }, 5);
    await addShow('Z Show', { 1: 1 }, { tmdb_id: 50 });

    expect((await scan()).error).toBe(null);

    expect(await details('Fiend')).toEqual(before);
    expect(await readEpisode('Fiend', 1, 1)).toMatchObject({ name: 'Series 303 S1E1' });
    expect(asked().every((path) => path.startsWith('/tv/50'))).toBe(true);
    expect((await details('Z Show')).name).toBe('Another');
  });

  it('is left as it was by a link to an entry TMDB does not have', async () => {
    const before = await details('Fiend');
    await edit('Fiend', { tmdb_id: 303, seasons: { ...links, 1: { tmdb_id: 999, season: 1 } } }, 5);
    await scan();
    expect(await details('Fiend')).toEqual(before);
    expect(await readEpisode('Fiend', 1, 1)).toMatchObject({ name: 'Series 303 S1E1' });
  });
});

describe('a show whose second season is in another show\'s folder', () => {
  const links = { 2: { tmdb_id: 33, season: 1, name: 'Again', folder: 'Tides Again' } };
  /** What /media/tv publishes, as app.mjs builds it. */
  const published = async () => buildPayloadMap(placeSeasonFolders(await sqliteDb.getTVShows()).shows, buildTvPayloadEntry);
  const videoUrls = (body) => JSON.stringify(body).match(/"videoURL":"[^"]*"/g).sort();
  const ids = (body) => [...JSON.stringify(body).matchAll(/"id":"(mid:[^"]*:s\d+e\d+)"/g)].map(([, id]) => id).sort();

  beforeEach(async () => {
    entry(10, 'Tides', { 1: story(10, 1, 2, [1, 2]) });
    entry(33, 'Tides Again', { 1: story(33, 1, 2, [4], 'Miniseries') });
    await addShow('Tides', { 1: 2 }, { tmdb_id: 10 });
    await addShow('Tides Again', { 1: 2 }, { tmdb_id: 33 });
    await settle();
  });

  it('is one show, with the same files and ids as the two had', async () => {
    const before = await published();
    expect(Object.keys(before)).toEqual(['Tides', 'Tides Again']);
    await edit('Tides', { tmdb_id: 10, seasons: links }, 5);
    expect((await scan()).error).toBe(null);

    const after = await published();
    expect(Object.keys(after)).toEqual(['Tides']);
    expect(Object.keys(after.Tides.seasons)).toEqual(['Season 1', 'Season 2']);
    expect(after.Tides.seasons['Season 2']).toMatchObject({ seasonNumber: 2, episodes: { S02E01: {}, S02E02: {} } });
    expect(videoUrls(after)).toEqual(videoUrls(before));
    expect(ids(after)).toEqual(ids(before));
    expect(ids(after)).toHaveLength(4);
  });

  it('has the season in its details, without a folder or a file for it', async () => {
    await edit('Tides', { tmdb_id: 10, seasons: links }, 5);
    await scan();
    const show = await details('Tides');
    expect(show).toMatchObject({ number_of_seasons: 2, number_of_episodes: 4 });
    expect(show.seasons.map((s) => [s.season_number, s.name])).toEqual([[1, 'Season 1'], [2, 'Again']]);
    expect(show.cast.map((p) => p.id)).toEqual([1, 4, 2]);
    expect(await fs.readdir(join(TV, 'Tides'))).not.toContain('Season 2');
  });

  it('leaves the other folder to its own scans: nothing about it is asked for or written again', async () => {
    const before = await details('Tides Again');
    const episode = await readEpisode('Tides Again', 1, 1);
    await edit('Tides', { tmdb_id: 10, seasons: links }, 5);
    await scan();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate).toHaveBeenCalledWith(expect.objectContaining({ showName: 'Tides' }));
    await addShow('Tides', { 1: 2 }, { tmdb_id: 10, seasons: links }); // the edit wiped the art, and no download here brings it back
    await settle();
    expect((await scan()).reprocessed).toBe(0);
    expect(asked()).toEqual([]);
    expect(await details('Tides Again')).toEqual(before);
    expect(await readEpisode('Tides Again', 1, 1)).toEqual(episode);
  });

  it('is found by the address it is published under, and by its old one', async () => {
    await edit('Tides', { tmdb_id: 10, seasons: links }, 5);
    await scan();
    expect(await locateSeason('Tides', '2')).toEqual({ showName: 'Tides Again', season: '1' });
    expect(await locateSeason('Tides', '02')).toEqual({ showName: 'Tides Again', season: '1' });
    expect(await locateSeason('Tides', '1')).toEqual({ showName: 'Tides', season: '1' });
    expect(await locateSeason('Tides Again', '1')).toEqual({ showName: 'Tides Again', season: '1' });
    expect(await locateSeason('Tides', '3')).toEqual({ showName: 'Tides', season: '3' });
    expect(await locateSeason('No Such Show', '1')).toEqual({ showName: 'No Such Show', season: '1' });

    const req = { params: { showName: 'Tides', season: '2', episode: '1' } };
    const next = jest.fn();
    await inSeasonFolder(req, {}, next);
    expect(req.params).toEqual({ showName: 'Tides Again', season: '1', episode: '1' });
    expect(next).toHaveBeenCalledWith();
  });

  it('is the show\'s own when its folder has that season too', async () => {
    await addShow('Tides', { 2: 1 }, { tmdb_id: 10, seasons: links });
    await edit('Tides', { tmdb_id: 10, seasons: links }, 5);
    await scan();
    expect(Object.keys(await published())).toEqual(['Tides', 'Tides Again']);
    expect(await locateSeason('Tides', '2')).toEqual({ showName: 'Tides', season: '2' });
  });

  it('both shows are back, as they were, when the link is taken out', async () => {
    const before = await published();
    await edit('Tides', { tmdb_id: 10, seasons: links }, 5);
    await scan();
    await edit('Tides', { tmdb_id: 10 }, 10);
    await scan();
    const after = await published();
    expect(Object.keys(after)).toEqual(['Tides', 'Tides Again']);
    expect(after['Tides Again']).toEqual(before['Tides Again']);
    expect(ids(after)).toEqual(ids(before));
    expect(await locateSeason('Tides', '2')).toEqual({ showName: 'Tides', season: '2' });
  });

  it('a config that cannot be read does not take the show apart', async () => {
    await edit('Tides', { tmdb_id: 10, seasons: links }, 5);
    await scan();
    await fs.writeFile(configFile('Tides'), '{ "tmdb_id": 10, "seasons": {');
    const time = new Date(Date.now() + 10_000);
    await fs.utimes(configFile('Tides'), time, time);
    expect((await scan()).error).toBe(null);
    expect(Object.keys(await published())).toEqual(['Tides']);
  });

  it('the other show is back when this one is gone from the library', async () => {
    await edit('Tides', { tmdb_id: 10, seasons: links }, 5);
    await scan();
    await fs.rm(join(TV, 'Tides'), { recursive: true, force: true });
    await scan();
    expect(Object.keys(await published())).toEqual(['Tides Again']);
  });
});
