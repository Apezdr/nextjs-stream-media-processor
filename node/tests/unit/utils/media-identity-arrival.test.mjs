/**
 * firstSeen is seeded once and moves for one reason only: an ARRIVAL. A movie
 * folder, or an episode, that held no video for longer than the grace period
 * and then holds a file it did not hold before, has arrived again.
 *
 * These tests pin what must NOT be an arrival, because each is how a wrong
 * rule would put old titles at the top of a "recently added" list: an upgrade
 * caught mid-swap (too short), the same file coming back (a mount that
 * returned), a file that cannot be read, a gap no scan saw the start of, a gap
 * record the row does not agree with (a sidecar restored from a backup, a
 * write that did not land), a rebuilt database, and a processor that was down
 * while the new file landed.
 */

import { describe, it, expect, jest, beforeEach, afterEach, afterAll } from '@jest/globals';
import { promises as fs } from 'fs';
import { join } from 'path';
import os from 'os';
import { randomUUID } from 'crypto';
import {
  resolveMediaIdentity,
  repointMediaIdentity,
  recordEpisodeChanges,
  recordEpisodesFirstSeen,
  isVideoArrival,
  videoPrintsOf,
  publishedVideoPrints,
  videoReturnGraceMs,
  VIDEO_RETURN_GRACE_HOURS_DEFAULT,
  IDENTITY_SIDECAR,
} from '../../../utils/mediaIdentity.mjs';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const GRACE = 24 * HOUR;

let tmpRoot;

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(join(os.tmpdir(), `media-identity-arrival-${randomUUID()}-`));
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(async () => {
  if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true });
});

