// utils/seasonFolders.mjs
//
// One show made of several folders.
//
// A season link in tmdb.config may name another show's folder (tmdbConfig.mjs,
// getSeasonFolders). Each folder is still scanned, matched and refreshed on its
// own, and keeps its own tv_shows row; the seasons only change shows here, on
// the way out to /media/tv. So no file moves, every URL and media id stays what
// it was, and taking the link out puts both shows back.
//
// A season that changes shows has a new address in what clients ask for (a
// frame, a sprite, a clip, a caption). lib/locateSeason.mjs turns that back into
// the folder that has it.

import { findSeasonEntry } from './mediaResolution.mjs';

const pad = (number) => String(number).padStart(2, '0');

/**
 * A show's seasons in the order they are stored and published: by season
 * number, then by folder name.
 *
 * The season tasks run concurrently, so `seasonsObj` is filled in the order
 * they finish. The number alone ties for every folder without one
 * ("Specials", "Extras") and for "Season 0", and for "Season 1" next to
 * "Season 01"; a stable sort would keep the finish order for those, and the
 * stored seasons JSON would differ from one reprocess to the next, moving the
 * show's row, tv_shows' generation and the /media/tv ETag. The folder name
 * breaks every tie (the keys are unique), compared by code unit so the order
 * does not depend on the locale either.
 *
 * @param {Object<string, Object>} seasonsObj - Season folder name -> season data
 * @returns {Object<string, Object>}
 */
export function sortSeasons(seasonsObj) {
  const numberKey = (name) => name.match(/\d+/)?.[0].padStart(3, '0') || '000';
  return Object.fromEntries(
    Object.entries(seasonsObj).sort(([a], [b]) => {
      const byNumber = numberKey(a).localeCompare(numberKey(b));
      if (byNumber !== 0) return byNumber;
      return a < b ? -1 : a > b ? 1 : 0;
    })
  );
}

/** Values keyed "S01E02", keyed for another season. */
const renumberKeys = (byEpisode, seasonNumber) =>
  Object.fromEntries(
    Object.entries(byEpisode ?? {}).map(([key, value]) => [key.replace(/^S\d+(?=E)/i, `S${pad(seasonNumber)}`), value])
  );

/**
 * A season as the show that takes it publishes it: its number is the show's,
 * and everything about the files (URLs, ids, dates) is as it was. A season
 * without a poster of its own shows its old show's, which was about it alone.
 */
function renumberSeason(season, seasonNumber, fromShow) {
  const taken = {
    ...season,
    seasonNumber,
    episodes: renumberKeys(season.episodes, seasonNumber),
    lengths: renumberKeys(season.lengths, seasonNumber),
    dimensions: renumberKeys(season.dimensions, seasonNumber),
  };
  if (!season.season_poster && fromShow.poster) {
    taken.season_poster = fromShow.poster;
    if (fromShow.posterBlurhash) taken.seasonPosterBlurhash = fromShow.posterBlurhash;
  }
  return taken;
}

/**
 * Put each season with the show its link says it belongs to.
 *
 * A show whose seasons were all taken is left out. A link that cannot be
 * followed takes nothing and is reported, so whatever a tmdb.config says, every
 * season is published exactly once: a folder's season goes to one show or stays
 * with its own.
 *
 * Only a folder's own seasons can be taken, so the order the shows are read in
 * decides nothing except which of two shows gets a season both ask for: the
 * first by name (the rows are ordered).
 *
 * @param {Array<Object>} shows - Rows from getTVShows(); not changed
 * @returns {{shows: Array<Object>, problems: string[]}}
 */
export function placeSeasonFolders(shows) {
  const byName = new Map(shows.map((show) => [show.name, show]));
  const takenBy = new Map(shows.map((show) => [show.name, new Map()]));
  const received = new Map();
  const problems = [];

  for (const show of shows) {
    for (const [key, { folder, season }] of Object.entries(show.seasonFolders ?? {})) {
      const seasonNumber = Number(key);
      const from = byName.get(folder);
      const entry = from && findSeasonEntry(from, season);
      const problem =
        folder === show.name ? "that is the show's own folder"
        : findSeasonEntry(show, seasonNumber) ? `the show has a season ${seasonNumber} in its own folder`
        : !from ? 'there is no such show in the library'
        : !entry ? 'that show has no such season'
        : takenBy.get(folder).has(entry.seasonName) ? `"${takenBy.get(folder).get(entry.seasonName)}" has it already`
        : null;
      if (problem) {
        problems.push(`"${show.name}" season ${seasonNumber} is not taken from season ${season} of "${folder}": ${problem}`);
        continue;
      }
      takenBy.get(folder).set(entry.seasonName, show.name);
      if (!received.has(show.name)) received.set(show.name, {});
      received.get(show.name)[`Season ${seasonNumber}`] = renumberSeason(entry.season, seasonNumber, from);
    }
  }

  const placed = shows.flatMap((show) => {
    const taken = takenBy.get(show.name);
    if (taken.size === 0 && !received.has(show.name)) return [show];
    const kept = Object.entries(show.seasons ?? {}).filter(([seasonName]) => !taken.has(seasonName));
    const seasons = sortSeasons({ ...Object.fromEntries(kept), ...received.get(show.name) });
    return Object.keys(seasons).length > 0 ? [{ ...show, seasons }] : [];
  });
  return { shows: placed, problems };
}
