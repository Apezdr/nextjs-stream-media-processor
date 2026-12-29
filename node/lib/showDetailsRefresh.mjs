// lib/showDetailsRefresh.mjs
//
// Keeping a show's details (cast, status, air dates, trailer, rating) current
// when nothing in its folder changes.
//
// MetadataGenerator.generateForShow fetches them when the scanner has a reason
// to run it: a changed folder, missing art, an edited tmdb.config. After a
// season's last file lands there is none, while TMDB goes on filling in the
// season's guest stars for weeks. So a show that is running, or has not been
// looked at since well after its last episode, is asked about once a day.
//
// Show-level details only. Episodes are seasonDetailsRefresh.mjs', and art stays
// with the generator.
//
// Same split as refreshMissingEpisodes: the scanner carries the bookkeeping
// (show_details_checks) and never reads the details; every decision about
// their content is made here.

import { createCategoryLogger } from './logger.mjs';
import { DETAILS_MAX_AGE_HOURS, NOT_ATTEMPTED, refreshDetails, timeOf } from './detailsRefresh.mjs';

const logger = createCategoryLogger('show-details-refresh');

// TMDB goes on correcting a show after its last episode. One that has ended is
// left alone once it has been looked at this long after that episode.
const SETTLED_AFTER_DAYS = 90;

const HOUR_MS = 3600_000;
const OVER = new Set(['Ended', 'Canceled']);

/**
 * Whether a show was over, and long enough for TMDB to be done with it, at the
 * given time (milliseconds). One that is over with no date to count from is:
 * nothing says when to stop asking.
 */
export const isSettled = (details, at) =>
  OVER.has(details.status) && at >= timeOf(details.last_air_date) + SETTLED_AFTER_DAYS * 24 * HOUR_MS;

/**
 * Is it time to ask TMDB about this show again?
 *
 * An ended show is measured by when it was last looked at, not by today's date,
 * so one that went unchecked past the 90 days (the processor was off, or this
 * did not exist yet) still gets its last look.
 *
 * @param {Object} opts
 * @param {Object} opts.details - the show's metadata.json
 * @param {{lastAttempt?: string|null, checkedAt?: string|null}|null} [opts.check]
 * @param {Date} opts.now
 * @returns {boolean}
 */
export function isShowDetailsRefreshDue({ details, check = null, now }) {
  const cutoff = now.getTime() - DETAILS_MAX_AGE_HOURS * HOUR_MS;
  if (timeOf(check?.lastAttempt) > cutoff) return false;

  // `last_updated` is the generator's own fetch, which needs no repeating.
  const lastLooked = Math.max(timeOf(check?.checkedAt), timeOf(details.last_updated));
  if (lastLooked > cutoff) return false;

  return !isSettled(details, lastLooked);
}

/**
 * Compare a show's details with TMDB when that is due, and rewrite its
 * metadata.json when they differ.
 *
 * @param {Object} opts
 * @param {string} opts.showName
 * @param {string} opts.showPath
 * @param {Object} opts.tmdbConfig - the show's loaded tmdb.config
 * @param {string} opts.metadata - its metadata.json as the scanner read it
 * @param {{lastAttempt?: string|null, checkedAt?: string|null}|null} [opts.check]
 * @param {Date} [opts.now]
 * @returns {Promise<Object>} See refreshDetails (detailsRefresh.mjs)
 */
export async function refreshShowDetails({ showName, showPath, tmdbConfig, metadata, check = null, now = new Date() }) {
  // No id: the scanner's stand-in for a file it could not parse, or one that
  // holds only overrides. Either way, not details to bring up to date.
  const details = metadata ? JSON.parse(metadata) : null;
  if (!details?.id || !isShowDetailsRefreshDue({ details, check, now })) return NOT_ATTEMPTED;

  return refreshDetails({ mediaType: 'tv', name: showName, dir: showPath, tmdbConfig, details, logger });
}
