/**
 * Unit tests for the tmdb.config accessors — pinned around G-2 (decided
 * 2026-07-07): presence of the `metadata` key is an explicit override opt-in,
 * distinct from truthiness. `hasMetadataOverrideKey()` is the single source of
 * truth for "is this title override-managed"; these tests pin the exact cases
 * truthiness checks collapse ({} and absent).
 */
import { describe, it, expect } from '@jest/globals';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  InvalidTmdbConfigError,
  getSeasonFolders,
  getSeasonLinks,
  hasMetadataOverrideKey,
  getMetadataOverrides,
  loadTmdbConfig,
  resolveSeasonSource,
  saveTmdbConfig,
  validateTmdbConfig,
} from '../../../utils/tmdbConfig.mjs';

describe('hasMetadataOverrideKey (G-2 presence-based opt-in)', () => {
  it('absent key → not override-managed', () => {
    expect(hasMetadataOverrideKey({ update_metadata: false })).toBe(false);
    expect(hasMetadataOverrideKey({})).toBe(false);
  });

  it('present key is an opt-in even when empty or falsy — the case truthiness collapses', () => {
    expect(hasMetadataOverrideKey({ metadata: {} })).toBe(true);
    expect(hasMetadataOverrideKey({ metadata: null })).toBe(true);
  });

  it('present populated key → override-managed', () => {
    expect(hasMetadataOverrideKey({ metadata: { overview: 'Manual' } })).toBe(true);
  });

  it('tolerates non-object configs (fail-closed)', () => {
    expect(hasMetadataOverrideKey(null)).toBe(false);
    expect(hasMetadataOverrideKey(undefined)).toBe(false);
  });

  it('diverges from getMetadataOverrides truthiness exactly on present-but-falsy values', () => {
    const present = { metadata: null };
    expect(getMetadataOverrides(present)).toBe(null); // truthiness: "no overrides"
    expect(hasMetadataOverrideKey(present)).toBe(true); // presence: "override-managed"
  });
});

describe('validateTmdbConfig preserves the metadata key', () => {
  it('a present-but-empty metadata key survives validation (presence must not be normalized away)', () => {
    const validated = validateTmdbConfig({ update_metadata: false, metadata: {} });
    expect(hasMetadataOverrideKey(validated)).toBe(true);
    expect(validated.metadata).toEqual({});
  });

  it('an absent metadata key is not injected by defaults', () => {
    const validated = validateTmdbConfig({ update_metadata: false });
    expect(hasMetadataOverrideKey(validated)).toBe(false);
  });
});

describe('validateTmdbConfig backdrop_focal values (I-6a)', () => {
  it('accepts every value the auto-detector can produce, including the center-* variants', () => {
    for (const value of ['left', 'right', 'center', 'center-left', 'center-right', null]) {
      const validated = validateTmdbConfig({ backdrop_focal: value });
      expect(validated.backdrop_focal).toBe(value);
    }
  });

  it('still resets unknown values to null', () => {
    expect(validateTmdbConfig({ backdrop_focal: 'top' }).backdrop_focal).toBe(null);
    expect(validateTmdbConfig({ backdrop_focal: 'CENTER-LEFT' }).backdrop_focal).toBe(null);
    expect(validateTmdbConfig({ backdrop_focal: 42 }).backdrop_focal).toBe(null);
  });
});

