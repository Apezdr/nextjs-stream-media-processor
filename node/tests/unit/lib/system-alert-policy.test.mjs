/**
 * When a system status problem is announced: at its start, when it gets
 * worse, once per reminder interval, and when it is over.
 */

import { describe, it, expect } from '@jest/globals';
import { createSystemAlertPolicy, formatDuration } from '../../../lib/systemAlertPolicy.mjs';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

/** Runs one check a minute; every announcement is delivered unless told otherwise. */
function harness() {
  const policy = createSystemAlertPolicy();
  let now = 1_800_000_000_000;
  const sent = [];
  const check = (levels, { deliver = true } = {}) => {
    const causes = Object.entries(levels).map(([label, level]) => ({ key: label, label, level }));
    const rank = ['normal', 'elevated', 'heavy', 'critical'];
    const status = rank[Math.max(0, ...causes.map((cause) => rank.indexOf(cause.level)))];
    const announcement = policy.observe({ causes, status, message: `status ${status}`, now });
    if (announcement && deliver) {
      sent.push({ kind: announcement.kind, status: announcement.status, message: announcement.message });
      policy.settle(announcement);
    }
    now += MINUTE;
    return announcement;
  };
  const run = (minutes, levels) => {
    for (let i = 0; i < minutes; i += 1) check(levels);
  };
  return { policy, sent, check, run, kinds: () => sent.map((entry) => entry.kind) };
}

describe('system alert policy', () => {
  it('says nothing while the status is normal or elevated', () => {
    const { run, sent } = harness();
    run(60, { CPU: 'normal', Memory: 'elevated' });
    expect(sent).toEqual([]);
  });

  it('announces a day-long problem at its start and every 12 hours', () => {
    const { run, sent } = harness();
    run(25 * 60, { Disk: 'critical' });
    expect(sent.map((entry) => entry.message)).toEqual([
      'status critical',
      'Still ongoing after 12 h. status critical',
      'Still ongoing after 1 d. status critical',
    ]);
  });

  it('announces the end once, after 15 minutes without a bad reading', () => {
    const { run, sent } = harness();
    run(201, { Disk: 'critical' });
    run(14, { Disk: 'normal' });
    expect(sent).toHaveLength(1);
    run(60, { Disk: 'normal' });
    expect(sent.slice(1)).toEqual([
      { kind: 'cleared', status: 'normal', message: 'Cleared after 3 h 20 min: Disk. status normal' },
    ]);
  });

  it('treats a value hovering at its threshold as one problem', () => {
    const { check, kinds } = harness();
    for (let i = 0; i < 120; i += 1) check({ Disk: i % 10 === 0 ? 'critical' : 'normal' });
    expect(kinds()).toEqual(['started']);
  });

  it('announces heavy turning critical once, however often it goes back and forth', () => {
    const { run, sent } = harness();
    for (let i = 0; i < 5; i += 1) {
      run(3, { CPU: 'heavy' });
      run(3, { CPU: 'critical' });
    }
    expect(sent.map((entry) => entry.message)).toEqual(['status heavy', 'CPU is now critical. status critical']);
  });

  it('announces a second cause that a lasting critical one would hide', () => {
    const { run, sent } = harness();
    run(60, { Disk: 'critical', CPU: 'normal' });
    run(60, { Disk: 'critical', CPU: 'heavy' });
    run(60, { Disk: 'critical', CPU: 'normal' });
    run(5, { Disk: 'critical', CPU: 'heavy' });
    expect(sent.map((entry) => entry.message)).toEqual([
      'status critical',
      'CPU is now heavy. status critical',
      'CPU is now heavy. status critical',
    ]);
  });

  it('starts over with a new problem after one has cleared', () => {
    const { run, kinds } = harness();
    run(5, { CPU: 'critical' });
    run(20, { CPU: 'normal' });
    run(5, { CPU: 'critical' });
    expect(kinds()).toEqual(['started', 'cleared', 'started']);
  });

  it('keeps an announcement for the channels that missed it', () => {
    const { policy, check } = harness();
    const first = check({ Disk: 'critical' }, { deliver: false });
    expect(first.channels).toBeNull();
    policy.settle(first, ['discord']);
    const retry = check({ Disk: 'critical' }, { deliver: false });
    expect(retry).toMatchObject({ kind: 'started', channels: ['discord'] });
    policy.settle(retry, []);
    expect(check({ Disk: 'critical' }, { deliver: false })).toBeNull();
  });

  it('a newer announcement goes to every channel, even while an older one is being sent', () => {
    const { policy, check } = harness();
    const older = check({ CPU: 'heavy' }, { deliver: false });
    const newer = check({ CPU: 'critical' }, { deliver: false });
    policy.settle(older, []);
    expect(newer).toMatchObject({ kind: 'worse', channels: null });
    expect(check({ CPU: 'critical' }, { deliver: false })).toBe(newer);
  });

  it('formats durations', () => {
    expect([0, 45 * MINUTE, HOUR, 200 * MINUTE, 24 * HOUR, 52 * HOUR].map(formatDuration)).toEqual([
      '1 min', '45 min', '1 h', '3 h 20 min', '1 d', '2 d 4 h',
    ]);
  });
});
