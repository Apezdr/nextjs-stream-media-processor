/**
 * /videoClip/.../clip.mp4 with the real ffmpeg: a clip that is sent while it is
 * made. Only the library lookups are stubbed; the handler, the jobs, ffmpeg and
 * the cache directory are real.
 *
 * Skipped when ffmpeg/ffprobe are not on PATH or the build has no libx264, and
 * the HEVC and HDR cases on their own without libx265 or zscale.
 */

import { describe, it, expect, jest, beforeAll, afterAll, beforeEach } from '@jest/globals';
import { promises as fs } from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import express from 'express';

const run = promisify(execFile);
const library = { videoPath: null, cacheDir: null, uuid: 'first' };
const quiet = { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() };
jest.unstable_mockModule('../../lib/logger.mjs', () => ({ createCategoryLogger: () => quiet }));
jest.unstable_mockModule('../../sqliteDatabase.mjs', () => ({
  getMovieByName: async (name) => (name === 'A Film' ? { name } : null),
  getTVShowByName: async (name) => (name === 'A Show' ? { name } : null),
}));
jest.unstable_mockModule('../../utils/mediaResolution.mjs', () => ({
  resolveMovieVideo: async () => ({ path: library.videoPath }),
  resolveEpisodeVideo: async () => ({ path: library.videoPath }),
  findEpisodeEntry: (show, season, episode) => (episode === '1' ? { episode: { filename: 'x.mkv' } } : null),
}));
jest.unstable_mockModule('../../infoManager.mjs', () => ({ getInfo: async () => ({ uuid: library.uuid }) }));
jest.unstable_mockModule('../../utils/utils.mjs', () => ({
  fileExists: (target) => fs.access(target).then(() => true, () => false),
  getCachedClipPath: (cacheKey, extension = '.mp4') => path.join(library.cacheDir, `${cacheKey}${extension}`),
}));

const listing = async (args) => (await run('ffmpeg', ['-hide_banner', ...args]).catch(() => ({ stdout: '' }))).stdout;
const [encoders, filters] = await Promise.all([listing(['-encoders']), listing(['-filters'])]);
const haveTools = /\blibx264\b/.test(encoders) && (await run('ffprobe', ['-version']).then(() => true, () => false));
const haveHevc = haveTools && /\blibx265\b/.test(encoders);
const haveToneMap = haveHevc && /\bzscale\b/.test(filters) && /\btonemap\b/.test(filters);

const ffmpeg = (args) => run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (condition, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await pause(20)) if (await condition()) return true;
  return false;
};

