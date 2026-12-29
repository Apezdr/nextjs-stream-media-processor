/**
 * lib/showDetailsRefresh.mjs: when a show with nothing new on disk is asked
 * about again, and what a changed or unchanged answer does to metadata.json.
 *
 * TMDB is mocked; the file, tmdb.config rules and overrides are the real ones.
 */

import { describe, it, expect, jest, beforeEach, afterAll } from '@jest/globals';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID } from 'crypto';

const fetchComprehensiveMediaDetails = jest.fn();
jest.unstable_mockModule('../../../utils/tmdb.mjs', () => ({ fetchComprehensiveMediaDetails }));
const warn = jest.fn();
jest.unstable_mockModule('../../../lib/logger.mjs', () => ({
  createCategoryLogger: () => ({ warn, info: jest.fn(), debug: jest.fn(), error: jest.fn() }),
}));

const { isShowDetailsRefreshDue, refreshShowDetails } = await import('../../../lib/showDetailsRefresh.mjs');

const NOW = new Date('2026-06-15T12:00:00.000Z');
const daysAgo = (days) => new Date(NOW.getTime() - days * 86400_000).toISOString();

describe('isShowDetailsRefreshDue', () => {
  const due = (details, check) => isShowDetailsRefreshDue({ details, check, now: NOW });

  it.each([
    ['running, last fetched two days ago', { status: 'Returning Series', last_updated: daysAgo(2) }, null, true],
    ['running, fetched by the generator today', { status: 'Returning Series', last_updated: daysAgo(0.5) }, null, false],
    ['running, checked today and found unchanged', { status: 'Returning Series', last_updated: daysAgo(40) }, { lastAttempt: daysAgo(0.5), checkedAt: daysAgo(0.5) }, false],
    ['running, checked two days ago', { status: 'Returning Series', last_updated: daysAgo(40) }, { lastAttempt: daysAgo(2), checkedAt: daysAgo(2) }, true],
    ['running, nothing says when it was last fetched', { status: 'Returning Series' }, null, true],
    ['running, not aired yet', { status: 'In Production', last_air_date: null, last_updated: daysAgo(2) }, null, true],
    ['running, an attempt failed today', { status: 'Returning Series', last_updated: daysAgo(40) }, { lastAttempt: daysAgo(0.5), checkedAt: null }, false],
    ['running, an attempt failed two days ago', { status: 'Returning Series', last_updated: daysAgo(40) }, { lastAttempt: daysAgo(2), checkedAt: null }, true],

    ['ended last month', { status: 'Ended', last_air_date: daysAgo(30), last_updated: daysAgo(2) }, null, true],
    ['canceled last month', { status: 'Canceled', last_air_date: daysAgo(30), last_updated: daysAgo(2) }, null, true],
    ['ended years ago and fetched since', { status: 'Ended', last_air_date: daysAgo(3000), last_updated: daysAgo(400) }, null, false],
    // A 90-day cutoff counted from today would never look at this one again.
    ['ended 91 days ago, last looked at a week after its end', { status: 'Ended', last_air_date: daysAgo(91), last_updated: daysAgo(84) }, null, true],
    ['the same, once it has had its last look', { status: 'Ended', last_air_date: daysAgo(93), last_updated: daysAgo(84) }, { lastAttempt: daysAgo(2), checkedAt: daysAgo(2) }, false],
    ['the same, when that last look failed', { status: 'Ended', last_air_date: daysAgo(93), last_updated: daysAgo(84) }, { lastAttempt: daysAgo(2), checkedAt: daysAgo(85) }, true],
    ['ended, with no date to count from', { status: 'Ended', last_air_date: null, last_updated: daysAgo(400) }, null, false],
  ])('%s', (_label, details, check, expected) => {
    expect(due(details, check)).toBe(expected);
  });
});

