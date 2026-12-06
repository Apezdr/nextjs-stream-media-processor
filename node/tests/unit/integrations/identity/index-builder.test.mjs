/**
 * The per-tick index: providers are isolated from each other, and when two
 * of them claim one folder with different ids the earlier one wins and the
 * disagreement is kept, not silently resolved.
 */
import { describe, it, expect, jest } from '@jest/globals';
import { IdentityProvider } from '../../../../integrations/identity/provider.mjs';
import { buildIdentityIndex, IdentityIndex } from '../../../../integrations/identity/index-builder.mjs';

class FakeProvider extends IdentityProvider {
  constructor(name, mediaType, claims, { fail = null } = {}) {
    super({ name, mediaTypes: [mediaType] });
    this.mediaType = mediaType;
    this.claims = claims;
    this.fail = fail;
  }

  async fetchClaims() {
    if (this.fail) throw this.fail;
    return this.claims.map(([folder, tmdbId]) =>
      this.makeClaim({ mediaType: this.mediaType, libraryRelativePath: `${this.mediaType === 'movie' ? 'movies' : 'tv'}/${folder}`, tmdbId })
    );
  }
}

describe('buildIdentityIndex', () => {
  it('merges claims across providers and media types', async () => {
    const index = await buildIdentityIndex([
      new FakeProvider('radarr', 'movie', [['Dune (2021)', 438631]]),
      new FakeProvider('sonarr', 'tv', [['Kingdom (2019)', 83097]]),
    ]);
    expect(index.size).toBe(2);
    expect(index.get('movies/Dune (2021)')).toMatchObject({ tmdbId: 438631, source: 'radarr' });
    expect(index.get('tv/Kingdom (2019)')).toMatchObject({ tmdbId: 83097, source: 'sonarr' });
    expect(index.get('movies/Nope')).toBeNull();
    expect(index.claimsFor('tv')).toHaveLength(1);
    expect(index.hasData).toBe(true);
    expect(index.providers.map((p) => p.ok)).toEqual([true, true]);
  });

  it('a failing provider contributes nothing and is recorded; the others still count', async () => {
    const index = await buildIdentityIndex([
      new FakeProvider('radarr', 'movie', [], { fail: new Error('ECONNREFUSED') }),
      new FakeProvider('sonarr', 'tv', [['Kingdom (2019)', 83097]]),
    ]);
    expect(index.size).toBe(1);
    expect(index.providers[0]).toMatchObject({ name: 'radarr', ok: false, error: 'ECONNREFUSED', claims: 0 });
    expect(index.providers[1]).toMatchObject({ name: 'sonarr', ok: true, claims: 1 });
    expect(index.hasData).toBe(true);
  });

  it('every provider failing → hasData is false so the reconciler leaves the library alone', async () => {
    const index = await buildIdentityIndex([
      new FakeProvider('radarr', 'movie', [], { fail: new Error('down') }),
    ]);
    expect(index.hasData).toBe(false);
    expect(index.size).toBe(0);
  });

  it('first provider wins a disagreement and the conflict is kept', async () => {
    const index = await buildIdentityIndex([
      new FakeProvider('radarr', 'movie', [['Dune (2021)', 438631]]),
      new FakeProvider('other', 'movie', [['Dune (2021)', 999], ['Arrival (2016)', 329865]]),
    ]);
    expect(index.get('movies/Dune (2021)').source).toBe('radarr');
    expect(index.get('movies/Arrival (2016)').source).toBe('other');
    expect(index.providerConflicts).toEqual([
      { libraryRelativePath: 'movies/Dune (2021)', kept: { source: 'radarr', tmdbId: 438631 }, dropped: { source: 'other', tmdbId: 999 } },
    ]);
  });

  it('agreeing providers produce no conflict', async () => {
    const index = await buildIdentityIndex([
      new FakeProvider('radarr', 'movie', [['Dune (2021)', 438631]]),
      new FakeProvider('other', 'movie', [['Dune (2021)', 438631]]),
    ]);
    expect(index.providerConflicts).toEqual([]);
    expect(index.size).toBe(1);
  });

  it('an empty provider list yields an empty index with no data', async () => {
    const index = await buildIdentityIndex([]);
    expect(index).toBeInstanceOf(IdentityIndex);
    expect(index.hasData).toBe(false);
    expect(index.summary()).toMatchObject({ size: 0, providers: [], providerConflicts: 0 });
  });
});

