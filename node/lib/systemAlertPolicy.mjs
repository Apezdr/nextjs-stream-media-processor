/**
 * Decides when a system status problem is worth a notification.
 *
 * The status check runs every minute, and a problem such as a full drive can
 * last for days. A problem is announced when it starts, when it gets worse,
 * once per reminder interval while it lasts, and when it is over.
 *
 * It is tracked per cause (CPU, memory, each drive), so a drive that stays
 * critical for a week doesn't hide the CPU going critical in the meantime. A
 * cause is over only after `clearAfterMs` without a bad reading, so a value
 * hovering at its threshold is one problem, not one per crossing.
 *
 * An announcement stays pending until settle() says who still has to get it:
 * right after a start the Discord bot is still logging in, and a missed
 * announcement would otherwise be silent until the reminder.
 *
 * No I/O and no timers: the caller passes the time in.
 */

const RANK = { normal: 0, elevated: 1, heavy: 2, critical: 3 };
const isBad = (level) => RANK[level] >= RANK.heavy;

export const REMINDER_MS = 12 * 60 * 60 * 1000;
export const CLEAR_AFTER_MS = 15 * 60 * 1000;

/** "45 min", "3 h 20 min", "2 d 4 h" */
export function formatDuration(ms) {
  const minutes = Math.max(1, Math.round(ms / 60000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  return hours % 24 ? `${Math.floor(hours / 24)} d ${hours % 24} h` : `${Math.floor(hours / 24)} d`;
}

export function createSystemAlertPolicy({ reminderMs = REMINDER_MS, clearAfterMs = CLEAR_AFTER_MS } = {}) {
  // { startedAt, lastBadAt, announcedAt, causes: Map<key, { level, lastBadAt }>, labels: Set }
  let problem = null;
  let pending = null;

  function announce(kind, status, message) {
    // Replaces an undelivered one: the newer announcement says more.
    pending = { kind, status, message, channels: null };
  }

  return {
    /**
     * Record one status check.
     * @param {object} check
     * @param {Array<{ key: string, label: string, level: string }>} check.causes
     * @param {string} check.status - the overall level
     * @param {string} check.message - the detailed status message
     * @param {number} check.now - ms
     * @returns {{ kind: string, status: string, message: string, channels: object[]|null }|null}
     *   the announcement still to be delivered, if any (`channels` null: to all)
     */
    observe({ causes, status, message, now }) {
      const bad = causes.filter((cause) => isBad(cause.level));

      if (bad.length > 0) {
        const isNew = !problem;
        problem ??= { startedAt: now, announcedAt: now, causes: new Map(), labels: new Set() };
        problem.lastBadAt = now;

        const worse = [];
        for (const { key, label, level } of bad) {
          const known = problem.causes.get(key);
          if (!known || RANK[level] > RANK[known.level]) worse.push(`${label} is now ${level}.`);
          // Keeps the worst level announced: heavy -> critical -> heavy ->
          // critical is one step up, not two.
          problem.causes.set(key, {
            level: known && RANK[known.level] > RANK[level] ? known.level : level,
            lastBadAt: now,
          });
          problem.labels.add(label);
        }

        if (isNew) {
          announce('started', status, message);
        } else if (worse.length > 0) {
          problem.announcedAt = now;
          announce('worse', status, `${worse.join(' ')} ${message}`);
        } else if (now - problem.announcedAt >= reminderMs) {
          problem.announcedAt = now;
          announce('reminder', status, `Still ongoing after ${formatDuration(now - problem.startedAt)}. ${message}`);
        }
      }

      if (problem) {
        for (const [key, cause] of problem.causes) {
          if (now - cause.lastBadAt >= clearAfterMs) problem.causes.delete(key);
        }
        if (problem.causes.size === 0) {
          const lasted = formatDuration(problem.lastBadAt - problem.startedAt);
          announce('cleared', 'normal', `Cleared after ${lasted}: ${[...problem.labels].join(', ')}. ${message}`);
          problem = null;
        }
      }

      return pending;
    },

    /**
     * Report a delivery attempt.
     * @param {object} announcement - the one observe() returned
     * @param {object[]} undelivered - the channels to try again at the next check
     */
    settle(announcement, undelivered = []) {
      if (pending !== announcement) return; // a newer one took its place
      if (undelivered.length === 0) pending = null;
      else announcement.channels = undelivered;
    },
  };
}
