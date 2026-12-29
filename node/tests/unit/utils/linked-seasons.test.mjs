/**
 * utils/linkedSeasons.mjs: one show's details out of several TMDB series.
 *
 * The two shapes in use: a show whose later season TMDB made a series of its
 * own, and one whose every season is a series, its own entry among them.
 */

import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import { addLinkedSeasons } from '../../../utils/linkedSeasons.mjs';

const classifyRole = (episodes) => (episodes >= 8 ? 'Season Regular' : episodes >= 3 ? 'Recurring' : 'Guest Star');
const actor = (id, episodes, character = `Role ${id}`) => ({
  id, name: `Actor ${id}`, character, roles: [{ character, episode_count: episodes }],
  total_episode_count: episodes, type: classifyRole(episodes),
});
const season = (season_number, name, episode_count, air_date, more = {}) => ({
  id: 9000 + season_number, season_number, name, episode_count, air_date, overview: `About ${name}`, poster_path: `/${name}.jpg`, ...more,
});
const episode = (season_number, episode_number, air_date) => ({ id: 1, season_number, episode_number, air_date, name: 'An Episode' });
const series = (id, name, seasons, more = {}) => ({
  id, name, seasons, overview: `The story of ${name}`, poster_path: `/series-${id}.jpg`, status: 'Ended', in_production: false,
  first_air_date: seasons[0]?.air_date, last_air_date: seasons.at(-1)?.air_date,
  last_episode_to_air: episode(seasons.at(-1)?.season_number, 1, seasons.at(-1)?.air_date), next_episode_to_air: null,
  created_by: [], genres: [], networks: [], vote_average: 8, vote_count: 100, ...more,
});

/** What TMDB has: series by id, and season casts by `id/season`. */
let known;
let casts;
const notFound = () => Object.assign(new Error('Request failed with status code 404'), { status: 404 });
const getSeries = jest.fn(async (id) => known[id] ?? Promise.reject(notFound()));
const getSeasonCast = jest.fn(async (id, number) => casts[`${id}/${number}`] ?? Promise.reject(notFound()));
const add = (show, links) => addLinkedSeasons(show, links, { getSeries, getSeasonCast, classifyRole });
const link = (seasonNumber, tmdbId, tmdbSeason = 1, name) => ({ seasonNumber, tmdbId, tmdbSeason, name });
const ids = (cast) => cast.map((member) => member.id);

beforeEach(() => jest.clearAllMocks());

