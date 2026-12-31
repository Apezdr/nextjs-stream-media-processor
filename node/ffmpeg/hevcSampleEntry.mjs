// ffmpeg/hevcSampleEntry.mjs
//
// The part of an MP4 that tells a player how to set up its HEVC decoder: the
// sample entry (`hvc1` or `hev1`) and the decoder record inside it (`hvcC`).
//
// HEVC keeps its parameter sets (VPS, SPS, PPS) in the header, in the stream
// ahead of each keyframe, or in both, and players disagree about what they
// need:
//
//   - ExoPlayer and ffprobe do not open a file whose `hvcC` box is empty.
//   - AVFoundation (iPhone, Apple TV) opens `hvc1`, not `hev1`.
//   - Some MediaTek TV decoders (found in the JIT transcoder's device tests)
//     fail on the first picture when the sets are ONLY in the header.
//
// One shape satisfies all three: `hvc1`, a full record, and the sets left in
// the stream. The JIT transcoder publishes the same shape. ffmpeg cannot write
// it in one go: its muxer removes the sets from the stream when it is asked for
// `hvc1`, and keeps them when it is asked for `hev1`. So a clip is muxed as
// `hev1` and relabelled here, which changes a few bytes in place and no sizes.

import { promises as fs } from 'fs';

const PARAMETER_SETS = Object.freeze({ VPS: 32, SPS: 33, PPS: 34 });

const FOURCC_BYTES = 4;
const BOX_HEADER_BYTES = 8;
const VISUAL_SAMPLE_ENTRY_BYTES = 78; // fixed fields between the entry's header and its child boxes
const RECORD_FIXED_BYTES = 22; // profile, tier, level and so on, before the count of arrays
const ARRAY_COMPLETE = 0x80;

// The index of a two-minute clip is well under a megabyte. Something far larger
// is not a clip this module should be reading into memory.
const MAX_MOOV_BYTES = 32 * 1024 * 1024;

/** The child boxes in `bytes[start, end)`. Stops at the first one that does not fit. */
function* boxesIn(bytes, { start, end }) {
  let at = start;
  while (at + BOX_HEADER_BYTES <= end) {
    const size = bytes.readUInt32BE(at);
    if (size < BOX_HEADER_BYTES || at + size > end) return;
    yield {
      type: bytes.toString('latin1', at + 4, at + BOX_HEADER_BYTES),
      typeAt: at + 4,
      start: at + BOX_HEADER_BYTES,
      end: at + size,
    };
    at += size;
  }
}

function descend(bytes, box, path) {
  let current = box;
  for (const type of path) {
    current = boxesIn(bytes, current).find((candidate) => candidate.type === type);
    if (!current) return null;
  }
  return current;
}

/**
 * The first HEVC track's sample entry.
 *
 * @param {Buffer} moov - The payload of a `moov` box
 * @returns {{ type: string, typeAt: number, entryCount: number, record: { start: number, end: number }|null }|null}
 *   null when no track is HEVC; `record` is null when the entry has no `hvcC`
 *   box; `entryCount` is how many sample entries the track has
 */
export function findHevcSampleEntry(moov) {
  for (const track of boxesIn(moov, { start: 0, end: moov.length })) {
    if (track.type !== 'trak') continue;
    const table = descend(moov, track, ['mdia', 'minf', 'stbl', 'stsd']);
    if (!table) continue;
    // Version, flags and the entry count come before the entries.
    const [entry] = boxesIn(moov, { start: table.start + 8, end: table.end });
    if (entry?.type !== 'hvc1' && entry?.type !== 'hev1') continue;
    const record = descend(moov, { start: entry.start + VISUAL_SAMPLE_ENTRY_BYTES, end: entry.end }, ['hvcC']);
    return { type: entry.type, typeAt: entry.typeAt, entryCount: moov.readUInt32BE(table.start + 4), record };
  }
  return null;
}

/**
 * The arrays a decoder record lists: which kind of NAL unit each holds, how
 * many, and where its header byte is.
 *
 * @param {Buffer} bytes
 * @param {{ start: number, end: number }} record - The `hvcC` payload in `bytes`
 * @returns {{ nalType: number, count: number, headerAt: number }[]} empty for an
 *   empty or bare record
 * @throws {Error} when an array runs past the end of the record
 */
export function listRecordArrays(bytes, { start, end }) {
  let at = start + RECORD_FIXED_BYTES;
  if (at >= end) return [];

  const arrays = [];
  const take = (size) => {
    if (at + size > end) throw new Error('The HEVC decoder record is cut short');
    const from = at;
    at += size;
    return from;
  };

  const arrayCount = bytes[take(1)];
  for (let index = 0; index < arrayCount; index++) {
    const headerAt = take(1);
    const count = bytes.readUInt16BE(take(2));
    for (let unit = 0; unit < count; unit++) {
      take(bytes.readUInt16BE(take(2)));
    }
    arrays.push({ nalType: bytes[headerAt] & 0x3f, count, headerAt });
  }
  return arrays;
}

