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
import { fetchComprehensiveMediaDetails } from '../utils/tmdb.mjs';
import { applyMetadataOverrides, isUpdateAllowed } from '../utils/tmdbConfig.mjs';
import { getMetadataFilePath, writeMetadataFile } from '../utils/fileUtils.mjs';

const logger = createCategoryLogger('show-details-refresh');

/**
 * How old a show's details may get: the oldest stored TMDB reply a show-level
 * fetch may use, and the time between two checks of the same show.
 */
export const SHOW_DETAILS_MAX_AGE_HOURS = 24;

// TMDB goes on correcting a show after its last episode. One that has ended is
// left alone once it has been looked at this long after that episode.
const SETTLED_AFTER_DAYS = 90;

const HOUR_MS = 3600_000;
const OVER = new Set(['Ended', 'Canceled']);

/** A date as milliseconds, or -Infinity when there is none that parses. */
export const timeOf = (date) => {
  const time = Date.parse(date ?? '');
  return Number.isNaN(time) ? -Infinity : time;
};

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
  const cutoff = now.getTime() - SHOW_DETAILS_MAX_AGE_HOURS * HOUR_MS;
  if (timeOf(check?.lastAttempt) > cutoff) return false;

  // `last_updated` is the generator's own fetch, which needs no repeating.
  const lastLooked = Math.max(timeOf(check?.checkedAt), timeOf(details.last_updated));
  if (lastLooked > cutoff) return false;

  return !isSettled(details, lastLooked);
}

// Figures TMDB moves every day for every title. They are stored with whatever
// else changed, but are no reason to rewrite the file: that moves the URL hash,
// and the frontend then stores the whole document again. `order` is a person's
// number in the billing of the whole show: one guest star added renumbers
// everyone after them. The lists come in that order, and a changed sequence is
// still a difference.
const DRIFTING_FIELDS = new Set(['popularity', 'vote_average', 'vote_count', 'order', 'last_updated']);

/** The details as comparable text: keys sorted, drifting and `_cached`-style fields left out. */
const comparable = (details) =>
  JSON.stringify(details, (key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(
      Object.entries(value)
        .filter(([name]) => !DRIFTING_FIELDS.has(name) && !name.startsWith('_'))
        .sort(([a], [b]) => (a < b ? -1 : 1))
    );
  });

/** Whether two sets of details say the same, drifting figures aside. */
export const sameDetails = (a, b) => comparable(a) === comparable(b);

const NOT_ATTEMPTED = Object.freeze({ attempted: false, answered: false, changed: false, pristineMetadata: null });

/**
 * Ask TMDB about a show when that is due, and rewrite its metadata.json when
 * the answer differs. Never throws: a failed attempt leaves the file alone.
 *
 * @param {Object} opts
 * @param {string} opts.showName
 * @param {string} opts.showPath
 * @param {Object} opts.tmdbConfig - the show's loaded tmdb.config
 * @param {string} opts.metadata - its metadata.json as the scanner read it
 * @param {{lastAttempt?: string|null, checkedAt?: string|null}|null} [opts.check]
 * @param {Date} [opts.now]
 * @returns {Promise<{attempted: boolean, answered: boolean, changed: boolean, pristineMetadata: string|null}>}
 *   `attempted`: TMDB was asked; `answered`: it replied and the file is current;
 *   `changed`: the file was rewritten; `pristineMetadata`: the raw payload
 *   behind that rewrite, for the show's row (G-5).
 */
export async function refreshShowDetails({ showName, showPath, tmdbConfig, metadata, check = null, now = new Date() }) {
  // A frozen show is not touched, and one without an id is the generator's to match.
  if (!isUpdateAllowed(tmdbConfig) || !tmdbConfig.tmdb_id) return NOT_ATTEMPTED;

  // No id: the scanner's stand-in for a file it could not parse, or one that
  // holds only overrides. Either way, not details to bring up to date.
  const details = metadata ? JSON.parse(metadata) : null;
  if (!details?.id || !isShowDetailsRefreshDue({ details, check, now })) return NOT_ATTEMPTED;

  try {
    const fetched = await fetchComprehensiveMediaDetails(showName, 'tv', tmdbConfig.tmdb_id, false, { maxAgeHours: 0 });
    const fresh = applyMetadataOverrides(fetched, tmdbConfig);
    if (sameDetails(fresh, details)) return { ...NOT_ATTEMPTED, attempted: true, answered: true };

    await writeMetadataFile(getMetadataFilePath(showPath), fresh);
    logger.info(`Show details changed on TMDB: ${showName}`, {
      'media.name': showName,
      'media.type': 'tv',
      'cast.before': details.cast?.length ?? 0,
      'cast.after': fresh.cast?.length ?? 0,
    });
    return { attempted: true, answered: true, changed: true, pristineMetadata: JSON.stringify(fetched) };
  } catch (error) {
    logger.warn(`Could not refresh the details of ${showName}: ${error.message}`, {
      'media.name': showName,
      'media.type': 'tv',
    });
    return { ...NOT_ATTEMPTED, attempted: true };
  }
}
