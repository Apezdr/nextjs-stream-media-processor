/**
 * The /videoClip request handler, over real HTTP, with the library lookups and
 * ffmpeg mocked. The cache directory, the job queue and the range responses
 * are real.
 *
 * What this pins down, each of which was wrong before:
 *   - a clip that is still being encoded is never served (requests wait for it);
 *   - a burst of requests for one clip encodes it once;
 *   - a cache hit does not probe the source;
 *   - an unknown title is a 404, not a 422;
 *   - the TV app's original-quality clip is cached like any other, and falls
 *     back to the encoded clip when the source cannot be copied;
 *   - a clip carries the audio track in the deployment's preferred language,
 *     when it names one (it used to be the file's first track, whatever that was).
 */

import { describe, it, expect, jest, beforeAll, afterAll, beforeEach } from '@jest/globals';
import { promises as fs } from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import express from 'express';

// One encode at a time, so "queued behind another encode" is easy to arrange.
process.env.VIDEO_CLIP_CONCURRENCY = '1';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'video-handler-'));
const cacheDir = path.join(root, 'cache');
const sourcePath = path.join(root, 'A Film.mkv');
await fs.mkdir(cacheDir);
await fs.writeFile(sourcePath, 'not really a video');

const exists = (target) => fs.access(target).then(() => true, () => false);

const quiet = { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() };
jest.unstable_mockModule('../../lib/logger.mjs', () => ({
  createCategoryLogger: () => quiet,
}));

jest.unstable_mockModule('../../utils/utils.mjs', () => ({
  fileExists: exists,
  getCachedClipPath: (cacheKey, extension = '.mp4') => path.join(cacheDir, `${cacheKey}${extension}`),
}));

const getMovieByName = jest.fn();
const getTVShowByName = jest.fn();
jest.unstable_mockModule('../../sqliteDatabase.mjs', () => ({ getMovieByName, getTVShowByName }));

const resolveMovieVideo = jest.fn();
const resolveEpisodeVideo = jest.fn();
const findEpisodeEntry = jest.fn();
jest.unstable_mockModule('../../utils/mediaResolution.mjs', () => ({
  resolveMovieVideo,
  resolveEpisodeVideo,
  findEpisodeEntry,
}));

const getInfo = jest.fn();
jest.unstable_mockModule('../../infoManager.mjs', () => ({ getInfo }));

class ClipNotCopyableError extends Error {}
const probeClipSource = jest.fn();
const canCopyOriginal = jest.fn();
const transcodeClip = jest.fn();
const copyOriginalClip = jest.fn();
const clipEncoderAvailable = jest.fn();
// The quality levels are the real ones: they are pure, and the handler's
// validation and cache names are about them.
const { resolveClipQuality, CLIP_QUALITY_VALUES, DEFAULT_ORIGINAL_FALLBACK_QUALITY, CLIP_TEMP_SUFFIX } = await import('../../ffmpeg/clipEncode.mjs');
jest.unstable_mockModule('../../ffmpeg/clipEncode.mjs', () => ({
  probeClipSource,
  canCopyOriginal,
  transcodeClip,
  copyOriginalClip,
  clipEncoderAvailable,
  ClipNotCopyableError,
  resolveClipQuality,
  CLIP_QUALITY_VALUES,
  DEFAULT_ORIGINAL_FALLBACK_QUALITY,
  CLIP_TEMP_SUFFIX,
}));

const { handleVideoClipRequest } = await import('../../videoHandler.mjs');

const TRANSCODED = Buffer.from('h264 clip '.repeat(200));
const AV1_SOFTWARE = Buffer.from('av1 clip from svt '.repeat(200));
const AV1_GPU = Buffer.from('av1 clip from the gpu '.repeat(200));
const ORIGINAL = Buffer.from('original clip '.repeat(200));
const CLIP_BYTES = { libx264: TRANSCODED, libsvtav1: AV1_SOFTWARE, av1_qsv: AV1_GPU };
const SOURCE = { codec: 'hevc', pixFmt: 'yuv420p10le', transfer: 'sdr', dovi: false, duration: 5400, startTime: 0 };

let server;
let origin;
let uuid;
let testNumber = 0;

