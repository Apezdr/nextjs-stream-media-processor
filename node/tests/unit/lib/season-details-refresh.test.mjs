/**
 * lib/seasonDetailsRefresh.mjs: which seasons are asked about, which episodes
 * of one are fetched, and what is written. TMDB and the picture download are
 * mocked; the files are real.
 */

import { describe, it, expect, jest, beforeEach, afterAll } from '@jest/globals';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID } from 'crypto';

const getSeasonDetails = jest.fn();
const getEpisodeDetails = jest.fn();
const downloadEpisodeThumbnail = jest.fn();
jest.unstable_mockModule('../../../utils/tmdb.mjs', () => ({
  getSeasonDetails, getEpisodeDetails, fetchComprehensiveMediaDetails: jest.fn(),
}));
jest.unstable_mockModule('../../../utils/imageDownloader.mjs', () => ({ downloadEpisodeThumbnail }));

const { dueSeasons, refreshEpisode, refreshDueSeasons } = await import('../../../lib/seasonDetailsRefresh.mjs');
const { getEpisodeMetadataPath, getEpisodeThumbnailPath } = await import('../../../utils/fileUtils.mjs');

const root = join(tmpdir(), `season-details-${randomUUID()}`);
let seasonPath;

/** An episode as its own page has it; the season list adds `show_id`. */
const page = (episodeNumber, changes = {}) => ({
  id: 100 + episodeNumber, episode_number: episodeNumber, season_number: 1, name: `Title ${episodeNumber}`,
  overview: 'What happens', still_path: '/still.jpg', runtime: 50, vote_average: 7, vote_count: 10,
  guest_stars: [{ id: 1, name: 'First Guest', character: 'A', credit_id: 'c1', popularity: 3 }], crew: [], ...changes,
});
const listed = (...args) => ({ ...page(...args), show_id: 7 });
const twoGuests = { guest_stars: [...page(1).guest_stars, { id: 2, name: 'Second Guest', character: 'B', credit_id: 'c2' }] };

const store = (episode) => fs.writeFile(getEpisodeMetadataPath(seasonPath, episode.episode_number), JSON.stringify({ ...episode, last_updated: '2020-01-01' }));
const storePicture = (episodeNumber) => fs.writeFile(getEpisodeThumbnailPath(seasonPath, episodeNumber), 'picture');
const readStored = async (episodeNumber) => JSON.parse(await fs.readFile(getEpisodeMetadataPath(seasonPath, episodeNumber), 'utf8'));
const refresh = (entry) => refreshEpisode({ source: { tmdbId: 7, tmdbSeason: 1 }, seasonNumber: 1, episodeNumber: entry.episode_number, seasonPath, listed: entry, showName: 'Show' });

beforeEach(async () => {
  jest.resetAllMocks();
  downloadEpisodeThumbnail.mockResolvedValue({ success: true, outcome: 'downloaded' });
  seasonPath = join(root, randomUUID());
  await fs.mkdir(seasonPath, { recursive: true });
});
afterAll(() => fs.rm(root, { recursive: true, force: true }));

describe('dueSeasons', () => {
  const now = new Date('2026-12-28T12:00:00Z');
  const ago = (days) => new Date(now - days * 86400_000).toISOString();
  const looked = (days) => ({ lastAttempt: ago(days), checkedAt: ago(days) });
  const seasons = [1, 2, 3].map((seasonNumber) => ({ seasonNumber }));
  const due = (details, checks) => dueSeasons({ details, seasons, checks: new Map(checks), now }).map((s) => s.seasonNumber);
  const running = { status: 'Returning Series', last_air_date: '2026-12-20' };

  it('asks about every season once, the newest first', () => {
    expect(due(running, [])).toEqual([3, 2, 1]);
    expect(due({ status: 'Ended', last_air_date: '2001-01-01' }, [])).toEqual([3, 2, 1]);
  });

  it.each([
    ['a running show: its newest season daily, the others not', running, [3]],
    ['one that ended 89 days ago: the same', { status: 'Ended', last_air_date: ago(89) }, [3]],
    ['one that ended 91 days ago: none', { status: 'Ended', last_air_date: ago(91) }, []],
    ['one that is over, with no date: none', { status: 'Canceled' }, []],
  ])('%s', (_, details, expected) => {
    expect(due(details, [[1, looked(2)], [2, looked(2)], [3, looked(2)]])).toEqual(expected);
  });

  it('waits a day for the newest and 60 days for the others', () => {
    expect(due(running, [[1, looked(59)], [2, looked(61)], [3, looked(0.9)]])).toEqual([2]);
  });

  it('a failed attempt waits a day, whatever season it was', () => {
    const failed = (days) => ({ lastAttempt: ago(days), checkedAt: null });
    expect(due(running, [[1, failed(0.9)], [2, failed(1.1)], [3, failed(0.9)]])).toEqual([2]);
  });
});