describe('a show whose third season is a series of its own', () => {
  const show = {
    ...series(10, 'The Dread', [season(1, 'The Dread', 10, '2018-03-26'), season(2, 'Low Water', 10, '2019-08-12')], {
      status: 'Canceled', last_air_date: '2019-10-14', last_episode_to_air: episode(2, 10, '2019-10-14'),
      number_of_seasons: 2, number_of_episodes: 20,
      created_by: [{ id: 1, name: 'First' }], genres: [{ id: 5, name: 'Mystery' }, { id: 6, name: 'Drama' }], networks: [{ id: 8, name: 'One' }],
      vote_average: 7, vote_count: 300,
    }),
    logo_path: '/logo.png', trailer_url: 'https://trailer', rating: 'TV-MA',
    cast: [actor(1, 10), actor(2, 10), actor(3, 5), actor(4, 1)], recurring_cast: [actor(3, 5)],
  };
  beforeEach(() => {
    known = {
      33: series(33, 'The Dread: Salt and Ash', [season(1, 'Miniseries', 6, '2026-05-07')], {
        last_air_date: '2026-06-11', last_episode_to_air: episode(1, 6, '2026-06-11'),
        created_by: [{ id: 2, name: 'Second' }], genres: [{ id: 6, name: 'Drama' }, { id: 7, name: 'Horror' }], networks: [{ id: 9, name: 'Two' }], vote_average: 5, vote_count: 100,
      }),
    };
    casts = { '33/1': [actor(21, 6), actor(22, 6), actor(3, 3, 'Someone Else')] };
  });

  it('has that season after its own, under its story\'s name, and says where it came from', async () => {
    const { seasons } = await add(show, [link(3, 33)]);
    expect(seasons.map((s) => [s.season_number, s.name, s.episode_count])).toEqual([[1, 'The Dread', 10], [2, 'Low Water', 10], [3, 'Salt and Ash', 6]]);
    expect(seasons[2].source).toEqual({ tmdb_id: 33, season_number: 1 });
    expect(seasons.slice(0, 2)).toEqual(show.seasons);
  });

  it('counts, dates and credits the whole of it, and stays itself otherwise', async () => {
    const result = await add(show, [link(3, 33)]);
    expect(result).toMatchObject({
      id: 10, name: 'The Dread', overview: show.overview, poster_path: show.poster_path, logo_path: '/logo.png', trailer_url: 'https://trailer', rating: 'TV-MA',
      number_of_seasons: 3, number_of_episodes: 26, first_air_date: '2018-03-26', last_air_date: '2026-06-11',
      last_episode_to_air: { season_number: 3, episode_number: 6 }, next_episode_to_air: null,
      status: 'Ended', in_production: false, vote_average: 6.5, vote_count: 400,
    });
    expect(result.created_by.map((p) => p.name)).toEqual(['First', 'Second']);
    expect(result.genres.map((g) => g.name)).toEqual(['Mystery', 'Drama', 'Horror']);
    expect(result.networks.map((n) => n.name)).toEqual(['One', 'Two']);
  });

  it('lists both casts, each one\'s leads first, and a person of both once with all their roles', async () => {
    const { cast, recurring_cast } = await add(show, [link(3, 33)]);
    expect(ids(cast)).toEqual([1, 21, 2, 22, 3, 4]);
    expect(cast[4]).toMatchObject({ character: 'Role 3', total_episode_count: 8, type: 'Season Regular' });
    expect(cast[4].roles.map((r) => r.character)).toEqual(['Role 3', 'Someone Else']);
    expect(ids(recurring_cast)).toEqual([21, 22]);
    // Its own cast is the one it came with: no season was asked about for it.
    expect(getSeasonCast.mock.calls).toEqual([[33, 1]]);
  });

  it('is running while any part of it is, and names the soonest episode, by our season', async () => {
    known[33] = { ...known[33], status: 'Returning Series', in_production: true, next_episode_to_air: episode(1, 7, '2026-06-18') };
    const later = { ...show, next_episode_to_air: episode(2, 11, '2026-12-01') };
    expect(await add(later, [link(3, 33)])).toMatchObject({
      status: 'Returning Series', in_production: true, next_episode_to_air: { season_number: 3, episode_number: 7 },
    });
  });

  it('does not change what it was given', async () => {
    const before = JSON.stringify([show, known, casts]);
    await add(show, [link(3, 33)]);
    expect(JSON.stringify([show, known, casts])).toBe(before);
  });
});

