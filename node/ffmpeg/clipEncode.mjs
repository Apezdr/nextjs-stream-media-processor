// ffmpeg/clipEncode.mjs
//
// How a /videoClip file is produced. There are two kinds, and both are MP4 with
// the index at the front (faststart), because that is the one container every
// client of this endpoint plays: desktop browsers, Safari on an iPhone,
// ExoPlayer on Android TV and AVPlayer on Apple TV.
//
//   transcode  H.264 High, 8-bit 4:2:0, AAC stereo, fitted inside 1280x720 (or
//              1920x1080 at the highest quality level and 854x480 at the lowest;
//              see CLIP_QUALITIES).
//              ONE ffmpeg pass seeks, decodes and encodes, so the clip starts on
//              the requested frame with audio and video together. HDR and Dolby
//              Vision are tone-mapped to BT.709. Every browser plays this one.
//              The same clip can be asked for as AV1 (?codec=av1), which is
//              about half the size for a browser that can play it; see
//              CLIP_ENCODERS.
//
//   original   The source's own video stream, copied (SDR H.264 / HEVC only), with
//              the audio re-encoded to AAC stereo. A copy can only begin on a
//              keyframe, so it begins on the last one at or before the requested
//              time. The TV app asks for this one (?useOriginalVideo=true).
//
// Either can also be sent while it is made, for a viewer who waits for it: see
// growingClip.mjs.
//
// The argument builders are pure, so the exact command lines are unit-tested.
// Both were run against production titles on 2026-10-04: a 1080p AVC remux,
// 2160p HDR10 (WEB-DL and remux), Dolby Vision Profile 5, and a UHD remux with
// DTS:X audio.

import { execFile } from 'child_process';
import { promisify } from 'util';
import { promises as fs } from 'fs';
import { dirname, join } from 'path';
import { randomUUID } from 'crypto';
import { availableParallelism } from 'os';
import { createCategoryLogger } from '../lib/logger.mjs';
import { executeFFmpeg } from './ffmpeg.mjs';
import { withClipGenerationSpan } from './videoTracer.mjs';
import { relabelAsHvc1 } from './hevcSampleEntry.mjs';
import {
  doviBaseIsHdr,
  doviReshapeRequired,
  doviReshapeFilter,
  libplaceboAvailable,
  DOVI_RESHAPE_INPUT_ARGS,
} from './dolbyVision.mjs';

const execFileAsync = promisify(execFile);
const logger = createCategoryLogger('clip-encode');

/**
 * A clip is written under this suffix and renamed into place only once ffmpeg
 * has exited cleanly, so a cache file that exists is always a whole clip. Left
 * behind only if the process dies mid-encode; see sweepClipTempFiles.
 */
export const CLIP_TEMP_SUFFIX = '.part';

/** A copy needs a keyframe near the start; beyond this the source is odd enough to transcode instead. */
const MAX_KEYFRAME_LEAD_SECONDS = 30;

/**
 * How far past a keyframe the copy seeks, in seconds.
 *
 * ffmpeg moves an input seek back by 3/23 s (0.1304) when the container seeks
 * by DTS and the video has B-frames. Matroska does; MP4 seeks by PTS and is not
 * moved. Seeking to the keyframe's own time therefore lands a whole GOP early
 * in an MKV (measured: 2.0 s early on a 2 s GOP). A quarter second past it
 * lands on that keyframe in both, with room for millisecond rounding. If
 * another keyframe sits inside the margin the copy starts there instead, a
 * fraction of a second later, which is just as good a place to start.
 */
const KEYFRAME_SEEK_MARGIN_SECONDS = 0.25;

const HDR_TRANSFERS = Object.freeze({ smpte2084: 'pq', 'arib-std-b67': 'hlg' });
const UNSET_COLOR_TAGS = new Set(['', 'unknown', 'unspecified', 'reserved']);

/** Video the original path may copy: what a hardware decoder on a TV or phone accepts. */
const COPYABLE_PIXEL_FORMATS = Object.freeze({
  h264: new Set(['yuv420p', 'yuvj420p']),
  hevc: new Set(['yuv420p', 'yuvj420p', 'yuv420p10le']),
});

/**
 * The encoders a transcoded clip can be made with, and what each one makes.
 *
 *   libx264    H.264. Every deployment has it and every client plays it, so it
 *              is what a clip is unless the URL says otherwise.
 *   libsvtav1  AV1, in software (?codec=av1). At the same SSIM it needs 40-60%
 *              fewer bits than libx264 on clean and dark material and about the
 *              same on heavy grain, in the same time: decoding the source is
 *              the slow part of a clip, not encoding it.
 *   av1_qsv    AV1 on an Intel GPU through Quick Sync. Opt-in (the handler
 *              decides when), because it only exists where there is such a
 *              GPU, shares it with whatever else uses it, and has no bitrate
 *              ceiling: the driver refuses its capped quality mode, so a
 *              grainy clip comes out larger than from the other two.
 *
 * `pixelFormat` is what the encoder takes from the filter chain.
 */