beforeAll(async () => {
  const app = express();
  app.get('/videoClip/movie/:movieName', (req, res) => handleVideoClipRequest(req, res, 'movies', root));
  app.get('/videoClip/tv/:showName/:season/:episode', (req, res) => handleVideoClipRequest(req, res, 'tv', root));
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  jest.clearAllMocks();
  await fs.rm(cacheDir, { recursive: true, force: true });
  await fs.mkdir(cacheDir);

  // A new file identity per test: the handler remembers probe results by uuid.
  testNumber += 1;
  uuid = `uuid-${testNumber}`;

  getMovieByName.mockImplementation(async (name) => (name === 'Missing' ? null : { name }));
  resolveMovieVideo.mockResolvedValue({ path: sourcePath });
  getTVShowByName.mockImplementation(async (name) => (name === 'Missing' ? null : { name, seasons: {} }));
  findEpisodeEntry.mockReturnValue({ episode: { filename: 'S01E02.mkv' } });
  resolveEpisodeVideo.mockResolvedValue({ path: sourcePath });
  getInfo.mockImplementation(async () => ({ uuid }));
  probeClipSource.mockResolvedValue(SOURCE);
  canCopyOriginal.mockReturnValue(true);
  transcodeClip.mockImplementation(async ({ outputPath, encoder }) => fs.writeFile(outputPath, CLIP_BYTES[encoder]));
  copyOriginalClip.mockImplementation(async ({ outputPath }) => fs.writeFile(outputPath, ORIGINAL));
  // A server with the software AV1 encoder and no GPU, unless a test says otherwise.
  clipEncoderAvailable.mockImplementation(async (encoder) => encoder !== 'av1_qsv');
  delete process.env.VIDEO_CLIP_AV1_ENCODER;
  delete process.env.PREFERRED_AUDIO_LANGUAGE;
});

const clipUrl = (query = 'start=3200&end=3250', title = 'A Film') =>
  `${origin}/videoClip/movie/${encodeURIComponent(title)}?${query}`;
const body = async (response) => Buffer.from(await response.arrayBuffer());
const cached = () => fs.readdir(cacheDir);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A transcode that finishes when the test says so. */
function heldTranscode() {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  transcodeClip.mockImplementationOnce(async ({ outputPath }) => {
    await gate;
    await fs.writeFile(outputPath, TRANSCODED);
  });
  return release;
}

const encodersUsed = () => transcodeClip.mock.calls.map(([params]) => params.encoder);

describe('request validation', () => {
  it('rejects a missing, reversed or negative time range', async () => {
    for (const query of ['', 'start=10', 'start=10&end=10', 'start=20&end=10', 'start=-5&end=10', 'start=a&end=b']) {
      const response = await fetch(clipUrl(query));
      expect(response.status).toBe(400);
      expect(await response.text()).toBe('Invalid start or end parameters.');
    }
    expect(transcodeClip).not.toHaveBeenCalled();
  });

  it('rejects a clip longer than ten minutes', async () => {
    const response = await fetch(clipUrl('start=0&end=601'));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('exceeds maximum allowed duration of 600 seconds');
  });

  it('rejects a codec it does not make, and accepts the two names for the one it does', async () => {
    const rejected = await fetch(clipUrl('start=0&end=10&codec=vp9'));
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).toBe('Unsupported codec. Supported values: auto, h264, av1.');

    expect((await fetch(clipUrl('start=0&end=10&codec=h264'))).status).toBe(200);
    expect((await fetch(clipUrl('start=0&end=10&codec=auto'))).status).toBe(200);
    // Both named the same clip: it was encoded once.
    expect(transcodeClip).toHaveBeenCalledTimes(1);
  });

  it('rejects a quality level it does not have', async () => {
    for (const value of ['best', '28', 'low&quality=low']) {
      const response = await fetch(clipUrl(`start=0&end=10&quality=${value}`));
      expect(response.status).toBe(400);
      expect(await response.text()).toBe('Unsupported quality. Supported values: max, high, medium, low.');
    }
    expect(transcodeClip).not.toHaveBeenCalled();
  });

  it('rejects a clip that runs past the end of the video', async () => {
    probeClipSource.mockResolvedValue({ ...SOURCE, duration: 3240 });
    const response = await fetch(clipUrl('start=3200&end=3250'));
    expect(response.status).toBe(400);
    expect(await response.text()).toBe('End time exceeds video duration.');
    expect(transcodeClip).not.toHaveBeenCalled();
  });
});

describe('titles that are not there', () => {
  it('answers 404 for a movie the library does not have', async () => {
    const response = await fetch(clipUrl('start=0&end=10', 'Missing'));
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      error: 'Movie not found: Missing',
      statusCode: 404,
      type: 'movies',
      details: { suggestion: 'Verify the media exists in the library' },
    });
  });

  it('answers 404 for an unknown show, and for an episode the show does not have', async () => {
    const noShow = await fetch(`${origin}/videoClip/tv/Missing/1/2?start=0&end=10`);
    expect(noShow.status).toBe(404);
    expect((await noShow.json()).error).toBe('Show not found: Missing');

    findEpisodeEntry.mockReturnValue(null);
    const noEpisode = await fetch(`${origin}/videoClip/tv/A%20Show/1/2?start=0&end=10`);
    expect(noEpisode.status).toBe(404);
    expect((await noEpisode.json()).error).toBe('Episode not found: A Show - Season 1 Episode 2');
  });

  it('answers 404 when the title is known but has no video file', async () => {
    resolveMovieVideo.mockResolvedValue(null);
    const response = await fetch(clipUrl());
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('Video not found.');
  });
});

