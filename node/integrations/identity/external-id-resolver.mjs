/**
 * Turn a claim's external ids into a TMDB id.
 *
 * Sonarr's metadata comes from TheTVDB and its TVDB-to-TMDB mapping is
 * missing for some new shows (production, 2026-09-22: The Wayfinders had
 * tvdbId 470313, imdbId tt29712397, tmdbId 0). A provider still emits such a
 * title as a claim, with `tmdbId: null` and its `externalIds`; this resolver
 * asks TMDB's /find endpoint — an exact lookup, not a name search — and the
 * index builder promotes the claim to an ordinary one on a hit.
 *
 * Order: IMDb first (unambiguous across types), then TVDB for tv. A source is
 * asked only when the one before it answered that TMDB has no entry. The
 * first source with anything else to say settles this pull, the same way for
 * a movie and a series:
 *
 *   one entry          the answer
 *   no entry           a miss; the next source is asked
 *   several entries    no answer. Which of them the title is, is not something
 *                      a lookup knows, and taking the first would let the order
 *                      of TMDB's list decide. The title stays unidentified
 *                      until one is pinned by hand
 *   the lookup failed  unknown this pull. The next source is not asked: its
 *                      answer can differ from the one that failed, and the pin
 *                      would then follow whichever lookup happened to work.
 *                      Nothing is written, and the next pull asks again
 *
 * The resolver logs nothing. The index builder says what it was told, once
 * (see `announced` there). The TMDB client is imported lazily so callers that
 * never see an unidentified claim (and unit tests) do not pull in the
 * SQLite-backed cache.
 */

const ATTEMPT_ORDER = Object.freeze([
  { source: 'imdb', types: ['movie', 'tv'] },
  { source: 'tvdb', types: ['tv'] },
]);

/** The two answers that are neither an id nor a miss. */
export const UNRESOLVED_REASONS = Object.freeze({
  AMBIGUOUS: 'ambiguous',
  LOOKUP_FAILED: 'lookup-failed',
});

/**
 * @typedef {{tmdbId: number, via: string}} ResolvedExternalId
 * @typedef {{tmdbId: null, reason: 'ambiguous', via: string, candidates: number[]}} AmbiguousExternalId
 * @typedef {{tmdbId: null, reason: 'lookup-failed', via: string, error: string}} FailedExternalIdLookup
 */

/**
 * @param {Object} [options]
 * @param {Function} [options.find] injectable `(source, externalId, type) => Promise<number[]>`; default is utils/tmdb.mjs findTmdbIdsByExternalId
 * @returns {(claim: import('./provider.mjs').IdentityClaim) => Promise<ResolvedExternalId|AmbiguousExternalId|FailedExternalIdLookup|null>}
 *   null when TMDB has no entry for any id the claim carries
 */
export function createExternalIdResolver({ find = null } = {}) {
  let findImpl = find;

  async function loadFind() {
    if (!findImpl) {
      const tmdb = await import('../../utils/tmdb.mjs');
      findImpl = tmdb.findTmdbIdsByExternalId;
    }
    return findImpl;
  }

  return async function resolveExternalId(claim) {
    const ids = claim?.externalIds ?? {};
    for (const { source, types } of ATTEMPT_ORDER) {
      const value = ids[source];
      if (!value || !types.includes(claim.mediaType)) continue;

      let found;
      try {
        const findFn = await loadFind();
        found = await findFn(source, value, claim.mediaType);
      } catch (error) {
        return { tmdbId: null, reason: UNRESOLVED_REASONS.LOOKUP_FAILED, via: source, error: error?.message ?? String(error) };
      }
      if (!Array.isArray(found)) {
        // A find that does not answer with a list has not answered.
        return { tmdbId: null, reason: UNRESOLVED_REASONS.LOOKUP_FAILED, via: source, error: 'the lookup did not return a list of ids' };
      }
      if (found.length === 1) return { tmdbId: found[0], via: source };
      if (found.length > 1) {
        return { tmdbId: null, reason: UNRESOLVED_REASONS.AMBIGUOUS, via: source, candidates: [...found] };
      }
    }
    return null;
  };
}
