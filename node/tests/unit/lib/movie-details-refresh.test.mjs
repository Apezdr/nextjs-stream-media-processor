/**
 * lib/movieDetailsRefresh.mjs: when a film with nothing new on disk is compared
 * with TMDB again, and which films are left alone. What an answer does to
 * metadata.json is shared with shows (show-details-refresh.test.mjs).
 *
 * TMDB is mocked; the files, tmdb.config rules and overrides are the real ones.
 */

import { describe, it, expect, jest, beforeEach, afterAll } from '@jest/globals';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID } from 'crypto';

const fetchComprehensiveMediaDetails = jest.fn();
jest.unstable_mockModule('../../../utils/tmdb.mjs', () => ({ fetchComprehensiveMediaDetails }));

const { isMovieDetailsRefreshDue, refreshMovieDetails } = await import('../../../lib/movieDetailsRefresh.mjs');

const NOW = new Date('2026-06-15T12:00:00.000Z');
const daysAgo = (days) => new Date(NOW.getTime() - days * 86400_000).toISOString();
const checked = (days) => ({ lastAttempt: daysAgo(days), checkedAt: daysAgo(days) });

describe('isMovieDetailsRefreshDue', () => {
  it.each([
    // Its file may have been written from a reply up to 60 days old.
    ['never compared, though its file was written today', { release_date: '1999-01-01', last_updated: daysAgo(0) }, null, true],

    ['89 days old, compared this morning', { release_date: daysAgo(89) }, checked(0.5), false],
    ['89 days old, compared yesterday', { release_date: daysAgo(89) }, checked(1), true],
    ['not released yet, compared yesterday', { release_date: daysAgo(-30) }, checked(1), true],

    ['90 days old, compared six days ago', { release_date: daysAgo(90) }, checked(6), false],
    ['90 days old, compared a week ago', { release_date: daysAgo(90) }, checked(7), true],
    ['364 days old, compared a week ago', { release_date: daysAgo(364) }, checked(7), true],

    ['a year old, compared 59 days ago', { release_date: daysAgo(365) }, checked(59), false],
    ['a year old, compared 60 days ago', { release_date: daysAgo(365) }, checked(60), true],
    ['no release date, compared 59 days ago', { release_date: '' }, checked(59), false],
    ['no release date, compared 60 days ago', { release_date: '' }, checked(60), true],

    ['due, but an attempt failed today', { release_date: '1999-01-01' }, { lastAttempt: daysAgo(0.5), checkedAt: daysAgo(70) }, false],
    ['due, and the failed attempt was yesterday', { release_date: '1999-01-01' }, { lastAttempt: daysAgo(1), checkedAt: daysAgo(70) }, true],
    ['never answered, last tried yesterday', { release_date: '1999-01-01' }, { lastAttempt: daysAgo(1), checkedAt: null }, true],
  ])('%s', (_label, details, check, expected) => {
    expect(isMovieDetailsRefreshDue({ details, check, now: NOW })).toBe(expected);
  });
});

