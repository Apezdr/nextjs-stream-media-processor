/**
 * How long a video clip stays in the cache: until it has not been used for a
 * while, or until the cache is over its size and the clip is next in line. The
 * original-quality copies go first then, because they are large and quick to
 * make again, and within each kind the one used longest ago.
 *
 * A clip's last use is its access time. sendFileWithRanges stamps that on every
 * clip it serves (touchAccessTime), because most filesystems are mounted
 * relatime or noatime and record no access of their own.
 */

import { promises as fs } from 'fs';
import { join, parse } from 'path';
import { CLIP_TEMP_SUFFIX } from '../ffmpeg/clipEncode.mjs';
import { createCategoryLogger } from '../lib/logger.mjs';

const logger = createCategoryLogger('clip-cache');

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const GB = 1024 ** 3;

/** An encoded clip is a few megabytes and took a whole encode to make. */
export const ENCODED_CLIP_MAX_IDLE_MS = 30 * 24 * HOUR_MS;

/**
 * An original-quality copy is quick to make again but can be over a hundred
 * megabytes. Two days cover a clip that comes round every evening, if not at
 * the same hour.
 */
export const QUICK_CLIP_MAX_IDLE_MS = 48 * HOUR_MS;

/**
 * The size limit leaves a clip this recently used alone, whatever the size of
 * the cache: a player fetches a clip in several requests, and one removed
 * between two of them would be made again for the second.
 */
export const CLIP_IN_USE_MS = 10 * MINUTE_MS;

export const DEFAULT_CLIP_CACHE_MAX_GB = 10;

/** How videoHandler.mjs ends the name of an original-quality copy, before the extension. */
export const ORIGINAL_CLIP_SUFFIX = '-original';

/**
 * How clipFileHandler.mjs ends the name of a clip it made for whoever was
 * waiting. Each is quick to make again, and most are of a moment only one viewer
 * was at, so they go as copies do.
 */
export const CLIP_FILE_SUFFIX = '-file';

const isQuickToMake = (name) =>
  [ORIGINAL_CLIP_SUFFIX, CLIP_FILE_SUFFIX].some((suffix) => parse(name).name.endsWith(suffix));

// The sweep asks for the limit every ten minutes; a bad value is worth one warning.
let warnedLimitValue = null;

/**
 * The most the clip cache may hold, in bytes. VIDEO_CLIP_CACHE_MAX_GB sets it.
 * @param {string|undefined} [raw]
 * @returns {number}
 */
export function clipCacheMaxBytes(raw = process.env.VIDEO_CLIP_CACHE_MAX_GB) {
  if (raw === undefined || raw.trim() === '') return DEFAULT_CLIP_CACHE_MAX_GB * GB;
  const gigabytes = Number(raw);
  if (Number.isFinite(gigabytes) && gigabytes > 0) return gigabytes * GB;
  if (warnedLimitValue !== raw) {
    warnedLimitValue = raw;
    logger.warn(
      `Ignoring VIDEO_CLIP_CACHE_MAX_GB="${raw}": it must be a number above 0. Using ${DEFAULT_CLIP_CACHE_MAX_GB}.`
    );
  }
  return DEFAULT_CLIP_CACHE_MAX_GB * GB;
}

// The later of the two: a clip that has only just been made has been wanted,
// whatever access time it was given.
const lastUse = (stats) => Math.max(stats.atimeMs, stats.mtimeMs);

/**
 * The files one sweep could not deal with, reported together: a cache on a disk
 * that has become read-only is one problem, not one per clip.
 */
function createFailureReport(action) {
  const codes = new Set();
  let count = 0;
  return {
    add(name, error) {
      count += 1;
      codes.add(error.code ?? error.message);
      logger.debug(`Could not ${action} cached clip ${name}: ${error.message}`);
    },
    log() {
      if (count > 0) logger.error(`Could not ${action} ${count} cached clip(s): ${[...codes].sort().join(', ')}`);
    },
  };
}

/**
 * The clips in a directory with their size and last use. A file that cannot be
 * looked at is left out, and so is left alone. So is an encode's temp file: it
 * may belong to one that is still running, and the ones that do not are removed
 * at startup (sweepClipTempFiles).
 */
async function listClips(directory) {
  const clips = [];
  const failures = createFailureReport('look at');
  for (const name of await fs.readdir(directory)) {
    if (name.endsWith(CLIP_TEMP_SUFFIX)) continue;
    const path = join(directory, name);
    try {
      const stats = await fs.stat(path);
      if (!stats.isFile()) continue;
      const quick = isQuickToMake(name);
      clips.push({
        name,
        path,
        size: stats.size,
        lastUsed: lastUse(stats),
        quick,
        maxIdle: quick ? QUICK_CLIP_MAX_IDLE_MS : ENCODED_CLIP_MAX_IDLE_MS,
      });
    } catch (error) {
      if (error.code !== 'ENOENT') failures.add(name, error);
    }
  }
  failures.log();
  return clips;
}

/**
 * Remove the clips nobody has used for long enough. Then, if what is left is
 * over the size limit, remove more until it is not: the ones quick to make again
 * before encoded clips, and the ones used longest ago first.
 *
 * @param {string} directory
 * @param {Object} [options]
 * @param {number} [options.maxBytes]
 * @param {number} [options.now]
 * @returns {Promise<{expired: number, overLimit: number, freedBytes: number, keptBytes: number}>}
 */
export async function sweepClipCache(directory, { maxBytes = clipCacheMaxBytes(), now = Date.now() } = {}) {
  const summary = { expired: 0, overLimit: 0, freedBytes: 0, keptBytes: 0 };

  let clips;
  try {
    clips = await listClips(directory);
  } catch (error) {
    logger.error(`Could not read the clip cache: ${error.message}`);
    return summary;
  }

  const failures = createFailureReport('remove');

  /** @returns {Promise<boolean>} whether the clip's space is free again */
  const remove = async (clip) => {
    try {
      // Looked at again, because listing a large cache takes a moment and a
      // clip may have been asked for since its turn in the list.
      const lastUsed = lastUse(await fs.stat(clip.path));
      if (lastUsed > clip.lastUsed) {
        clip.lastUsed = lastUsed;
        return false;
      }
      await fs.unlink(clip.path);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        failures.add(clip.name, error);
        return false;
      }
    }
    summary.freedBytes += clip.size;
    return true;
  };

  const kept = [];
  for (const clip of clips) {
    if (now - clip.lastUsed > clip.maxIdle && (await remove(clip))) {
      summary.expired += 1;
    } else {
      kept.push(clip);
      summary.keptBytes += clip.size;
    }
  }

  if (summary.keptBytes > maxBytes) {
    kept.sort((a, b) => Number(b.quick) - Number(a.quick) || a.lastUsed - b.lastUsed);
    for (const clip of kept) {
      if (summary.keptBytes <= maxBytes) break;
      if (now - clip.lastUsed < CLIP_IN_USE_MS) continue;
      if (await remove(clip)) {
        summary.overLimit += 1;
        summary.keptBytes -= clip.size;
      }
    }
  }

  failures.log();
  if (summary.expired > 0 || summary.overLimit > 0) {
    logger.info(
      `Clip cache: removed ${summary.expired} unused clip(s) and ${summary.overLimit} over the size limit, ` +
        `freed ${megabytes(summary.freedBytes)} MB, ${megabytes(summary.keptBytes)} MB kept`
    );
  }
  return summary;
}

const megabytes = (bytes) => (bytes / 1024 ** 2).toFixed(1);
