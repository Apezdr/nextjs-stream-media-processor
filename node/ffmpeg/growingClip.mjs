// ffmpeg/growingClip.mjs
//
// A clip for somebody who is waiting for it: the same two kinds as in
// clipEncode.mjs, handed on piece by piece while ffmpeg makes them. The first
// piece can be played, so the wait is for half a second of the clip and not
// for all of it.
//
// What is given up for that:
//
//   - A clip is checked (assertPlaysToItsEnd) only once it has been sent. The
//     check then keeps a bad one out of the cache and breaks its response off,
//     and after a bad copy the title's next clip is encoded.
//   - HDR is tone-mapped on the CPU although the host may have a GPU for it:
//     setting the GPU up takes longer than it saves in a clip this short (3.0 s
//     to the first half second against 3.8 s, on five 2160p HDR10 episodes).
//     What only libplacebo can convert still goes through it.

import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import {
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

const execFileAsync = promisify(execFile);

/**
 * How far before the time asked for a copy may begin, in seconds. It can only
 * begin on a keyframe, and a viewer who asks for a moment should not get a
 * different scene.
 */
const MAX_COPY_LEAD_SECONDS = 5;

/** 720p. At 1080p a 2160p source starts half a second later on eight threads, and cannot keep up on four. */
const ENCODED_QUALITY = 'high';

/** For the two short looks ffprobe takes, before a copy and after a clip. */
const PROBE_TIMEOUT_MS = 15_000;

/** How much earlier than asked the pictures of a whole clip may end, in seconds. */
const END_TOLERANCE_SECONDS = 2;

/** So close to the end of a title, in seconds, the pictures may be over before its sound is. */
const TITLE_TAIL_SECONDS = 60;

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
 * Check that a finished clip has a picture that can be shown at its end.
 *
 * ffmpeg says nothing about two ways to end up without one: it exits 0 when it
 * can read no more of the source (a disk or a share that failed for a moment),
 * and a copy goes on past a change of the source's header (parts joined without
 * encoding them again), from where no decoder can follow.
 *
 * @param {string} path
 * @param {number|null} end - When the clip should end, on its own clock; null
 *   where the source may have no picture there, and any picture will do
 * @param {AbortSignal} signal
 * @throws {Error} when it has none
 */
async function assertPlaysToItsEnd(path, end, signal) {
  const due = end === null ? 0 : Math.max(0, end - END_TOLERANCE_SECONDS);
  let pictures;
  try {
    ({ stdout: pictures } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'V:0', '-show_entries', 'frame=pts_time', '-of', 'csv=p=0', '-read_intervals', `${due}%${end === null ? '+#1' : ''}`, path],
      { signal, timeout: PROBE_TIMEOUT_MS }
    ));
  } catch (error) {
    throw new Error(`The finished clip does not open: ${String(error.stderr || error.message).trim().slice(0, 300)}`);
  }
  const last = Math.max(...pictures.split('\n').map(parseFloat).filter(Number.isFinite));
  if (last === -Infinity) throw new Error('The finished clip has no picture that decodes where it should end');
  if (last < due) throw new Error(`The pictures of the finished clip end at ${last}s, and it should last ${end}s`);
}

/** When a clip should end on its own clock, given how long before `start` it begins. Null as for assertPlaysToItsEnd. */
const expectedEnd = ({ start, duration, source }, lead = 0) =>
  source.duration !== null && start + duration <= source.duration - TITLE_TAIL_SECONDS ? duration + lead : null;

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
export async function encodeGrowingClip(clip, { write, signal, path }) {
  const { videoPath, start, duration, source, audioTrack } = clip;
  const needsLibplacebo = source.dovi || source.wideGamut;
  const pipeline = selectColorPipeline(source, { libplacebo: needsLibplacebo && (await libplaceboAvailable()) });
  const args = buildTranscodeArgs({ videoPath, start, duration, source, pipeline, quality: ENCODED_QUALITY, audioTrack });
  await withClipGenerationSpan(
    { inputPath: videoPath, outputPath: path, startTime: start, duration, codec: `growing-libx264-${ENCODED_QUALITY}`, signal },
    async () => {
      await runToPipe(args, { signal, timeoutMs: transcodeTimeoutMs(duration), take: write });
      await assertPlaysToItsEnd(path, expectedEnd(clip), signal);
    }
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
export async function copyGrowingClip(clip, { write, signal, path }) {
  const { videoPath, start, duration, source, audioTrack } = clip;
  const keyframeTime = await probeKeyframeAtOrBefore(videoPath, source.startTime + start, { signal, timeout: PROBE_TIMEOUT_MS });
  const plan = planOriginalCopy({ start, duration, startTime: source.startTime, keyframeTime, maxLead: MAX_COPY_LEAD_SECONDS });
  if (!plan) {
    throw new ClipNotCopyableError(`no keyframe in the ${MAX_COPY_LEAD_SECONDS}s before ${start}s (ffprobe reported ${keyframeTime})`);
  }
  const args = buildOriginalArgs({ videoPath, source, plan, audioTrack });
  await withClipGenerationSpan(
    { inputPath: videoPath, outputPath: path, startTime: start, duration, codec: `growing-copy-${source.codec}`, signal },
    async () => {
      const take = source.codec === 'hevc' ? afterIndex(declareHvc1, write) : write;
      await runToPipe(args, { signal, timeoutMs: copyTimeoutMs(duration), take });
      await assertPlaysToItsEnd(path, expectedEnd(clip, source.startTime + start - keyframeTime), signal);
    }
  );
}
