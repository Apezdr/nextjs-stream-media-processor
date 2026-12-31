// clipFileHandler.mjs
//
// GET /videoClip/movie/:movieName/clip.mp4?start=<s>&end=<s>
// GET /videoClip/tv/:showName/:season/:episode/clip.mp4?start=<s>&end=<s>
//
// A moment of a title for somebody who is waiting to see it, such as the
// preview of the episode a viewer rests on. It answers as the JIT transcoder's
// /stream/{key}/clip.mp4 does, so a client asks either in the same way:
//
//   - Nobody has the clip yet. The job starts, and the response follows it: no
//     length, no ranges, the first pictures as soon as they are made. Whoever
//     else asks meanwhile gets the same clip from the start.
//   - It is in the cache. An ordinary file, with its length and ranges.
//   - A part of it is asked for, or a HEAD, while it is not finished: the
//     answer has to state the length, so it waits for the end. Apple's players
//     ask that way.
//
// A response that breaks off is a clip that was not finished. When the last
// client that wants a clip hangs up, the job stops.
//
// The clip is SDR with stereo AAC: the source's own video where that can be
// copied, which starts up to five seconds before `start` (on a keyframe), else
// H.264 at 720p from `start` exactly. ffmpeg/growingClip.mjs has the reasons.

import { availableParallelism } from 'os';
import { pipeline } from 'stream/promises';
import { fileExists, getCachedClipPath } from './utils/utils.mjs';
import { createCategoryLogger } from './lib/logger.mjs';
import { NobodyWaitsError, createGrowingFiles } from './utils/growingFiles.mjs';
import { CLIP_FILE_SUFFIX } from './utils/clipCache.mjs';
import { CLIP_TEMP_SUFFIX, canCopyOriginal } from './ffmpeg/clipEncode.mjs';
import { copyGrowingClip, encodeGrowingClip } from './ffmpeg/growingClip.mjs';
import {
  CLIP_CACHE_CONTROL,
  CLIP_CONTENT_TYPE,
  ClipNotFoundError,
  describeSource,
  failedRecently,
  findClipSource,
  rememberFailure,
  sendClip,
} from './clipRequest.mjs';

const logger = createCategoryLogger('clip-file');

// Part of every cache filename, as in videoHandler.mjs: bump it whenever the
// bytes of a clip would come out different.
const CLIP_FILE_VERSION = 1;

/** As the transcoder's: this is for a moment of a title, not a way to play it. */
const MAX_CLIP_SECONDS = 120;

// An encode of a 2160p source takes all of eight threads to keep ahead of the
// viewer, and a copy next to none.
const files = createGrowingFiles({
  lanes: { copy: 2, encode: availableParallelism() >= 16 ? 2 : 1 },
  tempSuffix: CLIP_TEMP_SUFFIX,
});

/** @returns {{ start: number, end: number }|null} null unless both are numbers that make a window */
function parseWindow({ start, end }) {
  const [from, to] = [start, end].map((value) => (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value) ? Number(value) : NaN));
  return to > from && to - from <= MAX_CLIP_SECONDS ? { start: from, end: to } : null;
}

const refuse = (res, status, reason, error) => res.status(status).json({ error, reason });

/**
 * The ways to make a clip, the better one first. The second is there for when
 * the first turns out not to work.
 */
function waysToMake(clip, source) {
  const path = (kind) => getCachedClipPath(`${clip.keyBase}-${kind}${CLIP_FILE_SUFFIX}`, '.mp4');
  const make = (produce) => (output) => produce({ ...clip, source }, output);
  const encode = { lane: 'encode', path: path('h264'), produce: make(encodeGrowingClip) };
  if (source && !canCopyOriginal(source)) return [encode];
  // By title: what keeps one moment of a file from being copied is mostly true of the whole file.
  const failureKey = `${clip.sourceId}${CLIP_FILE_SUFFIX}`;
  const copy = { lane: 'copy', path: path('copy'), produce: make(copyGrowingClip), failureKey };
  return source && failedRecently(failureKey) ? [encode] : [copy, encode];
}

/** Whether a request is for the whole file. `bytes=0-` is, and is what browsers send for any video. */
const wantsAll = (req) => req.method === 'GET' && [undefined, 'bytes=0-'].includes(req.headers.range);

async function sendWhileMade(req, res, reader) {
  res.writeHead(200, {
    'Content-Type': CLIP_CONTENT_TYPE,
    // HTTP/1.0, in which some proxies ask, cannot tell a response that broke
    // off from one that is over: a clip cut short would be kept as the clip.
    'Cache-Control': req.httpVersion === '1.0' ? 'no-store' : CLIP_CACHE_CONTROL,
    // To an nginx in front: pass it on as it comes, or the first pictures wait for the last.
    'X-Accel-Buffering': 'no',
  });
  // Ends the response with the file, and breaks the connection off when the file is cut short.
  await pipeline(reader.read(), res);
}

/** Make the clip, or join whoever is making it, and answer the request with it. */
async function serveNewClip(req, res, ways) {
  for (const { lane, path, produce, failureKey } of ways) {
    const reader = files.join(path, lane, produce);
    res.once('close', reader.leave);
    try {
      if (res.destroyed) return;
      if (!wantsAll(req)) {
        await reader.finished;
        await sendClip(req, res, path);
        return;
      }
      await reader.begun;
      await sendWhileMade(req, res, reader);
      return;
    } catch (error) {
      if (res.destroyed && !res.headersSent) return; // left before there was anything to send
      // A client that left stops the job too, and says nothing about the clip.
      const jobFailed = reader.failure !== null && !(reader.failure instanceof NobodyWaitsError);
      if (jobFailed && failureKey) rememberFailure(failureKey);
      if (res.headersSent) { // there is no other clip to go on with
        if (jobFailed) logger.error(`A clip broke off while it was sent: ${error.message}`);
        return;
      }
      if (!failureKey) throw error;
      logger.info(`Encoding a clip that could not be copied: ${error.message}`);
    } finally {
      res.off('close', reader.leave);
      reader.leave();
    }
  }
}

/**
 * Handles requests for a clip that is sent while it is made.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {'movies'|'tv'} type
 * @param {string} basePath - Base path to media files.
 */
export async function handleClipFileRequest(req, res, type, basePath) {
  try {
    const window = parseWindow(req.query);
    if (!window) {
      return refuse(res, 400, 'invalid_window', `start and end must be seconds, end after start and at most ${MAX_CLIP_SECONDS} later`);
    }
    const target = await findClipSource(type, req.params, basePath);
    if (!target) return refuse(res, 404, 'not_found', 'Video not found');

    const clip = {
      ...target,
      ...window,
      duration: window.end - window.start,
      keyBase: `${target.title}-key_${target.sourceId}-start_${window.start}-end_${window.end}-v${CLIP_FILE_VERSION}${target.audioKey}`,
    };
    for (const { path } of waysToMake(clip, null)) {
      if (await fileExists(path)) return await sendClip(req, res, path);
    }

    const source = await describeSource(clip);
    if (source.duration !== null && clip.end > source.duration) {
      return refuse(res, 400, 'invalid_window', 'The window runs past the end of the video');
    }
    await serveNewClip(req, res, waysToMake(clip, source));
  } catch (error) {
    if (error instanceof ClipNotFoundError) return refuse(res, 404, 'not_found', error.message);
    logger.error(`Could not make a clip: ${error.message}`);
    // 4xx, not 5xx: some proxies put an error page of their own in place of a 5xx.
    if (!res.headersSent && !res.destroyed) refuse(res, 422, 'clip_failed', 'The clip could not be made');
  }
}
