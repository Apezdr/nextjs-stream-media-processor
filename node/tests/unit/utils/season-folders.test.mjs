/**
 * placeSeasonFolders: the seasons that a show's tmdb.config takes from other
 * shows' folders, put with it.
 *
 * The rule under test above all others: whatever the configs say, every season
 * in the library is published exactly once.
 */

import { describe, it, expect } from '@jest/globals';
import { placeSeasonFolders } from '../../../utils/seasonFolders.mjs';

const episode = (show, season, number) => ({
  mediaIdentity: { id: `mid:${show}:s0${season}e0${number}`, scheme: 'mid', firstSeen: '2026-01-01T00:00:00.000Z' },
  videoURL: `/media/tv/${show}/Season ${season}/${number}.mkv`,
  episodeNumber: number,
});
const seasonOf = (show, season, more = {}) => {
  const keys = [1, 2].map((number) => [`S0${season}E0${number}`, number]);
  return {
    seasonNumber: season,
    episodes: Object.fromEntries(keys.map(([key, number]) => [key, episode(show, season, number)])),
    lengths: Object.fromEntries(keys.map(([key, number]) => [key, number * 1000])),
    dimensions: Object.fromEntries(keys.map(([key]) => [key, '1920x1080'])),
    season_poster: `/media/tv/${show}/Season ${season}/season_poster.jpg`,
    seasonPosterBlurhash: `hash-${show}-${season}`,
    ...more,
  };
};
const show = (name, seasons, seasonFolders = {}) => ({
  name,
  poster: `/media/tv/${name}/show_poster.jpg`,
  posterBlurhash: `hash-${name}`,
  seasons: Object.fromEntries(seasons.map((number) => [`Season ${number}`, seasonOf(name, number)])),
  seasonFolders,
});
const seasonsByShow = ({ shows }) => Object.fromEntries(shows.map((item) => [item.name, Object.keys(item.seasons)]));
const videos = (shows) => shows
  .flatMap((item) => Object.values(item.seasons))
  .flatMap((season) => Object.values(season.episodes))
  .map((item) => item.videoURL)
  .sort();