export const CLIP_ENCODERS = Object.freeze({
  libx264: Object.freeze({ codec: 'h264', pixelFormat: 'yuv420p' }),
  libsvtav1: Object.freeze({ codec: 'av1', pixelFormat: 'yuv420p' }),
  av1_qsv: Object.freeze({ codec: 'av1', pixelFormat: 'nv12' }),
});

/**
 * How much picture a transcoded clip carries, chosen with `?quality=`.
 *
 * Named levels rather than encoder numbers, so a URL means the same thing
 * whichever encoder makes the clip. Each level is a box the picture is fitted
 * inside, an audio bitrate, and one group of settings per encoder, tuned to
 * land on about the same picture:
 *
 *   libx264    a quality target (crf) with a bitrate ceiling
 *   libsvtav1  a quality target (crf) with a bitrate ceiling in kb/s
 *   av1_qsv    a quality target only (see CLIP_ENCODERS)
 *
 * Measured on three 20 s samples from the production library (clean digital /
 * dark / grainy film), video only, in kb/s:
 *
 *             libx264             libsvtav1           av1_qsv
 *   high      987 / 221 / 2011    583 / 82 / 1976     512 / 92 / 2371
 *   medium    476 / 106 / 1203    243 / 37 /  906     301 / 57 / 1295
 *   low       206 /  46 /  608    120 / 20 /  405     151 / 31 /  595
 *
 * The AV1 numbers were chosen so each level scores the same SSIM as libx264's
 * on those samples, to within a few tenths of a dB either way.
 *
 * `max` is for a clip that fills a television, and is what a source that cannot
 * be copied gets there (DEFAULT_ORIGINAL_FALLBACK_QUALITY). Measured on 6 s of
 * two 2160p HDR10 films against the same tone-map kept at 2160p, with each clip
 * enlarged to that size (VMAF, 4K model; video only):
 *
 *   high             83 / 79    0.9 / 0.5 Mb/s
 *   max              93 / 90    3.7 / 2.0 Mb/s
 *   2160p, crf 22    96 / 97    6.4 / 3.4 Mb/s
 *
 * It takes the production host as long as `high` (32.5 s against 31.8 s for 50 s
 * of 2160p HDR10): decoding the source is the slow part. 2160p took 43.5 s, and
 * not every television plays H.264 that large. Its libsvtav1 number is within
 * 0.8 dB SSIM of libx264's on the same two films. Its av1_qsv number follows the
 * step between the other levels and has not been measured.
 *
 * `high` is the default; `low` is 480p. For scale, the hardware VP9 clips this
 * endpoint used to make came out at 509 / 331 / 517 kb/s on the same samples.
 *
 * Changing a level's numbers changes the bytes of clips already in the cache
 * under that name: bump VIDEO_CLIP_VERSION in videoHandler.mjs when you do.
 */
export const CLIP_QUALITIES = Object.freeze({
  max: Object.freeze({
    width: 1920,
    height: 1080,
    audioBitrate: '192k',
    libx264: Object.freeze({ crf: 18, maxrate: '10M', bufsize: '20M' }),
    libsvtav1: Object.freeze({ crf: 16, maxKbps: 10000 }),
    av1_qsv: Object.freeze({ quality: 21 }),
  }),
  high: Object.freeze({
    width: 1280,
    height: 720,
    audioBitrate: '128k',
    libx264: Object.freeze({ crf: 23, maxrate: '2M', bufsize: '4M' }),
    libsvtav1: Object.freeze({ crf: 30, maxKbps: 2000 }),
    av1_qsv: Object.freeze({ quality: 26 }),
  }),
  medium: Object.freeze({
    width: 1280,
    height: 720,
    audioBitrate: '96k',
    libx264: Object.freeze({ crf: 28, maxrate: '1200k', bufsize: '2400k' }),
    libsvtav1: Object.freeze({ crf: 44, maxKbps: 1200 }),
    av1_qsv: Object.freeze({ quality: 31 }),
  }),
  low: Object.freeze({
    width: 854,
    height: 480,
    audioBitrate: '64k',
    libx264: Object.freeze({ crf: 30, maxrate: '600k', bufsize: '1200k' }),
    libsvtav1: Object.freeze({ crf: 52, maxKbps: 600 }),
    av1_qsv: Object.freeze({ quality: 33 }),
  }),
});

/** The level a request gets when it does not ask for one. */
export const DEFAULT_CLIP_QUALITY = 'high';

/**
 * The level of the clip sent for `?useOriginalVideo=true` when the source cannot
 * be copied and the URL names none. Whoever asks for the source's own picture is
 * showing it large, on a television, where 720p is visibly soft.
 */
export const DEFAULT_ORIGINAL_FALLBACK_QUALITY = 'max';

/** Every value `?quality=` accepts, for error messages and docs. */
export const CLIP_QUALITY_VALUES = Object.freeze(Object.keys(CLIP_QUALITIES));

