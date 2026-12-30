/**
 * The bytes that tell a player how to set up its HEVC decoder, and the relabel
 * that finishes an HEVC clip. The MP4s here are built by hand, box by box, so a
 * header can be wrong in ways ffmpeg would not write on purpose. Clips from the
 * real ffmpeg go through the same code in
 * tests/integration/video-clip-real-binary.test.mjs.
 */

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { declareHvc1, findArrivingMoov, findHevcSampleEntry, listRecordArrays, relabelAsHvc1 } from '../../../ffmpeg/hevcSampleEntry.mjs';

const VPS = 32;
const SPS = 33;
const PPS = 34;
const PREFIX_SEI = 39;

const u16 = (value) => Buffer.from([value >> 8, value & 0xff]);
const u32 = (value) => { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(value); return bytes; };
const box = (type, ...payload) => {
  const body = Buffer.concat(payload);
  return Buffer.concat([u32(body.length + 8), Buffer.from(type, 'latin1'), body]);
};

/** An `hvcC` record with one unit of three bytes for each NAL type named. */
const record = (...nalTypes) => Buffer.concat([
  Buffer.from([1]), Buffer.alloc(21), Buffer.from([nalTypes.length]),
  ...nalTypes.map((type) => Buffer.concat([Buffer.from([type]), u16(1), u16(3), Buffer.from([type << 1, 1, 0xaa])])),
]);

const track = (...entries) => box('trak', box('tkhd', Buffer.alloc(84)), box('mdia', box('mdhd', Buffer.alloc(24)),
  box('minf', box('stbl', box('stsd', Buffer.alloc(4), u32(entries.length), ...entries), box('stts', Buffer.alloc(8))))));
const videoEntry = (type, hvcC) =>
  box(type, Buffer.alloc(78), ...(hvcC ? [box('hvcC', hvcC)] : []), box('pasp', Buffer.alloc(8)));
const video = (type, hvcC) => track(videoEntry(type, hvcC));
const audio = track(box('mp4a', Buffer.alloc(28)));
const mp4 = (...tracks) => Buffer.concat([
  box('ftyp', Buffer.from('isom')), box('moov', box('mvhd', Buffer.alloc(100)), ...tracks), box('mdat', Buffer.alloc(64, 7)),
]);

let dir;
let file;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hevc-entry-'));
  file = path.join(dir, 'clip.part');
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const moovOf = (bytes) => {
  const at = bytes.indexOf('moov', 0, 'latin1');
  return bytes.subarray(at + 4, at - 4 + bytes.readUInt32BE(at - 4));
};
const describeFile = async () => {
  const moov = moovOf(await fs.readFile(file));
  const entry = findHevcSampleEntry(moov);
  return { type: entry.type, arrays: listRecordArrays(moov, entry.record).map(({ headerAt }) => moov[headerAt]) };
};

describe('relabelAsHvc1', () => {
  it('makes a hev1 clip hvc1 and declares its parameter sets complete, moving nothing', async () => {
    const before = mp4(video('hev1', record(VPS, SPS, PPS, PREFIX_SEI)), audio);
    await fs.writeFile(file, before);
    await relabelAsHvc1(file);

    // The complete bit goes on the parameter sets only: SEI may still come in the stream.
    expect(await describeFile()).toEqual({ type: 'hvc1', arrays: [0x80 | VPS, 0x80 | SPS, 0x80 | PPS, PREFIX_SEI] });

    const after = await fs.readFile(file);
    expect(after.length).toBe(before.length);
    const changed = [...after.keys()].filter((at) => after[at] !== before[at]);
    expect(changed).toHaveLength(5); // `ev` to `vc` and three array headers
  });

  it('finds the video track wherever it is, and an index that comes after the media', async () => {
    const whole = mp4(audio, video('hev1', record(VPS, SPS, PPS)));
    const moovAt = whole.indexOf('moov', 0, 'latin1') - 4;
    const mdatAt = whole.indexOf('mdat', 0, 'latin1') - 4;
    await fs.writeFile(file, Buffer.concat([whole.subarray(0, moovAt), whole.subarray(mdatAt), whole.subarray(moovAt, mdatAt)]));

    await relabelAsHvc1(file);
    expect((await describeFile()).type).toBe('hvc1');
  });

  it.each([
    ['an empty hvcC box, which is what ffmpeg makes of a bare header', Buffer.alloc(0), /VPS, SPS, PPS/],
    ['a record with no arrays', record(), /VPS, SPS, PPS/],
    ['no hvcC box at all', null, /VPS, SPS, PPS/],
    ['one kind missing', record(VPS, SPS), /lists no PPS/],
    ['an array that is there but empty', Buffer.concat([record(VPS, SPS).fill(3, 22, 23), Buffer.from([PPS, 0, 0])]), /lists no PPS/],
    ['a record that is cut short', record(VPS, SPS, PPS).subarray(0, -2), /cut short/],
  ])('refuses %s, and leaves the file as it was', async (_, hvcC, message) => {
    const before = mp4(video('hev1', hvcC));
    await fs.writeFile(file, before);

    await expect(relabelAsHvc1(file)).rejects.toThrow(message);
    expect((await fs.readFile(file)).equals(before)).toBe(true);
  });

  it('refuses a track with two sample entries, which ffmpeg writes unplayable from the second one on', async () => {
    const whole = record(VPS, SPS, PPS);
    const before = mp4(track(videoEntry('hev1', whole), videoEntry('hev1', whole)), audio);
    await fs.writeFile(file, before);

    await expect(relabelAsHvc1(file)).rejects.toThrow(/2 sample entries/);
    expect((await fs.readFile(file)).equals(before)).toBe(true);
  });

  it('refuses a file with no HEVC track, or no index', async () => {
    await fs.writeFile(file, mp4(audio));
    await expect(relabelAsHvc1(file)).rejects.toThrow(/no HEVC track/);

    await fs.writeFile(file, 'clip bytes');
    await expect(relabelAsHvc1(file)).rejects.toThrow(/no index/);
  });
});

describe('the header of a clip that is still arriving', () => {
  const clip = mp4(video('hev1', record(VPS, SPS, PPS)), audio);
  const mediaAt = clip.indexOf('mdat', 0, 'latin1') - 4;

  it('is found as soon as all of it is there, and not before', () => {
    for (let length = 0; length < mediaAt; length++) expect(findArrivingMoov(clip.subarray(0, length))).toBeNull();
    const { start, end } = findArrivingMoov(clip.subarray(0, mediaAt));
    expect(clip.subarray(start, end).equals(moovOf(clip))).toBe(true);
  });

  it('is relabelled in place to the same bytes as a finished file', async () => {
    const arriving = Buffer.from(clip);
    const { start, end } = findArrivingMoov(arriving);
    declareHvc1(arriving.subarray(start, end));
    await fs.writeFile(file, clip);
    await relabelAsHvc1(file);
    expect(arriving.equals(await fs.readFile(file))).toBe(true);
  });

  it('is refused when the media comes first, or when it is no MP4', () => {
    expect(() => findArrivingMoov(Buffer.concat([box('ftyp'), box('moof', Buffer.alloc(8))]))).toThrow(/ahead of its index/);
    expect(() => findArrivingMoov(Buffer.from('not an mp4 at all'))).toThrow(/begins with/);
  });
});
