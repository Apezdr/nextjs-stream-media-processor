// lib/seasonDetailsRefresh.mjs
//
// Keeping episode details (guest stars, crew, title, description) and episode
// pictures current.
//
// TMDB's season list carries every episode in full, the same as the episode's
// own page. So one request says which of a season's files are out of date, and
// only those episodes are fetched. Two callers use that:
//
//   - MetadataGenerator, for each season of a show whose folder changed
//     (refreshEpisode);
//   - the scanner, for a show nothing on disk calls attention to
//     (refreshDueSeasons): the season a show is in once a day, any other every
//     60 days, since TMDB goes on correcting old ones too.
//
// Same split as showDetailsRefresh.mjs: the scanner carries the bookkeeping
// (season_details_checks) and never reads the details; every decision about
// their content is made here.

import { createCategoryLogger } from './logger.mjs';
import { sameDetails, timeOf } from './detailsRefresh.mjs';
import { isSettled } from './showDetailsRefresh.mjs';
import { getEpisodeDetails, getSeasonDetails } from '../utils/tmdb.mjs';
import { isUpdateAllowed, resolveSeasonSource } from '../utils/tmdbConfig.mjs';
import { downloadEpisodeThumbnail } from '../utils/imageDownloader.mjs';
import {
  getEpisodeMetadataPath,
  getEpisodeThumbnailPath,
  pathExists,
  readMetadataFile,
  writeMetadataFile,
} from '../utils/fileUtils.mjs';

const logger = createCategoryLogger('season-details-refresh');

const HOUR_MS = 3600_000;

/**
 * The oldest stored season list a comparison may use, the time between two
 * checks of the season a show is in, and the wait after a failed one.
 */
export const SEASON_LIST_MAX_AGE_HOURS = 24;

// The time between two checks of any other season.
const OTHER_SEASONS_HOURS = 60 * 24;

/**
 * One season as TMDB lists it, numbered as this library numbers it. The two
 * differ for a season another series describes (tmdbConfig.mjs, `seasons`).
 *
 * @param {{tmdbId: number, tmdbSeason: number}} source - where it is on TMDB
 * @param {number} seasonNumber - the season here
 * @param {{maxAgeHours?: number|null}} opts - See makeTmdbRequest
 */
export async function fetchSeason({ tmdbId, tmdbSeason }, seasonNumber, opts) {
  const season = await getSeasonDetails(tmdbId, tmdbSeason, opts);
  return { ...season, episodes: season.episodes?.map((episode) => ({ ...episode, season_number: seasonNumber })) };
}

/** One episode's own page, numbered the same way. Never a stored reply. */
export async function fetchEpisode({ tmdbId, tmdbSeason }, seasonNumber, episodeNumber) {
  const episode = await getEpisodeDetails(tmdbId, tmdbSeason, episodeNumber, { forceRefresh: true });
  return episode && { ...episode, season_number: seasonNumber };
}

/**
 * The seasons to ask TMDB about now, newest first.
 *
 * @param {Object} opts
 * @param {Object} opts.details - the show's metadata.json
 * @param {Array<{seasonNumber: number}>} opts.seasons - the seasons on disk
 * @param {Map<number, {lastAttempt: string|null, checkedAt: string|null}>} [opts.checks]
 * @param {Date} opts.now
 * @returns {Array<{seasonNumber: number}>}
 */
export function dueSeasons({ details, seasons, checks = new Map(), now }) {
  const newest = Math.max(...seasons.map(({ seasonNumber }) => seasonNumber));
  const current = isSettled(details, now.getTime()) ? null : newest;
  const olderThan = (date, hours) => timeOf(date) <= now.getTime() - hours * HOUR_MS;

  return seasons
    .filter(({ seasonNumber }) => {
      const check = checks.get(seasonNumber);
      return (
        olderThan(check?.lastAttempt, SEASON_LIST_MAX_AGE_HOURS) &&
        olderThan(check?.checkedAt, seasonNumber === current ? SEASON_LIST_MAX_AGE_HOURS : OTHER_SEASONS_HOURS)
      );
    })
    .sort((a, b) => b.seasonNumber - a.seasonNumber);
}

/**
 * Whether an episode's file says what the season list says. A picture already
 * on disk is kept, so TMDB choosing another is no difference; without one, a
 * new address is.
 */
function matchesList(stored, { show_id: _showId, ...listed }, hasPicture) {
  return sameDetails(hasPicture ? { ...listed, still_path: stored.still_path } : listed, stored);
}

/**
 * Bring one episode's file and picture up to date with its season's list.
 * Throws when TMDB does not answer; a picture that cannot be downloaded is
 * reported in `picture`, and refreshMissingEpisodes tries it again.
 *
 * @param {Object} opts
 * @param {{tmdbId: number, tmdbSeason: number}} opts.source - where the season is on TMDB
 * @param {number} opts.seasonNumber
 * @param {number} opts.episodeNumber
 * @param {string} opts.seasonPath
 * @param {Object} opts.listed - the episode's entry in the season list
 * @param {string} [opts.showName] - for the log
 * @param {boolean} [opts.generateBlurhash=true]
 * @returns {Promise<{updated: boolean, picture: Object|null}>} `updated`: the
 *   file was written; `picture`: the download's result, when one was needed.
 */
