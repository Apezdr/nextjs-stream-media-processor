/**
 * Calls to the home frontend (lib/alerts/homeReach.mjs): a short cause for
 * each kind of failure axios reports (shapes taken from real axios 1.x errors
 * on Node 25), and per-caller outage timing.
 */

import { describe, it, expect } from '@jest/globals';
import { createHomeReach, describeHomeError } from '../../../lib/alerts/homeReach.mjs';

const systemError = (message, fields) => {
  const cause = Object.assign(new Error(message), fields);
  return Object.assign(new Error(message), { code: fields.code, cause });
};

describe('describeHomeError', () => {
  it('names a connect timeout to an address, as on 2026-12-15', () => {
    const error = systemError('connect ETIMEDOUT 203.0.113.5:443', { code: 'ETIMEDOUT', syscall: 'connect', address: '203.0.113.5', port: 443 });
    expect(describeHomeError(error)).toEqual({ cause: 'connect ETIMEDOUT 203.0.113.5:443', status: null, unreachable: true });
  });

  it("turns axios's own timeout into seconds", () => {
    const error = Object.assign(new Error('timeout of 5000ms exceeded'), { code: 'ECONNABORTED' });
    expect(describeHomeError(error)).toEqual({ cause: 'no answer within 5 s', status: null, unreachable: true });
  });

  it('keeps a refused connection and an unknown name as they are', () => {
    expect(describeHomeError(systemError('connect ECONNREFUSED 192.0.2.7:443', { code: 'ECONNREFUSED' })).cause).toBe('connect ECONNREFUSED 192.0.2.7:443');
    expect(describeHomeError(systemError('getaddrinfo ENOTFOUND home.invalid', { code: 'ENOTFOUND' })).cause).toBe('getaddrinfo ENOTFOUND home.invalid');
  });

  it('lists every address when Node tried several and reported them together', () => {
    const cause = new AggregateError(
      [
        Object.assign(new Error('a'), { code: 'ETIMEDOUT', address: '203.0.113.5', port: 443 }),
        Object.assign(new Error('b'), { code: 'ETIMEDOUT', address: '2001:db8::5', port: 443 }),
      ],
      ''
    );
    const error = Object.assign(new Error(''), { code: 'ETIMEDOUT', cause });
    expect(describeHomeError(error).cause).toBe('connect ETIMEDOUT 203.0.113.5:443, 2001:db8::5:443');
  });

  it('reports an HTTP answer as a refusal, not as unreachable', () => {
    expect(describeHomeError({ response: { status: 401 } })).toEqual({ cause: 'HTTP 401', status: 401, unreachable: false });
  });

  it('falls back to the code, then to "unknown error", and keeps the cause short', () => {
    expect(describeHomeError(Object.assign(new Error(''), { code: 'EPIPE' })).cause).toBe('EPIPE');
    expect(describeHomeError(undefined).cause).toBe('unknown error');
    expect(describeHomeError(new Error('x'.repeat(500))).cause).toHaveLength(200);
  });
});

describe('createHomeReach', () => {
  it('times each caller from its first failure, keeps the latest cause, and clears on a success', () => {
    let now = 1_000;
    const reach = createHomeReach({ now: () => now });
    expect(reach.status()).toEqual({});

    reach.succeeded('alerts');
    reach.failed('sync', { response: { status: 502 } });
    now = 2_000;
    reach.failed('sync', systemError('connect ETIMEDOUT 203.0.113.5:443', { code: 'ETIMEDOUT' }));
    expect(reach.status()).toEqual({
      alerts: { failingSince: null, lastOkAt: 1_000, cause: null, status: null, unreachable: false },
      sync: { failingSince: 1_000, lastOkAt: null, cause: 'connect ETIMEDOUT 203.0.113.5:443', status: null, unreachable: true },
    });

    now = 3_000;
    reach.succeeded('sync');
    expect(reach.status().sync).toEqual({ failingSince: null, lastOkAt: 3_000, cause: null, status: null, unreachable: false });
  });

  it('hands out copies, so a reader cannot change what it records', () => {
    const reach = createHomeReach();
    reach.failed('sync', new Error('boom'));
    reach.status().sync.failingSince = null;
    expect(reach.status().sync.failingSince).not.toBeNull();
  });
});
