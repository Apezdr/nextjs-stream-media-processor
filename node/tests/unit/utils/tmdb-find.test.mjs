/**
 * TMDB /find by external id — the exact lookup the identity providers use
 * when a manager (Sonarr, mostly) knows a title's TVDB/IMDb id but carries
 * no TMDB id. Pure result picking is tested directly; the request wrapper is
 * tested through the cache, without a network call; the resolver is tested
 * with an injected lookup.
 *
 * The rule under test: one entry is the answer, none is a miss, and anything
 * else (several entries, a lookup that failed) is no answer at all. It is
 * the same rule for a movie and for a series.
 */
import { describe, it, expect, jest, beforeEach } from '@jest/globals';

process.env.TMDB_API_KEY = process.env.TMDB_API_KEY || 'test_api_key';

const getTmdbCache = jest.fn();

jest.unstable_mockModule('../../../sqliteDatabase.mjs', () => ({
  getTmdbCache,
  getTmdbCacheEntryAnyAge: jest.fn().mockResolvedValue(null),
  setTmdbCache: jest.fn().mockResolvedValue(true),
  withWriteTx: jest.fn(() => Promise.resolve()),
  withDb: jest.fn(() => Promise.resolve()),
  withRetry: jest.fn((fn) => fn()),
}));

const { pickFindResults, findTmdbIdsByExternalId, EXTERNAL_ID_SOURCES, TmdbRequestError } = await import('../../../utils/tmdb.mjs');
const { createExternalIdResolver, UNRESOLVED_REASONS } = await import('../../../integrations/identity/external-id-resolver.mjs');

beforeEach(() => {
  getTmdbCache.mockReset();
  getTmdbCache.mockResolvedValue(null);
});

/** What makeTmdbRequest reads back for a response it cached earlier. */
const cached = (data) => ({ data, cachedAt: '2026-12-06T00:00:00.000Z', expiresAt: '2026-12-07T00:00:00.000Z' });

describe('pickFindResults', () => {
  const response = {
    movie_results: [{ id: 467956, title: 'The Professor' }],
    tv_results: [{ id: 251234, name: 'The Wayfinders' }, { id: 999, name: 'a second entry for the same id' }],
    person_results: [{ id: 1 }],
  };

  it('returns every entry of the wanted type, ascending, and never narrows them to one', () => {
    expect(pickFindResults(response, 'tv')).toEqual([999, 251234]);
    expect(pickFindResults(response, 'movie')).toEqual([467956]);
  });

  it('the order TMDB lists them in does not change the answer, and a repeated entry counts once', () => {
    const reordered = { tv_results: [{ id: 999 }, { id: 251234 }, { id: 999 }] };
    expect(pickFindResults(reordered, 'tv')).toEqual(pickFindResults(response, 'tv'));
  });

  it('a miss is an empty list, never a guess from the other type', () => {
    expect(pickFindResults({ movie_results: [], tv_results: [] }, 'tv')).toEqual([]);
    expect(pickFindResults({ movie_results: [{ id: 5 }], tv_results: [] }, 'tv')).toEqual([]);
  });

  it('a response that is not a /find result is null, which is not a miss', () => {
    expect(pickFindResults(null, 'tv')).toBeNull();
    expect(pickFindResults({ movie_results: [{ id: 5 }] }, 'tv')).toBeNull(); // no tv list at all
    expect(pickFindResults({ tv_results: [{ id: 0 }] }, 'tv')).toBeNull();
    expect(pickFindResults({ tv_results: [{ id: 7 }, { name: 'no id' }] }, 'tv')).toBeNull();
  });
});

describe('findTmdbIdsByExternalId', () => {
  it('knows the two external sources', () => {
    expect(EXTERNAL_ID_SOURCES).toEqual({ imdb: 'imdb_id', tvdb: 'tvdb_id' });
  });

  it('rejects an unknown source or type before any request', async () => {
    await expect(findTmdbIdsByExternalId('trakt', '1', 'tv')).rejects.toThrow(/Unknown external id source/);
    await expect(findTmdbIdsByExternalId('imdb', 'tt1', 'music')).rejects.toThrow(/Type must be/);
    expect(getTmdbCache).not.toHaveBeenCalled();
  });

  it('an empty id is an empty answer, not a request', async () => {
    expect(await findTmdbIdsByExternalId('imdb', '', 'tv')).toEqual([]);
    expect(await findTmdbIdsByExternalId('tvdb', undefined, 'tv')).toEqual([]);
    expect(getTmdbCache).not.toHaveBeenCalled();
  });

  it('answers with every entry TMDB holds for the id, for a series and for a movie alike', async () => {
    getTmdbCache.mockResolvedValueOnce(cached({ movie_results: [], tv_results: [{ id: 251234 }] }));
    expect(await findTmdbIdsByExternalId('imdb', 'tt29712397', 'tv')).toEqual([251234]);

    getTmdbCache.mockResolvedValueOnce(cached({ movie_results: [{ id: 800 }, { id: 700 }], tv_results: [] }));
    expect(await findTmdbIdsByExternalId('imdb', 'tt0000001', 'movie')).toEqual([700, 800]);

    getTmdbCache.mockResolvedValueOnce(cached({ movie_results: [], tv_results: [] }));
    expect(await findTmdbIdsByExternalId('tvdb', 470313, 'tv')).toEqual([]);
  });

  it("TMDB's own 404 for the id is a miss", async () => {
    getTmdbCache
      .mockResolvedValueOnce(null) // no cached response
      .mockResolvedValueOnce({ data: { notFound: true, status: 404, message: 'The resource you requested could not be found.' } });
    expect(await findTmdbIdsByExternalId('imdb', 'tt0000002', 'tv')).toEqual([]);
  });

  it('an answer that is not a /find result is an error, never a miss', async () => {
    getTmdbCache.mockResolvedValueOnce(cached({ success: true }));
    const failure = await findTmdbIdsByExternalId('imdb', 'tt0000003', 'tv').catch((error) => error);
    expect(failure).toBeInstanceOf(TmdbRequestError);
    expect(failure.message).toMatch(/answered without a usable tv result list/);
    expect(failure.status).toBeNull(); // not a 404: nothing downstream may read it as "TMDB has no entry"
  });
});