/**
 * Parse `?quality=`. Absent or empty is the default level; a known level, in
 * any case, is itself; anything else (a repeated parameter included, which
 * Express hands over as an array) is null, for the caller to reject rather
 * than quietly serve a level nobody asked for.
 *
 * @param {unknown} param - req.query.quality
 * @param {keyof typeof CLIP_QUALITIES} [unsaid] - The level when the URL names none
 * @returns {keyof typeof CLIP_QUALITIES | null}
 */
export function resolveClipQuality(param, unsaid = DEFAULT_CLIP_QUALITY) {
  if (param === undefined || param === '') return unsaid;
  if (typeof param !== 'string') return null;
  const value = param.trim().toLowerCase();
  return Object.hasOwn(CLIP_QUALITIES, value) ? value : null;
}

// The picture fits inside the level's box and is never enlarged; the encoders need even sides.
const fitWidth = (level) => `'min(${level.width},iw)'`;
const fitHeight = (level) => `'min(${level.height},ih)'`;
const FIT_FLAGS = 'force_original_aspect_ratio=decrease:force_divisible_by=2';

const QUIET_FLAGS = Object.freeze(['-hide_banner', '-loglevel', 'error', '-nostdin', '-y']);

// First real video stream (`V` skips cover art), one audio stream if the file
// has it, and nothing else: subtitles, data tracks, chapters and global tags
// would each add a track or box that a strict player has to cope with.
//
// `audioTrack` is the audio stream's position among the file's audio streams
// (0 is the first). The caller chooses it (videoHandler.mjs): by language on a
// deployment that states one, since a film's first track is as often a dub as
// the language its viewers want.
function streamSelection(audioTrack) {
  if (!Number.isInteger(audioTrack) || audioTrack < 0) {
    throw new Error(`A clip's audio track is a position among the audio streams, got ${audioTrack}`);
  }
  return [
    '-map', '0:V:0',
    '-map', `0:a:${audioTrack}?`,
    '-sn', '-dn',
    '-map_chapters', '-1',
    '-map_metadata', '-1',
  ];
}

// Every encoder: `-g 48`, a keyframe at least every 2 s at film rates.
const VIDEO_ENCODER_ARGS = Object.freeze({
  // The same bitstream on every deployment, and on the production host (72
  // threads) the encode is not the slow part — software decode of the source is.
  //   subme=1   measured there on a 50 s 1080p clip: 12.1 s with veryfast's
  //             default of 2, 5.1 s with 1, for a file within 3% of the same
  //             size. More encoder threads did not close that gap.
  //   crf with a bitrate ceiling: at the default level a 50 s clip stays under
  //             ~13 MB however grainy the film.
  libx264: (settings, threads) => [
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-x264-params', threads ? `subme=1:threads=${threads}:sync-lookahead=0` : 'subme=1',
    '-crf', String(settings.crf),
    '-maxrate', settings.maxrate,
    '-bufsize', settings.bufsize,
    '-profile:v', 'high',
    '-pix_fmt', 'yuv420p',
    '-g', '48',
  ],
  // Preset 10 is the fastest there is for a file like this (11-13 encode
  // exactly as 10 outside low-delay mode) and keeps pace with libx264 above.
  // `mbr` is the bitrate ceiling, in kb/s.
  libsvtav1: (settings) => [
    '-c:v', 'libsvtav1',
    '-preset', '10',
    '-crf', String(settings.crf),
    '-svtav1-params', `mbr=${settings.maxKbps}`,
    '-pix_fmt', 'yuv420p',
    '-g', '48',
  ],
  // A quality level alone selects Quick Sync's ICQ mode. Adding a bitrate to
  // cap it selects a mode this driver rejects ("parameters not supported by
  // the QSV runtime"), and a bitrate without the quality level spends that
  // bitrate on a clip that needs a tenth of it.
  av1_qsv: (settings) => [
    '-c:v', 'av1_qsv',
    '-global_quality', String(settings.quality),
    '-g', '48',
  ],
});

// Libraries that write to stderr on every run whatever ffmpeg's own log level
// is (an encoder banner, driver lookups). Errors still come through.
const ENCODER_ENVIRONMENT = Object.freeze({
  libsvtav1: Object.freeze({ SVT_LOG: '1' }),
  av1_qsv: Object.freeze({ LIBVA_MESSAGING_LEVEL: '1' }),
});

const encoderEnvironment = (encoder) => ({ ...process.env, ...ENCODER_ENVIRONMENT[encoder] });

const encoderProbes = new Map();

/**
 * Whether an encoder actually works in this process's environment: one small
 * frame through it, with the settings a real clip uses. Listed is not the same
 * as working — av1_qsv is listed by any ffmpeg built with Quick Sync, GPU or no
 * GPU. Probed once per process and logged once.
 *
 * The picture is 256x144 on purpose: the Arc's AV1 encoder refuses 64x64.
 *
 * @param {keyof typeof CLIP_ENCODERS} encoder
 * @returns {Promise<boolean>}
 */
