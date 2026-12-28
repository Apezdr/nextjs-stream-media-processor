/**
 * An episode's picture on disk is kept, however old it is: which file is out of
 * date is the generator's to decide (docs/BACKEND_ARCHITECTURE.md §4.3), and it
 * asks for a replacement with `forceDownload`.
 *
 * The HTTP fetch is mocked; the files are real.
 */

import { describe, it, expect, jest, beforeEach, afterAll } from '@jest/globals';
import { promises as fs } from 'fs';
import { Readable } from 'stream';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID } from 'crypto';

const fetchImage = jest.fn(async () => ({ status: 200, data: Readable.from([Buffer.from('new picture')]) }));
jest.unstable_mockModule('axios', () => ({ default: fetchImage }));
jest.unstable_mockModule('../../../utils/blurhashNative.mjs', () => ({ generateBlurhash: jest.fn(async () => 'hash') }));

const { downloadEpisodeThumbnail } = await import('../../../utils/imageDownloader.mjs');

const dir = join(tmpdir(), `image-downloader-episode-${randomUUID()}`);
const picture = join(dir, '03 - Thumbnail.jpg');
const download = (options) => downloadEpisodeThumbnail('https://image.tmdb.org/t/p/original/new.jpg', dir, 3, options);

beforeEach(async () => {
  fetchImage.mockClear();
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
});
afterAll(() => fs.rm(dir, { recursive: true, force: true }));

describe('downloadEpisodeThumbnail', () => {
  it('fetches a missing picture', async () => {
    expect(await download()).toMatchObject({ success: true });
    expect(await fs.readFile(picture, 'utf8')).toBe('new picture');
  });

  it('keeps a year-old picture, and replaces it when forced', async () => {
    await fs.writeFile(picture, 'old picture');
    const lastYear = new Date(Date.now() - 365 * 86400_000);
    await fs.utimes(picture, lastYear, lastYear);

    expect(await download()).toMatchObject({ success: true, skipped: true, outcome: 'cache-hit' });
    expect(fetchImage).not.toHaveBeenCalled();
    expect(await fs.readFile(picture, 'utf8')).toBe('old picture');

    await download({ forceDownload: true });
    expect(await fs.readFile(picture, 'utf8')).toBe('new picture');
  });
});