describe('the encoded clip', () => {
  it('encodes on the first request and serves the cached file after that, without probing again', async () => {
    const first = await fetch(clipUrl());
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toBe('video/mp4');
    expect(first.headers.get('accept-ranges')).toBe('bytes');
    expect(first.headers.get('cache-control')).toBe('public, max-age=31536000');
    expect((await body(first)).equals(TRANSCODED)).toBe(true);

    expect(transcodeClip).toHaveBeenCalledWith({
      videoPath: sourcePath,
      start: 3200,
      duration: 50,
      source: SOURCE,
      quality: 'high',
      encoder: 'libx264',
      audioTrack: 0,
      outputPath: path.join(cacheDir, `A Film-key_${uuid}-start_3200-end_3250-v2-h264-high.mp4`),
    });

    const second = await fetch(clipUrl());
    expect((await body(second)).equals(TRANSCODED)).toBe(true);
    expect(transcodeClip).toHaveBeenCalledTimes(1);
    expect(probeClipSource).toHaveBeenCalledTimes(1);
  });

  it('serves a cached clip without touching ffprobe at all', async () => {
    await fs.writeFile(path.join(cacheDir, `A Film-key_${uuid}-start_3200-end_3250-v2-h264-high.mp4`), TRANSCODED);

    const response = await fetch(clipUrl());
    expect((await body(response)).equals(TRANSCODED)).toBe(true);
    expect(probeClipSource).not.toHaveBeenCalled();
    expect(transcodeClip).not.toHaveBeenCalled();
  });

  it('answers range requests against the cached clip', async () => {
    await fetch(clipUrl()).then(body);

    const probe = await fetch(clipUrl(), { headers: { Range: 'bytes=0-1' } });
    expect(probe.status).toBe(206);
    expect(probe.headers.get('content-range')).toBe(`bytes 0-1/${TRANSCODED.length}`);

    const tail = await fetch(clipUrl(), { headers: { Range: 'bytes=-10' } });
    expect(tail.status).toBe(206);
    expect((await body(tail)).equals(TRANSCODED.subarray(-10))).toBe(true);
  });

  it('makes every request wait for the finished clip, and encodes it once', async () => {
    const release = heldTranscode();

    const requests = Array.from({ length: 6 }, () => fetch(clipUrl()));
    // Long enough for all six to arrive while the encode is still running.
    await pause(150);
    expect(await cached()).toEqual([]); // nothing in the cache to be served early
    release();

    const responses = await Promise.all(requests);
    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(response.headers.get('content-length')).toBe(String(TRANSCODED.length));
      expect((await body(response)).equals(TRANSCODED)).toBe(true);
    }
    expect(transcodeClip).toHaveBeenCalledTimes(1);
    expect(probeClipSource).toHaveBeenCalledTimes(1);
  });

  it('makes and caches each quality level separately, and treats no level as high', async () => {
    await fetch(clipUrl('start=3200&end=3250')).then(body);
    await fetch(clipUrl('start=3200&end=3250&quality=high')).then(body);
    await fetch(clipUrl('start=3200&end=3250&quality=LOW')).then(body);
    await fetch(clipUrl('start=3200&end=3250&quality=medium')).then(body);
    await fetch(clipUrl('start=3200&end=3250&quality=low')).then(body);

    expect(transcodeClip.mock.calls.map(([params]) => params.quality)).toEqual(['high', 'low', 'medium']);
    expect((await cached()).sort()).toEqual([
      `A Film-key_${uuid}-start_3200-end_3250-v2-h264-high.mp4`,
      `A Film-key_${uuid}-start_3200-end_3250-v2-h264-low.mp4`,
      `A Film-key_${uuid}-start_3200-end_3250-v2-h264-medium.mp4`,
    ]);
    // One source, probed once for all three.
    expect(probeClipSource).toHaveBeenCalledTimes(1);
  });

  it('keys the cache on the file identity, so a replaced video gets new clips', async () => {
    await fetch(clipUrl()).then(body);
    uuid = `${uuid}-replaced`;
    await fetch(clipUrl()).then(body);

    expect(transcodeClip).toHaveBeenCalledTimes(2);
    expect((await cached()).length).toBe(2);
  });

  it('answers 422 when the encode fails, and tries again on the next request', async () => {
    transcodeClip.mockRejectedValueOnce(new Error('FFmpeg exited with code 1: Conversion failed!'));

    const failed = await fetch(clipUrl());
    expect(failed.status).toBe(422);
    expect(await failed.json()).toMatchObject({
      error: 'Video encoding error',
      statusCode: 422,
      type: 'movies',
      details: { hint: 'Try using ?useOriginalVideo=true to serve without re-encoding' },
    });

    const retried = await fetch(clipUrl());
    expect(retried.status).toBe(200);
    expect(transcodeClip).toHaveBeenCalledTimes(2);
  });

  it('refuses to cache a clip of a file it cannot identify', async () => {
    getInfo.mockResolvedValue({});
    const response = await fetch(clipUrl());
    expect(response.status).toBe(422);
    expect(transcodeClip).not.toHaveBeenCalled();
  });

  it('drops a queued encode whose only viewer has gone, and keeps the one that is running', async () => {
    const release = heldTranscode();
    const running = fetch(clipUrl('start=100&end=150'));
    await pause(100); // the first encode now holds the only slot

    const abandoned = new AbortController();
    const queued = fetch(clipUrl('start=200&end=250'), { signal: abandoned.signal }).catch((error) => error);
    await pause(100);
    abandoned.abort();
    expect((await queued).name).toBe('AbortError');
    await pause(400); // let the server notice the disconnect, with room for a busy CI box

    release();
    expect((await running).status).toBe(200);
    await pause(100);

    expect(transcodeClip).toHaveBeenCalledTimes(1);
    expect(await cached()).toEqual([`A Film-key_${uuid}-start_100-end_150-v2-h264-high.mp4`]);
  });

  it('serves a TV episode clip under the show title', async () => {
    const response = await fetch(`${origin}/videoClip/tv/A%20Show/1/2?start=600&end=650`);
    expect(response.status).toBe(200);
    expect(resolveEpisodeVideo).toHaveBeenCalledWith({
      basePath: root, showName: 'A Show', season: '1', episode: '2', preferFilename: 'S01E02.mkv',
    });
    expect(await cached()).toEqual([`A Show-key_${uuid}-start_600-end_650-v2-h264-high.mp4`]);
  });
});