export function clipEncoderAvailable(encoder) {
  let probe = encoderProbes.get(encoder);
  if (!probe) {
    probe = execFileAsync(
      'ffmpeg',
      [
        '-hide_banner', '-v', 'error', '-nostdin',
        '-f', 'lavfi', '-i', 'color=c=black:s=256x144:d=0.2',
        '-frames:v', '1',
        '-vf', `format=${CLIP_ENCODERS[encoder].pixelFormat}`,
        ...VIDEO_ENCODER_ARGS[encoder](CLIP_QUALITIES.low[encoder]),
        '-f', 'null', '-',
      ],
      { env: encoderEnvironment(encoder), timeout: 30_000 }
    ).then(
      () => {
        logger.info(`Clip encoder ${encoder} works here`);
        return true;
      },
      (error) => {
        logger.warn(
          `Clip encoder ${encoder} does not work here, so no clip will be made with it ` +
          `(${String(error.stderr || error.message).trim().slice(0, 300)})`
        );
        return false;
      }
    );
    encoderProbes.set(encoder, probe);
  }
  return probe;
}

// Only for a tone-mapped clip, where the output is BT.709 by construction. An
// SDR source keeps whatever tags it came with (an SD title is BT.601, and
// stamping it BT.709 would shift its colors).
const BT709_TAGS = Object.freeze([
  '-colorspace', 'bt709',
  '-color_primaries', 'bt709',
  '-color_trc', 'bt709',
  '-color_range', 'tv',
]);

/** A whole file with its index at the front, which ffmpeg can only write once it has all of it. */
const fileOutput = (outputPath) => [
  '-max_muxing_queue_size', '9999',
  '-movflags', '+faststart',
  '-f', 'mp4', // the temp file's extension says nothing, so name the muxer
  outputPath,
];

/**
 * A file that can be played while it is written: a header, then half a second
 * at a time. `delay_moov` holds the header back until the first pictures are
 * there, because a source that lists no HEVC parameter sets in its own header
 * has them only in those.
 */
const GROWING_OUTPUT = Object.freeze([
  '-max_muxing_queue_size', '9999',
  '-movflags', '+delay_moov+default_base_moof+frag_keyframe',
  '-frag_duration', '500000',
  '-f', 'mp4', 'pipe:1',
]);

/**
 * Threads for a clip somebody watches while it is made. Every thread of a
 * decoder or encoder holds a picture back, so on a machine with many the first
 * one comes late: measured on 72, 3.1 s to the first half second of a 2160p HDR
 * episode without these limits and 2.8 s with them.
 */
const GROWING_DECODE_THREADS = 16;
const GROWING_ENCODE_THREADS = 8;

/** Stamp frames as BT.2020 with the given transfer, for a source whose own tags are missing or partial. */
const bt2020Tags = (transfer) =>
  `setparams=color_primaries=bt2020:color_trc=${transfer}:colorspace=bt2020nc`;

const aacArgs = (bitrate) => ['-c:a', 'aac', '-b:a', bitrate, '-ac', '2', '-ar', '48000'];

/** Seconds as ffmpeg takes them: at most millisecond precision, no float noise. */
const seconds = (value) => String(Number(value.toFixed(3)));

/** Thrown when a source cannot be stream-copied after all; the caller transcodes instead. */
export class ClipNotCopyableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ClipNotCopyableError';
  }
}

/**
 * What the clip builders need to know about a source.
 * @typedef {Object} ClipSource
 * @property {string} codec       - Video codec name ('h264', 'hevc', ...)
 * @property {string} pixFmt      - Video pixel format ('yuv420p10le', ...)
 * @property {'sdr'|'pq'|'hlg'} transfer
 * @property {boolean} assumedPq  - BT.2020 with no transfer tag, read as PQ
 * @property {boolean} wideGamut  - BT.2020 primaries with an SDR transfer
 * @property {boolean} dovi       - Dolby Vision whose RPU must be applied (Profile 5)
 * @property {boolean} doviHdrBase - Dolby Vision over an HDR10 or HLG picture, by its own record
 * @property {number|null} duration - Container duration in seconds, when it has one
 * @property {number} startTime   - Timestamp the container starts at, in seconds.
 *   Usually 0, but not always (an audio track that leads the video makes it
 *   slightly negative). A clip's `start` counts from here.
 */

/**
 * Reduce `ffprobe -show_streams -show_format` output to a {@link ClipSource}.
 * The video stream is the one `-map 0:V:0` selects: the first that is not
 * cover art.
 *
 * @param {object} probe - Parsed ffprobe JSON
 * @returns {ClipSource|null} null when the file has no video stream
 */
