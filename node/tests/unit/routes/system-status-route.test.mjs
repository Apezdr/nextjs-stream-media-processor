/**
 * GET /api/system-status answers from the last reading.
 *
 * Before: once the reading was a minute old, a request took a new one and
 * waited for it. That runs system commands and takes seconds on a machine with
 * busy disks, so a frontend that allows two seconds called the server
 * unreachable while it was up.
 */

import { describe, it, expect, jest, beforeAll, beforeEach, afterAll } from '@jest/globals';

const GB = 1024 ** 3;
const MINUTE = 60 * 1000;
const cpuUsage = { value: 10 };
let measurements = 0;
let measure; // what si.fsSize does

const jobs = [];
const errors = [];

jest.unstable_mockModule('node-schedule', () => ({ scheduleJob: (_spec, job) => jobs.push(job) }));
jest.unstable_mockModule('systeminformation', () => ({
  default: {
    cpu: async () => ({ cores: 8, manufacturer: 'Test', brand: 'CPU' }),
    mem: async () => ({ total: 64 * GB, available: 48 * GB, free: 48 * GB }),
    currentLoad: async () => ({ currentLoad: cpuUsage.value, avgLoad: 1 }),
    fsSize: async () => {
      measurements += 1;
      return measure();
    },
    disksIO: async () => ({ rIO_sec: 0, wIO_sec: 0, tIO_sec: 0 }),
    processes: async () => ({ all: 1, running: 1 }),
  },
}));
jest.unstable_mockModule('../../../lib/taskManager.mjs', () => ({
  enqueueTask: async (_type, _name, task) => task(),
  TaskType: {},
  getTaskStatus: () => ({}),
}));
jest.unstable_mockModule('../../../middleware/auth.mjs', () => ({
  authenticateWebhookOrUser: (_req, _res, next) => next(),
}));
jest.unstable_mockModule('../../../lib/logger.mjs', () => ({
  createCategoryLogger: () => ({ info() {}, warn() {}, debug() {}, error: (message) => errors.push(message) }),
}));
jest.unstable_mockModule('../../../integrations/index.mjs', () => ({
  getNotificationManager: () => ({
    sendNotifications: async () => ({ sent: 0, failed: 0, failedChannels: [] }),
  }),
}));

let router;

/** One request. `answer` stays null until the route has answered. */
function request(headers = {}) {
  const pending = { answer: null };
  const responseHeaders = {};
  const res = {
    statusCode: 200,
    set: (name, value) => { responseHeaders[name] = value; return res; },
    status: (code) => { res.statusCode = code; return res; },
    json: (body) => { pending.answer = { status: res.statusCode, headers: responseHeaders, body }; },
    end: () => { pending.answer = { status: res.statusCode, headers: responseHeaders, body: null }; },
  };
  router.handle({ method: 'GET', url: '/system-status', headers }, res, (error) => {
    throw error ?? new Error('the route did not match');
  });
  return pending;
}

const settle = () => jest.advanceTimersByTimeAsync(0);

beforeAll(async () => {
  for (const name of Object.keys(process.env)) if (name.startsWith('SYSTEM_STATUS_')) delete process.env[name];
  jest.useFakeTimers();
});
afterAll(() => jest.useRealTimers());

beforeEach(async () => {
  // A fresh module: no reading yet
  jest.resetModules();
  jobs.length = 0;
  errors.length = 0;
  measurements = 0;
  cpuUsage.value = 10;
  measure = () => [];
  const { setupSystemStatusRoutes } = await import('../../../routes/systemStatus.mjs');
  router = setupSystemStatusRoutes();
});

/** The first reading, which its request waits for. */
async function takeFirstReading() {
  const first = request();
  await jest.advanceTimersByTimeAsync(2000);
  return first.answer;
}

describe('GET /api/system-status', () => {
  it('waits for the first reading: there is nothing to answer with yet', async () => {
    const pending = request();
    await settle();
    expect(pending.answer).toBeNull();
    await jest.advanceTimersByTimeAsync(2000);
    expect(pending.answer.body.metrics.cpu.usage).toBe('10.0');
  });

  it('answers from a reading over a minute old at once, while a slow new one is taken', async () => {
    await takeFirstReading();
    await jest.advanceTimersByTimeAsync(MINUTE);
    cpuUsage.value = 50;
    measure = () => new Promise((resolve) => setTimeout(() => resolve([]), 10_000));

    const during = request();
    await settle();
    expect(during.answer.status).toBe(200);
    expect(during.answer.body.metrics.cpu.usage).toBe('10.0');

    await jest.advanceTimersByTimeAsync(11_000);
    const after = request();
    await settle();
    expect(after.answer.body.metrics.cpu.usage).toBe('50.0');
    expect(measurements).toBe(2);
  });

  it('takes one new reading however many requests and checks ask for it', async () => {
    await takeFirstReading();
    await jest.advanceTimersByTimeAsync(MINUTE);
    measure = () => new Promise((resolve) => setTimeout(() => resolve([]), 5000));

    request();
    request();
    jobs.forEach((job) => job());
    await jest.advanceTimersByTimeAsync(10_000);

    expect(measurements).toBe(2);
  });

  it('answers 304 from the last reading when the client already has it', async () => {
    const { headers } = await takeFirstReading();
    await jest.advanceTimersByTimeAsync(MINUTE);

    const pending = request({ 'if-none-match': headers.ETag });
    await settle();

    expect(pending.answer.status).toBe(304);
    await jest.advanceTimersByTimeAsync(2000);
    expect(measurements).toBe(2);
  });

  it('keeps the last reading when a new one fails, and logs why', async () => {
    await takeFirstReading();
    await jest.advanceTimersByTimeAsync(MINUTE);
    measure = () => { throw new Error('df failed'); };

    const pending = request();
    await jest.advanceTimersByTimeAsync(2000);

    expect(pending.answer.status).toBe(200);
    expect(errors).toEqual(['Error refreshing system status: df failed']);
  });

  it('does not pass on a reading over 5 minutes old', async () => {
    await takeFirstReading();
    await jest.advanceTimersByTimeAsync(5 * MINUTE);
    cpuUsage.value = 50;

    const pending = request();
    await settle();
    expect(pending.answer).toBeNull();
    await jest.advanceTimersByTimeAsync(2000);
    expect(pending.answer.body.metrics.cpu.usage).toBe('50.0');
  });

  it('a reading that never comes back does not hold up the ones after it', async () => {
    await takeFirstReading();
    await jest.advanceTimersByTimeAsync(MINUTE);
    measure = () => new Promise(() => {});
    request();
    await jest.advanceTimersByTimeAsync(MINUTE);
    measure = () => [];
    cpuUsage.value = 50;

    request();
    await jest.advanceTimersByTimeAsync(2000);
    const pending = request();
    await settle();

    expect(pending.answer.body.metrics.cpu.usage).toBe('50.0');
  });
});