describe('createExternalIdResolver', () => {
  const series = { mediaType: 'tv', libraryRelativePath: 'tv/X', externalIds: { imdb: 'tt29712397', tvdb: 470313 } };

  it('tries IMDb first, then TVDB for tv only, and reports which one hit', async () => {
    const find = jest.fn(async (source, id, type) => (source === 'tvdb' && type === 'tv' ? [251234] : []));
    const resolve = createExternalIdResolver({ find });
    expect(await resolve(series)).toEqual({ tmdbId: 251234, via: 'tvdb' });
    expect(find.mock.calls.map((c) => c[0])).toEqual(['imdb', 'tvdb']);
  });

  it('an IMDb hit is the answer and TVDB is not asked', async () => {
    const find = jest.fn(async () => [251234]);
    expect(await createExternalIdResolver({ find })(series)).toEqual({ tmdbId: 251234, via: 'imdb' });
    expect(find).toHaveBeenCalledTimes(1);
  });

  it('never tries TVDB for a movie, and a movie with only a TVDB id resolves to nothing', async () => {
    const find = jest.fn(async () => [1]);
    const resolve = createExternalIdResolver({ find });
    expect(await resolve({ mediaType: 'movie', libraryRelativePath: 'movies/X', externalIds: { tvdb: 1 } })).toBeNull();
    expect(find).not.toHaveBeenCalled();
  });

  it('no entry from any source is a miss: null', async () => {
    const find = jest.fn(async () => []);
    expect(await createExternalIdResolver({ find })(series)).toBeNull();
    expect(find).toHaveBeenCalledTimes(2);
  });

  it('a claim with no external ids resolves to nothing without a lookup', async () => {
    const find = jest.fn();
    expect(await createExternalIdResolver({ find })({ mediaType: 'tv', externalIds: {} })).toBeNull();
    expect(find).not.toHaveBeenCalled();
  });

  describe('a lookup that fails', () => {
    it('ends the attempt: the next source is not asked, and the answer is "unknown", not an id and not a miss', async () => {
      // The TVDB lookup would have answered. Before, its id was taken whenever
      // the IMDb lookup happened to fail, and the pin followed the outage.
      const find = jest.fn(async (source) => {
        if (source === 'imdb') throw new Error('TMDB API request failed after 3 retries');
        return [7];
      });
      const answer = await createExternalIdResolver({ find })(series);
      expect(answer).toEqual({
        tmdbId: null, reason: UNRESOLVED_REASONS.LOOKUP_FAILED, via: 'imdb', error: 'TMDB API request failed after 3 retries',
      });
      expect(find.mock.calls.map((c) => c[0])).toEqual(['imdb']);
    });

    it('is the same on the second source: a miss, then a failure, is unknown', async () => {
      const find = jest.fn(async (source) => {
        if (source === 'tvdb') throw new Error('HTTP 503');
        return [];
      });
      expect(await createExternalIdResolver({ find })(series)).toEqual({
        tmdbId: null, reason: 'lookup-failed', via: 'tvdb', error: 'HTTP 503',
      });
    });

    it('is the same for a movie', async () => {
      const find = jest.fn(async () => { throw new Error('timeout'); });
      const film = { mediaType: 'movie', libraryRelativePath: 'movies/X', externalIds: { imdb: 'tt0000001' } };
      expect(await createExternalIdResolver({ find })(film)).toEqual({
        tmdbId: null, reason: 'lookup-failed', via: 'imdb', error: 'timeout',
      });
    });

    it('a lookup that returns something other than a list has not answered', async () => {
      const find = jest.fn(async () => 251234);
      expect(await createExternalIdResolver({ find })(series)).toMatchObject({ tmdbId: null, reason: 'lookup-failed', via: 'imdb' });
      expect(find).toHaveBeenCalledTimes(1);
    });
  });

  describe('several entries for one id', () => {
    it('none is picked, the candidates are handed back, and the next source is not asked', async () => {
      const find = jest.fn(async (source) => (source === 'imdb' ? [999, 251234] : [251234]));
      const answer = await createExternalIdResolver({ find })(series);
      expect(answer).toEqual({ tmdbId: null, reason: UNRESOLVED_REASONS.AMBIGUOUS, via: 'imdb', candidates: [999, 251234] });
      expect(find.mock.calls.map((c) => c[0])).toEqual(['imdb']);
    });

    it('is the same for a movie, and on the second source', async () => {
      const film = { mediaType: 'movie', libraryRelativePath: 'movies/X', externalIds: { imdb: 'tt0000001' } };
      expect(await createExternalIdResolver({ find: async () => [700, 800] })(film)).toEqual({
        tmdbId: null, reason: 'ambiguous', via: 'imdb', candidates: [700, 800],
      });
      const find = async (source) => (source === 'tvdb' ? [3, 5] : []);
      expect(await createExternalIdResolver({ find })(series)).toEqual({
        tmdbId: null, reason: 'ambiguous', via: 'tvdb', candidates: [3, 5],
      });
    });
  });
});