export function describeClipSource(probe) {
  const streams = Array.isArray(probe?.streams) ? probe.streams : [];
  const video = streams.find(
    (stream) =>
      stream.codec_type === 'video' &&
      !stream.disposition?.attached_pic &&
      !stream.disposition?.timed_thumbnails
  );
  if (!video) return null;

  const tag = (value) => String(value ?? '').toLowerCase();
  const transferTag = tag(video.color_transfer);
  const bt2020 = tag(video.color_primaries) === 'bt2020' || tag(video.color_space).startsWith('bt2020');

  // A BT.2020 stream whose transfer was never tagged is HDR10 with a careless
  // mux far more often than it is anything else, so it is read as PQ. A
  // transfer that IS tagged is believed, whatever it says.
  const assumedPq = bt2020 && UNSET_COLOR_TAGS.has(transferTag);
  const transfer = HDR_TRANSFERS[transferTag] ?? (assumedPq ? 'pq' : 'sdr');

  const duration = parseFloat(probe?.format?.duration);
  const startTime = parseFloat(probe?.format?.start_time);

  return {
    codec: tag(video.codec_name),
    pixFmt: tag(video.pix_fmt),
    transfer,
    assumedPq,
    wideGamut: bt2020 && transfer === 'sdr',
    dovi: doviReshapeRequired(video),
    doviHdrBase: doviBaseIsHdr(video),
    duration: Number.isFinite(duration) && duration > 0 ? duration : null,
    // ffmpeg reads a missing start time as 0 too, so the two stay in step.
    startTime: Number.isFinite(startTime) ? startTime : 0,
  };
}

/**
 * ffprobe a source. No shell is involved: the path is a single argument,
 * whatever characters the filename holds.
 *
 * @param {string} videoPath
 * @returns {Promise<ClipSource>}
 */
export async function probeClipSource(videoPath) {
  const { stdout } = await execFileAsync(
    'ffprobe',
    ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', videoPath],
    { maxBuffer: 16 * 1024 * 1024 }
  );
  const source = describeClipSource(JSON.parse(stdout));
  if (!source) {
    throw new Error(`No video stream in ${videoPath}`);
  }
  return source;
}

/**
 * Which filter chain brings a source to 8-bit BT.709.
 *
 *   none        Already SDR BT.709 (or BT.601): scale only.
 *   libplacebo  HDR10, HLG, Dolby Vision Profile 5 or wide-gamut SDR, on a host
 *               with a working Vulkan device.
 *   zscale      HDR10 / HLG on a host without one (CPU tone-map).
 *
 * Without libplacebo, a Profile 5 source and a wide-gamut SDR source fall to
 * `none`: nothing else can apply an RPU, and dolbyVision.mjs has already warned
 * once that such frames keep their base-layer colors.
 *
 * @param {ClipSource} source
 * @param {{ libplacebo: boolean }} capabilities
 * @returns {'none'|'libplacebo'|'zscale'}
 */
export function selectColorPipeline(source, { libplacebo }) {
  const hdr = source.transfer !== 'sdr';
  if (!hdr && !source.dovi && !source.wideGamut) return 'none';
  if (libplacebo) return 'libplacebo';
  return hdr ? 'zscale' : 'none';
}

/**
 * The -vf for a transcoded clip: fit inside the quality level's box, 8-bit
 * 4:2:0 in the layout the encoder takes, BT.709.
 *
 * @param {ClipSource} source
 * @param {'none'|'libplacebo'|'zscale'} pipeline
 * @param {keyof typeof CLIP_QUALITIES} [quality]
 * @param {keyof typeof CLIP_ENCODERS} [encoder]
 * @returns {string}
 */
export function buildClipVideoFilter(source, pipeline, quality = DEFAULT_CLIP_QUALITY, encoder = 'libx264') {
  const level = CLIP_QUALITIES[quality];
  const { pixelFormat } = CLIP_ENCODERS[encoder];

  if (pipeline === 'libplacebo') {
    // Tone-map and scale in one GPU pass. The same filter (and so the same
    // look) as the stills and sprite sheets of a Dolby Vision title. It reads
    // the frame's own color tags, so only a source that has none needs telling.
    const toneMap = doviReshapeFilter({
      width: fitWidth(level),
      height: fitHeight(level),
      output: 'sdr',
      fitInside: true,
    });
    const tagged = source.assumedPq ? `${bt2020Tags('smpte2084')},${toneMap}` : toneMap;
    // The shared filter writes yuv420p; the same picture in another layout is a cheap repack.
    return pixelFormat === 'yuv420p' ? tagged : `${tagged},format=${pixelFormat}`;
  }

  const fit = `scale=w=${fitWidth(level)}:h=${fitHeight(level)}:${FIT_FLAGS}`;

  if (pipeline === 'zscale') {
    const transferIn = source.transfer === 'hlg' ? 'arib-std-b67' : 'smpte2084';
    return [
      // zscale takes the OUTPUT primaries of its first step from the frame's
      // tags. A source with any of them missing fails there ("no path between
      // colorspaces"), so the frames are tagged in full first.
      bt2020Tags(transferIn),
      // Scale before the float tone-map, so it runs on the small picture, not a 2160p one.
      fit,
      `zscale=tin=${transferIn}:min=bt2020nc:pin=bt2020:rin=tv:t=linear:npl=100`,
      'format=gbrpf32le',
      'zscale=p=bt709',
      'tonemap=tonemap=hable:desat=0:peak=100',
      'zscale=t=bt709:m=bt709:r=tv',
      `format=${pixelFormat}`,
    ].join(',');
  }

  return `${fit},format=${pixelFormat}`;
}

