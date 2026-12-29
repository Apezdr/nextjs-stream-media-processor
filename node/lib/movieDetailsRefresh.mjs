// lib/movieDetailsRefresh.mjs
//
// Keeping a film's details (cast, crew, release, trailer, rating) current when
// nothing in its folder changes.
//
// MetadataGenerator.generateForMovie fetches them when the scanner has a
// reason to run it, and for a film whose files stay as they are there is none
// after the first. TMDB goes on filling in the credits for months, most of it
// around the release. So a film is compared with TMDB daily at first, and less
// often as it ages.
//
// Art stays with the generator. Same split as showDetailsRefresh.mjs: the
// scanner carries the bookkeeping (movie_details_checks) and never reads the
// details; every decision about their content is made here.

import { createCategoryLogger } from './logger.mjs';
import { DETAILS_MAX_AGE_HOURS, NOT_ATTEMPTED, refreshDetails, timeOf } from './detailsRefresh.mjs';
import { loadTmdbConfig } from '../utils/tmdbConfig.mjs';
import { getMetadataFilePath, getTmdbConfigFilePath, shouldRefreshMetadata } from '../utils/fileUtils.mjs';

const logger = createCategoryLogger('movie-details-refresh');

const HOUR_MS = 3600_000;

/** Hours between two checks of a film, by its age. One with no release date counts as old. */
function hoursBetweenChecks(releaseDate, now) {
  const daysOut = (now.getTime() - timeOf(releaseDate)) / (24 * HOUR_MS);
  if (daysOut < 90) return 24;
  if (daysOut < 365) return 24 * 7;
  return 24 * 60;
}

/**
 * Is it time to compare this film with TMDB again?
 *
 * Only a comparison counts. The file's `last_updated` says when it was
 * written, not how old the reply behind it was, and files from before this
 * check existed were written from replies up to 60 days old. So a film with no
 * record is due, whatever its file says.
 *
 * @param {Object} opts
 * @param {Object} opts.details - the film's metadata.json
 * @param {{lastAttempt?: string|null, checkedAt?: string|null}|null} [opts.check]
 * @param {Date} opts.now
 * @returns {boolean}
 */
export function isMovieDetailsRefreshDue({ details, check = null, now }) {
  const olderThan = (date, hours) => timeOf(date) <= now.getTime() - hours * HOUR_MS;
  return (
    olderThan(check?.lastAttempt, DETAILS_MAX_AGE_HOURS) &&
    olderThan(check?.checkedAt, hoursBetweenChecks(details.release_date, now))
  );
}

/**
 * Compare a film's details with TMDB when that is due, and rewrite its
 * metadata.json when they differ.
 *
 * @param {Object} opts
 * @param {string} opts.movieName
 * @param {string} opts.moviePath
 * @param {string|null} opts.metadata - its metadata.json as the scanner stored it
 * @param {{lastAttempt?: string|null, checkedAt?: string|null}|null} [opts.check]
 * @param {Date} [opts.now]
 * @returns {Promise<Object>} See refreshDetails (detailsRefresh.mjs)
 */
export async function refreshMovieDetails({ movieName, moviePath, metadata, check = null, now = new Date() }) {
  // No id: the scanner's stand-in for a file it could not parse, or one that
  // holds only overrides. Either way, not details to bring up to date.
  const details = metadata ? JSON.parse(metadata) : null;
  if (!details?.id || !isMovieDetailsRefreshDue({ details, check, now })) return NOT_ATTEMPTED;

  // A file that is gone, or older than tmdb.config, is the generator's: writing
  // it here would hide a config edit whose full refresh is still to come.
  const configPath = getTmdbConfigFilePath(moviePath);
  if (await shouldRefreshMetadata(getMetadataFilePath(moviePath), configPath, Infinity)) return NOT_ATTEMPTED;

  return refreshDetails({
    mediaType: 'movie', name: movieName, dir: moviePath, tmdbConfig: await loadTmdbConfig(configPath), details, logger,
  });
}