(haveTools ? describe : describe.skip)('clip.mp4 made by the real ffmpeg', () => {
  let dir;
  let server;
  let origin;

  const source = (name) => path.join(dir, name);
  const cached = () => fs.readdir(library.cacheDir);
  const url = (query = 'start=3.5&end=7.5', title = 'movie/A%20Film') => `${origin}/videoClip/${title}/clip.mp4?${query}`;
  const download = async (response) => Buffer.from(await response.arrayBuffer());

  /** What a player sees when it opens these bytes. */
  async function inspect(bytes) {
    const file = path.join(dir, 'received.mp4');
    await fs.writeFile(file, bytes);
    const { stdout } = await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-count_frames', file]);
    const { streams } = JSON.parse(stdout);
    return { video: streams.find((s) => s.codec_type === 'video'), audio: streams.find((s) => s.codec_type === 'audio'), count: streams.length };
  }

  /** Ask for a clip and keep the time each piece of it came. */
  const follow = (target) =>
    new Promise((resolve, reject) => {
      http.get(target, (response) => {
        const pieces = [];
        response.on('data', (piece) => pieces.push(piece));
        response.on('close', () => resolve({ response, bytes: Buffer.concat(pieces), complete: response.complete }));
        response.on('error', () => {});
      }).on('error', reject);
    });

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'clip-file-'));
    const picture = (size, seconds) => ['-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=24:duration=${seconds}`];
    const tone = (seconds) => ['-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`];
    const x264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-sc_threshold', '0'];
    const x265 = (params) => ['-c:v', 'libx265', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p10le', '-x265-params', `log-level=error:keyint=48:min-keyint=48${params}`];
    const jobs = [
      ffmpeg([...picture('1280x720', 12), ...tone(12), ...x264, '-g', '48', '-keyint_min', '48', '-c:a', 'ac3', '-ac', '6', source('h264.mkv')]),
      // One keyframe in the whole file.
      ffmpeg([...picture('640x360', 12), ...tone(12), ...x264, '-g', '9999', '-keyint_min', '9999', '-c:a', 'aac', source('one-keyframe.mkv')]),
      // Long, and in a layout that has to be encoded, for the clips that somebody leaves.
      ffmpeg([...picture('854x480', 130), ...x264, '-pix_fmt', 'yuv444p', '-g', '48', source('long.mkv')]),
    ];
    if (haveHevc) {
      jobs.push(ffmpeg([...picture('1280x720', 12), ...tone(12), ...x265(':repeat-headers=1'), '-c:a', 'ac3', source('hevc.mkv')]));
      jobs.push(ffmpeg([
        ...picture('1280x720', 12), ...tone(12), '-vf', 'setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc',
        ...x265(''), '-c:a', 'ac3', source('hdr10.mkv'),
      ]));
    }
    // Two halves encoded differently, for a source whose header changes partway.
    const half = (seconds, name, ...how) =>
      ffmpeg([...picture('320x180', seconds), ...x264, '-g', '48', '-keyint_min', '48', ...how, '-f', 'flv', source(name)]);
    jobs.push(half(10, 'first.flv', '-bf', '0'), half(80, 'second.flv', '-bf', '2', '-refs', '4', '-crf', '30', '-output_ts_offset', '10'));
    await Promise.all(jobs);

    const FLV_HEADER_BYTES = 13;
    const [first, second, long] = await Promise.all(['first.flv', 'second.flv', 'long.mkv'].map((name) => fs.readFile(source(name))));
    await fs.writeFile(source('joined.flv'), Buffer.concat([first, second.subarray(FLV_HEADER_BYTES)]));
    await ffmpeg(['-i', source('joined.flv'), '-c', 'copy', source('joined.mp4')]);
    // The header still says 130 s, and there is nothing to read after about half of them.
    await fs.writeFile(source('cut.mkv'), long.subarray(0, long.length / 2));

    const { handleClipFileRequest } = await import('../../clipFileHandler.mjs');
    const app = express();
    app.get('/videoClip/movie/:movieName/clip.mp4', (req, res) => handleClipFileRequest(req, res, 'movies', dir));
    app.get('/videoClip/tv/:showName/:season/:episode/clip.mp4', (req, res) => handleClipFileRequest(req, res, 'tv', dir));
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
  }, 120_000);

  afterAll(async () => {
    server?.closeAllConnections();
    if (server) await new Promise((resolve) => server.close(resolve));
    if (dir) await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  let testNumber = 0;
  const use = (name) => { library.videoPath = source(name); };
  beforeEach(async () => {
    jest.clearAllMocks();
    testNumber += 1;
    library.uuid = `file-${testNumber}`; // what is known of a file is remembered by this
    library.cacheDir = path.join(dir, `cache-${testNumber}`);
    await fs.mkdir(library.cacheDir);
    use('h264.mkv');
  });

  it('copies the video of an SDR source from the keyframe before the start, and keeps the clip', async () => {
    const { response, bytes, complete } = await follow(url());
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('video/mp4');
    expect(response.headers['content-length']).toBeUndefined();
    expect(complete).toBe(true);

    const { video, audio, count } = await inspect(bytes);
    expect(count).toBe(2);
    expect([video.codec_name, video.width, video.height]).toEqual(['h264', 1280, 720]);
    expect([audio.codec_name, audio.channels]).toEqual(['aac', 2]);
    // From the keyframe at 2 s to 7.5 s.
    expect(Number(video.nb_read_frames)).toBeGreaterThanOrEqual(131);
    expect(Number(video.nb_read_frames)).toBeLessThanOrEqual(134);
    expect(Math.abs(video.start_time - audio.start_time)).toBeLessThan(0.05);

    const [name, ...others] = await cached();
    expect(others).toEqual([]);
    expect(name).toBe(`A Film-key_${library.uuid}-start_3.5-end_7.5-v1-copy-file.mp4`);
    expect((await fs.readFile(path.join(library.cacheDir, name))).equals(bytes)).toBe(true);
  }, 30_000);

  it('is an ordinary file once it is made', async () => {
    const first = await download(await fetch(url()));
    const again = await fetch(url());
    expect(again.headers.get('content-length')).toBe(String(first.length));
    expect((await download(again)).equals(first)).toBe(true);
    const part = await fetch(url(), { headers: { Range: 'bytes=-64' } });
    expect(part.status).toBe(206);
    expect((await download(part)).equals(first.subarray(-64))).toBe(true);
  }, 30_000);

  it('makes whoever needs the length wait for it: a part of the file, or a HEAD', async () => {
    const [part, head] = await Promise.all([fetch(url(), { headers: { Range: 'bytes=0-1' } }), fetch(url(), { method: 'HEAD' })]);
    const [name] = await cached();
    const { size } = await fs.stat(path.join(library.cacheDir, name));
    expect([part.status, part.headers.get('content-range')]).toEqual([206, `bytes 0-1/${size}`]);
    expect([head.status, head.headers.get('content-length')]).toEqual([200, String(size)]);
    await part.arrayBuffer();
  }, 30_000);

  it('does not make a browser wait, which asks for bytes=0-', async () => {
    use('long.mkv');
    const leave = new AbortController();
    const response = await fetch(url('start=1&end=121'), { headers: { Range: 'bytes=0-' }, signal: leave.signal });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBeNull();
    const { value } = await response.body.getReader().read();
    expect(value.length).toBeGreaterThan(0);
    expect((await cached()).some((name) => name.endsWith('-file.mp4'))).toBe(false); // begun, not finished
    leave.abort();
    expect(await until(async () => (await cached()).length === 0)).toBe(true);
  }, 30_000);

  it('gives everybody who asks for one clip the same bytes from one job', async () => {
    const all = await Promise.all(Array.from({ length: 4 }, () => fetch(url()).then(download)));
    for (const bytes of all) expect(bytes.equals(all[0])).toBe(true);
    expect((await cached()).length).toBe(1);
  }, 30_000);

  it('stops when the last client leaves, and not before', async () => {
    use('long.mkv');
    const leave = [new AbortController(), new AbortController()];
    const readers = [];
    for (const { signal } of leave) {
      const reader = (await fetch(url('start=1&end=121'), { signal })).body.getReader();
      await reader.read();
      readers.push(reader);
    }
    leave[0].abort();
    await pause(300);
    expect((await readers[1].read()).done).toBe(false);
    expect((await cached()).length).toBe(1); // its temp file

    leave[1].abort();
    expect(await until(async () => (await cached()).length === 0)).toBe(true);
    // Its place is free again at once: there is one for encodes on a small machine.
    use('h264.mkv');
    library.uuid += '-next';
    expect((await fetch(url())).status).toBe(200);
    expect(quiet.error).not.toHaveBeenCalled();
  }, 30_000);

  it('encodes from the exact start when the last keyframe is too far back', async () => {
    use('one-keyframe.mkv');
    const { complete, bytes } = await follow(url('start=8&end=11'));
    expect(complete).toBe(true);
    const { video } = await inspect(bytes);
    expect(video.codec_name).toBe('h264');
    // Three seconds; ffmpeg may round the first frame of a Matroska file away.
    expect(Number(video.nb_read_frames)).toBeGreaterThanOrEqual(71);
    expect(Number(video.nb_read_frames)).toBeLessThanOrEqual(72);
    expect((await cached())[0]).toContain('-h264-file.mp4');
    // Known of this file now, so its next clip is not tried as a copy first.
    quiet.info.mockClear();
    expect((await follow(url('start=9&end=11'))).complete).toBe(true);
    expect(quiet.info).not.toHaveBeenCalled();
  }, 30_000);

  it("does not keep a copy that stops decoding where the source's header changes, and encodes the next one", async () => {
    use('joined.mp4');
    expect((await follow(url('start=8&end=14'))).complete).toBe(false);
    expect(await cached()).toEqual([]);
    expect(quiet.error).toHaveBeenCalledWith(expect.stringContaining('no picture that decodes'));

    const { complete, bytes } = await follow(url('start=8&end=14'));
    expect(complete).toBe(true);
    expect(Number((await inspect(bytes)).video.nb_read_frames)).toBeGreaterThanOrEqual(143);
    expect((await cached())[0]).toContain('-h264-file.mp4');
  }, 30_000);

  it('does not take a clip for whole when the source could not be read to the end of it', async () => {
    use('cut.mkv');
    expect((await follow(url('start=5&end=10'))).complete).toBe(true);
    expect((await follow(url('start=50&end=69'))).complete).toBe(false);
    expect((await fetch(url('start=50&end=69'), { method: 'HEAD' })).status).toBe(422);
    expect((await cached()).filter((name) => name.includes('start_50'))).toEqual([]);
  }, 30_000);

  it('tells whoever asks in HTTP/1.0 not to keep a clip it cannot see the end of', async () => {
    const answer = await new Promise((resolve, reject) => {
      const received = [];
      const { pathname, search, port } = new URL(url());
      const socket = net.connect(port, '127.0.0.1', () => socket.write(`GET ${pathname}${search} HTTP/1.0\r\n\r\n`));
      socket.on('data', (piece) => received.push(piece)).on('end', () => resolve(Buffer.concat(received).toString('latin1'))).on('error', reject);
    });
    const head = answer.slice(0, answer.indexOf('\r\n\r\n')).toLowerCase();
    expect(head).toContain('cache-control: no-store');
    expect(head).not.toContain('content-length');
    expect((await fetch(url())).headers.get('cache-control')).toContain('max-age=31536000');
  }, 30_000);

  (haveHevc ? it : it.skip)('copies HEVC in the one shape every player opens, before the first byte is sent', async () => {
    use('hevc.mkv');
    const { complete, bytes } = await follow(url());
    expect(complete).toBe(true);
    const { video } = await inspect(bytes);
    expect([video.codec_name, video.codec_tag_string]).toEqual(['hevc', 'hvc1']);
    expect(Number(video.nb_read_frames)).toBeGreaterThanOrEqual(131);
  }, 30_000);

  (haveToneMap ? it : it.skip)('makes SDR of HDR, starting exactly where asked', async () => {
    use('hdr10.mkv');
    const { complete, bytes } = await follow(url());
    expect(complete).toBe(true);
    const { video, audio } = await inspect(bytes);
    expect([video.codec_name, video.pix_fmt, video.color_transfer, video.nb_read_frames]).toEqual(['h264', 'yuv420p', 'bt709', '96']);
    expect(audio.codec_name).toBe('aac');
  }, 30_000);

  it('refuses a window that is none, and one past the end', async () => {
    for (const query of ['', 'start=5', 'start=5&end=5', 'start=-1&end=5', 'start=1&end=122', 'start=a&end=5', 'start=1&start=2&end=5', 'start=10&end=20']) {
      const response = await fetch(url(query));
      expect([query, response.status, (await response.json()).reason]).toEqual([query, 400, 'invalid_window']);
    }
    expect(await cached()).toEqual([]);
  }, 30_000);

  it('serves an episode, and answers 404 for one it does not know', async () => {
    expect((await follow(url(undefined, 'tv/A%20Show/1/1'))).complete).toBe(true);
    for (const title of ['tv/A%20Show/1/2', 'tv/Another/1/1', 'movie/Another']) {
      expect((await fetch(url(undefined, title))).status).toBe(404);
    }
  }, 30_000);
});