describe('the AV1 clip (?codec=av1)', () => {
  const name = (suffix, range = 'start_3200-end_3250') => `A Film-key_${uuid}-${range}-v2-${suffix}.mp4`;

  it('is made by the software encoder, beside the H.264 clip and not instead of it', async () => {
    const av1 = await fetch(clipUrl('start=3200&end=3250&codec=av1'));
    expect(av1.status).toBe(200);
    expect(av1.headers.get('content-type')).toBe('video/mp4');
    expect((await body(av1)).equals(AV1_SOFTWARE)).toBe(true);

    const h264 = await fetch(clipUrl('start=3200&end=3250'));
    expect((await body(h264)).equals(TRANSCODED)).toBe(true);

    expect(encodersUsed()).toEqual(['libsvtav1', 'libx264']);
    expect((await cached()).sort()).toEqual([name('av1-high-svt'), name('h264-high')]);
    // The GPU was never asked about: nobody opted in to it.
    expect(clipEncoderAvailable).not.toHaveBeenCalledWith('av1_qsv');
  });

  it('has the same quality levels', async () => {
    await fetch(clipUrl('start=3200&end=3250&codec=av1&quality=low')).then(body);
    expect(transcodeClip).toHaveBeenCalledWith(expect.objectContaining({ encoder: 'libsvtav1', quality: 'low' }));
    expect(await cached()).toEqual([name('av1-low-svt')]);
  });

  it('is refused on a server that cannot make AV1, exactly as before AV1 was an option', async () => {
    clipEncoderAvailable.mockResolvedValue(false);

    const response = await fetch(clipUrl('start=0&end=10&codec=av1'));
    expect(response.status).toBe(400);
    expect(await response.text()).toBe('Unsupported codec. Supported values: auto, h264.');
    expect(transcodeClip).not.toHaveBeenCalled();

    // H.264 is not affected.
    expect((await fetch(clipUrl('start=0&end=10'))).status).toBe(200);
  });

  describe('on the GPU (opt-in)', () => {
    it('uses the GPU when the URL asks for it and the server has one that works', async () => {
      clipEncoderAvailable.mockResolvedValue(true);

      const response = await fetch(clipUrl('start=3200&end=3250&codec=av1&encoder=gpu'));
      expect((await body(response)).equals(AV1_GPU)).toBe(true);
      expect(encodersUsed()).toEqual(['av1_qsv']);
      expect(await cached()).toEqual([name('av1-high-qsv')]);
    });

    it('makes the clip in software when the URL asks for the GPU and there is none', async () => {
      const response = await fetch(clipUrl('start=3200&end=3250&codec=av1&encoder=gpu'));
      expect(response.status).toBe(200);
      expect((await body(response)).equals(AV1_SOFTWARE)).toBe(true);
      expect(encodersUsed()).toEqual(['libsvtav1']);
    });

    it('makes the clip in software when the GPU encode fails, and does not keep retrying the GPU', async () => {
      clipEncoderAvailable.mockResolvedValue(true);
      transcodeClip.mockImplementation(async ({ outputPath, encoder }) => {
        if (encoder === 'av1_qsv') throw new Error('FFmpeg exited with code 218: Error creating a MFX session');
        await fs.writeFile(outputPath, CLIP_BYTES[encoder]);
      });

      for (let request = 0; request < 3; request += 1) {
        const response = await fetch(clipUrl('start=3200&end=3250&codec=av1&encoder=gpu'));
        expect(response.status).toBe(200);
        expect((await body(response)).equals(AV1_SOFTWARE)).toBe(true);
      }

      expect(encodersUsed()).toEqual(['av1_qsv', 'libsvtav1']);
      expect(quiet.error).toHaveBeenCalledTimes(1);
      expect(quiet.error.mock.calls[0][0]).toContain('av1_qsv failed');
      expect(await cached()).toEqual([name('av1-high-svt')]);
    });

    it('makes the GPU the default with VIDEO_CLIP_AV1_ENCODER=gpu, and lets a URL ask for software anyway', async () => {
      clipEncoderAvailable.mockResolvedValue(true);
      process.env.VIDEO_CLIP_AV1_ENCODER = 'gpu';

      await fetch(clipUrl('start=100&end=150&codec=av1')).then(body);
      await fetch(clipUrl('start=200&end=250&codec=av1&encoder=software')).then(body);

      expect(encodersUsed()).toEqual(['av1_qsv', 'libsvtav1']);
      expect((await cached()).sort()).toEqual([
        name('av1-high-qsv', 'start_100-end_150'),
        name('av1-high-svt', 'start_200-end_250'),
      ]);
    });

    it('never uses the GPU for H.264, whatever the default', async () => {
      clipEncoderAvailable.mockResolvedValue(true);
      process.env.VIDEO_CLIP_AV1_ENCODER = 'gpu';

      await fetch(clipUrl('start=3200&end=3250')).then(body);
      expect(encodersUsed()).toEqual(['libx264']);
    });

    it('ignores a value of the variable it does not know, saying so once', async () => {
      clipEncoderAvailable.mockResolvedValue(true);
      process.env.VIDEO_CLIP_AV1_ENCODER = 'yes please';

      await fetch(clipUrl('start=100&end=150&codec=av1')).then(body);
      await fetch(clipUrl('start=200&end=250&codec=av1')).then(body);

      expect(encodersUsed()).toEqual(['libsvtav1', 'libsvtav1']);
      const warnings = quiet.warn.mock.calls.filter(([message]) => message.includes('VIDEO_CLIP_AV1_ENCODER'));
      expect(warnings).toHaveLength(1); // two requests, one warning
    });

    it('gives a URL that names no encoder whichever AV1 clip exists, so changing the default re-encodes nothing', async () => {
      // Made on the GPU earlier; the server default is software again.
      await fs.writeFile(path.join(cacheDir, name('av1-high-qsv')), AV1_GPU);

      const response = await fetch(clipUrl('start=3200&end=3250&codec=av1'));
      expect((await body(response)).equals(AV1_GPU)).toBe(true);
      expect(transcodeClip).not.toHaveBeenCalled();
      expect(probeClipSource).not.toHaveBeenCalled();

      // And the other way round: the default is the GPU, the clip was made in software.
      clipEncoderAvailable.mockResolvedValue(true);
      process.env.VIDEO_CLIP_AV1_ENCODER = 'gpu';
      await fs.writeFile(path.join(cacheDir, name('av1-high-svt', 'start_100-end_150')), AV1_SOFTWARE);

      const other = await fetch(clipUrl('start=100&end=150&codec=av1'));
      expect((await body(other)).equals(AV1_SOFTWARE)).toBe(true);
      expect(transcodeClip).not.toHaveBeenCalled();
    });

    it('gives a URL that does name an encoder that encoder\'s clip, so the two can be compared', async () => {
      clipEncoderAvailable.mockResolvedValue(true);
      await fs.writeFile(path.join(cacheDir, name('av1-high-qsv')), AV1_GPU);

      const software = await fetch(clipUrl('start=3200&end=3250&codec=av1&encoder=software'));
      expect((await body(software)).equals(AV1_SOFTWARE)).toBe(true);
      const gpu = await fetch(clipUrl('start=3200&end=3250&codec=av1&encoder=gpu'));
      expect((await body(gpu)).equals(AV1_GPU)).toBe(true);

      expect(encodersUsed()).toEqual(['libsvtav1']);
    });

    it('rejects an encoder it does not know, and the parameter on anything but AV1', async () => {
      const unknown = await fetch(clipUrl('start=0&end=10&codec=av1&encoder=qsv'));
      expect(unknown.status).toBe(400);
      expect(await unknown.text()).toBe('Unsupported encoder. Supported values: software, gpu.');

      for (const query of ['start=0&end=10&encoder=gpu', 'start=0&end=10&codec=h264&encoder=software']) {
        const misplaced = await fetch(clipUrl(query));
        expect(misplaced.status).toBe(400);
        expect(await misplaced.text()).toBe('The encoder parameter applies to codec=av1 only.');
      }
      expect(transcodeClip).not.toHaveBeenCalled();
    });
  });
});

