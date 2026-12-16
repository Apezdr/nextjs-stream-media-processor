/**
 * How this processor's calls to its home frontend (FRONT_END_1) are going,
 * caller by caller:
 *   alerts  log alert deliveries (lib/alerts/notifier.mjs), made only when an
 *           alert is due or waiting
 *   sync    the sync request (app.mjs autoSync), every 3 minutes while auto
 *           sync is on, so it also works as a heartbeat
 * The home-frontend rule (lib/alerts/rules.mjs) reads status(). One per
 * process (homeReach); tests make their own.
 *
 * Why both, and why the cause: on 2026-12-15 the router stopped looping the
 * server's public address back inside the network, so every call to
 * FRONT_END_1 timed out for 10 hours. Sync stopped, and Discord got only a
 * warning that alerts weren't being accepted, without the cause.
 */

const AXIOS_TIMEOUT = /^timeout of (\d+)ms exceeded$/;
const MAX_CAUSE = 200;

/**
 * A short cause for a failed call (an axios error, or `{ response }` for a
 * reply that wasn't 2xx), and whether the frontend answered at all.
 * @returns {{ cause: string, status: number | null, unreachable: boolean }}
 */
export function describeHomeError(error) {
  const status = error?.response?.status;
  if (Number.isInteger(status)) return { cause: `HTTP ${status}`, status, unreachable: false };

  const message = typeof error?.message === 'string' ? error.message : '';
  const timeout = AXIOS_TIMEOUT.exec(message);
  if (timeout) return { cause: `no answer within ${Number(timeout[1]) / 1000} s`, status: null, unreachable: true };

  // Node tries each address of a name in turn and reports them together.
  const attempts = Array.isArray(error?.cause?.errors) ? error.cause.errors : [];
  let cause = message;
  if (!cause && attempts.length > 0) {
    const where = attempts.map((attempt) => (attempt.port ? `${attempt.address}:${attempt.port}` : attempt.address)).filter(Boolean);
    cause = `connect ${error.code ?? attempts[0].code ?? 'failed'} ${where.join(', ')}`.trim();
  }
  if (!cause) cause = error?.code ?? 'unknown error';
  return { cause: cause.length > MAX_CAUSE ? `${cause.slice(0, MAX_CAUSE - 1)}…` : cause, status: null, unreachable: true };
}

/** @param {{ now?: () => number }} [options] */
export function createHomeReach({ now = () => Date.now() } = {}) {
  const callers = new Map();

  return {
    /** The frontend took this caller's call. */
    succeeded(caller) {
      callers.set(caller, { failingSince: null, lastOkAt: now(), cause: null, status: null, unreachable: false });
    },

    /** This caller's call failed; the outage is timed from its first failure. */
    failed(caller, error) {
      const previous = callers.get(caller);
      callers.set(caller, {
        failingSince: previous?.failingSince ?? now(),
        lastOkAt: previous?.lastOkAt ?? null,
        ...describeHomeError(error),
      });
    },

    /** Each caller that has called since start: failingSince (null while working), lastOkAt, the last cause. */
    status() {
      return Object.fromEntries([...callers].map(([caller, state]) => [caller, { ...state }]));
    },
  };
}

export const homeReach = createHomeReach();
