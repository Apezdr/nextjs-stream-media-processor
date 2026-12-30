// ffmpeg/growingClip.mjs
//
// A clip for somebody who is waiting for it: the same two kinds as in
// clipEncode.mjs, handed on piece by piece while ffmpeg makes them. The first
// piece can be played, so the wait is for half a second of the clip and not
// for all of it.
//
// What is given up for that:
//
//   - A copy is opened and checked (assertClipOpens) only once it has been sent.
//     The check then keeps a bad one out of the cache, and the title's next
//     clip is encoded.
//   - HDR is tone-mapped on the CPU although the host may have a GPU for it:
//     setting the GPU up takes longer than it saves in a clip this short (3.0 s
//     to the first half second against 3.8 s, on five 2160p HDR10 episodes).
//     What only libplacebo can convert still goes through it.

import { spawn } from 'child_process';
import {
  assertClipOpens,
  buildOriginalArgs,
  buildTranscodeArgs,
  ClipNotCopyableError,
  copyTimeoutMs,
  planOriginalCopy,
  probeKeyframeAtOrBefore,
  selectColorPipeline,
  transcodeTimeoutMs,
} from './clipEncode.mjs';
import { libplaceboAvailable } from './dolbyVision.mjs';
import { declareHvc1, findArrivingMoov } from './hevcSampleEntry.mjs';
import { withClipGenerationSpan } from './videoTracer.mjs';

/**
 * How far before the time asked for a copy may begin, in seconds. It can only
 * begin on a keyframe, and a viewer who asks for a moment should not get a
 * different scene.
 */
const MAX_COPY_LEAD_SECONDS = 5;

/** 720p. At 1080p a 2160p source starts half a second later on eight threads, and cannot keep up on four. */
const ENCODED_QUALITY = 'high';

/** The most of ffmpeg's messages that is kept for the error it may end in. */
const MESSAGE_CHARACTERS = 4000;

/**
 * Run ffmpeg and hand its stdout on as it comes. ffmpeg waits while a piece is
 * being taken. Settles once the process is gone, however it ended.
 */
async function runToPipe(args, { signal, timeoutMs, take }) {
  signal.throwIfAborted();
  const child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'], signal, timeout: timeoutMs, killSignal: 'SIGKILL' });

  let failure = null;
  let messages = '';
  child.on('error', (error) => { failure ??= error; }); // not started, or aborted
  child.stderr.on('data', (data) => { messages = (messages + data).slice(-MESSAGE_CHARACTERS); });
  const gone = new Promise((resolve) => child.once('close', (code, killedBy) => resolve({ code, killedBy })));

  try {
    for await (const piece of child.stdout) await take(piece);
  } catch (error) {
    failure ??= error;
    child.kill('SIGKILL');
  }
  const { code, killedBy } = await gone;
  if (failure) throw failure;
  if (code !== 0) throw new Error(`FFmpeg ${killedBy ? `was killed by ${killedBy}` : `exited with code ${code}`}: ${messages}`);
}

/**
 * Hold back the pieces of an MP4 until its index is complete, let `adjust`
 * change it in place, and pass everything on from there. An index that `adjust`
 * refuses has not been sent to anybody.
 */
function afterIndex(adjust, write) {
  let held = Buffer.alloc(0);
  return async (piece) => {
    if (!held) return write(piece);
    held = Buffer.concat([held, piece]);
    const moov = findArrivingMoov(held);
    if (!moov) return undefined;
    adjust(held.subarray(moov.start, moov.end));
    const whole = held;
    held = null;
    return write(whole);
  };
}

/**
 * @typedef {Object} GrowingOutput
 * @property {(piece: Buffer) => Promise<void>} write - Takes the clip's next bytes
 * @property {AbortSignal} signal - Aborts when nobody wants the clip any more
 * @property {string} path - The file `write` writes to
 */

/**
 * Encode a clip in H.264, starting exactly where asked.
 *
 * @param {Object} clip
 * @param {string} clip.videoPath
 * @param {number} clip.start
 * @param {number} clip.duration
 * @param {import('./clipEncode.mjs').ClipSource} clip.source
 * @param {number} clip.audioTrack
 * @param {GrowingOutput} output
 */
export async function encodeGrowingClip({ videoPath, start, duration, source, audioTrack }, { write, signal, path }) {
  const needsLibplacebo = source.dovi || source.wideGamut;
  const pipeline = selectColorPipeline(source, { libplacebo: needsLibplacebo && (await libplaceboAvailable()) });
  const args = buildTranscodeArgs({ videoPath, start, duration, source, pipeline, quality: ENCODED_QUALITY, audioTrack });
  await withClipGenerationSpan(
    { inputPath: videoPath, outputPath: path, startTime: start, duration, codec: `growing-libx264-${ENCODED_QUALITY}` },
    () => runToPipe(args, { signal, timeoutMs: transcodeTimeoutMs(duration), take: write })
  );
}

/**
 * Copy the source's own video, starting on the last keyframe at or before the
 * time asked for.
 *
 * @param {Object} clip - As for encodeGrowingClip; `source` must satisfy canCopyOriginal
 * @param {GrowingOutput} output
 * @throws {ClipNotCopyableError} when there is no keyframe near enough
 */
export async function copyGrowingClip({ videoPath, start, duration, source, audioTrack }, { write, signal, path }) {
  const keyframeTime = await probeKeyframeAtOrBefore(videoPath, source.startTime + start);
  const plan = planOriginalCopy({ start, duration, startTime: source.startTime, keyframeTime, maxLead: MAX_COPY_LEAD_SECONDS });
  if (!plan) {
    throw new ClipNotCopyableError(`no keyframe in the ${MAX_COPY_LEAD_SECONDS}s before ${start}s (ffprobe reported ${keyframeTime})`);
  }
  const args = buildOriginalArgs({ videoPath, source, plan, audioTrack });
  await withClipGenerationSpan(
    { inputPath: videoPath, outputPath: path, startTime: start, duration, codec: `growing-copy-${source.codec}` },
    async () => {
      const take = source.codec === 'hevc' ? afterIndex(declareHvc1, write) : write;
      await runToPipe(args, { signal, timeoutMs: copyTimeoutMs(duration), take });
      await assertClipOpens(path);
    }
  );
}