describe('the last use of a cached clip, which the cache evicts by', () => {
  const LONG_AGO = new Date(Date.UTC(2020, 0, 1));

  it.each([
    ['an encoded clip', 'start=3200&end=3250', 'GET'],
    ['an original-quality copy', 'start=3200&end=3250&useOriginalVideo=true', 'GET'],
    ['a clip that is only asked after', 'start=3200&end=3250', 'HEAD'],
  ])('is recorded for %s, and nothing else about the file changes', async (_name, query, method) => {
    const first = await fetch(clipUrl(query));
    await body(first);
    const [name] = await cached();
    const file = path.join(cacheDir, name);
    await fs.utimes(file, LONG_AGO, LONG_AGO);

    const before = Date.now();
    const again = await fetch(clipUrl(query), { method });
    expect(again.status).toBe(200);
    await body(again);

    const { atimeMs, mtimeMs } = await fs.stat(file);
    // Some filesystems keep whole seconds.
    expect(atimeMs).toBeGreaterThanOrEqual(before - 2000);
    expect(mtimeMs).toBe(LONG_AGO.getTime());
  });
});

describe('the original-quality clip (?useOriginalVideo=true)', () => {
  const originalUrl = (query = 'start=3200&end=3250') => clipUrl(`${query}&useOriginalVideo=true`);

  it('copies the source once, caches it, and serves it with ranges', async () => {
    const first = await fetch(originalUrl());
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toBe('video/mp4');
    expect((await body(first)).equals(ORIGINAL)).toBe(true);
    // The suffix utils/clipCache.mjs knows a copy by.
    expect(await cached()).toEqual([`A Film-key_${uuid}-start_3200-end_3250-v3-original.mp4`]);

    // A request with no Range header, which is what the TV app's are in the
    // production logs, is served from the cache too. It used to re-run ffmpeg
    // into the socket every time.
    const again = await fetch(originalUrl());
    expect((await body(again)).equals(ORIGINAL)).toBe(true);
    const ranged = await fetch(originalUrl(), { headers: { Range: 'bytes=0-1' } });
    expect(ranged.status).toBe(206);

    expect(copyOriginalClip).toHaveBeenCalledTimes(1);
    expect(transcodeClip).not.toHaveBeenCalled();
  });

  it('sends the encoded clip when the source is not something to copy', async () => {
    canCopyOriginal.mockReturnValue(false);

    const response = await fetch(originalUrl());
    expect(response.status).toBe(200);
    expect((await body(response)).equals(TRANSCODED)).toBe(true);
    expect(copyOriginalClip).not.toHaveBeenCalled();
  });

  it('sends that encoded clip at the highest level, whatever a browser had made of the same scene', async () => {
    canCopyOriginal.mockReturnValue(false);
    await fetch(clipUrl()).then(body);
    await fetch(originalUrl()).then(body);
    await fetch(originalUrl('start=3200&end=3250&quality=')).then(body);

    expect(transcodeClip.mock.calls.map(([params]) => params.quality)).toEqual(['high', 'max']);
    expect((await cached()).sort()).toEqual([
      `A Film-key_${uuid}-start_3200-end_3250-v2-h264-high.mp4`,
      `A Film-key_${uuid}-start_3200-end_3250-v2-h264-max.mp4`,
    ]);
  });

  it('uses the requested quality level for that fallback, and for nothing else', async () => {
    // A copy has no levels: the same original-quality file answers every one.
    await fetch(originalUrl('start=100&end=150&quality=low')).then(body);
    await fetch(originalUrl('start=100&end=150&quality=high')).then(body);
    expect(copyOriginalClip).toHaveBeenCalledTimes(1);
    expect(await cached()).toEqual([`A Film-key_${uuid}-start_100-end_150-v3-original.mp4`]);

    canCopyOriginal.mockReturnValue(false);
    const response = await fetch(originalUrl('start=200&end=250&quality=low'));
    expect((await body(response)).equals(TRANSCODED)).toBe(true);
    expect(transcodeClip).toHaveBeenCalledWith(expect.objectContaining({ start: 200, quality: 'low' }));

    // The codec the URL asked for is the codec of the fallback too.
    const av1 = await fetch(originalUrl('start=300&end=350&codec=av1'));
    expect((await body(av1)).equals(AV1_SOFTWARE)).toBe(true);
  });

  it('sends the encoded clip when the copy finds no keyframe to start on', async () => {
    copyOriginalClip.mockRejectedValue(new ClipNotCopyableError('no usable keyframe'));

    const response = await fetch(originalUrl());
    expect(response.status).toBe(200);
    expect((await body(response)).equals(TRANSCODED)).toBe(true);
  });

  it('sends the encoded clip, and reports the failure, when the copy itself fails', async () => {
    copyOriginalClip.mockRejectedValue(new Error('FFmpeg exited with code 1: muxing failed'));

    const response = await fetch(originalUrl());
    expect(response.status).toBe(200);
    expect((await body(response)).equals(TRANSCODED)).toBe(true);
    expect(quiet.error).toHaveBeenCalledWith(expect.stringContaining('failed, sending the transcode'));
  });

  it('does not repeat a copy that has just failed: the next requests go straight to the encoded clip', async () => {
    copyOriginalClip.mockRejectedValue(new Error('FFmpeg exited with code 1: muxing failed'));

    for (let request = 0; request < 3; request += 1) {
      const response = await fetch(originalUrl());
      expect(response.status).toBe(200);
      expect((await body(response)).equals(TRANSCODED)).toBe(true);
    }

    expect(copyOriginalClip).toHaveBeenCalledTimes(1);
    expect(quiet.error).toHaveBeenCalledTimes(1);
    expect(transcodeClip).toHaveBeenCalledTimes(1);

    // A different stretch of the same film is a different copy, and is tried.
    await fetch(originalUrl('start=100&end=150')).then(body);
    expect(copyOriginalClip).toHaveBeenCalledTimes(2);
  });

  it('limits how long an original-quality clip may be', async () => {
    const response = await fetch(originalUrl('start=0&end=121'));
    expect(response.status).toBe(400);
    expect(await response.text()).toBe('Original-quality clips are limited to 120 seconds.');
    expect(copyOriginalClip).not.toHaveBeenCalled();
  });

  it('does not wait behind an encode: copies have their own lane', async () => {
    const release = heldTranscode();
    const encoding = fetch(clipUrl('start=100&end=150'));
    await pause(100); // the only encode slot is taken

    const copy = await fetch(originalUrl('start=200&end=250'));
    expect(copy.status).toBe(200);
    expect((await body(copy)).equals(ORIGINAL)).toBe(true);

    release();
    expect((await encoding).status).toBe(200);
  });
});