/** Read the `moov` payload of an MP4, and where it sits in the file. */
async function readMoov(handle) {
  const { size: fileSize } = await handle.stat();
  const header = Buffer.alloc(16);
  let at = 0;
  while (at + BOX_HEADER_BYTES <= fileSize) {
    await handle.read(header, 0, header.length, at);
    let size = header.readUInt32BE(0);
    if (size === 1) size = Number(header.readBigUInt64BE(8)); // 64-bit size, as a large mdat has
    if (size === 0) size = fileSize - at; // to the end of the file
    if (size < BOX_HEADER_BYTES || at + size > fileSize) break;

    if (header.toString('latin1', 4, 8) === 'moov') {
      if (size > MAX_MOOV_BYTES) throw new Error(`The clip's index is ${size} bytes, which no clip needs`);
      const payload = Buffer.alloc(size - BOX_HEADER_BYTES);
      await handle.read(payload, 0, payload.length, at + BOX_HEADER_BYTES);
      return { payload, offset: at + BOX_HEADER_BYTES };
    }
    at += size;
  }
  throw new Error('The clip has no index (moov box)');
}

/**
 * Turn the `hev1` entry ffmpeg wrote into the `hvc1` one every player opens,
 * in place, after checking that the header really does list the parameter sets.
 * `hvc1` is the promise that it does, so a clip that cannot keep that promise
 * is refused, never relabelled.
 *
 * So is a clip with more than one sample entry, which comes of a source whose
 * header changes partway (parts joined without encoding them again). ffmpeg
 * takes up the second header there and stops converting the pictures to the form
 * MP4 stores them in, so nothing after that point can be decoded.
 *
 * @param {Buffer} moov - The payload of a `moov` box, changed in place
 * @returns {{ start: number, end: number }} The part of it that changed
 * @throws {Error} when there is no HEVC track, it has more than one sample
 *   entry, or its header lacks a VPS, SPS or PPS
 */
export function declareHvc1(moov) {
  const entry = findHevcSampleEntry(moov);
  if (!entry) throw new Error('The clip has no HEVC track');
  if (entry.entryCount !== 1) {
    throw new Error(`The clip's HEVC track has ${entry.entryCount} sample entries, and only one can be served`);
  }

  const arrays = entry.record ? listRecordArrays(moov, entry.record) : [];
  const missing = Object.entries(PARAMETER_SETS)
    .filter(([, nalType]) => !arrays.some((array) => array.nalType === nalType && array.count > 0))
    .map(([name]) => name);
  if (missing.length > 0) {
    throw new Error(`The clip's HEVC header lists no ${missing.join(', ')}, so no player could open it`);
  }

  moov.write('hvc1', entry.typeAt, FOURCC_BYTES, 'latin1');
  // `hvc1` also has to declare each kind of parameter set complete (ISO 14496-15).
  for (const array of arrays) {
    if (Object.values(PARAMETER_SETS).includes(array.nalType)) {
      moov[array.headerAt] |= ARRAY_COMPLETE;
    }
  }
  return { start: entry.typeAt, end: entry.record.end };
}

/**
 * declareHvc1 for a finished file.
 *
 * @param {string} filePath - A finished MP4 with an HEVC track
 * @returns {Promise<void>}
 * @throws {Error} as declareHvc1
 */
export async function relabelAsHvc1(filePath) {
  const handle = await fs.open(filePath, 'r+');
  try {
    const { payload, offset } = await readMoov(handle);
    const { start, end } = declareHvc1(payload);
    await handle.write(payload, start, end - start, offset + start);
  } finally {
    await handle.close();
  }
}

/**
 * Where the `moov` payload lies in the first bytes of an MP4 that is still
 * arriving.
 *
 * @param {Buffer} bytes - The file from its start
 * @returns {{ start: number, end: number }|null} null while it is not all there
 * @throws {Error} when there is media, or more of an index than any clip has, before the end of it
 */
export function findArrivingMoov(bytes) {
  let at = 0;
  while (at + BOX_HEADER_BYTES <= bytes.length) {
    const size = bytes.readUInt32BE(at);
    const type = bytes.toString('latin1', at + 4, at + BOX_HEADER_BYTES);
    if (type === 'mdat' || type === 'moof') throw new Error('The clip has media ahead of its index (moov box)');
    if (size < BOX_HEADER_BYTES || size > MAX_MOOV_BYTES) throw new Error(`The clip begins with a ${type} box of ${size} bytes`);
    if (at + size > bytes.length) return null;
    if (type === 'moov') return { start: at + BOX_HEADER_BYTES, end: at + size };
    at += size;
  }
  return null;
}
