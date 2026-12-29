// lib/detailsRefresh.mjs
//
// What the checks of a title's stored TMDB details share: when two sets of
// details say the same, and asking TMDB and rewriting metadata.json when they
// do not. When a title is due is its own module's: showDetailsRefresh.mjs,
// movieDetailsRefresh.mjs, and seasonDetailsRefresh.mjs for episodes.

import { fetchComprehensiveMediaDetails } from '../utils/tmdb.mjs';
import { applyMetadataOverrides, getSeasonLinks, isUpdateAllowed } from '../utils/tmdbConfig.mjs';
import { getMetadataFilePath, writeMetadataFile } from '../utils/fileUtils.mjs';

/**
 * How old the stored TMDB reply behind a show's or a film's details may be,
 * and the least time between two checks of the same title.
 */
export const DETAILS_MAX_AGE_HOURS = 24;

/** A date as milliseconds, or -Infinity when there is none that parses. */
export const timeOf = (date) => {
  const time = Date.parse(date ?? '');
  return Number.isNaN(time) ? -Infinity : time;
};

// Figures TMDB moves every day for every title. They are stored with whatever
// else changed, but are no reason to rewrite the file: that moves the URL hash,
// and the frontend then stores the whole document again. `order` is a person's
// number in the billing: one person added renumbers everyone after them. The
// cast comes in that order, and a changed sequence of it is still a difference.
const DRIFTING_FIELDS = new Set(['popularity', 'vote_average', 'vote_count', 'order', 'last_updated']);

// A crew has no billing, and TMDB lists it in no fixed sequence: the same people
// come back in another one minutes later, and from two of its endpoints at once.
const crewKey = (member) => `${member?.id} ${member?.job}`;
const inOneSequence = (crew) => [...crew].sort((a, b) => (crewKey(a) < crewKey(b) ? -1 : crewKey(a) > crewKey(b) ? 1 : 0));

/** The details as comparable text: keys and crews sorted, drifting and `_cached`-style fields left out. */
const comparable = (details) =>
  JSON.stringify(details, (key, value) => {
    if (Array.isArray(value)) return key === 'crew' ? inOneSequence(value) : value;
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.entries(value)
        .filter(([name]) => !DRIFTING_FIELDS.has(name) && !name.startsWith('_'))
        .sort(([a], [b]) => (a < b ? -1 : 1))
    );
  });

/** Whether two sets of details say the same, drifting figures aside. */
export const sameDetails = (a, b) => comparable(a) === comparable(b);

/** The outcome for a title TMDB was not asked about. */
export const NOT_ATTEMPTED = Object.freeze({ attempted: false, answered: false, changed: false, pristineMetadata: null });

/**
 * Ask TMDB about a title that is due, and rewrite its metadata.json when the
 * answer differs. Never throws: a failed attempt leaves the file alone.
 *
 * @param {Object} opts
 * @param {'movie'|'tv'} opts.mediaType
 * @param {string} opts.name - the title's folder name
 * @param {string} opts.dir - the title's folder
 * @param {Object} opts.tmdbConfig - its loaded tmdb.config
 * @param {Object} opts.details - its metadata.json, parsed
 * @param {Object} opts.logger - the calling module's
 * @returns {Promise<{attempted: boolean, answered: boolean, changed: boolean, pristineMetadata: string|null}>}
 *   `attempted`: TMDB was asked; `answered`: it replied, and the file is as
 *   current as TMDB can make it; `changed`: the file was rewritten;
 *   `pristineMetadata`: the raw payload behind that rewrite, for the title's
 *   row (G-5).
 */
export async function refreshDetails({ mediaType, name, dir, tmdbConfig, details, logger }) {
  // A frozen title is not touched, and one without an id is the generator's to match.
  if (!isUpdateAllowed(tmdbConfig) || !tmdbConfig.tmdb_id) return NOT_ATTEMPTED;

  const logMeta = { 'media.name': name, 'media.type': mediaType };
  try {
    const fetched = await fetchComprehensiveMediaDetails(name, mediaType, tmdbConfig.tmdb_id, false, {
      maxAgeHours: 0, seasonLinks: getSeasonLinks(tmdbConfig),
    });
    const fresh = applyMetadataOverrides(fetched, tmdbConfig);
    if (sameDetails(fresh, details)) return { ...NOT_ATTEMPTED, attempted: true, answered: true };

    await writeMetadataFile(getMetadataFilePath(dir), fresh);
    logger.info(`Details changed on TMDB: ${name}`, {
      ...logMeta,
      'cast.before': details.cast?.length ?? 0,
      'cast.after': fresh.cast?.length ?? 0,
    });
    return { attempted: true, answered: true, changed: true, pristineMetadata: JSON.stringify(fetched) };
  } catch (error) {
    // A 404 is TMDB's answer too: it removed the entry. The file is the last
    // that was known of the title, and stays.
    const answered = error.status === 404;
    logger.warn(
      answered
        ? `TMDB no longer has the entry ${name} is matched to (${error.entry ?? tmdbConfig.tmdb_id})`
        : `Could not refresh the details of ${name}: ${error.message}`,
      logMeta
    );
    return { ...NOT_ATTEMPTED, attempted: true, answered };
  }
}