/**
 * ffmpeg arguments for a transcoded clip. `-ss` before `-i` with a re-encode is
 * frame-accurate: ffmpeg decodes from the previous keyframe and discards up to
 * the requested time, so both streams start exactly there.
 *
 * @param {Object} params
 * @param {string} params.videoPath
 * @param {number} params.start     - Seconds into the source
 * @param {number} params.duration  - Seconds
 * @param {ClipSource} params.source
 * @param {'none'|'libplacebo'|'zscale'} params.pipeline
 * @param {keyof typeof CLIP_QUALITIES} [params.quality]
 * @param {keyof typeof CLIP_ENCODERS} [params.encoder]
 * @param {number} [params.audioTrack] - Which of the file's audio streams (0 is the first)
 * @param {string} [params.outputPath] - Left out: to stdout, playable while it is made (libx264 only)
 * @returns {string[]}
 */
export function buildTranscodeArgs({
  videoPath,
  start,
  duration,
  source,
  pipeline,
  quality = DEFAULT_CLIP_QUALITY,
  encoder = 'libx264',
  audioTrack = 0,
  outputPath,
}) {
  const level = CLIP_QUALITIES[quality];
  const growing = outputPath === undefined;
  const threads = (most) => Math.min(most, availableParallelism());
  return [
    ...QUIET_FLAGS,
    ...(pipeline === 'libplacebo' ? DOVI_RESHAPE_INPUT_ARGS : []),
    ...(growing ? ['-threads', String(threads(GROWING_DECODE_THREADS))] : []),
    '-ss', seconds(start),
    '-i', videoPath,
    '-t', seconds(duration),
    ...streamSelection(audioTrack),
    '-vf', buildClipVideoFilter(source, pipeline, quality, encoder),
    ...VIDEO_ENCODER_ARGS[encoder](level[encoder], growing ? threads(GROWING_ENCODE_THREADS) : undefined),
    ...(pipeline === 'none' ? [] : BT709_TAGS),
    ...aacArgs(level.audioBitrate),
    ...(growing ? GROWING_OUTPUT : fileOutput(outputPath)),
  ];
}

/**
 * Whether the original path may copy this source's video stream. Anything else
 * (HDR, AV1, VP9, 10-bit H.264, 4:2:2, Dolby Vision that needs its RPU) gets the
 * transcode, which every device plays.
 *
 * HDR is a matter of where a clip is shown: in a banner, on an SDR page. A TV
 * that is handed HDR video there switches its whole output to HDR, going black
 * for a moment, and does it again to switch back when the clip ends. The
 * transfer tag does not always say so. HLG may be tagged as SDR BT.2020 with the
 * real curve in an SEI message, and a Dolby Vision stream may name its base only
 * in its own record. BT.2020 that really is SDR is rare, and only loses the copy.
 *
 * @param {ClipSource} source
 * @returns {boolean}
 */
export function canCopyOriginal(source) {
  const maybeHdr = source.transfer !== 'sdr' || source.wideGamut || source.doviHdrBase;
  return !maybeHdr && !source.dovi && COPYABLE_PIXEL_FORMATS[source.codec]?.has(source.pixFmt) === true;
}

/**
 * Where a stream copy seeks to and how long it runs, given the keyframe the
 * source has at or before the requested start.
 *
 * Both results are on the container's own timeline (what ffprobe reports and
 * what `-seek_timestamp 1` seeks by), which is the clip's `start` plus the
 * container's start time.
 *
 * The copy covers [keyframe, start + duration]. It seeks just past the keyframe
 * (see KEYFRAME_SEEK_MARGIN_SECONDS) with -noaccurate_seek, so the copied video
 * and the re-encoded audio both begin at the keyframe; an accurate seek would
 * trim only the audio and leave it starting late.
 *
 * @param {Object} params
 * @param {number} params.start        - Seconds from the start of the source
 * @param {number} params.duration
 * @param {number} params.startTime    - ClipSource.startTime
 * @param {number|null} params.keyframeTime - From probeKeyframeAtOrBefore
 * @param {number} [params.maxLead] - How far before the start it may be, in seconds
 * @returns {{ seekTo: number, length: number }|null} null when the keyframe is unusable
 */
export function planOriginalCopy({ start, duration, startTime, keyframeTime, maxLead = MAX_KEYFRAME_LEAD_SECONDS }) {
  if (keyframeTime === null || !Number.isFinite(keyframeTime)) return null;

  // A first keyframe a moment after the start is normal (B-frame delay); one
  // further away than a second, or a GOP longer than the limit, is not.
  const requested = startTime + start;
  const lead = requested - keyframeTime;
  if (lead < -1 || lead > maxLead) return null;

  const seekTo = keyframeTime + KEYFRAME_SEEK_MARGIN_SECONDS;
  const length = requested + duration - seekTo;
  return length > 0 ? { seekTo, length } : null;
}

