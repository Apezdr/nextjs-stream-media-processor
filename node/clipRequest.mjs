// clipRequest.mjs
//
// What the two ways of asking for a clip have in common: videoHandler.mjs
// (/videoClip/..., made whole and then sent) and clipFileHandler.mjs
// (/videoClip/.../clip.mp4, sent while it is made). Which file a request is
// about, what is known of that file, and how a finished clip is sent.

import { fileExists } from './utils/utils.mjs';
import { resolveMovieVideo, resolveEpisodeVideo, findEpisodeEntry } from './utils/mediaResolution.mjs';
import { getTVShowByName, getMovieByName } from './sqliteDatabase.mjs';
import { getInfo } from './infoManager.mjs';
import { createCategoryLogger } from './lib/logger.mjs';
import { sendFileWithRanges } from './utils/rangeFile.mjs';
import {
  tracksFromScanMetadata,
  trackInLanguage,
  preferredAudioLanguageFromEnvironment,
} from './utils/audioTracks.mjs';
import { probeClipSource } from './ffmpeg/clipEncode.mjs';

const logger = createCategoryLogger('videoHandler');

export const CLIP_CONTENT_TYPE = 'video/mp4';
export const CLIP_CACHE_CONTROL = 'public, max-age=31536000'; // 1 year

let warnedAboutAudioLanguage = false;

/**
 * Which of the file's audio streams a clip carries, as a position among them
 * (0 is the first).
 *
 * The first, unless the deployment names a language it prefers
 * (PREFERRED_AUDIO_LANGUAGE) and the file has an ordinary track tagged with
 * it. A release is as likely to put a dub first as the original, so "the first
 * track" is whatever the release group chose; a deployment that knows what its
 * viewers speak can say so. With nothing set nothing is assumed, and a clip is
 * what it always was.
 *
 * Read from the scanner's record of the file (the .info sidecar), which every
 * request already loads, so the choice is known before the cache is looked in
 * and costs no probe.
 *
 * @param {Object} info - getInfo() of the video
 * @returns {number}
 */
function clipAudioTrack(info) {
  const { language, invalid } = preferredAudioLanguageFromEnvironment(process.env.PREFERRED_AUDIO_LANGUAGE);
  if (invalid && !warnedAboutAudioLanguage) {
    warnedAboutAudioLanguage = true;
    logger.warn(
      `Ignoring PREFERRED_AUDIO_LANGUAGE="${process.env.PREFERRED_AUDIO_LANGUAGE}": ` +
      'it must be a language code such as en, de or ja'
    );
  }
  if (!language) return 0;

  // Null for a sidecar that does not record each track's language: the first track.
  const tracks = tracksFromScanMetadata(info.additionalMetadata);
  return trackInLanguage(tracks, language)?.index ?? 0;
}

/** The title the request names is not in the library. Answered with a 404. */
export class ClipNotFoundError extends Error {}

/**
 * Find the video file a clip request is about.
 * @returns {Promise<{ title: string, videoPath: string|null }>}
 * @throws {ClipNotFoundError} when the movie, show or episode is unknown
 */
async function resolveClipMedia(type, params, basePath) {
  if (type === 'movies') {
    const { movieName } = params;
    const movieData = await getMovieByName(movieName);
    if (!movieData) {
      throw new ClipNotFoundError(`Movie not found: ${movieName}`);
    }
    const videoRef = await resolveMovieVideo({ basePath, movieName });
    return { title: movieData.name, videoPath: videoRef?.path ?? null };
  }

  const { showName, season, episode } = params;
  const showData = await getTVShowByName(showName);
  if (!showData) {
    throw new ClipNotFoundError(`Show not found: ${showName}`);
  }

  const entry = findEpisodeEntry(showData, season, episode);
  if (!entry) {
    throw new ClipNotFoundError(`Episode not found: ${showName} - Season ${season} Episode ${episode}`);
  }

  const videoRef = await resolveEpisodeVideo({
    basePath,
    showName,
    season,
    episode,
    preferFilename: entry.episode.filename,
  });
  return { title: showData.name, videoPath: videoRef?.path ?? null };
}

/**
 * The file a clip request is about, with what tells its clips from others'.
 *
 * @param {string} type - 'movies' or 'tv'
 * @param {Object} params - The route's parameters
 * @param {string} basePath
 * @returns {Promise<{ title: string, videoPath: string, sourceId: string, audioTrack: number, audioKey: string }|null>}
 *   null when the title is known and its file is not there
 * @throws {ClipNotFoundError} when the movie, show or episode is unknown
 */
export async function findClipSource(type, params, basePath) {
  const { title, videoPath } = await resolveClipMedia(type, params, basePath);
  if (!videoPath || !(await fileExists(videoPath))) return null;

  // The file's identity, not its path or title: replacing a video in place
  // rotates the uuid (infoManager.mjs), which retires every clip cut from
  // the old file.
  const info = await getInfo(videoPath);
  if (!info?.uuid) {
    throw new Error(`No uuid in the .info sidecar of ${videoPath}`);
  }

  // A clip with another audio track is another file. The first track adds
  // nothing to the name, so every clip made before the track was chosen
  // (always the first) is still found.
  const audioTrack = clipAudioTrack(info);
  return { title, videoPath, sourceId: info.uuid, audioTrack, audioKey: audioTrack === 0 ? '' : `-a${audioTrack}` };
}

// Probe results by source identity (info.uuid), so a burst of requests for a
// clip that is not cached yet runs ffprobe once, not once each. Holds promises;
// a failed probe is forgotten so the next request tries again.
const SOURCE_MEMO_LIMIT = 500;
const sourceMemo = new Map();

export function describeSource({ videoPath, sourceId }) {
  let pending = sourceMemo.get(sourceId);
  if (!pending) {
    pending = probeClipSource(videoPath);
    sourceMemo.set(sourceId, pending);
    pending.catch(() => {
      if (sourceMemo.get(sourceId) === pending) sourceMemo.delete(sourceId);
    });
    if (sourceMemo.size > SOURCE_MEMO_LIMIT) {
      sourceMemo.delete(sourceMemo.keys().next().value); // oldest entry
    }
  }
  return pending;
}

// A way of making a clip that has a fallback (a stream copy, a GPU encode) is
// not tried again for a while once it has failed for that clip. The TV app
// asks for the same clip every time its banner comes round, and without this
// each of those requests would run (and log) the same failing ffmpeg before
// falling back.
const RETRY_FAILED_AFTER_MS = 10 * 60 * 1000;
const RECENT_FAILURE_LIMIT = 500;
const recentFailures = new Map(); // cache key -> time it may be tried again

export function failedRecently(cacheKey) {
  const retryAt = recentFailures.get(cacheKey);
  if (retryAt === undefined) return false;
  if (Date.now() < retryAt) return true;
  recentFailures.delete(cacheKey);
  return false;
}

export function rememberFailure(cacheKey) {
  recentFailures.delete(cacheKey); // re-insert, so the map stays in age order
  recentFailures.set(cacheKey, Date.now() + RETRY_FAILED_AFTER_MS);
  if (recentFailures.size > RECENT_FAILURE_LIMIT) {
    recentFailures.delete(recentFailures.keys().next().value); // oldest entry
  }
}

/** Send a cached clip, and record the use: the cache evicts by it (utils/clipCache.mjs). */
export const sendClip = (req, res, cachedPath) =>
  sendFileWithRanges(req, res, cachedPath, {
    contentType: CLIP_CONTENT_TYPE,
    cacheControl: CLIP_CACHE_CONTROL,
    touchAccessTime: true,
  });