describe('a show whose every season is a series, its own entry the last of them', () => {
  // The library manager matched the folder to the newest story, whose season 1
  // is our season 3.
  const show = {
    ...series(303, 'Fiend: The Third Story', [season(1, 'Miniseries', 8, '2026-09-17')]),
    cast: [actor(31, 8), actor(32, 8)], recurring_cast: [],
  };
  const links = [link(1, 101, 1, 'The First Story'), link(2, 202), link(3, 303)];
  beforeEach(() => {
    known = {
      101: series(101, 'FIRST - Fiend: Whatever', [season(0, 'Specials', 1, '2022-11-28'), season(1, 'Miniseries', 10, '2022-09-21')]),
      202: series(202, 'Fiends: The Second Story', [season(1, 'Limited Series', 9, '2024-09-19', { overview: '', poster_path: null })]),
    };
    casts = { '101/1': [actor(11, 10), actor(12, 10)], '202/1': [actor(21, 9), actor(31, 9)], '303/1': show.cast };
  });

  it('takes each season from its story, and its own first season is not our first', async () => {
    const { seasons, number_of_seasons, number_of_episodes, first_air_date, last_episode_to_air } = await add(show, links);
    expect(seasons.map((s) => [s.season_number, s.name, s.source.tmdb_id])).toEqual([
      [1, 'The First Story', 101], [2, 'The Second Story', 202], [3, 'The Third Story', 303],
    ]);
    expect({ number_of_seasons, number_of_episodes, first_air_date }).toEqual({ number_of_seasons: 3, number_of_episodes: 27, first_air_date: '2022-09-21' });
    expect(last_episode_to_air).toMatchObject({ season_number: 3, air_date: '2026-09-17' });
  });

  it('counts its own entry once: as the season it is linked as', async () => {
    const { cast, vote_count } = await add(show, links);
    expect(ids(cast)).toEqual([11, 21, 31, 12, 32]);
    expect(cast.find((member) => member.id === 31).total_episode_count).toBe(17);
    expect(vote_count).toBe(300);
    expect(getSeries.mock.calls.map(([id]) => id)).toEqual([101, 202]);
  });

  it('uses the series\' description and poster for a season that has none', async () => {
    const { seasons } = await add(show, links);
    expect(seasons[1]).toMatchObject({ overview: 'The story of Fiends: The Second Story', poster_path: '/series-202.jpg' });
  });

  it('a new story that became its own entry lends it nothing until it is linked', async () => {
    const fourth = { ...series(404, 'Fiend: The Fourth Story', [season(1, 'Miniseries', 8, '2028-01-01')], { status: 'Returning Series' }), cast: [actor(41, 8)] };
    known[303] = show;
    const result = await add(fourth, links);
    expect(result.seasons.map((s) => s.name)).toEqual(['The First Story', 'The Second Story', 'The Third Story']);
    expect(ids(result.cast)).not.toContain(41);
    expect(result).toMatchObject({ id: 404, status: 'Ended', last_air_date: '2026-09-17' });
  });
});

it('a link in place of one of its own seasons takes that season\'s people out too', async () => {
  const show = {
    ...series(10, 'Show', [
      season(0, 'Specials', 2, '2019-01-01'), season(1, 'Season 1', 8, '2020-01-01'), season(2, 'Season 2', 8, '2021-01-01'), season(3, 'Season 3', 8, '2022-01-01'),
    ], { last_episode_to_air: episode(2, 9, '2023-01-01') }),
    cast: [actor(1, 24), actor(2, 8)],
  };
  known = { 33: series(33, 'Other', [season(1, 'Season 1', 4, '2020-06-01'), season(2, 'The Return', 6, '2021-06-01')]) };
  casts = { '10/1': [actor(1, 8)], '10/3': [actor(1, 8)], '33/2': [actor(50, 6)] };
  const { cast, seasons, ...result } = await add(show, [link(2, 33, 2)]);
  expect(cast.map((member) => [member.id, member.total_episode_count])).toEqual([[1, 16], [50, 6]]);
  // A season TMDB did name keeps that name.
  expect(seasons.map((s) => s.name)).toEqual(['Specials', 'Season 1', 'The Return', 'Season 3']);
  // Specials are no season to count, and the season replaced has no last episode to give.
  expect(result).toMatchObject({ number_of_seasons: 3, number_of_episodes: 22, first_air_date: '2020-01-01', last_episode_to_air: { season_number: 2, air_date: '2021-06-01' } });
});

describe('a link that cannot be followed fails the whole, and says which it was', () => {
  const show = { ...series(10, 'Show', [season(1, 'Season 1', 8, '2020-01-01')]), cast: [] };
  beforeEach(() => {
    known = { 33: series(33, 'Other', [season(1, 'Season 1', 4, '2020-06-01')]) };
    casts = { '33/1': [], '33/2': [] };
  });

  it.each([
    ['the series is gone', link(2, 99), 404, '99 season 1'],
    ['the series has no such season', link(2, 33, 2), 404, '33 season 2'],
  ])('%s', async (_, broken, status, entry) => {
    await expect(add(show, [broken])).rejects.toMatchObject({ status, entry, message: expect.stringContaining(`season 2 is linked to TMDB series ${entry}`) });
  });

  it('TMDB did not answer', async () => {
    getSeasonCast.mockRejectedValueOnce(Object.assign(new Error('timeout'), { status: null }));
    await expect(add(show, [link(2, 33)])).rejects.toMatchObject({ status: null, entry: '33 season 1' });
  });
});