describe('refreshEpisode', () => {
  it('leaves an episode alone that says what the list says', async () => {
    await store(page(1));
    await storePicture(1);
    expect(await refresh(listed(1))).toEqual({ updated: false, picture: null });
    expect(getEpisodeDetails).not.toHaveBeenCalled();
    expect((await readStored(1)).last_updated).toBe('2020-01-01');
  });

  it('new votes and popularity, or another picture for one on disk, are no difference', async () => {
    await store(page(1));
    await storePicture(1);
    const guest_stars = [{ ...page(1).guest_stars[0], popularity: 9 }];
    await refresh(listed(1, { vote_average: 8, vote_count: 11, still_path: '/other.jpg', guest_stars }));
    expect(getEpisodeDetails).not.toHaveBeenCalled();
    expect(downloadEpisodeThumbnail).not.toHaveBeenCalled();
  });

  it('people renumbered in the same sequence are no difference; another sequence is', async () => {
    const [first] = page(1).guest_stars;
    const second = { ...first, id: 2, credit_id: 'c2' };
    const numbered = (people, from) => ({ guest_stars: people.map((person, i) => ({ ...person, order: from + i })) });
    await store(page(1, numbered([first, second], 500)));
    await storePicture(1);
    await refresh(listed(1, numbered([first, second], 501)));
    expect(getEpisodeDetails).not.toHaveBeenCalled();

    getEpisodeDetails.mockResolvedValue(page(1, numbered([second, first], 500)));
    expect((await refresh(listed(1, numbered([second, first], 500)))).updated).toBe(true);
  });

  it.each([
    ['a guest star', twoGuests],
    ['a photo of one', { guest_stars: [{ ...page(1).guest_stars[0], profile_path: '/face.jpg' }] }],
    ['a description', { overview: 'A better one' }],
    ['a length', { runtime: 51 }],
  ])('fetches and writes one that gained %s, past the stored reply', async (_, changes) => {
    await store(page(1));
    await storePicture(1);
    getEpisodeDetails.mockResolvedValue({ ...page(1, changes), _notModified: true });
    expect(await refresh(listed(1, changes))).toEqual({ updated: true, picture: null });
    expect(getEpisodeDetails).toHaveBeenCalledWith(7, 1, 1, { forceRefresh: true });
    const { last_updated, ...written } = await readStored(1);
    expect(written).toEqual(page(1, changes));
    expect(last_updated).not.toBe('2020-01-01');
  });

  it('writes nothing when the page still says what is stored, list or no list', async () => {
    await store(page(1));
    await storePicture(1);
    getEpisodeDetails.mockResolvedValue(page(1, { vote_count: 99 }));
    expect((await refresh(listed(1, twoGuests))).updated).toBe(false);
    expect((await readStored(1)).vote_count).toBe(10);
  });

  it('fetches only the picture when only that is missing', async () => {
    await store(page(1));
    expect((await refresh(listed(1))).updated).toBe(false);
    expect(getEpisodeDetails).not.toHaveBeenCalled();
    expect(downloadEpisodeThumbnail).toHaveBeenCalledWith('https://image.tmdb.org/t/p/original/still.jpg', seasonPath, 1, expect.any(Object));
  });

  it('takes the new address when the picture is missing and TMDB has moved it', async () => {
    await store(page(1));
    getEpisodeDetails.mockResolvedValue(page(1, { still_path: '/new.jpg' }));
    expect((await refresh(listed(1, { still_path: '/new.jpg' }))).updated).toBe(true);
    expect(downloadEpisodeThumbnail).toHaveBeenCalledWith('https://image.tmdb.org/t/p/original/new.jpg', seasonPath, 1, expect.any(Object));
  });

  it.each([
    ['missing', null],
    ['unreadable', '{"name": '],
  ])('writes a file that is %s', async (_, content) => {
    if (content) await fs.writeFile(getEpisodeMetadataPath(seasonPath, 1), content);
    getEpisodeDetails.mockResolvedValue(page(1, { still_path: null }));
    expect(await refresh(listed(1, { still_path: null }))).toEqual({ updated: true, picture: null });
    expect((await readStored(1)).name).toBe('Title 1');
  });
});