describe('the audio track (PREFERRED_AUDIO_LANGUAGE)', () => {
  // A video's audio as the scanner records it in the .info sidecar.
  const audio = (...tracks) => ({
    audio: tracks.map(([languageTag, flags = {}]) => ({
      codec: 'eac3',
      channels: 6,
      language: languageTag,
      languageTag,
      title: flags.title ?? null,
      disposition: {
        default: Boolean(flags.default),
        comment: Boolean(flags.comment),
        visual_impaired: false,
        descriptions: false,
      },
    })),
  });
  const withAudio = (additionalMetadata) => getInfo.mockImplementation(async () => ({ uuid, additionalMetadata }));
  const audioTracksUsed = () => transcodeClip.mock.calls.map(([params]) => params.audioTrack);

  // The Lighthouse as it sits in the library: an English commentary, the
  // Italian dub as the default track, the English original last.
  const DUBBED = audio(['eng', { comment: true }], ['ita', { default: true }], ['eng']);

  it('assumes no language when it is not set: the first track, and the cache name clips always had', async () => {
    withAudio(DUBBED);

    await fetch(clipUrl()).then(body);

    expect(audioTracksUsed()).toEqual([0]);
    expect(await cached()).toEqual([`A Film-key_${uuid}-start_3200-end_3250-v2-h264-high.mp4`]);
  });

  it('carries the track in the preferred language, as its own cache file', async () => {
    process.env.PREFERRED_AUDIO_LANGUAGE = 'en';
    withAudio(DUBBED);

    const response = await fetch(clipUrl());
    expect(response.status).toBe(200);

    expect(audioTracksUsed()).toEqual([2]);
    expect(await cached()).toEqual([`A Film-key_${uuid}-start_3200-end_3250-v2-a2-h264-high.mp4`]);

    // Served from that file afterwards, like any clip.
    await fetch(clipUrl()).then(body);
    expect(transcodeClip).toHaveBeenCalledTimes(1);
  });

  it('does not serve a clip cached with the first track to a deployment that prefers another', async () => {
    withAudio(DUBBED);
    await fetch(clipUrl()).then(body); // made with nothing set: the first track

    process.env.PREFERRED_AUDIO_LANGUAGE = 'en';
    await fetch(clipUrl()).then(body);

    expect(audioTracksUsed()).toEqual([0, 2]);
    expect((await cached()).sort()).toEqual([
      `A Film-key_${uuid}-start_3200-end_3250-v2-a2-h264-high.mp4`,
      `A Film-key_${uuid}-start_3200-end_3250-v2-h264-high.mp4`,
    ]);
  });

  it('keeps the cached clip of a title whose first track is already the preferred one', async () => {
    withAudio(audio(['eng', { default: true }], ['spa']));
    await fetch(clipUrl()).then(body);

    process.env.PREFERRED_AUDIO_LANGUAGE = 'en';
    await fetch(clipUrl()).then(body);

    expect(transcodeClip).toHaveBeenCalledTimes(1);
    expect(await cached()).toHaveLength(1);
  });

  it.each([
    ['de', 1],
    ['ger', 1],
    ['DE', 1],
    ['ja', 2],
    ['pt-BR', 0], // nothing in Portuguese: the first track
  ])('PREFERRED_AUDIO_LANGUAGE=%s picks track %i of an English, German and Japanese file', async (language, expected) => {
    process.env.PREFERRED_AUDIO_LANGUAGE = language;
    withAudio(audio(['eng', { default: true }], ['ger'], ['jpn']));

    await fetch(clipUrl()).then(body);

    expect(audioTracksUsed()).toEqual([expected]);
  });

  it('takes the default track among several in the preferred language', async () => {
    process.env.PREFERRED_AUDIO_LANGUAGE = 'en';
    withAudio(audio(['ita'], ['eng'], ['eng', { default: true }]));

    await fetch(clipUrl()).then(body);

    expect(audioTracksUsed()).toEqual([2]);
  });

  it('uses the first track when the file has none in the preferred language, or none tagged', async () => {
    process.env.PREFERRED_AUDIO_LANGUAGE = 'en';

    withAudio(audio(['ita', { default: true }], ['fre']));
    await fetch(clipUrl()).then(body);
    withAudio(audio([null, { default: true }], [null]));
    await fetch(clipUrl('start=100&end=150')).then(body);

    expect(audioTracksUsed()).toEqual([0, 0]);
  });

  it('uses the first track when the sidecar does not record the tracks', async () => {
    process.env.PREFERRED_AUDIO_LANGUAGE = 'en';

    withAudio(undefined);
    await fetch(clipUrl()).then(body);
    // A sidecar from before each track's language tag was recorded.
    withAudio({ audio: [{ codec: 'ac3', channels: 6, language: 'ita' }, { codec: 'ac3', channels: 6, language: 'eng' }] });
    await fetch(clipUrl('start=100&end=150')).then(body);

    expect(audioTracksUsed()).toEqual([0, 0]);
  });

  it('gives the original-quality clip the same track', async () => {
    process.env.PREFERRED_AUDIO_LANGUAGE = 'en';
    withAudio(DUBBED);

    const response = await fetch(clipUrl('start=3200&end=3250&useOriginalVideo=true'));
    expect(response.status).toBe(200);

    expect(copyOriginalClip).toHaveBeenCalledWith(expect.objectContaining({ audioTrack: 2 }));
    // Still ends in the suffix utils/clipCache.mjs knows a copy by.
    expect(await cached()).toEqual([`A Film-key_${uuid}-start_3200-end_3250-v3-a2-original.mp4`]);
  });

  it('gives the AV1 clip the same track', async () => {
    process.env.PREFERRED_AUDIO_LANGUAGE = 'en';
    withAudio(DUBBED);

    await fetch(clipUrl('start=3200&end=3250&codec=av1')).then(body);

    expect(transcodeClip).toHaveBeenCalledWith(expect.objectContaining({ encoder: 'libsvtav1', audioTrack: 2 }));
    expect(await cached()).toEqual([`A Film-key_${uuid}-start_3200-end_3250-v2-a2-av1-high-svt.mp4`]);
  });

  it('ignores a value that is not a language code, saying so once', async () => {
    process.env.PREFERRED_AUDIO_LANGUAGE = 'English, please';
    withAudio(DUBBED);

    await fetch(clipUrl()).then(body);
    await fetch(clipUrl('start=100&end=150')).then(body);

    expect(audioTracksUsed()).toEqual([0, 0]);
    const warnings = quiet.warn.mock.calls.filter(([message]) => message.includes('PREFERRED_AUDIO_LANGUAGE'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0][0]).toContain('"English, please"');
  });

  it('treats an empty value as not set', async () => {
    process.env.PREFERRED_AUDIO_LANGUAGE = '  ';
    withAudio(DUBBED);

    await fetch(clipUrl()).then(body);

    expect(audioTracksUsed()).toEqual([0]);
    expect(quiet.warn).not.toHaveBeenCalled();
  });
});
