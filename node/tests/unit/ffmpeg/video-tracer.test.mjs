/**
 * The span and the two metrics around a clip: what counts as an error, and what
 * is only a viewer who went on to something else.
 */
import { describe, it, expect, jest, beforeEach } from '@jest/globals';

const span = { setAttribute: jest.fn() };
const spanErrors = [];
const recorded = [];
jest.unstable_mockModule('../../../lib/tracer.mjs', () => ({
  getTracer: () => ({}),
  withSpan: async (tracer, name, fn) => {
    try {
      return await fn(span);
    } catch (error) {
      spanErrors.push(error.message);
      throw error;
    }
  },
}));
jest.unstable_mockModule('../../../lib/metrics.mjs', () => ({
  getMeter: () => ({}),
  createHistogram: (meter, name) => ({ record: () => recorded.push(name) }),
}));
const { withClipGenerationSpan } = await import('../../../ffmpeg/videoTracer.mjs');

const failing = () => Promise.reject(new Error('it failed'));

describe('withClipGenerationSpan', () => {
  beforeEach(() => {
    spanErrors.length = 0;
    recorded.length = 0;
    span.setAttribute.mockClear();
  });

  it('records how long a clip took, and passes on what was made', async () => {
    expect(await withClipGenerationSpan({ signal: new AbortController().signal }, async () => 'a clip')).toBe('a clip');
    expect([spanErrors, recorded]).toEqual([[], ['video.clip.generation.duration']]);
  });

  it.each([['a signal', { signal: new AbortController().signal }], ['none', {}]])('records a failure as an error, with %s', async (_, options) => {
    await expect(withClipGenerationSpan(options, failing)).rejects.toThrow('it failed');
    expect([spanErrors, recorded]).toEqual([['it failed'], ['video.processing.errors']]);
  });

  it('records nothing against a clip that was stopped because nobody wanted it any more', async () => {
    await expect(withClipGenerationSpan({ signal: AbortSignal.abort() }, failing)).rejects.toThrow('it failed');
    expect([spanErrors, recorded]).toEqual([[], []]);
    expect(span.setAttribute).toHaveBeenCalledWith('video.stopped', true);
  });
});
