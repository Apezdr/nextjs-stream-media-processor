/**
 * The caption routes' answers that depend on the chosen model. Real router and
 * auth middleware on an ephemeral port; the caption generator is a stand-in.
 */

import { describe, it, expect, jest, beforeAll, afterAll } from '@jest/globals';

process.env.WEBHOOK_ID_1 = 'test-webhook-id';
process.env.MONGODB_URI ??= 'mongodb://127.0.0.1:27017';

jest.unstable_mockModule('../../../middleware/sessionCache.mjs', () => ({
  sessionManager: {
    getSession: async (token) => (token === 'admin-token' ? { id: 'a', admin: true, approved: true } : null),
  },
}));

const errors = Object.fromEntries(
  [
    'CaptionAuditInputError',
    'FeatureDisabledError',
    'LanguageNotAllowedError',
    'ModelLanguageError',
    'ModelUnavailableError',
    'TargetExistsError',
    'NoCaptionAudioError',
  ].map((name) => [name, class extends Error { code = name; }])
);
const enqueueCaptionJob = jest.fn();
jest.unstable_mockModule('../../../components/caption-generator/index.mjs', () => ({
  ...errors,
  enqueueCaptionJob,
  resolveRequest: jest.fn(),
  findInflightJob: jest.fn(),
  getJob: jest.fn(),
  auditAutoCaptions: jest.fn(),
  getHealthSnapshot: async () => ({ status: 'ready', models: [{ name: 'small.en' }], queue: {} }),
}));
const getCaptionCheckReport = jest.fn();
jest.unstable_mockModule('../../../components/caption-check/index.mjs', () => ({ getCaptionCheckReport }));

let server;
let baseUrl;

beforeAll(async () => {
  const { setupCaptionsRoutes } = await import('../../../routes/captions.mjs');
  const express = (await import('express')).default;
  const app = express();
  app.use(express.json());
  app.use('/api', setupCaptionsRoutes());
  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

describe('GET /api/captions/health', () => {
  it("answers the frontend's webhook ID, and never from a cache", async () => {
    const res = await fetch(`${baseUrl}/api/captions/health`, { headers: { 'x-webhook-id': 'test-webhook-id' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect((await res.json()).models).toEqual([{ name: 'small.en' }]);
  });

  it('refuses a caller with no credentials', async () => {
    expect((await fetch(`${baseUrl}/api/captions/health`)).status).toBe(401);
  });
});

describe('GET /api/captions/checks', () => {
  const report = { enabled: true, items: [{ title: 'A Film', verdict: 'shifted' }] };

  it("answers the frontend's webhook ID with the report, and never from a cache", async () => {
    getCaptionCheckReport.mockResolvedValueOnce(report);
    const res = await fetch(`${baseUrl}/api/captions/checks`, { headers: { 'x-webhook-id': 'test-webhook-id' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual(report);
  });

  it('refuses a caller with no credentials', async () => {
    expect((await fetch(`${baseUrl}/api/captions/checks`)).status).toBe(401);
  });

  it('says so when the report cannot be read', async () => {
    getCaptionCheckReport.mockRejectedValueOnce(new Error('database is locked'));
    const res = await fetch(`${baseUrl}/api/captions/checks`, { headers: { 'x-webhook-id': 'test-webhook-id' } });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'database is locked' });
  });
});

describe('a caption the model cannot make', () => {
  it.each([
    ['ModelLanguageError', 400],
    ['ModelUnavailableError', 503],
  ])('%s is a %i that says why', async (name, status) => {
    enqueueCaptionJob.mockRejectedValueOnce(new errors[name]('the reason'));
    const res = await fetch(`${baseUrl}/api/admin/captions/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-token' },
      body: JSON.stringify({ mediaType: 'movie', mediaTitle: 'A Film', language: 'es' }),
    });
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error: 'the reason', code: name });
  });
});