describe('fingerprints (the change detector)', () => {
  class ItemProvider extends IdentityProvider {
    constructor(name, items, { fail = null } = {}) {
      super({ name, mediaTypes: ['movie'] });
      this.items = items;
      this.fail = fail;
    }

    async fetchClaims() {
      if (this.fail) throw this.fail;
      return this.items.map((item) =>
        this.makeClaim({
          mediaType: 'movie',
          libraryRelativePath: `movies/${item.folder}`,
          tmdbId: item.tmdbId,
          hasFile: item.hasFile,
          providerPath: `/root/${item.folder}`,
          title: item.title,
          released: item.released,
          arrStatus: item.arrStatus,
          monitored: item.monitored,
        })
      );
    }
  }

  const base = [
    { folder: 'The End!', tmdbId: 464737, hasFile: false, title: 'The End?' },
    { folder: 'Dune (2021)', tmdbId: 438631, hasFile: true, title: 'Dune' },
  ];

  it('is stable across order and fields outside (path, tmdbId, hasFile)', async () => {
    const a = await buildIdentityIndex([new ItemProvider('radarr', base)]);
    const reordered = await buildIdentityIndex([new ItemProvider('radarr', [...base].reverse())]);
    const retitled = await buildIdentityIndex([new ItemProvider('radarr', base.map((i) => ({ ...i, title: i.title.toUpperCase(), monitored: false })))]);
    expect(reordered.fingerprint).toBe(a.fingerprint);
    expect(retitled.fingerprint).toBe(a.fingerprint);
    expect(a.allOk).toBe(true);
    expect(a.providers[0].fingerprint).toHaveLength(40);
  });

  it('moves when a path or hasFile changes (the production case: Radarr repointed and rescanned)', async () => {
    const before = await buildIdentityIndex([new ItemProvider('radarr', base)]);
    const repointed = base.map((i) => (i.tmdbId === 464737 ? { ...i, folder: 'The End?', hasFile: true } : i));
    const after = await buildIdentityIndex([new ItemProvider('radarr', repointed)]);
    expect(after.fingerprint).not.toBe(before.fingerprint);

    const onlyHasFile = base.map((i) => (i.tmdbId === 464737 ? { ...i, hasFile: true } : i));
    expect((await buildIdentityIndex([new ItemProvider('radarr', onlyHasFile)])).fingerprint).not.toBe(before.fingerprint);
  });

  it('art is not in the fingerprint', async () => {
    const a = await buildIdentityIndex([new ItemProvider('radarr', base)]);
    const withArt = base.map((i) => ({ ...i, art: { poster: 'https://image.tmdb.org/t/p/original/x.jpg', backdrop: null } }));
    class ArtProvider extends ItemProvider {
      async fetchClaims() {
        const claims = await super.fetchClaims();
        return claims.map((c, idx) => ({ ...c, art: withArt[idx].art }));
      }
    }
    expect((await buildIdentityIndex([new ArtProvider('radarr', withArt)])).fingerprint).toBe(a.fingerprint);
  });

  it('moves on release day (released flips) but not on monitored or arrStatus alone', async () => {
    const announced = base.map((i) => (i.tmdbId === 464737 ? { ...i, released: false, arrStatus: 'announced', monitored: true } : i));
    const before = await buildIdentityIndex([new ItemProvider('radarr', announced)]);

    const unmonitored = announced.map((i) => (i.tmdbId === 464737 ? { ...i, monitored: false } : i));
    expect((await buildIdentityIndex([new ItemProvider('radarr', unmonitored)])).fingerprint).toBe(before.fingerprint);

    const inCinemas = announced.map((i) => (i.tmdbId === 464737 ? { ...i, arrStatus: 'inCinemas' } : i));
    expect((await buildIdentityIndex([new ItemProvider('radarr', inCinemas)])).fingerprint).toBe(before.fingerprint);

    const released = announced.map((i) => (i.tmdbId === 464737 ? { ...i, released: true, arrStatus: 'released' } : i));
    expect((await buildIdentityIndex([new ItemProvider('radarr', released)])).fingerprint).not.toBe(before.fingerprint);
  });

  it('a failed provider records the failure on lastFetch and never yields a stable fingerprint', async () => {
    const provider = new ItemProvider('radarr', base, { fail: new Error('HTTP 503') });
    const a = await buildIdentityIndex([provider]);
    const b = await buildIdentityIndex([provider]);
    expect(provider.lastFetch).toMatchObject({ ok: false, error: 'HTTP 503', claims: 0 });
    expect(a.allOk).toBe(false);
    expect(a.coveredTypes.has('movie')).toBe(false);
    expect(a.providers[0].fingerprint).toBeNull();
    expect(a.fingerprint).not.toBe(b.fingerprint);
  });

  it('a success after a failure replaces the failure record', async () => {
    const provider = new ItemProvider('radarr', base, { fail: new Error('down') });
    await buildIdentityIndex([provider]);
    provider.fail = null;
    const index = await buildIdentityIndex([provider]);
    expect(provider.lastFetch).toMatchObject({ ok: true, claims: 2 });
    expect(provider.lastFetch.error).toBeUndefined();
    expect(index.coveredTypes.has('movie')).toBe(true);
  });
});