export async function refreshEpisode({
  source, seasonNumber, episodeNumber, seasonPath, listed, showName, generateBlurhash = true,
}) {
  const file = getEpisodeMetadataPath(seasonPath, episodeNumber);
  // A file that cannot be read is replaced, as a missing one is.
  const stored = await readMetadataFile(file).catch(() => null);
  const hasPicture = await pathExists(getEpisodeThumbnailPath(seasonPath, episodeNumber));

  let details = stored;
  let updated = false;
  if (!stored || !matchesList(stored, listed, hasPicture)) {
    // Fetched, not copied from the list: the episode's page has the title and
    // description in the configured language. Past the stored reply, which is
    // where the outdated file came from.
    details = await fetchEpisode(source, seasonNumber, episodeNumber);
    if (!stored || !sameDetails(details, stored)) {
      await writeMetadataFile(file, details);
      updated = true;
    }
  }

  const picture = hasPicture || !details.still_path
    ? null
    : await downloadEpisodeThumbnail(`https://image.tmdb.org/t/p/original${details.still_path}`, seasonPath, episodeNumber, {
        generateBlurhash,
        mediaName: showName,
        mediaType: 'tv',
      });
  return { updated, picture };
}

/** TMDB's list of one season's episodes; none when it has no such season, which is an answer. */
async function listEpisodes(source, seasonNumber) {
  try {
    const season = await fetchSeason(source, seasonNumber, { maxAgeHours: SEASON_LIST_MAX_AGE_HOURS });
    return season.episodes ?? [];
  } catch (error) {
    if (error.status === 404) return [];
    throw error;
  }
}

/** Compare one season's episodes with TMDB's list. Never throws. */
async function refreshSeason({ showName, source, seasonNumber, seasonPath, episodeNumbers }) {
  const outcome = { seasonNumber, answered: false, written: 0 };
  const logMeta = { 'media.name': showName, 'media.type': 'tv', season: seasonNumber };
  try {
    const listed = new Map((await listEpisodes(source, seasonNumber)).map((entry) => [entry.episode_number, entry]));
    for (const episodeNumber of episodeNumbers) {
      // An episode TMDB does not list has nothing to be compared with.
      if (!listed.has(episodeNumber)) continue;
      const { updated, picture } = await refreshEpisode({
        source, seasonNumber, episodeNumber, seasonPath, listed: listed.get(episodeNumber), showName,
      });
      if (updated || picture?.success) outcome.written++;
    }
    outcome.answered = true;
  } catch (error) {
    logger.warn(`Could not refresh the episodes of ${showName} season ${seasonNumber}: ${error.message}`, logMeta);
  }
  if (outcome.written > 0) {
    logger.info(`Episode details changed on TMDB: ${showName} season ${seasonNumber}`, {
      ...logMeta, 'episodes.written': outcome.written, 'episodes.checked': episodeNumbers.length,
    });
  }
  return outcome;
}

/**
 * Ask TMDB about a show's seasons that are due, and rewrite the episodes that
 * differ. Stops at the first season TMDB does not answer for.
 *
 * @param {Object} opts
 * @param {string} opts.showName
 * @param {Object} opts.tmdbConfig - the show's loaded tmdb.config
 * @param {string} opts.metadata - its metadata.json as the scanner read it
 * @param {Array<{seasonNumber: number, seasonPath: string, episodeNumbers: number[]}>} opts.seasons
 *   the seasons on disk, with the episodes that have a video
 * @param {Map<number, {lastAttempt: string|null, checkedAt: string|null}>} [opts.checks]
 * @param {number} opts.limit - how many seasons may be asked about
 * @param {Date} [opts.now]
 * @returns {Promise<Array<{seasonNumber: number, answered: boolean, written: number}>>}
 *   One outcome per season asked about. `answered`: every episode was compared;
 *   `written`: how many had their file or picture written.
 */
export async function refreshDueSeasons({ showName, tmdbConfig, metadata, seasons, checks, limit, now = new Date() }) {
  // A frozen show is not touched, and one without an id is the generator's to match.
  if (!isUpdateAllowed(tmdbConfig) || !tmdbConfig.tmdb_id || seasons.length === 0) return [];

  // No id: not a show's details (see refreshShowDetails).
  const details = metadata ? JSON.parse(metadata) : null;
  if (!details?.id) return [];

  const outcomes = [];
  for (const season of dueSeasons({ details, seasons, checks, now }).slice(0, limit)) {
    const outcome = await refreshSeason({ showName, source: resolveSeasonSource(tmdbConfig, season.seasonNumber), ...season });
    outcomes.push(outcome);
    if (!outcome.answered) break;
  }
  return outcomes;
}
