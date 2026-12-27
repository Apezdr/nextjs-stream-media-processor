import { withDb, withWriteTx } from '../sqliteDatabase.mjs';

/**
 * What the caption check found, one row per caption file. In a database of its
 * own: media.db is a mirror of the library that may be thrown away and rebuilt,
 * and these results cannot be read back from the files.
 */

const DB = 'captionChecks';

export async function initializeCaptionChecksTables(db) {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS caption_checks (
      path TEXT PRIMARY KEY,   -- under the media root
      media_type TEXT NOT NULL,
      title TEXT NOT NULL,     -- the title's folder
      season INTEGER,
      episode INTEGER,
      language TEXT NOT NULL,
      modified TEXT NOT NULL,  -- the file's, when it was checked: another one is another caption
      verdict TEXT NOT NULL,   -- from caption-check/domain/verdict.mjs, or 'unchecked' or 'failed'
      summary TEXT NOT NULL,
      points TEXT,             -- JSON, what the verdict was based on
      attempts INTEGER NOT NULL DEFAULT 1,
      checked_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS caption_check_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
}

const fromRow = ({ media_type, checked_at, points, ...row }) => ({
  ...row,
  mediaType: media_type,
  checkedAt: checked_at,
  points: points ? JSON.parse(points) : null,
});

/** Every check on record, the latest first. */
export async function listChecks() {
  return withDb(DB, async (db) =>
    (await db.all('SELECT * FROM caption_checks ORDER BY checked_at DESC, path')).map(fromRow)
  );
}

export async function saveCheck(check) {
  await withWriteTx(DB, (db) =>
    db.run(
      `INSERT OR REPLACE INTO caption_checks
         (path, media_type, title, season, episode, language, modified, verdict, summary, points, attempts, checked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        check.path, check.mediaType, check.title, check.season, check.episode, check.language, check.modified,
        check.verdict, check.summary, check.points ? JSON.stringify(check.points) : null, check.attempts, check.checkedAt,
      ]
    )
  );
}

export async function deleteCheck(path) {
  await withWriteTx(DB, (db) => db.run('DELETE FROM caption_checks WHERE path = ?', [path]));
}

/** Since when captions are checked (ISO date-time), or null while they are not. */
export async function getCheckingSince() {
  return withDb(DB, async (db) =>
    (await db.get(`SELECT value FROM caption_check_state WHERE key = 'since'`))?.value ?? null
  );
}

export async function setCheckingSince(since) {
  await withWriteTx(DB, (db) =>
    since === null
      ? db.run(`DELETE FROM caption_check_state WHERE key = 'since'`)
      : db.run(`INSERT OR REPLACE INTO caption_check_state (key, value) VALUES ('since', ?)`, [since])
  );
}