/**
 * ffmpeg arguments for an original-quality clip.
 *
 * `-t` sits before `-i`: an input limit ends the copied video at the requested
 * end. The audio is always AAC stereo: a source's best track is often DTS or
 * TrueHD, which neither AVPlayer nor most TVs decode.
 *
 * HEVC goes through hevc_mp4toannexb, whatever the source's header looks like.
 * Some files keep their parameter sets in the stream only, under a header that
 * lists none. Copied as it is, that header becomes an EMPTY `hvcC` box, which no
 * player opens, and ffmpeg still exits 0 (seen in production, 2026-12-24). The
 * filter makes the muxer build the header itself, from the source's header or
 * else from the first picture, and puts the sets ahead of any keyframe that
 * lacks them. The clip is muxed as `hev1` and finished by relabelAsHvc1; see
 * hevcSampleEntry.mjs for why it takes two steps.
 *
 * @param {Object} params
 * @param {string} params.videoPath
 * @param {ClipSource} params.source
 * @param {{ seekTo: number, length: number }} params.plan - From planOriginalCopy
 * @param {number} [params.audioTrack] - Which of the file's audio streams (0 is the first)
 * @param {string} [params.outputPath] - Left out: to stdout, playable while it is made
 * @returns {string[]}
 */
export function buildOriginalArgs({ videoPath, source, plan, audioTrack = 0, outputPath }) {
  return [
    ...QUIET_FLAGS,
    '-seek_timestamp', '1', // -ss is a timestamp in the file, as ffprobe reported the keyframe
    '-noaccurate_seek',
    '-ss', seconds(plan.seekTo),
    '-t', seconds(plan.length),
    '-i', videoPath,
    ...streamSelection(audioTrack),
    '-c:v', 'copy',
    ...(source.codec === 'hevc' ? ['-bsf:v', 'hevc_mp4toannexb', '-tag:v', 'hev1'] : []),
    ...aacArgs('192k'),
    '-avoid_negative_ts', 'make_zero',
    ...(outputPath === undefined ? GROWING_OUTPUT : fileOutput(outputPath)),
  ];
}

/**
 * The presentation time of the keyframe a seek to `time` lands on: the last one
 * at or before it. Both are timestamps in the file (see ClipSource.startTime),
 * not seconds from its start.
 *
 * @param {string} videoPath
 * @param {number} time - Timestamp in seconds
 * @param {{ signal?: AbortSignal, timeout?: number }} [limits] - When to stop looking; no limit unless given
 * @returns {Promise<number|null>} null when ffprobe reports no frame
 */
export async function probeKeyframeAtOrBefore(videoPath, time, limits = {}) {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-select_streams', 'V:0',
    '-skip_frame', 'nokey',
    '-show_entries', 'frame=pts_time',
    '-of', 'csv=p=0',
    '-read_intervals', `${seconds(time)}%+#1`,
    videoPath,
  ], limits);
  const keyframeTime = parseFloat(stdout);
  return Number.isFinite(keyframeTime) ? keyframeTime : null;
}

// Backstops for an ffmpeg that stops making progress (a stalled mount, a hung
// GPU). Generous: a 2160p remux decodes at about real time on the production
// host, and a host without a GPU tone-maps on the CPU.
export const transcodeTimeoutMs = (duration) => (120 + duration * 10) * 1000;
export const copyTimeoutMs = (duration) => (60 + duration * 2) * 1000;

/** How long opening a finished clip may take. It reads the index and one picture. */
const OPEN_CHECK_TIMEOUT_MS = 15_000;

/**
 * Open a finished clip the way a player does and decode its first picture.
 *
 * A copy carries the source's own video, so its faults come along too, and
 * ffmpeg's exit code does not cover them: it has written clips nothing could
 * open and reported success. Cached, such a clip fails for every viewer until it
 * is evicted, and is then made again just the same.
 *
 * @param {string} clipPath
 * @returns {Promise<void>}
 * @throws {Error} when the clip does not open or its first picture does not decode
 */
export async function assertClipOpens(clipPath) {
  let firstPicture;
  try {
    ({ stdout: firstPicture } = await execFileAsync(
      'ffprobe',
      [
        '-v', 'error',
        '-select_streams', 'V:0',
        '-show_entries', 'frame=pts_time',
        '-of', 'csv=p=0',
        '-read_intervals', '%+#1',
        clipPath,
      ],
      { timeout: OPEN_CHECK_TIMEOUT_MS }
    ));
  } catch (error) {
    throw new Error(`The finished clip does not open: ${String(error.stderr || error.message).trim().slice(0, 300)}`);
  }
  if (!Number.isFinite(parseFloat(firstPicture))) {
    throw new Error('The finished clip opens but its first picture does not decode');
  }
}

