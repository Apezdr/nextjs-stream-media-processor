/**
 * The gap record of a title that was already without a video when its library
 * first ran a processor that records gaps (recordUnseenGap,
 * recordUnseenEpisodeGaps): written once by the scanners' unseen-gaps.mjs,
 * and from then on an ordinary gap record.
 *
 * What these pin:
 *
 *   - the record starts at the scan that writes it and names no file, and
 *     nothing else in the sidecar moves;
 *   - a title that has a record keeps it, and a published episode gets none;
 *   - what the record then does in a scan: it stands while the folder stays
 *     empty, a video that landed after the grace period is an arrival, one
 *     inside it is not;
 *   - the price, stated: the record cannot tell the file that went from a new
 *     one, so any file after the grace period is an arrival;
 *   - a sidecar that is missing, unreadable or cannot be written gets nothing.
 */

import { describe, it, expect, jest, beforeEach, afterEach, afterAll } from '@jest/globals';
import { promises as fs } from 'fs';
import { join } from 'path';
import os from 'os';
import { randomUUID } from 'crypto';
import {
  resolveMediaIdentity,
  recordEpisodeChanges,
  recordUnseenGap,
  recordUnseenEpisodeGaps,
  isVideoArrival,
  IDENTITY_SIDECAR,
} from '../../../utils/mediaIdentity.mjs';

const HOUR = 60 * 60 * 1000;
const GRACE = 24 * HOUR;
const OLD_DATE = '2026-01-01T00:00:00.000Z';

let tmpRoot;

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(join(os.tmpdir(), `unseen-gaps-${randomUUID()}-`));
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(async () => {
  if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true });
});

const sidecarPath = (dir) => join(dir, IDENTITY_SIDECAR);
const sidecarOf = async (dir) => JSON.parse(await fs.readFile(sidecarPath(dir), 'utf8'));
const writeSidecar = (dir, data) => fs.writeFile(sidecarPath(dir), `${JSON.stringify(data, null, 2)}\n`);
const hoursAgo = (hours) => new Date(Date.now() - hours * HOUR).toISOString();

/** Make the next sidecar write fail, as a read-only or full volume would. */
function failNextSidecarWrite() {
  const real = fs.writeFile;
  const spy = jest.spyOn(fs, 'writeFile').mockImplementation(async (path, ...rest) => {
    if (String(path).endsWith(IDENTITY_SIDECAR)) {
      spy.mockRestore();
      throw Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' });
    }
    return real.call(fs, path, ...rest);
  });
}

/** One scan of a movie folder, as the scanner hands it to resolveMediaIdentity. */
function scan(dir, rel, { videoFiles, row, rowFirstSeen = OLD_DATE, now = new Date().toISOString() }) {
  return resolveMediaIdentity({
    dir,
    libraryRelativePath: rel,
    firstSeenHint: rowFirstSeen,
    videoFiles,
    lastPublished: row === undefined ? null : { videos: row },
    graceMs: GRACE,
    now,
  });
}

/**
 * A movie folder as a processor from before the gap record left it: no video,
 * a sidecar that says nothing about that, and (the caller's `row: []`) a row
 * that published none.
 */
async function oldEmptyFolder(rel = 'movies/Old Empty') {
  const dir = join(tmpRoot, rel);
  await fs.mkdir(dir, { recursive: true });
  await scan(dir, rel, { videoFiles: ['first.mkv'], row: undefined, now: OLD_DATE });
  const data = await sidecarOf(dir);
  expect(data).toMatchObject({ firstSeen: OLD_DATE });
  expect(data).not.toHaveProperty('videoGone');
  return { dir, rel, before: data };
}