describe('season links (`seasons`)', () => {
  const linked = { tmdb_id: 10, seasons: { 3: { tmdb_id: 33, season: 1 }, 1: { tmdb_id: 44, season: 2, name: 'A Story' } } };

  it('say where a season is on TMDB; one without a link is the show\'s own of that number', () => {
    expect(resolveSeasonSource(linked, 3)).toEqual({ tmdbId: 33, tmdbSeason: 1 });
    expect(resolveSeasonSource(linked, 2)).toEqual({ tmdbId: 10, tmdbSeason: 2 });
    expect(resolveSeasonSource({ tmdb_id: 10 }, 3)).toEqual({ tmdbId: 10, tmdbSeason: 3 });
  });

  it('are listed by season, and a config without any has none', () => {
    expect(getSeasonLinks(linked)).toEqual([
      { seasonNumber: 1, tmdbId: 44, tmdbSeason: 2, name: 'A Story' },
      { seasonNumber: 3, tmdbId: 33, tmdbSeason: 1, name: undefined },
    ]);
    expect(getSeasonLinks(validateTmdbConfig({}))).toEqual([]);
  });

  it('survive validation as they are, specials included', () => {
    expect(validateTmdbConfig(linked).seasons).toEqual(linked.seasons);
    expect(validateTmdbConfig({ seasons: { 0: { tmdb_id: 5, season: 0 } } }).seasons).toEqual({ 0: { tmdb_id: 5, season: 0 } });
  });

  it('may say the season is in another show\'s folder', () => {
    const config = { tmdb_id: 10, seasons: { ...linked.seasons, 4: { tmdb_id: 55, season: 2, folder: 'Other Show: Part 2...' } } };
    expect(validateTmdbConfig(config).seasons).toEqual(config.seasons);
    expect(getSeasonFolders(config)).toEqual({ 4: { folder: 'Other Show: Part 2...', season: 2 } });
    expect(getSeasonFolders(linked)).toEqual({});
    expect(getSeasonFolders(validateTmdbConfig({}))).toEqual({});
  });

  // Dropping a wrong link would fill the season from another story.
  it.each([
    ['not an object', [], 'expected an object'],
    ['null', null, 'expected an object'],
    ['a key that is no season number', { '03': { tmdb_id: 33, season: 1 } }, '"03" is not a season number'],
    ['a bare id', { 3: 33 }, 'season 3 is not an object'],
    ['no tmdb_id', { 3: { season: 1 } }, 'season 3 needs a tmdb_id'],
    ['an id as text', { 3: { tmdb_id: '33', season: 1 } }, 'season 3 needs a tmdb_id'],
    ['no season', { 3: { tmdb_id: 33 } }, 'season 3 needs the season it is in TMDB series 33'],
    ['a blank name', { 3: { tmdb_id: 33, season: 1, name: ' ' } }, 'season 3 has an empty name'],
    ['a path for a folder', { 3: { tmdb_id: 33, season: 1, folder: 'Other Show/Season 1' } }, "season 3 needs the name of a show's folder"],
    ['a way out of the library', { 3: { tmdb_id: 33, season: 1, folder: '..' } }, "season 3 needs the name of a show's folder"],
    ['a blank folder', { 3: { tmdb_id: 33, season: 1, folder: ' ' } }, "season 3 needs the name of a show's folder"],
    ['a key that does nothing', { 3: { tmdb_id: 33, season: 1, path: 'Other Show' } }, 'season 3 has an unknown key: path'],
  ])('are refused, not dropped, when wrong: %s', (_, seasons, problem) => {
    expect(() => validateTmdbConfig({ tmdb_id: 10, seasons })).toThrow(InvalidTmdbConfigError);
    expect(() => validateTmdbConfig({ tmdb_id: 10, seasons })).toThrow(problem);
  });

  it('a save with a wrong one leaves the file as it was, and a file with one does not load', async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'season-links-'));
    const file = join(dir, 'tmdb.config');
    await saveTmdbConfig(file, linked);
    await expect(saveTmdbConfig(file, { tmdb_id: 10, seasons: { 3: {} } })).rejects.toThrow(InvalidTmdbConfigError);
    expect((await loadTmdbConfig(file)).seasons).toEqual(linked.seasons);
    await fs.writeFile(file, JSON.stringify({ tmdb_id: 10, seasons: { 3: {} } }));
    await expect(loadTmdbConfig(file)).rejects.toThrow(InvalidTmdbConfigError);
    await fs.rm(dir, { recursive: true, force: true });
  });
});