async function makeDir(rel) {
  const dir = join(tmpRoot, rel);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

async function sidecarOf(dir) {
  return JSON.parse(await fs.readFile(join(dir, IDENTITY_SIDECAR), 'utf8'));
}

/** A video file of `size` bytes, and its name-and-size print. */
async function writeVideo(dir, name, size) {
  await fs.writeFile(join(dir, name), 'x'.repeat(size));
  return { name, size };
}

/**
 * Make the next sidecar write fail, as a read-only or full volume would. The
 * module under test and this file share one `fs.promises`, so the spy reaches
 * its writes; every other write (the videos these tests create) goes through.
 */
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

/**
 * One scan of a movie folder: what the scanner hands resolveMediaIdentity.
 * `row` is what the folder's row published before this scan: an array of
 * prints ([] for a row without a video), null for a row with a video whose
 * size is not on record, and left out for a folder with no row.
 * `rowFirstSeen` is the date that row carries.
 */
function scan(dir, rel, { videoFiles, row, rowFirstSeen = null, now }) {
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

describe('isVideoArrival', () => {
  const SINCE = '2026-10-05T06:00:00.000Z';
  const gone = { since: SINCE, lost: [{ name: 'first.mkv', size: 100 }] };
  const later = { now: '2026-11-17T00:00:00.000Z', graceMs: GRACE };

  it('is an arrival: a different file after the grace period', () => {
    expect(isVideoArrival(gone, [{ name: 'second.mkv', size: 200 }], later)).toBe(true);
  });

  it('is an arrival: the same NAME with a different size (a manager that names every release alike)', () => {
    expect(isVideoArrival(gone, [{ name: 'first.mkv', size: 999 }], later)).toBe(true);
  });

  it('is not an arrival inside the grace period, even one millisecond short', () => {
    const since = Date.parse(SINCE);
    const short = { now: new Date(since + GRACE - 1).toISOString(), graceMs: GRACE };
    const exact = { now: new Date(since + GRACE).toISOString(), graceMs: GRACE };
    expect(isVideoArrival(gone, [{ name: 'second.mkv', size: 200 }], short)).toBe(false);
    expect(isVideoArrival(gone, [{ name: 'second.mkv', size: 200 }], exact)).toBe(true);
  });

  it('is not an arrival when the same file is back, however long it was gone', () => {
    expect(isVideoArrival(gone, [{ name: 'first.mkv', size: 100 }], later)).toBe(false);
  });

  it('is not an arrival when the same bytes are back under another name (a renamed restore)', () => {
    expect(isVideoArrival(gone, [{ name: 'First (2026).mkv', size: 100 }], later)).toBe(false);
  });

  it('is not an arrival when any of the files is one that went', () => {
    const videos = [{ name: 'second.mkv', size: 200 }, { name: 'first.mkv', size: 100 }];
    expect(isVideoArrival(gone, videos, later)).toBe(false);
  });

  it('is not an arrival when a size could not be read and there are lost files to compare with', () => {
    expect(isVideoArrival(gone, [{ name: 'second.mkv', size: null }], later)).toBe(false);
  });

  it('is an arrival when nothing went (a new folder that had no video yet), whatever the file', () => {
    const placeholder = { since: SINCE, lost: [] };
    expect(isVideoArrival(placeholder, [{ name: 'second.mkv', size: 200 }], later)).toBe(true);
  });

  it('is not an arrival when a size could not be read, though nothing went: an unreadable file is evidence of nothing', () => {
    // It has no landing time either, so the gap would be measured to this scan.
    const placeholder = { since: SINCE, lost: [] };
    expect(isVideoArrival(placeholder, [{ name: 'second.mkv', size: null }], later)).toBe(false);
    const videos = [{ name: 'second.mkv', size: 200, landedAt: Date.parse(later.now) }, { name: 'third.mkv', size: null }];
    expect(isVideoArrival(placeholder, videos, later)).toBe(false);
  });

  it('is never an arrival without a gap record, with a malformed one, or without a video', () => {
    expect(isVideoArrival(null, [{ name: 'a.mkv', size: 1 }], later)).toBe(false);
    expect(isVideoArrival({ since: 'not a date', lost: [] }, [{ name: 'a.mkv', size: 1 }], later)).toBe(false);
    expect(isVideoArrival(gone, [], later)).toBe(false);
  });

  describe('the gap ends when the file LANDED, not when a scan found it', () => {
    const since = Date.parse(SINCE);
    const landed = (minutesIntoTheGap, size = 200) => ({
      name: 'second.mkv', size, landedAt: since + minutesIntoTheGap * MINUTE,
    });

    it('is not an arrival when the file landed minutes into the gap and the scan came weeks later', () => {
      // An upgrade caught mid-swap, then a processor that was down.
      expect(isVideoArrival(gone, [landed(11)], later)).toBe(false);
    });

    it('is an arrival when the file itself landed after the grace period', () => {
      expect(isVideoArrival(gone, [landed(25 * 60)], later)).toBe(true);
    });

    it('is not an arrival for a file that was already there before the gap began', () => {
      // Another disk mounted in the folder's place: old files, not new ones.
      expect(isVideoArrival(gone, [landed(-30 * 24 * 60)], later)).toBe(false);
    });

    it('goes by the first of several files to land', () => {
      expect(isVideoArrival(gone, [landed(25 * 60), landed(11, 300)], later)).toBe(false);
    });

    it('never ends the gap later than the scan, whatever the file says (a clock that runs ahead)', () => {
      const short = { now: new Date(since + 10 * MINUTE).toISOString(), graceMs: GRACE };
      expect(isVideoArrival(gone, [landed(48 * 60)], short)).toBe(false);
    });
  });
});

describe('videoPrintsOf and publishedVideoPrints', () => {
  it('reads published sources (filename) and prints (name), and drops what has no size', () => {
    expect(
      videoPrintsOf([
        { filename: 'a.mkv', size: 10, container: 'mkv' },
        { name: 'b.mp4', size: 20 },
        { filename: 'c.mkv', size: null },
        { size: 30 },
        null,
      ])
    ).toEqual([{ name: 'a.mkv', size: 10 }, { name: 'b.mp4', size: 20 }]);
    expect(videoPrintsOf(undefined)).toEqual([]);
  });

  it('gives the print of every video a row published, and [] for a row without one', () => {
    expect(publishedVideoPrints([{ filename: 'a.mkv', size: 10 }, { filename: 'b.mp4', size: 20 }], true)).toEqual([
      { name: 'a.mkv', size: 10 },
      { name: 'b.mp4', size: 20 },
    ]);
    expect(publishedVideoPrints([], false)).toEqual([]);
    expect(publishedVideoPrints(undefined, false)).toEqual([]);
  });

  it('gives null, not a partial list, when a published video cannot be told from another', () => {
    // One source without a size; and a row that published a video but lists no sources.
    expect(publishedVideoPrints([{ filename: 'a.mkv', size: 10 }, { filename: 'b.mkv', size: null }], true)).toBeNull();
    expect(publishedVideoPrints(undefined, true)).toBeNull();
  });
});

describe('videoReturnGraceMs', () => {
  it('defaults to a day', () => {
    expect(VIDEO_RETURN_GRACE_HOURS_DEFAULT).toBe(24);
    expect(videoReturnGraceMs({})).toBe(GRACE);
    expect(videoReturnGraceMs({ VIDEO_RETURN_GRACE_HOURS: '' })).toBe(GRACE);
  });

  it('reads hours, fractions and zero', () => {
    expect(videoReturnGraceMs({ VIDEO_RETURN_GRACE_HOURS: '6' })).toBe(6 * HOUR);
    expect(videoReturnGraceMs({ VIDEO_RETURN_GRACE_HOURS: '0.5' })).toBe(HOUR / 2);
    expect(videoReturnGraceMs({ VIDEO_RETURN_GRACE_HOURS: '0' })).toBe(0);
  });

  it('falls back to the default for a value that is not a number of hours', () => {
    expect(videoReturnGraceMs({ VIDEO_RETURN_GRACE_HOURS: 'soon' })).toBe(GRACE);
    expect(videoReturnGraceMs({ VIDEO_RETURN_GRACE_HOURS: '-3' })).toBe(GRACE);
  });
});

describe('a movie folder: the gap and what ends it', () => {
  const REL = 'movies/Some Movie';
  const FIRST_SEEN = '2026-10-05T05:45:03.308Z';
  const GONE_AT = '2026-10-05T05:53:00.000Z';
  const ARRIVED_AT = '2026-11-17T00:09:05.000Z';
  const FIRST = { name: 'first.mkv', size: 100 };

  /** A folder that got a file, lost it a few minutes later, and has had its gap recorded. */
  async function folderThatLostItsVideo() {
    const dir = await makeDir(REL);
    await writeVideo(dir, 'first.mkv', 100);
    await scan(dir, REL, { videoFiles: ['first.mkv'], now: FIRST_SEEN });
    await fs.rm(join(dir, 'first.mkv'));
    // The row still publishes the file: this is the scan that finds it gone.
    await scan(dir, REL, { videoFiles: [], row: [FIRST], rowFirstSeen: FIRST_SEEN, now: GONE_AT });
    return dir;
  }

  /** The same folder after a different file arrived six weeks later. */
  async function folderThatArrived() {
    const dir = await folderThatLostItsVideo();
    await writeVideo(dir, 'second.mkv', 250);
    await scan(dir, REL, { videoFiles: ['second.mkv'], row: [], rowFirstSeen: FIRST_SEEN, now: ARRIVED_AT });
    return dir;
  }

  it('records the gap once, with the files that went, and does not move the date', async () => {
    const dir = await folderThatLostItsVideo();
    expect(await sidecarOf(dir)).toMatchObject({
      firstSeen: FIRST_SEEN,
      videoGone: { since: GONE_AT, lost: [FIRST] },
    });

    // A later scan that still finds no video keeps the START of the gap.
    const again = await scan(dir, REL, { videoFiles: [], row: [], rowFirstSeen: FIRST_SEEN, now: '2026-10-20T00:00:00.000Z' });
    expect(again.arrived).toBe(false);
    expect(again.replacedFirstSeen).toBeNull();
    expect((await sidecarOf(dir)).videoGone.since).toBe(GONE_AT);
  });

  it('ARRIVAL: a different file six weeks later is dated the scan that finds it', async () => {
    const dir = await folderThatLostItsVideo();
    await writeVideo(dir, 'second.mkv', 250);

    const result = await scan(dir, REL, { videoFiles: ['second.mkv'], row: [], rowFirstSeen: FIRST_SEEN, now: ARRIVED_AT });
    expect(result.arrived).toBe(true);
    expect(result.firstSeen).toBe(ARRIVED_AT);
    expect(result.durableFirstSeen).toBe(ARRIVED_AT);
    // Published beside the new date, so a consumer can tell the date was moved.
    expect(result.replacedFirstSeen).toBe(FIRST_SEEN);

    const written = await sidecarOf(dir);
    expect(written.firstSeen).toBe(ARRIVED_AT);
    expect(written.previousFirstSeen).toEqual([FIRST_SEEN]);
    // The statement that the date was moved is on disk beside the moved date.
    expect(written.arrivalReplaced).toBe(FIRST_SEEN);
    expect(written.videoGone).toBeUndefined();

    // And it stays there: the next scan, and a later upgrade, change nothing.
    const next = await scan(dir, REL, {
      videoFiles: ['second.mkv'],
      row: [{ name: 'second.mkv', size: 250 }],
      rowFirstSeen: ARRIVED_AT,
      now: '2026-11-18T00:00:00.000Z',
    });
    expect(next.arrived).toBe(false);
    expect(next.durableFirstSeen).toBe(ARRIVED_AT);
    expect(next.replacedFirstSeen).toBe(FIRST_SEEN);
  });

  it('SWAP: an upgrade caught with the folder empty for 11 minutes keeps the date', async () => {
    const dir = await makeDir(REL);
    await writeVideo(dir, 'first.mkv', 100);
    await scan(dir, REL, { videoFiles: ['first.mkv'], now: ARRIVED_AT });
    await fs.rm(join(dir, 'first.mkv'));
    await scan(dir, REL, { videoFiles: [], row: [FIRST], rowFirstSeen: ARRIVED_AT, now: '2026-11-17T13:08:35.000Z' });
    await writeVideo(dir, 'remux.mkv', 900);

    const result = await scan(dir, REL, {
      videoFiles: ['remux.mkv'], row: [], rowFirstSeen: ARRIVED_AT, now: '2026-11-17T13:19:05.000Z',
    });
    expect(result.arrived).toBe(false);
    expect(result.durableFirstSeen).toBe(ARRIVED_AT);
    expect(result.replacedFirstSeen).toBeNull();
    const written = await sidecarOf(dir);
    expect(written.videoGone).toBeUndefined();
    expect(written.previousFirstSeen).toBeUndefined();
  });

  it('DOWNTIME: a file that landed ten minutes into the gap is no arrival, though the scan that finds it comes two days later', async () => {
    // The gap is measured to the file's own change time, which a scan cannot
    // fake: real clock for the start of the gap and the file, a scan "now"
    // two days on.
    const dir = await makeDir(REL);
    await writeVideo(dir, 'first.mkv', 100);
    await scan(dir, REL, { videoFiles: ['first.mkv'], now: FIRST_SEEN });
    await fs.rm(join(dir, 'first.mkv'));
    const tenMinutesAgo = new Date(Date.now() - 10 * MINUTE).toISOString();
    await scan(dir, REL, { videoFiles: [], row: [FIRST], rowFirstSeen: FIRST_SEEN, now: tenMinutesAgo });
    await writeVideo(dir, 'second.mkv', 250);

    const twoDaysOn = new Date(Date.now() + 48 * HOUR).toISOString();
    const result = await scan(dir, REL, { videoFiles: ['second.mkv'], row: [], rowFirstSeen: FIRST_SEEN, now: twoDaysOn });
    expect(result.arrived).toBe(false);
    expect(result.durableFirstSeen).toBe(FIRST_SEEN);
    expect((await sidecarOf(dir)).videoGone).toBeUndefined();
  });

  it('RETURN: the same file back after two days (a mount that came back) keeps the date', async () => {
    const dir = await folderThatLostItsVideo();
    await writeVideo(dir, 'first.mkv', 100);

    const result = await scan(dir, REL, { videoFiles: ['first.mkv'], row: [], rowFirstSeen: FIRST_SEEN, now: '2026-10-07T06:00:00.000Z' });
    expect(result.arrived).toBe(false);
    expect(result.durableFirstSeen).toBe(FIRST_SEEN);
    expect((await sidecarOf(dir)).videoGone).toBeUndefined();
  });

  it('RETURN: the same bytes back under another name keep the date', async () => {
    const dir = await folderThatLostItsVideo();
    await writeVideo(dir, 'First (2026).mkv', 100);

    const result = await scan(dir, REL, { videoFiles: ['First (2026).mkv'], row: [], rowFirstSeen: FIRST_SEEN, now: ARRIVED_AT });
    expect(result.arrived).toBe(false);
    expect(result.durableFirstSeen).toBe(FIRST_SEEN);
  });

  it('keeps the date when a file the scan listed cannot be read', async () => {
    const dir = await folderThatLostItsVideo();
    // Listed by the scan, gone before it could be read.
    const result = await scan(dir, REL, { videoFiles: ['vanished.mkv'], row: [], rowFirstSeen: FIRST_SEEN, now: ARRIVED_AT });
    expect(result.arrived).toBe(false);
    expect(result.durableFirstSeen).toBe(FIRST_SEEN);
  });

  describe('the statement that the date was moved (replacedFirstSeen)', () => {
    it('survives a scan that failed before it saved the row: the next scan reads it back', async () => {
      // The scan that found the arrival wrote the sidecar and then failed, so
      // the row still says the folder is empty and still carries the old
      // date. Nothing but the sidecar knows the date was moved, and the next
      // scan has to say so all the same.
      const dir = await folderThatArrived();
      const retry = await scan(dir, REL, {
        videoFiles: ['second.mkv'], row: [], rowFirstSeen: FIRST_SEEN, now: '2026-11-17T00:12:00.000Z',
      });

      expect(retry.arrived).toBe(false);
      expect(retry.durableFirstSeen).toBe(ARRIVED_AT);
      expect(retry.replacedFirstSeen).toBe(FIRST_SEEN);
      expect((await sidecarOf(dir)).arrivalReplaced).toBe(FIRST_SEEN);
    });

    it('survives a rebuilt database (no row at all)', async () => {
      const dir = await folderThatArrived();
      const rebuilt = await scan(dir, REL, { videoFiles: ['second.mkv'], now: '2026-11-20T00:00:00.000Z' });

      expect(rebuilt.durableFirstSeen).toBe(ARRIVED_AT);
      expect(rebuilt.replacedFirstSeen).toBe(FIRST_SEEN);
    });

    it('ENDS when the folder is next found without a video, and a swap does not bring it back', async () => {
      const dir = await folderThatArrived();
      const second = { name: 'second.mkv', size: 250 };
      await fs.rm(join(dir, 'second.mkv'));

      const empty = await scan(dir, REL, { videoFiles: [], row: [second], rowFirstSeen: ARRIVED_AT, now: '2026-11-25T13:08:35.000Z' });
      expect(empty.replacedFirstSeen).toBeNull();
      const written = await sidecarOf(dir);
      expect(written.arrivalReplaced).toBeUndefined();
      // The record of what the date replaced is not the statement, and stays.
      expect(written.previousFirstSeen).toEqual([FIRST_SEEN]);

      await writeVideo(dir, 'remux.mkv', 900);
      const swapped = await scan(dir, REL, { videoFiles: ['remux.mkv'], row: [], rowFirstSeen: ARRIVED_AT, now: '2026-11-25T13:19:05.000Z' });
      expect(swapped.arrived).toBe(false);
      expect(swapped.durableFirstSeen).toBe(ARRIVED_AT);
      expect(swapped.replacedFirstSeen).toBeNull();
    });

    it('ends at an empty folder even when that scan cannot start a gap record', async () => {
      // The row's sizes are not on record, so no gap is recorded; the
      // statement about the last arrival still ends here.
      const dir = await folderThatArrived();
      await fs.rm(join(dir, 'second.mkv'));

      const empty = await scan(dir, REL, { videoFiles: [], row: null, rowFirstSeen: ARRIVED_AT, now: '2026-11-25T13:08:35.000Z' });
      expect(empty.replacedFirstSeen).toBeNull();
      const written = await sidecarOf(dir);
      expect(written.arrivalReplaced).toBeUndefined();
      expect(written.videoGone).toBeUndefined();
    });

    it('ends on the return when the write that should have ended it did not land', async () => {
      // The empty-folder scan could not write the sidecar, so the statement
      // is still on disk. That scan did not publish it, and its row was saved
      // without a video and with the date the sidecar carries.
      const dir = await folderThatArrived();
      const second = { name: 'second.mkv', size: 250 };
      await fs.rm(join(dir, 'second.mkv'));
      failNextSidecarWrite();
      const empty = await scan(dir, REL, { videoFiles: [], row: [second], rowFirstSeen: ARRIVED_AT, now: '2026-11-25T13:08:35.000Z' });
      expect(empty.replacedFirstSeen).toBeNull();
      expect((await sidecarOf(dir)).arrivalReplaced).toBe(FIRST_SEEN);

      // The file is back fifteen minutes later. A consumer that did not take
      // the arrival when it happened must not be handed it now.
      await writeVideo(dir, 'second.mkv', 250);
      const back = await scan(dir, REL, { videoFiles: ['second.mkv'], row: [], rowFirstSeen: ARRIVED_AT, now: '2026-11-25T13:23:35.000Z' });
      expect(back.arrived).toBe(false);
      expect(back.durableFirstSeen).toBe(ARRIVED_AT);
      expect(back.replacedFirstSeen).toBeNull();
      expect((await sidecarOf(dir)).arrivalReplaced).toBeUndefined();
    });

    it('ends when the row was saved without a video and carries any date but the one it says was replaced', async () => {
      // A sidecar restored from a backup taken after an old arrival: it says
      // its date replaced 2026-01-01. The row was saved without a video and
      // carries a third date, so this is not an arrival waiting for its row.
      const dir = await makeDir(REL);
      await writeVideo(dir, 'second.mkv', 250);
      await scan(dir, REL, { videoFiles: ['second.mkv'], now: '2026-03-01T00:00:00.000Z' });
      const restored = await sidecarOf(dir);
      await fs.writeFile(
        join(dir, IDENTITY_SIDECAR),
        JSON.stringify({ ...restored, previousFirstSeen: ['2026-01-01T00:00:00.000Z'], arrivalReplaced: '2026-01-01T00:00:00.000Z' })
      );

      const result = await scan(dir, REL, {
        videoFiles: ['second.mkv'], row: [], rowFirstSeen: '2026-06-01T00:00:00.000Z', now: '2026-11-17T00:00:00.000Z',
      });
      expect(result.replacedFirstSeen).toBeNull();
      expect((await sidecarOf(dir)).arrivalReplaced).toBeUndefined();
      expect(result.durableFirstSeen).toBe('2026-03-01T00:00:00.000Z');
    });

    it('is replaced, not stacked, by the next arrival', async () => {
      const dir = await folderThatArrived();
      const second = { name: 'second.mkv', size: 250 };
      await fs.rm(join(dir, 'second.mkv'));
      await scan(dir, REL, { videoFiles: [], row: [second], rowFirstSeen: ARRIVED_AT, now: '2026-11-20T00:00:00.000Z' });
      await writeVideo(dir, 'third.mkv', 400);

      const NEXT = '2026-11-30T00:00:00.000Z';
      const again = await scan(dir, REL, { videoFiles: ['third.mkv'], row: [], rowFirstSeen: ARRIVED_AT, now: NEXT });
      expect(again.arrived).toBe(true);
      expect(again.durableFirstSeen).toBe(NEXT);
      expect(again.replacedFirstSeen).toBe(ARRIVED_AT);
      const written = await sidecarOf(dir);
      expect(written.arrivalReplaced).toBe(ARRIVED_AT);
      expect(written.previousFirstSeen).toEqual([FIRST_SEEN, ARRIVED_AT]);
    });

    it('is not published for a show folder, or when it is not earlier than the date beside it', async () => {
      const dir = await folderThatArrived();
      // A caller that did not look at the folder's videos (a show) says nothing.
      const show = await resolveMediaIdentity({ dir, libraryRelativePath: REL, now: '2026-11-18T00:00:00.000Z' });
      expect(show.replacedFirstSeen).toBeNull();

      // A hand-edited or restored sidecar whose statement cannot be true.
      const data = await sidecarOf(dir);
      await fs.writeFile(join(dir, IDENTITY_SIDECAR), JSON.stringify({ ...data, arrivalReplaced: '2027-01-01T00:00:00.000Z' }));
      const impossible = await scan(dir, REL, {
        videoFiles: ['second.mkv'],
        row: [{ name: 'second.mkv', size: 250 }],
        rowFirstSeen: ARRIVED_AT,
        now: '2026-11-18T00:00:00.000Z',
      });
      expect(impossible.replacedFirstSeen).toBeNull();
    });
  });

  describe('an arrival whose write does not land', () => {
    it('moves nothing, says nothing, and is not made later', async () => {
      const dir = await folderThatLostItsVideo();
      const second = await writeVideo(dir, 'second.mkv', 250);
      failNextSidecarWrite();

      const result = await scan(dir, REL, { videoFiles: ['second.mkv'], row: [], rowFirstSeen: FIRST_SEEN, now: ARRIVED_AT });
      expect(result.arrived).toBe(false);
      expect(result.firstSeen).toBe(FIRST_SEEN);
      expect(result.durableFirstSeen).toBe(FIRST_SEEN);
      expect(result.replacedFirstSeen).toBeNull();
      expect(await sidecarOf(dir)).toMatchObject({ firstSeen: FIRST_SEEN, videoGone: { since: GONE_AT } });

      // That scan saved the row with the video. The record is not agreed with
      // any more, so the next scan ends it; the date stays where it was.
      const next = await scan(dir, REL, { videoFiles: ['second.mkv'], row: [second], rowFirstSeen: FIRST_SEEN, now: '2026-11-18T00:00:00.000Z' });
      expect(next.arrived).toBe(false);
      expect(next.durableFirstSeen).toBe(FIRST_SEEN);
      expect(next.replacedFirstSeen).toBeNull();
      expect((await sidecarOf(dir)).videoGone).toBeUndefined();
    });
  });

  describe('a gap no scan saw the start of is not recorded, so nothing ends it in an arrival', () => {
    it('a folder whose row was already without a video', async () => {
      // A sidecar from before the gap record existed, in a folder that is empty.
      const dir = await makeDir(REL);
      await resolveMediaIdentity({ dir, libraryRelativePath: REL, now: '2026-07-26T00:00:00.000Z' });

      await scan(dir, REL, { videoFiles: [], row: [], now: '2026-11-19T00:00:00.000Z' });
      expect((await sidecarOf(dir)).videoGone).toBeUndefined();

      await writeVideo(dir, 'first.mkv', 100);
      const result = await scan(dir, REL, { videoFiles: ['first.mkv'], row: [], now: '2026-11-25T00:00:00.000Z' });
      expect(result.arrived).toBe(false);
      expect(result.durableFirstSeen).toBe('2026-07-26T00:00:00.000Z');
    });

    it('a folder whose row published a video the sizes of which are not on record', async () => {
      const dir = await makeDir(REL);
      await writeVideo(dir, 'first.mkv', 100);
      await scan(dir, REL, { videoFiles: ['first.mkv'], now: FIRST_SEEN });
      await fs.rm(join(dir, 'first.mkv'));

      await scan(dir, REL, { videoFiles: [], row: null, now: GONE_AT });
      expect((await sidecarOf(dir)).videoGone).toBeUndefined();
    });

    it('a folder with a sidecar and no row (the database was rebuilt while it was empty)', async () => {
      const dir = await makeDir(REL);
      await resolveMediaIdentity({ dir, libraryRelativePath: REL, now: '2026-07-26T00:00:00.000Z' });

      await scan(dir, REL, { videoFiles: [], now: '2026-11-19T00:00:00.000Z' });
      expect((await sidecarOf(dir)).videoGone).toBeUndefined();
    });

    it('a gap whose start could not be written: the same file back later moves nothing', async () => {
      const dir = await makeDir(REL);
      await writeVideo(dir, 'first.mkv', 100);
      await scan(dir, REL, { videoFiles: ['first.mkv'], now: FIRST_SEEN });
      await fs.rm(join(dir, 'first.mkv'));
      failNextSidecarWrite();
      await scan(dir, REL, { videoFiles: [], row: [FIRST], rowFirstSeen: FIRST_SEEN, now: GONE_AT });
      expect((await sidecarOf(dir)).videoGone).toBeUndefined();

      // That scan saved the row without the video, so what went is no longer
      // on record anywhere. A later scan must not start a gap with "nothing
      // lost", which would make the same file coming back an arrival.
      await scan(dir, REL, { videoFiles: [], row: [], rowFirstSeen: FIRST_SEEN, now: '2026-10-06T00:00:00.000Z' });
      expect((await sidecarOf(dir)).videoGone).toBeUndefined();
      await writeVideo(dir, 'first.mkv', 100);
      const result = await scan(dir, REL, { videoFiles: ['first.mkv'], row: [], rowFirstSeen: FIRST_SEEN, now: '2026-10-09T00:00:00.000Z' });
      expect(result.arrived).toBe(false);
      expect(result.durableFirstSeen).toBe(FIRST_SEEN);
    });
  });

  describe('a gap record the row does not agree with is not this gap', () => {
    it('a restored sidecar, in a folder found WITH its video: the record ends, and moves nothing', async () => {
      const dir = await folderThatLostItsVideo();
      const second = await writeVideo(dir, 'second.mkv', 250);

      // The row published a video last scan: this record is not this folder's gap.
      const result = await scan(dir, REL, { videoFiles: ['second.mkv'], row: [second], rowFirstSeen: FIRST_SEEN, now: ARRIVED_AT });
      expect(result.arrived).toBe(false);
      expect(result.durableFirstSeen).toBe(FIRST_SEEN);
      expect((await sidecarOf(dir)).videoGone).toBeUndefined();
    });

    it('a restored sidecar, in a folder found WITHOUT its video: the gap starts at that scan, not at the old record', async () => {
      // The folder holds cur.mkv and its row says so. Its sidecar is restored
      // from a backup taken during an old gap. The next scan to read the
      // folder catches an upgrade mid-swap.
      const dir = await makeDir(REL);
      await writeVideo(dir, 'cur.mkv', 500);
      await scan(dir, REL, { videoFiles: ['cur.mkv'], now: FIRST_SEEN });
      const restored = await sidecarOf(dir);
      await fs.writeFile(
        join(dir, IDENTITY_SIDECAR),
        JSON.stringify({ ...restored, videoGone: { since: '2026-02-01T00:00:00.000Z', lost: [{ name: 'old.mkv', size: 100 }] } })
      );
      await fs.rm(join(dir, 'cur.mkv'));

      const SWAP_STARTS = '2026-11-17T13:08:35.000Z';
      await scan(dir, REL, { videoFiles: [], row: [{ name: 'cur.mkv', size: 500 }], rowFirstSeen: FIRST_SEEN, now: SWAP_STARTS });
      expect((await sidecarOf(dir)).videoGone).toEqual({ since: SWAP_STARTS, lost: [{ name: 'cur.mkv', size: 500 }] });

      await writeVideo(dir, 'new.mkv', 900);
      const result = await scan(dir, REL, { videoFiles: ['new.mkv'], row: [], rowFirstSeen: FIRST_SEEN, now: '2026-11-17T13:19:05.000Z' });
      expect(result.arrived).toBe(false);
      expect(result.durableFirstSeen).toBe(FIRST_SEEN);
      expect(result.replacedFirstSeen).toBeNull();
    });

    it('a gap whose END could not be written is not carried into the next gap', async () => {
      // The same file comes back, and the write that would end the gap fails:
      // the old record stays in the sidecar.
      const dir = await folderThatLostItsVideo();
      await writeVideo(dir, 'first.mkv', 100);
      failNextSidecarWrite();
      await scan(dir, REL, { videoFiles: ['first.mkv'], row: [], rowFirstSeen: FIRST_SEEN, now: '2026-10-07T06:00:00.000Z' });
      expect((await sidecarOf(dir)).videoGone.since).toBe(GONE_AT);

      // Weeks later an upgrade is caught mid-swap, and the new file lands
      // eleven minutes after that. Measured from the old record that would be
      // six weeks; it is eleven minutes.
      await fs.rm(join(dir, 'first.mkv'));
      const SWAP_STARTS = '2026-11-17T13:08:35.000Z';
      await scan(dir, REL, { videoFiles: [], row: [FIRST], rowFirstSeen: FIRST_SEEN, now: SWAP_STARTS });
      expect((await sidecarOf(dir)).videoGone.since).toBe(SWAP_STARTS);

      await writeVideo(dir, 'remux.mkv', 900);
      const result = await scan(dir, REL, { videoFiles: ['remux.mkv'], row: [], rowFirstSeen: FIRST_SEEN, now: '2026-11-17T13:19:05.000Z' });
      expect(result.arrived).toBe(false);
      expect(result.durableFirstSeen).toBe(FIRST_SEEN);
    });

    it('a record beside a row whose video sizes are not on record is dropped, not kept', async () => {
      const dir = await folderThatLostItsVideo();
      await scan(dir, REL, { videoFiles: [], row: null, rowFirstSeen: FIRST_SEEN, now: '2026-11-17T13:08:35.000Z' });
      expect((await sidecarOf(dir)).videoGone).toBeUndefined();
    });

    it('a folder with no row has nothing to vouch for its record (the database was rebuilt)', async () => {
      // Found with a video: the gap ends without an arrival.
      const withVideo = await folderThatLostItsVideo();
      await writeVideo(withVideo, 'second.mkv', 250);
      const result = await scan(withVideo, REL, { videoFiles: ['second.mkv'], now: ARRIVED_AT });
      expect(result.arrived).toBe(false);
      expect(result.durableFirstSeen).toBe(FIRST_SEEN);
      expect((await sidecarOf(withVideo)).videoGone).toBeUndefined();
    });

    it('a folder with no row, found still empty, loses its record too', async () => {
      const dir = await folderThatLostItsVideo();
      await scan(dir, REL, { videoFiles: [], now: '2026-11-01T00:00:00.000Z' });
      expect((await sidecarOf(dir)).videoGone).toBeUndefined();

      // The rebuilt row is saved without a video; a file that lands later
      // finds no record, and moves nothing.
      await writeVideo(dir, 'second.mkv', 250);
      const result = await scan(dir, REL, { videoFiles: ['second.mkv'], row: [], rowFirstSeen: FIRST_SEEN, now: ARRIVED_AT });
      expect(result.arrived).toBe(false);
      expect(result.durableFirstSeen).toBe(FIRST_SEEN);
    });
  });

  it('NEW FOLDER: one first met without a video starts its gap then, and its first video arrives', async () => {
    const dir = await makeDir(REL);
    const FOLDER_SEEN = '2026-06-21T00:00:00.000Z';
    const established = await scan(dir, REL, { videoFiles: [], now: FOLDER_SEEN });
    expect(established.origin).toBe('established');
    expect((await sidecarOf(dir)).videoGone).toEqual({ since: FOLDER_SEEN, lost: [] });

    // Scans that still find it empty leave the record as it is.
    await scan(dir, REL, { videoFiles: [], row: [], rowFirstSeen: FOLDER_SEEN, now: '2026-08-01T00:00:00.000Z' });
    expect((await sidecarOf(dir)).videoGone).toEqual({ since: FOLDER_SEEN, lost: [] });

    await writeVideo(dir, 'first.mkv', 100);
    const result = await scan(dir, REL, { videoFiles: ['first.mkv'], row: [], rowFirstSeen: FOLDER_SEEN, now: '2026-10-05T05:45:03.000Z' });
    expect(result.arrived).toBe(true);
    expect(result.durableFirstSeen).toBe('2026-10-05T05:45:03.000Z');
    expect(result.replacedFirstSeen).toBe(FOLDER_SEEN);
  });

  it('NEW FOLDER: the record survives a first scan that died before it saved the row', async () => {
    // The folder's first scan wrote the sidecar and then failed (the metadata
    // download sits between the two, and it can throw), so the folder has a
    // first-sight record and no row. Nothing a row could say contradicts
    // "nothing lost", and dropping the record here would cost the folder its
    // arrival when the video finally comes.
    const dir = await makeDir(REL);
    const FOLDER_SEEN = '2026-06-21T00:00:00.000Z';
    await scan(dir, REL, { videoFiles: [], now: FOLDER_SEEN });

    await scan(dir, REL, { videoFiles: [], now: '2026-06-21T00:03:00.000Z' });
    expect((await sidecarOf(dir)).videoGone).toEqual({ since: FOLDER_SEEN, lost: [] });

    // That second scan saved the row. Months later the video arrives.
    await writeVideo(dir, 'first.mkv', 100);
    const result = await scan(dir, REL, { videoFiles: ['first.mkv'], row: [], rowFirstSeen: FOLDER_SEEN, now: '2026-10-05T05:45:03.000Z' });
    expect(result.arrived).toBe(true);
    expect(result.replacedFirstSeen).toBe(FOLDER_SEEN);
  });

  it('NEW FOLDER: a video that lands minutes after the folder keeps the folder date', async () => {
    const dir = await makeDir(REL);
    await scan(dir, REL, { videoFiles: [], now: '2026-10-05T05:44:00.000Z' });
    await writeVideo(dir, 'first.mkv', 100);
    const result = await scan(dir, REL, {
      videoFiles: ['first.mkv'], row: [], rowFirstSeen: '2026-10-05T05:44:00.000Z', now: '2026-10-05T05:47:00.000Z',
    });
    expect(result.arrived).toBe(false);
    expect(result.durableFirstSeen).toBe('2026-10-05T05:44:00.000Z');
  });

  it('a sidecar deleted from an empty folder is re-established with the gap its row can vouch for, or none', async () => {
    const withRow = await makeDir('movies/Row Knows');
    const known = await scan(withRow, 'movies/Row Knows', { videoFiles: [], row: [FIRST], now: GONE_AT });
    expect(known.origin).toBe('established');
    expect((await sidecarOf(withRow)).videoGone).toEqual({ since: GONE_AT, lost: [FIRST] });

    const rowEmpty = await makeDir('movies/Row Empty');
    await scan(rowEmpty, 'movies/Row Empty', { videoFiles: [], row: [], now: GONE_AT });
    expect((await sidecarOf(rowEmpty)).videoGone).toBeUndefined();
  });

  it('leaves the gap record alone when the caller did not look (a show folder)', async () => {
    const dir = await folderThatLostItsVideo();
    const before = await fs.readFile(join(dir, IDENTITY_SIDECAR), 'utf8');
    const result = await resolveMediaIdentity({ dir, libraryRelativePath: REL, now: ARRIVED_AT });
    expect(result.arrived).toBe(false);
    expect(await fs.readFile(join(dir, IDENTITY_SIDECAR), 'utf8')).toBe(before);
  });

  it('a folder that never lost its video is never re-dated, and its sidecar is not rewritten', async () => {
    const dir = await makeDir(REL);
    await writeVideo(dir, 'first.mkv', 100);
    await scan(dir, REL, { videoFiles: ['first.mkv'], now: '2026-01-01T00:00:00.000Z' });
    const before = await fs.readFile(join(dir, IDENTITY_SIDECAR), 'utf8');

    await writeVideo(dir, 'upgrade.mkv', 500);
    const result = await scan(dir, REL, {
      videoFiles: ['first.mkv', 'upgrade.mkv'],
      row: [FIRST],
      rowFirstSeen: '2026-01-01T00:00:00.000Z',
      now: '2026-09-01T00:00:00.000Z',
    });
    expect(result.arrived).toBe(false);
    expect(result.durableFirstSeen).toBe('2026-01-01T00:00:00.000Z');
    expect(result.replacedFirstSeen).toBeNull();
    expect(await fs.readFile(join(dir, IDENTITY_SIDECAR), 'utf8')).toBe(before);
  });

  it('survives a repoint — a new id does not end the gap or lose the replaced dates', async () => {
    const dir = await folderThatLostItsVideo();
    const before = await sidecarOf(dir);
    await fs.writeFile(
      join(dir, IDENTITY_SIDECAR),
      JSON.stringify({
        ...before,
        id: 'mid:00000000000000aa',
        previousFirstSeen: ['2025-01-01T00:00:00.000Z'],
        arrivalReplaced: '2025-01-01T00:00:00.000Z',
      })
    );

    await repointMediaIdentity({ dir, libraryRelativePath: REL });
    const after = await sidecarOf(dir);
    expect(after.previousIds).toContain('mid:00000000000000aa');
    expect(after.videoGone).toEqual(before.videoGone);
    expect(after.previousFirstSeen).toEqual(['2025-01-01T00:00:00.000Z']);
    expect(after.arrivalReplaced).toBe('2025-01-01T00:00:00.000Z');
  });
});

describe('episodes: the same rule, kept in the show sidecar', () => {
  const REL = 'tv/Some Show';

  async function showWithTwoEpisodes() {
    const dir = await makeDir(REL);
    await resolveMediaIdentity({ dir, libraryRelativePath: REL, now: '2026-01-01T00:00:00.000Z' });
    await recordEpisodesFirstSeen({
      dir,
      added: { s01e01: '2026-01-01T00:00:00.000Z', s01e02: '2026-01-08T00:00:00.000Z' },
    });
    return dir;
  }

  it('records a missing episode with its files, and hands it back through resolveMediaIdentity', async () => {
    const dir = await showWithTwoEpisodes();
    const gone = { s01e02: { since: '2026-03-01T00:00:00.000Z', lost: [{ name: 'e02.mkv', size: 100 }] } };
    expect(await recordEpisodeChanges({ dir, gone })).toBe(true);

    const identity = await resolveMediaIdentity({ dir, libraryRelativePath: REL });
    expect(identity.episodesGone).toEqual(gone);
    expect(identity.episodes.s01e02).toBe('2026-01-08T00:00:00.000Z');
  });

  it('a gap that starts again replaces the record that was there', async () => {
    // The scanner passes a coordinate only when its row published it last
    // scan, so a record that is still there is not this gap's.
    const dir = await showWithTwoEpisodes();
    await recordEpisodeChanges({ dir, gone: { s01e02: { since: '2026-03-01T00:00:00.000Z', lost: [{ name: 'e02.mkv', size: 100 }] } } });
    const restarted = { s01e02: { since: '2026-11-17T13:08:35.000Z', lost: [{ name: 'e02.1080p.mkv', size: 300 }] } };
    expect(await recordEpisodeChanges({ dir, gone: restarted })).toBe(true);

    expect((await sidecarOf(dir)).episodesGone).toEqual(restarted);
  });

  it('an arrival re-dates the episode, keeps the date it replaced, and ends the gap', async () => {
    const dir = await showWithTwoEpisodes();
    await recordEpisodeChanges({
      dir,
      gone: { s01e02: { since: '2026-03-01T00:00:00.000Z', lost: [{ name: 'e02.mkv', size: 100 }] } },
    });

    expect(await recordEpisodeChanges({ dir, arrived: { s01e02: '2026-06-01T00:00:00.000Z' } })).toBe(true);
    const written = await sidecarOf(dir);
    expect(written.episodes).toEqual({
      s01e01: '2026-01-01T00:00:00.000Z',
      s01e02: '2026-06-01T00:00:00.000Z',
    });
    expect(written.episodesReplaced).toEqual({ s01e02: '2026-01-08T00:00:00.000Z' });
    expect(written.episodesGone).toBeUndefined();
    // The show's own date and id are not the episode's to move.
    expect(written.firstSeen).toBe('2026-01-01T00:00:00.000Z');
  });

  it('a gap that ends without an arrival only loses its record', async () => {
    const dir = await showWithTwoEpisodes();
    await recordEpisodeChanges({ dir, gone: { s01e02: { since: '2026-03-01T00:00:00.000Z', lost: [] } } });

    expect(await recordEpisodeChanges({ dir, back: ['s01e02'] })).toBe(true);
    const written = await sidecarOf(dir);
    expect(written.episodes.s01e02).toBe('2026-01-08T00:00:00.000Z');
    expect(written.episodesGone).toBeUndefined();
    expect(written.episodesReplaced).toBeUndefined();
  });

  it('adding still never overwrites, and nothing to do writes nothing', async () => {
    const dir = await showWithTwoEpisodes();
    const before = await fs.readFile(join(dir, IDENTITY_SIDECAR), 'utf8');
    expect(await recordEpisodeChanges({ dir, added: { s01e01: '2030-01-01T00:00:00.000Z' }, back: ['s09e09'] })).toBe(true);
    expect(await recordEpisodeChanges({ dir })).toBe(true);
    expect(await fs.readFile(join(dir, IDENTITY_SIDECAR), 'utf8')).toBe(before);
  });

  it('reports failure when there is no trustworthy sidecar to extend, or the write does not land', async () => {
    const corrupt = await makeDir('tv/Corrupt Show');
    await fs.writeFile(join(corrupt, IDENTITY_SIDECAR), '{ not json');
    expect(await recordEpisodeChanges({ dir: corrupt, arrived: { s01e01: '2026-06-01T00:00:00.000Z' } })).toBe(false);

    const dir = await showWithTwoEpisodes();
    const before = await fs.readFile(join(dir, IDENTITY_SIDECAR), 'utf8');
    failNextSidecarWrite();
    expect(await recordEpisodeChanges({ dir, arrived: { s01e02: '2026-06-01T00:00:00.000Z' } })).toBe(false);
    expect(await fs.readFile(join(dir, IDENTITY_SIDECAR), 'utf8')).toBe(before);
  });

  it('survives a repoint — a new id does not end an episode gap', async () => {
    const dir = await showWithTwoEpisodes();
    const gone = { s01e02: { since: '2026-03-01T00:00:00.000Z', lost: [{ name: 'e02.mkv', size: 100 }] } };
    await recordEpisodeChanges({ dir, gone });
    const before = await sidecarOf(dir);
    await fs.writeFile(join(dir, IDENTITY_SIDECAR), JSON.stringify({ ...before, id: 'mid:00000000000000bb' }));

    await repointMediaIdentity({ dir, libraryRelativePath: REL });
    expect((await sidecarOf(dir)).episodesGone).toEqual(gone);
  });
});