describe('recordUnseenGap', () => {
  it('starts the gap at this scan with nothing lost, and moves nothing else in the sidecar', async () => {
    const { dir, before } = await oldEmptyFolder();
    const now = '2026-12-07T10:00:00.000Z';

    expect(await recordUnseenGap({ dir, now })).toBe('recorded');

    expect(await sidecarOf(dir)).toEqual({ ...before, videoGone: { since: now, lost: [] } });
  });

  it('keeps the record a folder already has, whatever it says', async () => {
    const { dir, before } = await oldEmptyFolder();
    const record = { since: '2026-11-01T00:00:00.000Z', lost: [{ name: 'first.mkv', size: 100 }] };
    await writeSidecar(dir, { ...before, videoGone: record });

    expect(await recordUnseenGap({ dir, now: '2026-12-07T10:00:00.000Z' })).toBe('kept');

    expect((await sidecarOf(dir)).videoGone).toEqual(record);
  });

  it('replaces a record that cannot be read, which says nothing', async () => {
    const { dir, before } = await oldEmptyFolder();
    await writeSidecar(dir, { ...before, videoGone: { since: 'not a date', lost: [] } });
    const now = '2026-12-07T10:00:00.000Z';

    expect(await recordUnseenGap({ dir, now })).toBe('recorded');

    expect((await sidecarOf(dir)).videoGone).toEqual({ since: now, lost: [] });
  });

  it('writes nothing for a folder with no sidecar, and does not make one', async () => {
    const dir = join(tmpRoot, 'movies', 'No Sidecar');
    await fs.mkdir(dir, { recursive: true });

    expect(await recordUnseenGap({ dir })).toBe('no-sidecar');

    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('leaves a sidecar it cannot read exactly as it is', async () => {
    const dir = join(tmpRoot, 'movies', 'Corrupt Sidecar');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(sidecarPath(dir), '{ not json');

    expect(await recordUnseenGap({ dir })).toBe('no-sidecar');

    expect(await fs.readFile(sidecarPath(dir), 'utf8')).toBe('{ not json');
  });

  it('reports a write that did not land, and the sidecar is as it was', async () => {
    const { dir, before } = await oldEmptyFolder();
    failNextSidecarWrite();

    expect(await recordUnseenGap({ dir })).toBe('failed');

    expect(await sidecarOf(dir)).toEqual(before);
  });
});

describe('the record in the scans that follow', () => {
  it('stands while the folder stays empty, with a row and after the database is rebuilt', async () => {
    const { dir, rel } = await oldEmptyFolder();
    const since = hoursAgo(48);
    await recordUnseenGap({ dir, now: since });

    await scan(dir, rel, { videoFiles: [], row: [] });
    expect((await sidecarOf(dir)).videoGone).toEqual({ since, lost: [] });

    // No row: the record names no file, so there is nothing a row would have to vouch for.
    await scan(dir, rel, { videoFiles: [], row: undefined });
    expect((await sidecarOf(dir)).videoGone).toEqual({ since, lost: [] });
  });

  it('makes the first video after the grace period an ARRIVAL: the date moves and says what it replaced', async () => {
    const { dir, rel } = await oldEmptyFolder();
    await recordUnseenGap({ dir, now: hoursAgo(48) });
    await fs.writeFile(join(dir, 'real.mkv'), 'x'.repeat(200));
    const now = new Date().toISOString();

    const identity = await scan(dir, rel, { videoFiles: ['real.mkv'], row: [], now });

    expect(identity).toMatchObject({ arrived: true, firstSeen: now, replacedFirstSeen: OLD_DATE });
    const data = await sidecarOf(dir);
    expect(data).toMatchObject({ firstSeen: now, arrivalReplaced: OLD_DATE, previousFirstSeen: [OLD_DATE] });
    expect(data).not.toHaveProperty('videoGone');
  });

  it('moves nothing for a video that lands inside the grace period, and the gap is over', async () => {
    const { dir, rel } = await oldEmptyFolder();
    await recordUnseenGap({ dir, now: hoursAgo(1) });
    await fs.writeFile(join(dir, 'real.mkv'), 'x'.repeat(200));

    const identity = await scan(dir, rel, { videoFiles: ['real.mkv'], row: [] });

    expect(identity).toMatchObject({ arrived: false, firstSeen: OLD_DATE, replacedFirstSeen: null });
    const data = await sidecarOf(dir);
    expect(data.firstSeen).toBe(OLD_DATE);
    expect(data).not.toHaveProperty('videoGone');
    expect(data).not.toHaveProperty('arrivalReplaced');
  });

  it('moves nothing for a video that was already there when the record was written', async () => {
    const { dir, rel } = await oldEmptyFolder();
    // The file landed (now), then the record was written as starting later:
    // the gap it measures to the landing is negative.
    await fs.writeFile(join(dir, 'real.mkv'), 'x'.repeat(200));
    await recordUnseenGap({ dir, now: new Date(Date.now() + HOUR).toISOString() });

    const identity = await scan(dir, rel, {
      videoFiles: ['real.mkv'],
      row: [],
      now: new Date(Date.now() + 72 * HOUR).toISOString(),
    });

    expect(identity).toMatchObject({ arrived: false, firstSeen: OLD_DATE });
    expect(await sidecarOf(dir)).not.toHaveProperty('videoGone');
  });

  it('cannot tell the file that went from a new one: any file after the grace period is an arrival', () => {
    // What a record with its start would have kept the date for: the same
    // file back. This one names no file, so there is nothing to match it to.
    const unseen = { since: '2026-12-01T00:00:00.000Z', lost: [] };
    const seen = { since: '2026-12-01T00:00:00.000Z', lost: [{ name: 'first.mkv', size: 100 }] };
    const back = [{ name: 'first.mkv', size: 100, landedAt: Date.parse('2026-12-05T00:00:00.000Z') }];
    const when = { now: '2026-12-05T00:01:00.000Z', graceMs: GRACE };

    expect(isVideoArrival(seen, back, when)).toBe(false);
    expect(isVideoArrival(unseen, back, when)).toBe(true);
  });

  it('is replaced by the gap a scan does see start: a video published and then gone names its files', async () => {
    const { dir, rel } = await oldEmptyFolder();
    await recordUnseenGap({ dir, now: hoursAgo(1) });
    const now = new Date().toISOString();

    await scan(dir, rel, { videoFiles: [], row: [{ name: 'first.mkv', size: 100 }], now });

    expect((await sidecarOf(dir)).videoGone).toEqual({ since: now, lost: [{ name: 'first.mkv', size: 100 }] });
  });
});

describe('recordUnseenEpisodeGaps', () => {
  /** A show sidecar that knows four episodes, one of them in a recorded gap. */
  async function show() {
    const dir = join(tmpRoot, 'tv', 'Old Show');
    await fs.mkdir(dir, { recursive: true });
    await resolveMediaIdentity({ dir, libraryRelativePath: 'tv/Old Show', now: OLD_DATE });
    await recordEpisodeChanges({
      dir,
      added: { s01e01: OLD_DATE, s01e02: OLD_DATE, s01e03: OLD_DATE, s02e01: OLD_DATE },
      gone: { s01e03: { since: '2026-11-01T00:00:00.000Z', lost: [{ name: 'e03.mkv', size: 30 }] } },
    });
    return dir;
  }

  it('starts the gap of each episode the sidecar knows and the row does not publish, and of no other', async () => {
    const dir = await show();
    const before = await sidecarOf(dir);
    const now = '2026-12-07T10:00:00.000Z';
    // The row publishes s01e01 only: s01e02 and s02e01 are gone with no record,
    // s01e03 is gone with one.
    const published = new Map([['s01e01', [{ name: 'e01.mkv', size: 10 }]]]);

    expect(await recordUnseenEpisodeGaps({ dir, published, now })).toEqual({
      recorded: ['s01e02', 's02e01'],
      failed: [],
    });

    expect(await sidecarOf(dir)).toEqual({
      ...before,
      episodesGone: {
        s01e02: { since: now, lost: [] },
        s01e03: before.episodesGone.s01e03,
        s02e01: { since: now, lost: [] },
      },
    });
  });

  it('counts an episode the row publishes without knowing its files as published', async () => {
    const dir = await show();
    const before = await sidecarOf(dir);
    // null: published, but its size is not on record (publishedEpisodeVideos).
    const published = new Map([['s01e01', null], ['s01e02', null], ['s02e01', []]]);

    expect(await recordUnseenEpisodeGaps({ dir, published })).toEqual({ recorded: [], failed: [] });

    expect(await sidecarOf(dir)).toEqual(before);
  });

  it('writes nothing for a show with no sidecar, which it says, or with no episode map', async () => {
    // No sidecar that can be read: null, not "nothing to record"
    const none = join(tmpRoot, 'tv', 'No Sidecar');
    await fs.mkdir(none, { recursive: true });
    expect(await recordUnseenEpisodeGaps({ dir: none, published: new Map() })).toBeNull();
    expect(await fs.readdir(none)).toEqual([]);
    expect(await recordUnseenEpisodeGaps({ dir: join(tmpRoot, 'tv', 'No Folder'), published: new Map() })).toBeNull();
    const torn = join(tmpRoot, 'tv', 'Torn Sidecar');
    await fs.mkdir(torn, { recursive: true });
    await fs.writeFile(sidecarPath(torn), '{"v":1,"id":"mid:');
    expect(await recordUnseenEpisodeGaps({ dir: torn, published: new Map() })).toBeNull();
    expect(await fs.readFile(sidecarPath(torn), 'utf8')).toBe('{"v":1,"id":"mid:');

    const bare = join(tmpRoot, 'tv', 'Bare Show');
    await fs.mkdir(bare, { recursive: true });
    await resolveMediaIdentity({ dir: bare, libraryRelativePath: 'tv/Bare Show', now: OLD_DATE });
    const before = await sidecarOf(bare);
    expect(await recordUnseenEpisodeGaps({ dir: bare, published: new Map() })).toEqual({ recorded: [], failed: [] });
    expect(await sidecarOf(bare)).toEqual(before);
  });

  it('reports the episodes whose record could not be written, and the sidecar is as it was', async () => {
    const dir = await show();
    const before = await sidecarOf(dir);
    failNextSidecarWrite();

    expect(await recordUnseenEpisodeGaps({ dir, published: new Map([['s01e01', []]]) })).toEqual({
      recorded: [],
      failed: ['s01e02', 's02e01'],
    });

    expect(await sidecarOf(dir)).toEqual(before);
  });
});