describe('placeSeasonFolders', () => {
  const library = () => [
    show('Tides', [1], { 2: { folder: 'Tides Again', season: 1 }, 3: { folder: 'Tides Forever', season: 1 } }),
    show('Tides Again', [1]),
    show('Tides Forever', [1]),
    show('Unrelated', [1, 2]),
  ];

  it('makes one show of the folders, and leaves out the shows that have nothing left', () => {
    const placed = placeSeasonFolders(library());
    expect(placed.problems).toEqual([]);
    expect(seasonsByShow(placed)).toEqual({ Tides: ['Season 1', 'Season 2', 'Season 3'], Unrelated: ['Season 1', 'Season 2'] });
  });

  it('numbers the season as the show does, and changes nothing about its files', () => {
    const season = placeSeasonFolders(library()).shows[0].seasons['Season 2'];
    const own = seasonOf('Tides Again', 1);
    expect(season).toEqual({
      ...own,
      seasonNumber: 2,
      episodes: { S02E01: own.episodes.S01E01, S02E02: own.episodes.S01E02 },
      lengths: { S02E01: 1000, S02E02: 2000 },
      dimensions: { S02E01: '1920x1080', S02E02: '1920x1080' },
    });
    expect(season.episodes.S02E01.mediaIdentity.id).toBe('mid:Tides Again:s01e01');
  });

  it('does not change the rows it was given', () => {
    const shows = library();
    placeSeasonFolders(shows);
    expect(shows).toEqual(library());
  });

  it('gives back the very same rows when no show has a season elsewhere', () => {
    const shows = [show('A', [1]), show('B', [1, 2])];
    expect(placeSeasonFolders(shows)).toEqual({ shows, problems: [] });
    expect(placeSeasonFolders(shows).shows[0]).toBe(shows[0]);
  });

  it('puts the season where its number belongs, two digits included', () => {
    const [placed] = placeSeasonFolders([
      show('Long', [1, 2, 10], { 9: { folder: 'Part', season: 3 }, 11: { folder: 'Part', season: 4 } }),
      show('Part', [3, 4]),
    ]).shows;
    expect(Object.keys(placed.seasons)).toEqual(['Season 1', 'Season 2', 'Season 9', 'Season 10', 'Season 11']);
    expect(Object.keys(placed.seasons['Season 11'].episodes)).toEqual(['S11E01', 'S11E02']);
  });

  it('keeps the other show for the seasons that nobody took', () => {
    const placed = placeSeasonFolders([show('Main', [1], { 2: { folder: 'Other', season: 1 } }), show('Other', [1, 2])]);
    expect(seasonsByShow(placed)).toEqual({ Main: ['Season 1', 'Season 2'], Other: ['Season 2'] });
  });

  it('shows the old show\'s poster for a season without one of its own', () => {
    const shows = library();
    delete shows[1].seasons['Season 1'].season_poster;
    delete shows[1].seasons['Season 1'].seasonPosterBlurhash;
    expect(placeSeasonFolders(shows).shows[0].seasons['Season 2']).toMatchObject({
      season_poster: '/media/tv/Tides Again/show_poster.jpg', seasonPosterBlurhash: 'hash-Tides Again',
    });
  });

  it('finds a season folder by its number, whatever the folder is called', () => {
    const other = show('Other', []);
    other.seasons['Season 01 - The Start'] = seasonOf('Other', 1);
    expect(seasonsByShow(placeSeasonFolders([show('Main', [1], { 2: { folder: 'Other', season: 1 } }), other])))
      .toEqual({ Main: ['Season 1', 'Season 2'] });
  });

  // Each of these leaves the library as it is, less nothing.
  it.each([
    ['a folder that is not there', [show('Main', [1], { 2: { folder: 'Gone', season: 1 } })], 'there is no such show in the library'],
    ['a season that is not there', [show('Main', [1], { 2: { folder: 'Other', season: 5 } }), show('Other', [1])], 'that show has no such season'],
    ['a number the show has already', [show('Main', [1, 2], { 2: { folder: 'Other', season: 1 } }), show('Other', [1])], 'the show has a season 2 in its own folder'],
    ['its own folder', [show('Main', [1], { 2: { folder: 'Main', season: 1 } })], "that is the show's own folder"],
  ])('takes nothing, and says why: %s', (_, shows, why) => {
    const placed = placeSeasonFolders(shows);
    expect(placed.shows).toEqual(shows);
    expect(placed.problems).toEqual([expect.stringContaining(why)]);
    expect(placed.problems[0]).toMatch(/^"Main" season 2 is not taken from season \d of "/);
  });

  it('gives a season two shows ask for to the first, and says so to the second', () => {
    const wanted = { 2: { folder: 'Other', season: 1 } };
    const placed = placeSeasonFolders([show('First', [1], wanted), show('Other', [1]), show('Second', [1], wanted)]);
    expect(seasonsByShow(placed)).toEqual({ First: ['Season 1', 'Season 2'], Second: ['Season 1'] });
    expect(placed.problems).toEqual(['"Second" season 2 is not taken from season 1 of "Other": "First" has it already']);
  });

  it('publishes every video once, however the shows point at each other', () => {
    const tangles = [
      // Each asks for the other's only season.
      [show('A', [1], { 2: { folder: 'B', season: 1 } }), show('B', [1], { 2: { folder: 'A', season: 1 } })],
      // B gives its season away and takes C's; C's is not passed on to A.
      [show('A', [1], { 2: { folder: 'B', season: 1 }, 3: { folder: 'B', season: 2 } }), show('B', [1], { 2: { folder: 'C', season: 1 } }), show('C', [1])],
      // Two numbers for one season.
      [show('A', [1], { 2: { folder: 'B', season: 1 }, 3: { folder: 'B', season: 1 } }), show('B', [1])],
    ];
    for (const shows of tangles) expect(videos(placeSeasonFolders(shows).shows)).toEqual(videos(shows));
  });

  it('a show with no seasons is published as it was', () => {
    const empty = { ...show('Empty', []), seasons: {} };
    expect(placeSeasonFolders([empty]).shows).toEqual([empty]);
  });
});
