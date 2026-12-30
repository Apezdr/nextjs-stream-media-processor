/**
 * What /videoClip/.../clip.mp4 does when a clip goes wrong, with the making of
 * it mocked. tests/integration/clip-file-real-binary.test.mjs has the rest.
 */

import { describe, it, expect, jest, beforeAll, afterAll, beforeEach } from '@jest/globals';
import { promises as fs } from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import express from 'express';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'clip-file-handler-'));
let cacheDir;
const log = { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() };
jest.unstable_mockModule('../../lib/logger.mjs', () => ({ createCategoryLogger: () => log }));
jest.unstable_mockModule('../../utils/utils.mjs', () => ({
  fileExists: (target) => fs.access(target).then(() => true, () => false),
  getCachedClipPath: (key, extension) => path.join(cacheDir, `${key}${extension}`),
}));
jest.unstable_mockModule('../../sqliteDatabase.mjs', () => ({ getMovieByName: async (name) => ({ name }), getTVShowByName: async () => null }));
jest.unstable_mockModule('../../utils/mediaResolution.mjs', () => ({
  resolveMovieVideo: async () => ({ path: root }), // anything that exists
  resolveEpisodeVideo: async () => null,
  findEpisodeEntry: () => null,
}));
let uuid = 0;
jest.unstable_mockModule('../../infoManager.mjs', () => ({ getInfo: async () => ({ uuid: `file-${uuid}` }) }));
const probeClipSource = jest.fn();
const canCopyOriginal = jest.fn();
jest.unstable_mockModule('../../ffmpeg/clipEncode.mjs', () => ({ probeClipSource, canCopyOriginal, CLIP_TEMP_SUFFIX: '.part' }));
const copyGrowingClip = jest.fn();
const encodeGrowingClip = jest.fn();
jest.unstable_mockModule('../../ffmpeg/growingClip.mjs', () => ({ copyGrowingClip, encodeGrowingClip }));
const { handleClipFileRequest } = await import('../../clipFileHandler.mjs');

const writes = (text) => async (clip, { write }) => write(Buffer.from(text));
const waitFor = async (condition) => { while (!(await condition())) await new Promise((resolve) => setTimeout(resolve, 10)); };

let server;
let url;
beforeAll(async () => {
  const app = express();
  app.get('/videoClip/movie/:movieName/clip.mp4', (req, res) => handleClipFileRequest(req, res, 'movies', root));
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = (start = 10) => `http://127.0.0.1:${server.address().port}/videoClip/movie/A%20Film/clip.mp4?start=${start}&end=${start + 15}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(root, { recursive: true, force: true });
});
beforeEach(async () => {
  jest.resetAllMocks();
  uuid += 1;
  cacheDir = path.join(root, String(uuid));
  await fs.mkdir(cacheDir);
  probeClipSource.mockResolvedValue({ codec: 'h264', duration: 3000 });
  canCopyOriginal.mockReturnValue(true);
  copyGrowingClip.mockImplementation(writes('copied'));
  encodeGrowingClip.mockImplementation(writes('encoded'));
});

it('encodes a clip whose copy fails before anything of it was sent, and does not try the next copy', async () => {
  copyGrowingClip.mockRejectedValue(new Error('no keyframe'));
  for (const start of [10, 40]) {
    const response = await fetch(url(start));
    expect([response.status, await response.text()]).toEqual([200, 'encoded']);
  }
  expect(copyGrowingClip).toHaveBeenCalledTimes(1);
});

it('does not start a copy of a source that cannot be copied', async () => {
  canCopyOriginal.mockReturnValue(false);
  expect(await (await fetch(url())).text()).toBe('encoded');
  expect(copyGrowingClip).not.toHaveBeenCalled();
});

it('breaks the connection off when a clip fails after its beginning was sent, and encodes the next', async () => {
  copyGrowingClip.mockImplementation(async (clip, { write }) => {
    await write(Buffer.from('the beginning'));
    throw new Error('ffmpeg fell over');
  });
  const response = await fetch(url());
  expect(response.status).toBe(200);
  await expect(response.text()).rejects.toThrow(); // not a short file that looks whole
  await waitFor(() => log.error.mock.calls.length > 0);
  expect(log.error.mock.calls[0][0]).toMatch(/ffmpeg fell over/);
  expect(await fs.readdir(cacheDir)).toEqual([]);
  expect(await (await fetch(url())).text()).toBe('encoded');
});

it('holds nothing against a clip that its viewer left', async () => {
  let stopped = false;
  copyGrowingClip.mockImplementationOnce(async (clip, { write, signal }) => {
    await write(Buffer.from('the beginning'));
    await new Promise((resolve, reject) => signal.addEventListener('abort', () => { stopped = true; reject(signal.reason); }));
  });
  const leave = new AbortController();
  const response = await fetch(url(), { signal: leave.signal });
  await response.body.getReader().read();
  leave.abort();
  await waitFor(() => stopped);
  expect(await (await fetch(url())).text()).toBe('copied'); // a copy again
  expect(log.error).not.toHaveBeenCalled();
});

it('answers 422 when no way of making the clip works', async () => {
  copyGrowingClip.mockRejectedValue(new Error('one'));
  encodeGrowingClip.mockRejectedValue(new Error('two'));
  const response = await fetch(url());
  expect([response.status, (await response.json()).reason]).toEqual([422, 'clip_failed']);
});
