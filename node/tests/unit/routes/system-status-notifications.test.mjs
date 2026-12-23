/**
 * The scheduled status check, run minute by minute with a nearly full drive.
 *
 * Before: the module started the check twice (its default export called
 * setupSystemStatusRoutes() as well as routes/index.mjs), and each one
 * repeated a critical notification every 2 minutes: 72 messages in 90 minutes.
 */

import { describe, it, expect, jest, beforeAll, beforeEach, afterAll } from '@jest/globals';

const GB = 1024 ** 3;
const jobs = [];
const manager = { sendNotifications: jest.fn() };
let drive;
let cpu;

jest.unstable_mockModule('node-schedule', () => ({ scheduleJob: (_spec, job) => jobs.push(job) }));
jest.unstable_mockModule('systeminformation', () => ({
  default: {
    cpu: async () => ({ cores: 8, manufacturer: 'Test', brand: 'CPU' }),
    mem: async () => ({ total: 64 * GB, available: 48 * GB, free: 48 * GB }),
    currentLoad: async () => ({ currentLoad: cpu, avgLoad: 1 }),
    fsSize: async () => [drive],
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
const silent = { info() {}, warn() {}, error() {}, debug() {} };
jest.unstable_mockModule('../../../lib/logger.mjs', () => ({ createCategoryLogger: () => silent }));
jest.unstable_mockModule('../../../integrations/index.mjs', () => ({ getNotificationManager: () => manager }));

const setDrive = (freeGB) => {
  const size = 43000 * GB;
  drive = { fs: '/dev/media', type: 'ext4', mount: '/media', size, available: freeGB * GB, used: size - freeGB * GB, use: 98.9 };
};
const minutes = async (count) => {
  for (let i = 0; i < count; i += 1) {
    jobs.forEach((job) => job());
    await jest.advanceTimersByTimeAsync(60 * 1000);
  }
};
const calls = () => manager.sendNotifications.mock.calls.map(([status, message]) => ({ status, message }));

let jobsAfterImport;
beforeAll(async () => {
  for (const name of Object.keys(process.env)) if (name.startsWith('SYSTEM_STATUS_')) delete process.env[name];
  jest.useFakeTimers();
  const { setupSystemStatusRoutes } = await import('../../../routes/systemStatus.mjs');
  jobsAfterImport = jobs.length;
  setupSystemStatusRoutes();
});
afterAll(() => jest.useRealTimers());

beforeEach(async () => {
  // Back to normal, and past the all-clear of the test before
  setDrive(2000);
  cpu = 10;
  manager.sendNotifications.mockResolvedValue({ sent: 3, failed: 0, failedChannels: [] });
  await minutes(20);
  manager.sendNotifications.mockClear();
});

describe('system status notifications', () => {
  it('importing the module starts nothing; setting up the routes starts one check', () => {
    expect(jobsAfterImport).toBe(0);
    expect(jobs).toHaveLength(1);
  });

  it('sends one notification for a drive that stays nearly full for 90 minutes, and one when it clears', async () => {
    setDrive(475);
    await minutes(90);
    expect(calls()).toHaveLength(1);
    expect(calls()[0].status).toBe('critical');
    expect(calls()[0].message).toContain('Drive /media is at 98.9% capacity with 475.0 GB free.');

    setDrive(900);
    await minutes(30);
    expect(calls().slice(1)).toEqual([
      { status: 'normal', message: 'Cleared after 1 h 29 min: Drive /media. System is operating normally.' },
    ]);
  });

  it('still reports the CPU while the drive is critical', async () => {
    setDrive(475);
    await minutes(10);
    cpu = 99;
    await minutes(10);
    expect(calls()).toHaveLength(2);
    expect(calls()[1].message).toMatch(/^CPU is now critical\. /);
  });

  it('tries Discord again until it gets through, and a frontend only once', async () => {
    const bot = { type: 'discord_bot' };
    const frontend = { type: 'frontend', url: 'http://frontend.test' };
    manager.sendNotifications
      .mockResolvedValueOnce({ sent: 1, failed: 2, failedChannels: [frontend, bot] })
      .mockResolvedValueOnce({ sent: 0, failed: 1, failedChannels: [bot] });
    setDrive(475);
    await minutes(30);
    expect(manager.sendNotifications.mock.calls.map((args) => args[5])).toEqual([null, [bot], [bot]]);
  });
});
