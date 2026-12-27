import { describe, it, expect, beforeAll, beforeEach, afterAll, jest } from '@jest/globals';
import { promises as fs } from 'fs';
import { join } from 'path';
import os from 'os';

const modelsDir = await fs.mkdtemp(join(os.tmpdir(), 'whisper-models-'));
const previousDir = process.env.WHISPER_MODELS_DIR;
process.env.WHISPER_MODELS_DIR = modelsDir;
const { ensureModel, inspect } = await import('../../../lib/whisper.mjs');

describe('ensureModel', () => {
  const realFetch = globalThis.fetch;
  const mockFetch = jest.fn();

  beforeAll(() => { globalThis.fetch = mockFetch; });
  beforeEach(() => mockFetch.mockReset());
  afterAll(async () => {
    globalThis.fetch = realFetch;
    if (previousDir === undefined) delete process.env.WHISPER_MODELS_DIR;
    else process.env.WHISPER_MODELS_DIR = previousDir;
    await fs.rm(modelsDir, { recursive: true, force: true });
  });

  it('downloads once for everyone who asks at the same time', async () => {
    let answer;
    mockFetch.mockReturnValue(new Promise((resolve) => { answer = resolve; }));

    const asked = Promise.all([ensureModel('one'), ensureModel('one'), ensureModel('one')]);
    while (!answer) await new Promise((resolve) => setImmediate(resolve));
    expect(await inspect('one')).toMatchObject({ modelPresent: false, modelDownloading: true });

    answer(new Response('weights'));
    const paths = await asked;

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(new Set(paths)).toEqual(new Set([join(modelsDir, 'ggml-one.bin')]));
    expect(await fs.readFile(paths[0], 'utf8')).toBe('weights');
    expect(await inspect('one')).toMatchObject({
      modelPresent: true, modelDownloading: false, modelDownloadError: null
    });
  });

  it('remembers why a download failed until one succeeds, and leaves no part file', async () => {
    mockFetch.mockResolvedValueOnce(new Response('busy', { status: 503 }));
    await expect(ensureModel('two')).rejects.toThrow('HTTP 503');
    expect(await inspect('two')).toMatchObject({
      modelPresent: false, modelDownloading: false, modelDownloadError: expect.stringContaining('HTTP 503')
    });

    const cutShort = new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array([1, 2])); },
      pull(controller) { controller.error(new Error('connection lost')); }
    });
    mockFetch.mockResolvedValueOnce(new Response(cutShort));
    await expect(ensureModel('two')).rejects.toThrow('connection lost');
    expect((await fs.readdir(modelsDir)).filter((name) => name.includes('two'))).toEqual([]);

    mockFetch.mockResolvedValueOnce(new Response('weights'));
    await ensureModel('two');
    expect(await inspect('two')).toMatchObject({ modelPresent: true, modelDownloadError: null });
  });
});