describe('refreshMovieDetails', () => {
  const root = join(tmpdir(), `movie-details-refresh-${randomUUID()}`);
  let moviePath;

  const person = (id) => ({ id, name: `Person ${id}`, character: 'Someone', order: id });
  const stored = { id: 7, title: 'Film', release_date: '1999-01-01', last_updated: daysAgo(1), popularity: 3, cast: [person(1), person(2)] };
  const answer = (changes = {}) => ({ ...stored, _cached: true, last_updated: NOW.toISOString(), popularity: 9, ...changes });

  const file = (name) => join(moviePath, name);
  const readDetails = async () => JSON.parse(await fs.readFile(file('metadata.json'), 'utf8'));
  const writeConfig = (config) => fs.writeFile(file('tmdb.config'), JSON.stringify(config));
  const refresh = (opts = {}) =>
    refreshMovieDetails({ movieName: 'Film (1999)', moviePath, metadata: JSON.stringify(stored), now: NOW, ...opts });
  const setTime = (name, date) => fs.utimes(file(name), date, date);

  beforeEach(async () => {
    fetchComprehensiveMediaDetails.mockReset().mockResolvedValue(answer());
    moviePath = join(root, randomUUID());
    await fs.mkdir(moviePath, { recursive: true });
    await writeConfig({ tmdb_id: 7 });
    await fs.writeFile(file('metadata.json'), JSON.stringify(stored));
    await setTime('tmdb.config', new Date('2026-01-01'));
    await setTime('metadata.json', new Date('2026-01-02'));
  });
  afterAll(() => fs.rm(root, { recursive: true, force: true }));

  it('writes the file when TMDB lists more people, overrides kept, asking for a reply that is not a stored one', async () => {
    await writeConfig({ tmdb_id: 7, metadata: { title: 'My Title' } });
    await setTime('tmdb.config', new Date('2026-01-01'));
    fetchComprehensiveMediaDetails.mockResolvedValue(answer({ cast: [person(1), person(2), person(3)] }));

    const outcome = await refresh();

    expect(fetchComprehensiveMediaDetails).toHaveBeenCalledWith('Film (1999)', 'movie', 7, false, { maxAgeHours: 0, seasonLinks: [] });
    expect(outcome).toMatchObject({ attempted: true, answered: true, changed: true });
    expect(JSON.parse(outcome.pristineMetadata)).toMatchObject({ title: 'Film', cast: { length: 3 } });
    expect(await readDetails()).toMatchObject({ title: 'My Title', cast: { length: 3 } });
  });

  it('writes nothing when only the daily figures moved', async () => {
    const before = await fs.stat(file('metadata.json'));
    expect(await refresh()).toEqual({ attempted: true, answered: true, changed: false, pristineMetadata: null });
    expect((await fs.stat(file('metadata.json'))).mtimeMs).toBe(before.mtimeMs);
  });

  it('the same crew in another sequence is no difference; another member or job is, and so is the cast in another sequence', async () => {
    const member = (id, job) => ({ id, name: `Person ${id}`, job });
    const crew = [member(1, 'Director'), member(2, 'Producer'), member(1, 'Writer')];
    await fs.writeFile(file('metadata.json'), JSON.stringify({ ...stored, crew }));
    const changedBy = async (changes) => {
      fetchComprehensiveMediaDetails.mockResolvedValue(answer({ crew, ...changes }));
      return (await refresh({ metadata: JSON.stringify({ ...stored, crew }) })).changed;
    };

    expect(await changedBy({ crew: [crew[2], crew[1], crew[0]] })).toBe(false);
    expect(await changedBy({ crew: [crew[0], crew[1], member(3, 'Writer')] })).toBe(true);
    expect(await changedBy({ crew: [crew[0], crew[1], member(1, 'Editor')] })).toBe(true);
    expect(await changedBy({ cast: [person(2), person(1)] })).toBe(true);
  });

  it('a film TMDB removed keeps its file, and TMDB did answer', async () => {
    fetchComprehensiveMediaDetails.mockRejectedValue(Object.assign(new Error('TMDB API request failed'), { status: 404 }));
    expect(await refresh()).toMatchObject({ attempted: true, answered: true, changed: false });
    expect(await readDetails()).toEqual(stored);
  });

  it('a failed request keeps the file, and is no answer', async () => {
    fetchComprehensiveMediaDetails.mockRejectedValue(Object.assign(new Error('TMDB is down'), { status: 503 }));
    expect(await refresh()).toMatchObject({ attempted: true, answered: false, changed: false });
    expect(await readDetails()).toEqual(stored);
  });

  it.each([
    ['is frozen', () => writeConfig({ tmdb_id: 7, update_metadata: false })],
    ['has no TMDB id pinned', () => writeConfig({})],
    ['has a tmdb.config edited since its file was written', () => setTime('tmdb.config', new Date('2026-01-03'))],
    ['lost its file', () => fs.rm(file('metadata.json'))],
  ])('does not ask about a film that %s', async (label, change) => {
    await change();
    if (label !== 'has a tmdb.config edited since its file was written') await setTime('tmdb.config', new Date('2026-01-01'));
    expect(await refresh()).toMatchObject({ attempted: false, changed: false });
    expect(fetchComprehensiveMediaDetails).not.toHaveBeenCalled();
  });

  it.each([
    ['no stored details', { metadata: null }],
    ['a stand-in for a file that did not parse', { metadata: JSON.stringify({ _stat: { mtimeMs: 1, size: 2 } }) }],
    ['a comparison last week', { check: checked(7) }],
  ])('does not ask about a film with %s', async (_label, opts) => {
    expect(await refresh(opts)).toMatchObject({ attempted: false, changed: false });
    expect(fetchComprehensiveMediaDetails).not.toHaveBeenCalled();
  });
});