describe('refreshDueSeasons', () => {
  const ask = (changes = {}) => refreshDueSeasons({
    showName: 'Show', tmdbConfig: { tmdb_id: 7 }, metadata: JSON.stringify({ id: 7, status: 'Returning Series' }),
    seasons: [1, 2, 3].map((seasonNumber) => ({ seasonNumber, seasonPath, episodeNumbers: [1, 2, 9] })), limit: 10, ...changes,
  });
  const upToDate = async () => { for (const n of [1, 2]) { await store(page(n)); await storePicture(n); } };

  it('counts what was written, and passes over an episode TMDB does not list', async () => {
    const inSeason2 = { season_number: 2 };
    for (const n of [1, 2]) { await store(page(n, inSeason2)); await storePicture(n); }
    getSeasonDetails.mockResolvedValue({ episodes: [listed(1, inSeason2), listed(2, { ...inSeason2, ...twoGuests })] });
    getEpisodeDetails.mockResolvedValue(page(2, { ...inSeason2, ...twoGuests }));
    expect(await ask({ seasons: [{ seasonNumber: 2, seasonPath, episodeNumbers: [1, 2, 9] }] }))
      .toEqual([{ seasonNumber: 2, answered: true, written: 1 }]);
    expect(getSeasonDetails).toHaveBeenCalledWith(7, 2, { maxAgeHours: 24 });
    expect(getEpisodeDetails).toHaveBeenCalledTimes(1);
  });

  it('a linked season is asked for where its link says, and its files carry our number', async () => {
    const tmdbConfig = { tmdb_id: 7, seasons: { 3: { tmdb_id: 33, season: 1 } } };
    getSeasonDetails.mockResolvedValue({ episodes: [listed(1), listed(2)] });
    getEpisodeDetails.mockImplementation(async (id, season, episode) => page(episode));

    expect(await ask({ tmdbConfig, limit: 1 })).toEqual([{ seasonNumber: 3, answered: true, written: 2 }]);
    expect(getSeasonDetails).toHaveBeenCalledWith(33, 1, { maxAgeHours: 24 });
    expect(getEpisodeDetails.mock.calls.map((call) => call.slice(0, 3))).toEqual([[33, 1, 1], [33, 1, 2]]);
    expect((await readStored(2)).season_number).toBe(3);

    // What was written is what the next check compares with.
    await storePicture(1);
    await storePicture(2);
    expect(await ask({ tmdbConfig, limit: 1 })).toEqual([{ seasonNumber: 3, answered: true, written: 0 }]);
    expect(getEpisodeDetails).toHaveBeenCalledTimes(2);
  });

  it('a season TMDB does not have is answered, with nothing to write', async () => {
    getSeasonDetails.mockRejectedValue(Object.assign(new Error('not found'), { status: 404 }));
    expect(await ask({ limit: 1 })).toEqual([{ seasonNumber: 3, answered: true, written: 0 }]);
  });

  it('stops at the first season TMDB does not answer for', async () => {
    getSeasonDetails.mockRejectedValue(new Error('TMDB is down'));
    expect(await ask()).toEqual([{ seasonNumber: 3, answered: false, written: 0 }]);
  });

  it('a season whose episode could not be fetched is not answered, and keeps what was written', async () => {
    await upToDate();
    getSeasonDetails.mockResolvedValue({ episodes: [listed(1, twoGuests), listed(2, twoGuests)] });
    getEpisodeDetails.mockResolvedValueOnce(page(1, twoGuests)).mockRejectedValueOnce(new Error('timeout'));
    expect(await ask()).toEqual([{ seasonNumber: 3, answered: false, written: 1 }]);
  });

  it('asks about no more seasons than it may', async () => {
    getSeasonDetails.mockResolvedValue({ episodes: [] });
    expect((await ask({ limit: 2 })).map((o) => o.seasonNumber)).toEqual([3, 2]);
  });

  it.each([
    ['a frozen show', { tmdbConfig: { tmdb_id: 7, update_metadata: false } }],
    ['a show with no id', { tmdbConfig: {} }],
    ['a show with no details yet', { metadata: '' }],
    ['details that hold only overrides', { metadata: '{"name":"Mine"}' }],
    ['a show with no numbered season', { seasons: [] }],
  ])('leaves %s alone', async (_, changes) => {
    expect(await ask(changes)).toEqual([]);
    expect(getSeasonDetails).not.toHaveBeenCalled();
  });
});