describe('refreshShowDetails', () => {
  const root = join(tmpdir(), `show-details-refresh-${randomUUID()}`);
  let showPath;

  const person = (id) => ({ id, name: `Person ${id}`, roles: [{ character: 'Someone', episode_count: 1 }] });
  const stored = {
    id: 7, name: 'Show', status: 'Returning Series', last_updated: daysAgo(30),
    popularity: 10.5, vote_average: 8.1, vote_count: 100,
    last_episode_to_air: { id: 1, name: 'Finale', vote_average: 7, vote_count: 3 },
    cast: [person(1), person(2)],
  };
  // As fetchComprehensiveMediaDetails returns it: stamped now, with cache fields.
  const answer = (changes = {}) => ({ ...stored, _cached: true, _notModified: true, last_updated: NOW.toISOString(), ...changes });

  const file = () => join(showPath, 'metadata.json');
  const readFile = async () => JSON.parse(await fs.readFile(file(), 'utf8'));
  const refresh = (opts = {}) =>
    refreshShowDetails({ showName: 'Show', showPath, tmdbConfig: { tmdb_id: 7 }, metadata: JSON.stringify(stored), now: NOW, ...opts });

  beforeEach(async () => {
    fetchComprehensiveMediaDetails.mockReset();
    showPath = join(root, randomUUID());
    await fs.mkdir(showPath, { recursive: true });
    await fs.writeFile(file(), JSON.stringify(stored));
  });
  afterAll(() => fs.rm(root, { recursive: true, force: true }));

  it('writes the file when TMDB lists more people, asking for a reply that is not a stored one', async () => {
    fetchComprehensiveMediaDetails.mockResolvedValue(answer({ cast: [person(1), person(2), person(3)] }));

    const outcome = await refresh();

    expect(fetchComprehensiveMediaDetails).toHaveBeenCalledWith('Show', 'tv', 7, false, { maxAgeHours: 0, seasonLinks: [] });
    expect(outcome).toMatchObject({ attempted: true, answered: true, changed: true });
    expect(JSON.parse(outcome.pristineMetadata).cast).toHaveLength(3);
    const written = await readFile();
    expect(written.cast.map((p) => p.id)).toEqual([1, 2, 3]);
    expect(Object.keys(written).filter((key) => key.startsWith('_'))).toEqual([]);
  });

  it('asks for the show with the seasons other entries describe', async () => {
    fetchComprehensiveMediaDetails.mockResolvedValue(answer());
    await refresh({ tmdbConfig: { tmdb_id: 7, seasons: { 3: { tmdb_id: 33, season: 1 } } } });
    expect(fetchComprehensiveMediaDetails).toHaveBeenCalledWith('Show', 'tv', 7, false, {
      maxAgeHours: 0, seasonLinks: [{ seasonNumber: 3, tmdbId: 33, tmdbSeason: 1 }],
    });
  });

  it('leaves the file alone when only the figures that drift daily moved', async () => {
    const before = await fs.stat(file());
    fetchComprehensiveMediaDetails.mockResolvedValue(answer({
      popularity: 99, vote_average: 8.2, vote_count: 140,
      last_episode_to_air: { name: 'Finale', id: 1, vote_count: 9, vote_average: 6.5 },
    }));

    expect(await refresh()).toEqual({ attempted: true, answered: true, changed: false, pristineMetadata: null });

    expect((await fs.stat(file())).mtimeMs).toBe(before.mtimeMs);
    expect(await readFile()).toEqual(stored);
  });

  it('keeps the overrides in tmdb.config, and a change they cover is no change', async () => {
    const tmdbConfig = { tmdb_id: 7, metadata: { name: 'My Name', cast: stored.cast } };
    const metadata = JSON.stringify({ ...stored, name: 'My Name' });

    fetchComprehensiveMediaDetails.mockResolvedValue(answer({ cast: [person(9)] }));
    expect(await refresh({ tmdbConfig, metadata })).toMatchObject({ answered: true, changed: false });

    fetchComprehensiveMediaDetails.mockResolvedValue(answer({ cast: [person(9)], status: 'Ended' }));
    const outcome = await refresh({ tmdbConfig, metadata });
    expect(outcome.changed).toBe(true);
    expect(await readFile()).toMatchObject({ name: 'My Name', status: 'Ended', cast: stored.cast });
    // The raw payload is what TMDB said, before the overrides (G-5).
    expect(JSON.parse(outcome.pristineMetadata)).toMatchObject({ name: 'Show', cast: [{ id: 9 }] });
  });

  it('a failed request leaves the file alone and says so', async () => {
    fetchComprehensiveMediaDetails.mockRejectedValue(new Error('TMDB is down'));
    expect(await refresh()).toMatchObject({ attempted: true, answered: false, changed: false });
    expect(await readFile()).toEqual(stored);
  });

  it('a show TMDB removed keeps its file, and TMDB did answer', async () => {
    fetchComprehensiveMediaDetails.mockRejectedValue(Object.assign(new Error('TMDB API request failed'), { status: 404 }));
    expect(await refresh()).toMatchObject({ attempted: true, answered: true, changed: false });
    expect(await readFile()).toEqual(stored);
  });

  it('the entry a linked season came from is named when that is the one removed', async () => {
    const gone = Object.assign(new Error('gone'), { status: 404, entry: '33 season 1' });
    fetchComprehensiveMediaDetails.mockRejectedValue(gone);
    expect(await refresh()).toMatchObject({ answered: true, changed: false });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('(33 season 1)'), expect.anything());
  });

  it.each([
    ['is frozen', { tmdbConfig: { tmdb_id: 7, update_metadata: false } }],
    ['has no TMDB id pinned', { tmdbConfig: {} }],
    ['has no metadata.json', { metadata: '' }],
    ['has one that does not parse', { metadata: JSON.stringify({ _stat: { mtimeMs: 1, size: 2 } }) }],
    ['was checked today', { check: { lastAttempt: daysAgo(0.2), checkedAt: daysAgo(0.2) } }],
  ])('does not ask about a show that %s', async (_label, opts) => {
    expect(await refresh(opts)).toMatchObject({ attempted: false, changed: false });
    expect(fetchComprehensiveMediaDetails).not.toHaveBeenCalled();
  });
});
