/**
 * utils/clipCache.mjs, against real files with real access times.
 *
 * Until this module, encoded clips were deleted 30 days after they were made
 * however often they were watched, and original-quality copies 8 minutes after
 * their last use: the TV app's banner had the same copies made again and again.
 */

import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

const logger = { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() };
jest.unstable_mockModule('../../../lib/logger.mjs', () => ({
  createCategoryLogger: () => logger,
}));

const { sweepClipCache, clipCacheMaxBytes, CLIP_IN_USE_MS, DEFAULT_CLIP_CACHE_MAX_GB } = await import(
  '../../../utils/clipCache.mjs'
);

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2027, 0, 15, 12);

let dir;

beforeEach(async () => {
  jest.clearAllMocks();
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'clip-cache-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

/** A cached clip made and last used that long before NOW. */
async function clip(name, { made, used = made, size = 10 }) {
  const file = path.join(dir, name);
  await fs.writeFile(file, Buffer.alloc(size));
  await fs.utimes(file, new Date(NOW - used), new Date(NOW - made));
}

const sweep = (options = {}) => sweepClipCache(dir, { now: NOW, maxBytes: 1000, ...options });
const left = async () => (await fs.readdir(dir)).sort();

describe('clips nobody uses any more', () => {
  it('keeps an encoded clip for 30 days after its last use, however long ago it was made', async () => {
    await clip('watched-h264-high.mp4', { made: 200 * DAY, used: 29 * DAY });
    await clip('forgotten-h264-high.mp4', { made: 200 * DAY, used: 31 * DAY });

    expect(await sweep()).toMatchObject({ expired: 1, overLimit: 0, freedBytes: 10, keptBytes: 10 });
    expect(await left()).toEqual(['watched-h264-high.mp4']);
  });

  it('keeps a clip made for whoever was waiting for two days as well, encoded or copied', async () => {
    await clip('new-v1-h264-file.mp4', { made: 6 * DAY, used: 25 * HOUR });
    await clip('old-v1-h264-file.mp4', { made: 6 * DAY, used: 49 * HOUR });
    await clip('old-v1-copy-file.mp4', { made: 6 * DAY, used: 49 * HOUR });

    await sweep();
    expect(await left()).toEqual(['new-v1-h264-file.mp4']);
  });

  it('keeps an original-quality copy for two days after its last use', async () => {
    // Last night's clip, looked for a little later tonight.
    await clip('last-night-original.mp4', { made: 6 * DAY, used: 25 * HOUR });
    await clip('before-that-original.mp4', { made: 6 * DAY, used: 49 * HOUR });
    // From before every copy was MP4: it kept the source's container.
    await clip('old-container-original.mkv', { made: 6 * DAY, used: 49 * HOUR });

    expect(await sweep()).toMatchObject({ expired: 2 });
    expect(await left()).toEqual(['last-night-original.mp4']);
  });

  it('keeps a clip that was asked for after the sweep had listed it', async () => {
    await clip('played-now-original.mp4', { made: 6 * DAY, used: 3 * DAY });
    await clip('unused-original.mp4', { made: 6 * DAY, used: 3 * DAY });
    const played = path.join(dir, 'played-now-original.mp4');
    const { stat } = fs;
    let looks = 0;
    const spy = jest.spyOn(fs, 'stat').mockImplementation(async (file) => {
      if (file === played && ++looks === 2) await fs.utimes(played, new Date(NOW), new Date(NOW - 6 * DAY));
      return stat(file);
    });

    try {
      expect(await sweep()).toMatchObject({ expired: 1, keptBytes: 10 });
    } finally {
      spy.mockRestore();
    }
    expect(await left()).toEqual(['played-now-original.mp4']);
  });

  it('goes by the end of the name, not by a title that has the word in it', async () => {
    await clip('An-original.film-key_1-h264-high.mp4', { made: 5 * DAY });
    await sweep();
    expect(await left()).toEqual(['An-original.film-key_1-h264-high.mp4']);
  });

  it('counts a clip that was only just made as used', async () => {
    await clip('new-original.mp4', { made: MINUTE, used: 90 * DAY });
    await sweep();
    expect(await left()).toEqual(['new-original.mp4']);
  });
});

describe('the size limit', () => {
  const oneOfEach = async () => {
    await clip('older-h264-high.mp4', { made: 20 * DAY, used: 9 * DAY, size: 400 });
    await clip('newer-h264-high.mp4', { made: 20 * DAY, used: 3 * HOUR, size: 400 });
    await clip('older-original.mp4', { made: 20 * DAY, used: 5 * HOUR, size: 400 });
    await clip('newer-original.mp4', { made: 20 * DAY, used: 1 * HOUR, size: 400 });
  };

  it('removes the copies first, the one used longest ago before the others', async () => {
    await oneOfEach();
    expect(await sweep({ maxBytes: 1200 })).toEqual({ expired: 0, overLimit: 1, freedBytes: 400, keptBytes: 1200 });
    expect(await left()).toEqual(['newer-h264-high.mp4', 'newer-original.mp4', 'older-h264-high.mp4']);
  });

  it('goes on to the encoded clips when the copies are not enough', async () => {
    await oneOfEach();
    expect(await sweep({ maxBytes: 500 })).toEqual({ expired: 0, overLimit: 3, freedBytes: 1200, keptBytes: 400 });
    expect(await left()).toEqual(['newer-h264-high.mp4']);
  });

  it('passes over a copy that is playing and takes an encoded clip that is not', async () => {
    await clip('playing-original.mp4', { made: HOUR, used: MINUTE, size: 800 });
    await clip('idle-h264-high.mp4', { made: 20 * DAY, used: DAY, size: 400 });

    expect(await sweep({ maxBytes: 1000 })).toMatchObject({ overLimit: 1, keptBytes: 800 });
    expect(await left()).toEqual(['playing-original.mp4']);
  });

  it('counts only what is left once the unused clips are gone', async () => {
    await clip('unused-original.mp4', { made: 3 * DAY, size: 900 });
    await clip('used-h264-high.mp4', { made: 3 * DAY, size: 900 });

    expect(await sweep({ maxBytes: 1000 })).toMatchObject({ expired: 1, overLimit: 0 });
    expect(await left()).toEqual(['used-h264-high.mp4']);
  });

  it('never takes a clip that may be playing, even with the cache over its limit', async () => {
    await clip('playing-original.mp4', { made: HOUR, used: CLIP_IN_USE_MS - MINUTE, size: 5000 });
    await clip('just-played-original.mp4', { made: HOUR, used: CLIP_IN_USE_MS + MINUTE, size: 5000 });

    expect(await sweep({ maxBytes: 1000 })).toMatchObject({ overLimit: 1, keptBytes: 5000 });
    expect(await left()).toEqual(['playing-original.mp4']);
  });

  it('leaves a cache of exactly the limit alone', async () => {
    await clip('exact-h264-high.mp4', { made: DAY, size: 1000 });
    expect(await sweep({ maxBytes: 1000 })).toMatchObject({ overLimit: 0, keptBytes: 1000 });
  });
});

describe('what the sweep does not touch', () => {
  it('leaves an unfinished encode and a directory alone', async () => {
    await clip('running.part', { made: 90 * DAY, size: 5000 });
    await fs.mkdir(path.join(dir, 'folder'));

    expect(await sweep()).toEqual({ expired: 0, overLimit: 0, freedBytes: 0, keptBytes: 0 });
    expect(await left()).toEqual(['folder', 'running.part']);
    expect(logger.info).not.toHaveBeenCalled();
  });

  it('carries on past a clip it cannot remove, and still counts its size', async () => {
    await clip('stuck-original.mp4', { made: 3 * DAY, size: 600 });
    await clip('older-h264-high.mp4', { made: 20 * DAY, size: 600 });
    await clip('newer-h264-high.mp4', { made: 2 * DAY, size: 600 });
    const unlink = fs.unlink;
    const spy = jest.spyOn(fs, 'unlink').mockImplementation(async (file) => {
      if (file.endsWith('stuck-original.mp4')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return unlink(file);
    });

    try {
      // Over the limit by one clip, and the stuck one cannot give way.
      expect(await sweep({ maxBytes: 1200 })).toMatchObject({ expired: 0, overLimit: 1, keptBytes: 1200 });
    } finally {
      spy.mockRestore();
    }
    expect(await left()).toEqual(['newer-h264-high.mp4', 'stuck-original.mp4']);
  });

  it('reports the clips it cannot remove in one line, without their names', async () => {
    await clip('one-original.mp4', { made: 3 * DAY });
    await clip('two-original.mp4', { made: 3 * DAY });
    const spy = jest.spyOn(fs, 'unlink').mockRejectedValue(Object.assign(new Error('read-only'), { code: 'EROFS' }));

    try {
      await sweep();
    } finally {
      spy.mockRestore();
    }
    // An alert groups errors by their text: a name in it makes one per title.
    expect(logger.error.mock.calls).toEqual([['Could not remove 2 cached clip(s): EROFS']]);
  });

  it('reports a cache directory it cannot read, and does not throw', async () => {
    expect(await sweepClipCache(path.join(dir, 'missing'))).toMatchObject({ expired: 0, overLimit: 0 });
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});

describe('VIDEO_CLIP_CACHE_MAX_GB', () => {
  const GB = 1024 ** 3;

  it('is a number of gigabytes, 10 when it is not set', () => {
    expect(DEFAULT_CLIP_CACHE_MAX_GB).toBe(10);
    expect(clipCacheMaxBytes(undefined)).toBe(10 * GB);
    expect(clipCacheMaxBytes(' ')).toBe(10 * GB);
    expect(clipCacheMaxBytes('25')).toBe(25 * GB);
    expect(clipCacheMaxBytes('0.5')).toBe(0.5 * GB);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('is read from the environment by the sweep itself', async () => {
    const before = process.env.VIDEO_CLIP_CACHE_MAX_GB;
    process.env.VIDEO_CLIP_CACHE_MAX_GB = String(1000 / GB);
    try {
      await clip('older-h264-high.mp4', { made: 2 * DAY, size: 600 });
      await clip('newer-h264-high.mp4', { made: DAY, size: 600 });
      expect(await sweepClipCache(dir, { now: NOW })).toMatchObject({ overLimit: 1, keptBytes: 600 });
    } finally {
      if (before === undefined) delete process.env.VIDEO_CLIP_CACHE_MAX_GB;
      else process.env.VIDEO_CLIP_CACHE_MAX_GB = before;
    }
    expect(await left()).toEqual(['newer-h264-high.mp4']);
  });

  it('keeps the default for a value that is not one, and says so once', () => {
    for (const raw of ['0', '-1', 'lots', 'Infinity']) {
      expect(clipCacheMaxBytes(raw)).toBe(10 * GB);
      expect(clipCacheMaxBytes(raw)).toBe(10 * GB); // the next sweep
    }
    expect(logger.warn).toHaveBeenCalledTimes(4);
  });
});