/**
 * Run ffmpeg into a temp file beside the destination and move it into place
 * only if it exits cleanly with something in it. The rename is atomic, so a
 * reader sees no file or the whole file, never a growing one.
 *
 * `finish`, when given, gets the temp file after ffmpeg and before the rename:
 * to complete it, or to throw and keep it out of the cache.
 */
async function writeClipFile({ outputPath, buildArgs, timeoutMs, span, env, finish }) {
  const tempPath = join(dirname(outputPath), `${randomUUID()}${CLIP_TEMP_SUFFIX}`);
  const args = buildArgs(tempPath);

  return withClipGenerationSpan({ ...span, outputPath }, async () => {
    const startedAt = Date.now();
    logger.info(`ffmpeg ${args.join(' ')}`);
    try {
      await executeFFmpeg(args, { timeout: timeoutMs, killSignal: 'SIGKILL', ...(env && { env }) });
      const { size } = await fs.stat(tempPath);
      if (size === 0) {
        throw new Error('FFmpeg wrote an empty clip');
      }
      await finish?.(tempPath);
      await fs.rename(tempPath, outputPath);
      logger.info(`Clip ready in ${Date.now() - startedAt} ms (${size} bytes): ${outputPath}`);
    } catch (error) {
      await fs.rm(tempPath, { force: true });
      throw error;
    }
  });
}

/**
 * Encode a clip: H.264 unless another encoder is named.
 *
 * @param {Object} params
 * @param {string} params.videoPath
 * @param {number} params.start
 * @param {number} params.duration
 * @param {ClipSource} params.source
 * @param {keyof typeof CLIP_QUALITIES} [params.quality]
 * @param {keyof typeof CLIP_ENCODERS} [params.encoder]
 * @param {string} params.outputPath - Final cache path
 * @returns {Promise<void>}
 */
export async function transcodeClip({
  videoPath,
  start,
  duration,
  source,
  quality = DEFAULT_CLIP_QUALITY,
  encoder = 'libx264',
  audioTrack = 0,
  outputPath,
}) {
  // Probed only for a source that needs it; an SDR library never touches Vulkan.
  const wantsColorManagement = selectColorPipeline(source, { libplacebo: true }) === 'libplacebo';
  const libplacebo = wantsColorManagement && (await libplaceboAvailable());
  const pipeline = selectColorPipeline(source, { libplacebo });

  await writeClipFile({
    outputPath,
    buildArgs: (tempPath) =>
      buildTranscodeArgs({ videoPath, start, duration, source, pipeline, quality, encoder, audioTrack, outputPath: tempPath }),
    timeoutMs: transcodeTimeoutMs(duration),
    span: { inputPath: videoPath, startTime: start, duration, codec: `${encoder}-${quality}` },
    env: ENCODER_ENVIRONMENT[encoder] ? encoderEnvironment(encoder) : undefined,
  });
}

/**
 * Copy the source's video stream into the original-quality clip.
 *
 * @param {Object} params
 * @param {string} params.videoPath
 * @param {number} params.start
 * @param {number} params.duration
 * @param {ClipSource} params.source - Must satisfy canCopyOriginal
 * @param {string} params.outputPath - Final cache path
 * @returns {Promise<void>}
 * @throws {ClipNotCopyableError} when the source has no usable keyframe near `start`
 * @throws {Error} when the copy fails, or comes out as a clip that does not open
 */
export async function copyOriginalClip({ videoPath, start, duration, source, audioTrack = 0, outputPath }) {
  const keyframeTime = await probeKeyframeAtOrBefore(videoPath, source.startTime + start);
  const plan = planOriginalCopy({ start, duration, startTime: source.startTime, keyframeTime });
  if (!plan) {
    throw new ClipNotCopyableError(
      `no usable keyframe at or before ${start}s (ffprobe reported ${keyframeTime})`
    );
  }

  await writeClipFile({
    outputPath,
    buildArgs: (tempPath) => buildOriginalArgs({ videoPath, source, plan, audioTrack, outputPath: tempPath }),
    timeoutMs: copyTimeoutMs(duration),
    finish: async (tempPath) => {
      if (source.codec === 'hevc') await relabelAsHvc1(tempPath);
      await assertClipOpens(tempPath);
    },
    span: { inputPath: videoPath, startTime: start, duration, codec: `copy-${source.codec}` },
  });
}

/**
 * Delete temp files an interrupted encode left in the clip cache. For startup
 * only: it does not know which temp files belong to an encode still running.
 *
 * @param {string} directory
 * @returns {Promise<number>} How many were removed
 */
export async function sweepClipTempFiles(directory) {
  let entries;
  try {
    entries = await fs.readdir(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }

  const leftovers = entries.filter((name) => name.endsWith(CLIP_TEMP_SUFFIX));
  await Promise.all(leftovers.map((name) => fs.rm(join(directory, name), { force: true })));
  return leftovers.length;
}