describe('unidentified claims and the external-id resolver', () => {
  class ExtProvider extends IdentityProvider {
    constructor(name, mediaType, items) {
      super({ name, mediaTypes: [mediaType] });
      this.mediaType = mediaType;
      this.items = items;
    }

    async fetchClaims() {
      return this.items.map((item) =>
        this.makeClaim({
          mediaType: this.mediaType,
          libraryRelativePath: `${this.mediaType === 'tv' ? 'tv' : 'movies'}/${item.folder}`,
          tmdbId: item.tmdbId ?? null,
          externalIds: item.externalIds ?? {},
          providerPath: `/root/${item.folder}`,
          hasFile: true,
        })
      );
    }
  }

  const wayfinders = { folder: 'The Wayfinders', tmdbId: 0, externalIds: { tvdb: 470313, imdb: 'tt29712397' } };
  const kingdom = { folder: 'Kingdom (2019)', tmdbId: 83097, externalIds: { tvdb: 354167 } };

  it('makeClaim refuses a claim with neither a tmdbId nor an external id', () => {
    const p = new ExtProvider('sonarr', 'tv', []);
    expect(() => p.makeClaim({ mediaType: 'tv', libraryRelativePath: 'tv/X', tmdbId: 0 })).toThrow(/external id/);
  });

  it('without a resolver, the claim is kept apart as unidentified and the folder is known but not identified', async () => {
    const index = await buildIdentityIndex([new ExtProvider('sonarr', 'tv', [wayfinders, kingdom])]);
    expect(index.size).toBe(1);
    expect(index.unidentifiedCount).toBe(1);
    expect(index.has('tv/The Wayfinders')).toBe(false);
    expect(index.knows('tv/The Wayfinders')).toBe(true);
    expect(index.unidentifiedFor('tv')[0]).toMatchObject({ tmdbId: null, externalIds: { tvdb: 470313, imdb: 'tt29712397' } });
    expect(index.providers[0]).toMatchObject({ claims: 2, unidentified: 1, resolved: 0 });
    expect(index.summary().unidentified).toBe(1);
  });

  it('a resolver hit promotes the claim to an identified one and records how', async () => {
    const resolveExternalId = jest.fn(async (claim) => (claim.externalIds.imdb === 'tt29712397' ? { tmdbId: 251234, via: 'imdb' } : null));
    const index = await buildIdentityIndex([new ExtProvider('sonarr', 'tv', [wayfinders, kingdom])], { resolveExternalId });
    expect(resolveExternalId).toHaveBeenCalledTimes(1); // only the unidentified claim is offered
    expect(index.get('tv/The Wayfinders')).toMatchObject({ tmdbId: 251234, resolvedVia: 'imdb', source: 'sonarr' });
    expect(index.unidentifiedCount).toBe(0);
    expect(index.providers[0]).toMatchObject({ claims: 2, unidentified: 0, resolved: 1 });
  });

  it('a resolver miss leaves the claim unidentified; a resolution appearing later moves the fingerprint', async () => {
    const miss = await buildIdentityIndex([new ExtProvider('sonarr', 'tv', [wayfinders])], { resolveExternalId: async () => null });
    const hit = await buildIdentityIndex([new ExtProvider('sonarr', 'tv', [wayfinders])], { resolveExternalId: async () => ({ tmdbId: 251234, via: 'tvdb' }) });
    expect(miss.unidentifiedCount).toBe(1);
    expect(hit.unidentifiedCount).toBe(0);
    expect(miss.fingerprint).not.toBe(hit.fingerprint);
    // And the unidentified fingerprint itself is stable run to run.
    const missAgain = await buildIdentityIndex([new ExtProvider('sonarr', 'tv', [wayfinders])], { resolveExternalId: async () => null });
    expect(missAgain.fingerprint).toBe(miss.fingerprint);
  });

  it('an identified claim from another provider wins over an unidentified one for the same folder', async () => {
    const index = await buildIdentityIndex([
      new ExtProvider('sonarr', 'tv', [wayfinders]),
      new ExtProvider('other', 'tv', [{ folder: 'The Wayfinders', tmdbId: 251234 }]),
    ]);
    expect(index.get('tv/The Wayfinders')).toMatchObject({ tmdbId: 251234, source: 'other' });
    expect(index.unidentifiedCount).toBe(0);
    expect(index.providerConflicts).toEqual([]);
  });

  /**
   * A provider goes on reporting a title without a TMDB id, so every pull
   * finds the same thing again. Production, 2026-12-06: one series Sonarr had
   * carried with tmdbId 0 for ten weeks was resolved on each of the job's
   * pulls (one a minute) and each scan tick's (one every three), and every
   * one of them logged the resolution at info: 1,920 lines a day, an eighth
   * of the whole log, all saying the same thing.
   */
  describe('what is logged about them: when it appears or changes, not on every pull', () => {
    const fakeLogger = () => ({ info: jest.fn(), debug: jest.fn(), warn: jest.fn() });
    const said = (fn, pattern) => fn.mock.calls.map(([message]) => message).filter((message) => pattern.test(message));
    const resolveTo = (tmdbId, via = 'imdb') => async () => ({ tmdbId, via });
    const resolvedLine = 'identity: resolved tv/The Wayfinders to TMDB 251234 via imdb (sonarr)';
    const unresolvedLine = "identity: provider 'sonarr' manages 1 title(s) with no TMDB id that TMDB could not resolve either";

    it('a resolution found again on every pull is logged at info once, then at debug', async () => {
      const logger = fakeLogger();
      const announced = new Map();
      const provider = new ExtProvider('sonarr', 'tv', [wayfinders, kingdom]);
      for (let pull = 0; pull < 4; pull++) {
        const index = await buildIdentityIndex([provider], { logger, resolveExternalId: resolveTo(251234), announced });
        // Still resolved on every pull: only the log line is held back.
        expect(index.get('tv/The Wayfinders')).toMatchObject({ tmdbId: 251234, resolvedVia: 'imdb' });
        expect(index.providers[0]).toMatchObject({ unidentified: 0, resolved: 1 });
      }
      expect(said(logger.info, /resolved/)).toEqual([resolvedLine]);
      expect(said(logger.debug, /resolved/)).toEqual([resolvedLine, resolvedLine, resolvedLine]);
    });

    it('a caller that keeps nothing between builds gets the line from every build', async () => {
      const logger = fakeLogger();
      const provider = new ExtProvider('sonarr', 'tv', [wayfinders]);
      await buildIdentityIndex([provider], { logger, resolveExternalId: resolveTo(251234) });
      await buildIdentityIndex([provider], { logger, resolveExternalId: resolveTo(251234) });
      expect(said(logger.info, /resolved/)).toEqual([resolvedLine, resolvedLine]);
    });

    it('a different answer for the same folder is news', async () => {
      const logger = fakeLogger();
      const announced = new Map();
      const provider = new ExtProvider('sonarr', 'tv', [wayfinders]);
      await buildIdentityIndex([provider], { logger, resolveExternalId: resolveTo(251234), announced });
      await buildIdentityIndex([provider], { logger, resolveExternalId: resolveTo(289024), announced });
      await buildIdentityIndex([provider], { logger, resolveExternalId: resolveTo(289024), announced });
      await buildIdentityIndex([provider], { logger, resolveExternalId: resolveTo(289024, 'tvdb'), announced });
      expect(said(logger.info, /resolved/)).toEqual([
        resolvedLine,
        'identity: resolved tv/The Wayfinders to TMDB 289024 via imdb (sonarr)',
        'identity: resolved tv/The Wayfinders to TMDB 289024 via tvdb (sonarr)',
      ]);
    });

    it('a title the provider comes to identify itself is forgotten, so losing the id again is news', async () => {
      const logger = fakeLogger();
      const announced = new Map();
      const resolveExternalId = jest.fn(resolveTo(251234));
      const provider = new ExtProvider('sonarr', 'tv', [wayfinders]);
      await buildIdentityIndex([provider], { logger, resolveExternalId, announced });

      provider.items = [{ ...wayfinders, tmdbId: 251234 }];
      await buildIdentityIndex([provider], { logger, resolveExternalId, announced });
      expect(resolveExternalId).toHaveBeenCalledTimes(1); // the provider's own id needs no lookup
      expect(said(logger.info, /resolved/)).toHaveLength(1);
      expect(said(logger.debug, /resolved/)).toHaveLength(0);

      provider.items = [wayfinders];
      await buildIdentityIndex([provider], { logger, resolveExternalId, announced });
      expect(said(logger.info, /resolved/)).toEqual([resolvedLine, resolvedLine]);
    });

    it('a pull that fails forgets nothing, so the next good pull does not repeat the line', async () => {
      const logger = fakeLogger();
      const announced = new Map();
      const provider = new ExtProvider('sonarr', 'tv', [wayfinders]);
      const pull = provider.fetchClaims.bind(provider);
      await buildIdentityIndex([provider], { logger, resolveExternalId: resolveTo(251234), announced });

      provider.fetchClaims = async () => { throw new Error('HTTP 503'); };
      const down = await buildIdentityIndex([provider], { logger, resolveExternalId: resolveTo(251234), announced });
      expect(down.hasData).toBe(false);
      expect(said(logger.warn, /failed this tick/)).toHaveLength(1);

      provider.fetchClaims = pull;
      await buildIdentityIndex([provider], { logger, resolveExternalId: resolveTo(251234), announced });
      expect(said(logger.info, /resolved/)).toEqual([resolvedLine]);
      expect(said(logger.debug, /resolved/)).toEqual([resolvedLine]);
    });

    it('titles TMDB cannot resolve either are counted when the set of them changes', async () => {
      const logger = fakeLogger();
      const announced = new Map();
      const other = { folder: 'Another Show', tmdbId: 0, externalIds: { tvdb: 1 } };
      const provider = new ExtProvider('sonarr', 'tv', [wayfinders, kingdom]);
      const build = () => buildIdentityIndex([provider], { logger, resolveExternalId: async () => null, announced });

      await build();
      await build();
      expect(said(logger.info, /could not resolve/)).toEqual([unresolvedLine]);
      expect(said(logger.debug, /could not resolve/)).toEqual([unresolvedLine]);

      // The same count, a different title: the line would read the same, and it is still news.
      provider.items = [other, kingdom];
      await build();
      expect(said(logger.info, /could not resolve/)).toEqual([unresolvedLine, unresolvedLine]);

      provider.items = [wayfinders, other];
      await build();
      expect(said(logger.info, /could not resolve/)[2]).toMatch(/manages 2 title\(s\)/);

      // None left, then one again: said again, because nothing was being said in between.
      provider.items = [kingdom];
      await build();
      provider.items = [other, kingdom];
      await build();
      expect(said(logger.info, /could not resolve/)).toHaveLength(4);
      expect(said(logger.debug, /could not resolve/)).toHaveLength(1);
    });

    it('each provider is remembered apart from the others', async () => {
      const logger = fakeLogger();
      const announced = new Map();
      const film = { folder: 'A Film (2026)', tmdbId: 0, externalIds: { imdb: 'tt0000001' } };
      const providers = [new ExtProvider('radarr', 'movie', [film]), new ExtProvider('sonarr', 'tv', [wayfinders])];
      const resolveExternalId = async (claim) => ({ tmdbId: claim.mediaType === 'movie' ? 900001 : 251234, via: 'imdb' });
      await buildIdentityIndex(providers, { logger, resolveExternalId, announced });
      await buildIdentityIndex(providers, { logger, resolveExternalId, announced });
      expect(said(logger.info, /resolved/)).toEqual([
        'identity: resolved movies/A Film (2026) to TMDB 900001 via imdb (radarr)',
        resolvedLine,
      ]);
      expect(said(logger.debug, /resolved/)).toHaveLength(2);
    });
  });
});

describe('IdentityProvider contract guards', () => {
  it('rejects reserved and malformed names', () => {
    expect(() => new FakeProvider('manual', 'movie', [])).toThrow(/reserved/);
    expect(() => new FakeProvider('auto', 'movie', [])).toThrow(/reserved/);
    expect(() => new FakeProvider('Radarr', 'movie', [])).toThrow(/lowercase token/);
    expect(() => new FakeProvider('ok', 'music', [])).toThrow(/unknown media type/);
  });

  it('a provider without parseWebhook does not claim webhook support', () => {
    expect(new FakeProvider('plain', 'movie', []).supportsWebhook).toBe(false);
  });
});
