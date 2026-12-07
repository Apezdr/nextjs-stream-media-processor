/**
 * @removeAtVersion 1.1.0 The gap records of a library from before the arrival
 * rule. When the version reaches 1.1.0, delete: this file and its calls in
 * scanMovies and scanTVShows; recordUnseenGap and recordUnseenEpisodeGaps
 * (utils/mediaIdentity.mjs); libraryStepRecord and markLibraryStepDone
 * (scanner-repository.mjs, with its getLibraryState import if nothing else
 * uses it by then); the three unseen-gaps.test.mjs files (tests/integration,
 * tests/unit/utils, tests/unit/media-scanner); the second pair of scans, with
 * its comment, in the beforeAll of
 * tests/integration/first-seen-arrival.test.mjs; and every passage that
 * describes the step: in utils/mediaIdentity.mjs the header paragraph that
 * begins "One kind of gap nobody saw start", the parentheses that name the
 * step in its table and in the comments of gapStartOf and videoPresenceChange;
 * the same parenthesis in scanTVShows (tv-scanner.mjs); the sentences on the
 * 'unseen-gaps:*' keys in the library_state comment (sqliteDatabase.mjs); in
 * docs/jit-transcoder.md the two paragraphs that begin "A library that is
 * older than this rule" and "The step runs once per library", the parenthesis
 * "(as do the gaps recorded once ...)" and, in the table, the words "(but see
 * a library older than this rule, below)"; and the last paragraph above
 * VIDEO_RETURN_GRACE_HOURS in .env.example. What the step leaves behind stays
 * where it is, and nothing reads it once this file is gone: the marker file
 * in each library folder (UNSEEN_GAPS_MARKER), which says what it is, and the
 * two 'unseen-gaps:*' rows of library_state.
 *
 * A title that held no video for longer than the grace period and then holds
 * one it did not hold before has ARRIVED, and is dated the scan that finds the
 * video (utils/mediaIdentity.mjs). That rests on a gap record, which only the
 * scan that sees a video go may write. So a folder that was already without a
 * video when its library first ran a processor with the rule has no record,
 * and its first video would keep the date the empty folder was first seen:
 * exactly the title the rule was written for, in every library that is older
 * than the rule.
 *
 * This is the one-time answer. One scan of a library, on a processor that has
 * this step, gives a record to every movie folder its last scan published
 * without a video, and to every episode a show's sidecar knows that its row
 * does not publish, when they have none. However they came to have none: the
 * gap began before the rule did, or the rule could not record it (the write
 * did not land, or the row did not name the files that went). What a title's
 * own scan does afterwards is unchanged: these are ordinary gap records.
 *
 * ONCE, because a record written without having seen the gap start names no
 * file that went, and so cannot tell the file that went, copied back, from a
 * new one arriving. (A file that was never gone, on a disk that comes back,
 * is still told apart: it landed before the record began.) That is accepted
 * for what is without a video when the step runs and for nothing after it: a
 * gap whose start a later scan misses is still not recorded.
 *
 * "Once" is per library, and it is kept in two places, either of which says
 * the step has run: a marker file in the library's own folder
 * (UNSEEN_GAPS_MARKER), and a row of library_state. Neither is enough alone.
 * A database that is rebuilt drops the gap records its rows no longer vouch
 * for, and a step that ran again for it would hand each of those titles a
 * record that names no file: the marker, which is on the media volume with
 * the records, outlives it. A library whose titles are moved to another
 * folder leaves the marker behind, and the database outlives that. Whichever
 * is missing is written again by the next scan that can, so it takes losing
 * both at once to run the step a second time, and a library that has lost
 * both is not told from one that is older than the rule.
 *
 * The step runs at the first scan that finds the library there, and waits
 * until then without recording anything:
 *
 *  - while the library folder cannot be read, or holds no folder the
 *    database knows (a media mount that is not up yet, a disk being
 *    restored);
 *  - while the database has no rows for the library. A new database is filled
 *    by the scan the step would run in, so it runs at the scan after;
 *  - while the media volume takes no write at all (neither the marker nor
 *    any record landed). That is tried again once an hour, not at every
 *    scan.
 *
 * The marker is written BEFORE any record, so the run that follows is the
 * only one, whatever happens in it. A title it cannot look at (no sidecar
 * that can be read, a folder that is not there or cannot be read, a show
 * whose row does not describe its folder) is left as it is and named in the
 * log. A record that could not be written is named too. Neither is tried
 * again: a scan that came back to them would also find the titles that lost
 * their video since, which are not this step's. A processor that stops
 * between the marker and the records leaves the rest unrecorded (the marker
 * then says `started` and nothing else). In each case the title keeps the
 * date it has, as it did before this step existed.
 *
 * A library folder the processor may not write in (only its title folders)
 * takes no marker. The step runs all the same, with the database as its only
 * record, and says so in the log: a rebuilt database runs it again there.
 */

import { promises as fs } from 'fs';
import { join } from 'path';
import { createCategoryLogger } from '../../../lib/logger.mjs';
import { isVideoFile } from '../../../utils/mediaResolution.mjs';
import {
  publishedVideoPrints,
  recordUnseenGap,
  recordUnseenEpisodeGaps,
} from '../../../utils/mediaIdentity.mjs';
import {
  getExistingTVShows,
  libraryStepRecord,
  markLibraryStepDone,
} from '../data-access/scanner-repository.mjs';

// Under the identity sidecar's own category: these are its gap records, and a
// step that goes at the next minor version is not given a log area of its own.
const logger = createCategoryLogger('media-identity');

/**
 * The file, in a library's own folder (movies/, tv/), that says the step has
 * run there. Neither scanner reads a file at that level.
 */
export const UNSEEN_GAPS_MARKER = '.mediaid-unseen-gaps.json';

/** The library_state keys under which each half records that it has run. */
export const UNSEEN_MOVIE_GAPS_STEP = 'unseen-gaps:movies';
export const UNSEEN_EPISODE_GAPS_STEP = 'unseen-gaps:tv';

const MARKER_ABOUT =
  'Written by the nextjs-stream media processor when it ran, once for this library, the step ' +
  'that gives a gap record to the titles that were already without a video (unseen-gaps), so ' +
  'that their first video counts as an arrival. "started" with no counts beside it means the ' +
  'run did not finish, or what it did could not be written here: the processor log says which.';

const markerBody = (record) => `${JSON.stringify({ about: MARKER_ABOUT, ...record }, null, 2)}\n`;

const NAMES_IN_LOG = 20;

function namesForLog(names) {
  const shown = names.slice(0, NAMES_IN_LOG).join(', ');
  return names.length > NAMES_IN_LOG ? `${shown} and ${names.length - NAMES_IN_LOG} more` : shown;
}

// The last reason each library gave for waiting, so one that waits scan after
// scan for the same thing says so once per process.
const saidWaitingFor = new Map();

// The libraries whose missing record of the step could not be written again
// in this process: not tried at every scan.
const cannotRestoreFor = new Set();

// A library whose volume took no write is not tried again at every scan: each
// try is a failed write, and a warning, per title it is for.
const NO_WRITE_RETRY_MS = 60 * 60 * 1000;
const retryNotBefore = new Map();

/**
 * What a library's marker says: its content, {} when it is there and says
 * nothing that can be read, null when there is none. Throws when the folder
 * cannot be asked.
 */
async function markerOf(marker) {
  let raw;
  try {
    raw = await fs.readFile(marker, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  try {
    const record = JSON.parse(raw);
    if (!record || typeof record !== 'object') return {};
    delete record.about;
    return record;
  } catch {
    return {};
  }
}

/**
 * Write again the record of the step that is missing, from the one that is
 * there: the marker a moved library left behind, or the row a rebuilt
 * database lost. Never throws. A library folder that is not there (a mount
 * that is down) is tried again at the next scan; any other failure is not
 * tried again in this process.
 */
async function restoreMissingRecord({ libraryDir, marker, step, onVolume, inDatabase }) {
  if (cannotRestoreFor.has(libraryDir)) return;
  try {
    if (!inDatabase) await markLibraryStepDone(step, { ...onVolume, restoredFrom: 'marker' });
    else if (!onVolume) await fs.writeFile(marker, markerBody(inDatabase), { encoding: 'utf8', flag: 'wx' });
  } catch (err) {
    // The record that is there still says the step has run.
    if (err.code !== 'ENOENT') cannotRestoreFor.add(libraryDir);
  }
}

/**
 * Run one library's half of the step unless its marker or its database row
 * says it has run.
 *
 * Everything that can keep the half from running is looked at before the
 * marker is written, and nothing is recorded before it. After it, `run` is the
 * half's one run.
 *
 * @param {Object} params
 * @param {string} params.libraryDir - the library's own folder
 * @param {string} params.library - 'movies' or 'tv', for the log
 * @param {string} params.step - the half's library_state key
 * @param {string} params.unit - what a record is written for, for the log
 * @param {() => Promise<Array>|Array} params.rows - the library's rows as the
 *        last scan left them
 * @param {(rows: Array, now: string, folders: Set<string>) => Promise<{recorded: string[], failed: string[], skipped: string[]}>} params.run
 *        Must not throw for one title's sake. `folders` are the names of the
 *        folders the library holds.
 * @returns {Promise<{at: string, recorded: number, failed: number, skipped: number}|null>}
 *   what the run did, or null when the half had run before or is waiting
 */
async function oncePerLibrary({ libraryDir, library, step, unit, rows, run }) {
  const marker = join(libraryDir, UNSEEN_GAPS_MARKER);
  const waiting = (reason, level = 'info') => {
    if (saidWaitingFor.get(libraryDir) !== reason) {
      saidWaitingFor.set(libraryDir, reason);
      logger[level](`unseen gaps (${library}): not run yet, and tried again at a later scan: ${reason}`);
    }
    return null;
  };

  let now;
  let loaded;
  let folders;
  let markerError = null;
  try {
    if (Date.now() < (retryNotBefore.get(libraryDir) ?? 0)) return null;
    const inDatabase = await libraryStepRecord(step);
    let onVolume;
    try {
      onVolume = await markerOf(marker);
    } catch (err) {
      if (inDatabase) return null;
      return waiting(`${marker} cannot be read (${err.code || err.message})`);
    }
    if (inDatabase || onVolume) {
      if (!inDatabase || !onVolume) await restoreMissingRecord({ libraryDir, marker, step, onVolume, inDatabase });
      return null;
    }

    let entries;
    try {
      entries = await fs.readdir(libraryDir, { withFileTypes: true });
    } catch (err) {
      return waiting(`${libraryDir} cannot be read (${err.code || err.message})`);
    }
    folders = new Set(entries.filter(entry => entry.isDirectory()).map(entry => entry.name));

    loaded = await rows();
    if (loaded.length === 0) return waiting(`the database holds no rows for ${library} yet`);
    // A folder of its own that the library holds, not just any folder: a disk
    // being restored has its lost+found before it has a title.
    if (!loaded.some(row => folders.has(row.name))) {
      return waiting(`${libraryDir} holds none of the folders the database knows`);
    }

    now = new Date().toISOString();
    try {
      await fs.writeFile(marker, markerBody({ started: now }), { encoding: 'utf8', flag: 'wx' });
    } catch (err) {
      if (err.code === 'EEXIST') return null;
      markerError = err.code || err.message;
    }
  } catch (error) {
    logger.error(`unseen gaps (${library}): could not run, and is tried again at the next scan: ${error.message}`);
    return null;
  }

  // With its marker written the half has run, whatever follows. The database
  // is told at once as well, so that a library moved before the run is over
  // is not run again.
  if (!markerError) {
    try {
      await markLibraryStepDone(step, { started: now });
    } catch (error) {
      logger.warn(`unseen gaps (${library}): the database could not be told the step has started: ${error.message}`);
    }
  }

  let outcome;
  try {
    outcome = await run(loaded, now, folders);
  } catch (error) {
    logger.error(
      `unseen gaps (${library}): stopped before it had looked at every title` +
      `${markerError ? '' : ', and does not run again'}: ${error.message}`
    );
    return null;
  }
  const { recorded, failed, skipped } = outcome;

  // No marker, no record, and records that were tried: the volume took no
  // write at all. Nothing on it says the step ran and nothing was recorded,
  // so this was not its run. It is tried again, but not at every scan.
  if (markerError && recorded.length === 0 && failed.length > 0) {
    retryNotBefore.set(libraryDir, Date.now() + NO_WRITE_RETRY_MS);
    return waiting(`the media volume takes no write (${marker}: ${markerError}), so not before an hour from now`, 'warn');
  }

  if (recorded.length > 0) {
    logger.info(
      `unseen gaps (${library}): ${recorded.length} ${unit} already without a video now have a gap record, ` +
      `so the first video to land there after the grace period is an arrival: ${namesForLog(recorded)}`
    );
  }
  if (failed.length > 0) {
    logger.warn(
      `unseen gaps (${library}): the gap record of ${failed.length} ${unit} could not be written, and their ` +
      `first video keeps the date they have (the step does not run again): ${namesForLog(failed)}`
    );
  }
  if (skipped.length > 0) {
    logger.warn(
      `unseen gaps (${library}): ${skipped.length} title(s) could not be looked at and keep the date they have ` +
      `(the step does not run again): ${namesForLog(skipped)}`
    );
  }

  const summary = { at: now, recorded: recorded.length, failed: failed.length, skipped: skipped.length };
  try {
    await markLibraryStepDone(step, summary);
  } catch (error) {
    logger[markerError ? 'error' : 'warn'](
      `unseen gaps (${library}): what the step did could not be kept in the database: ${error.message}` +
      (markerError ? '. Nothing says it has run, so the next scan runs it again.' : '')
    );
  }
  if (markerError) {
    logger.warn(
      `unseen gaps (${library}): ${marker} could not be written (${markerError}), so only the database says the ` +
      'step has run: a rebuilt database runs it again'
    );
  } else {
    try {
      await fs.writeFile(marker, markerBody(summary), 'utf8');
    } catch (err) {
      // The marker is there from before the run; only its counts are missing.
      logger.warn(`unseen gaps (${library}): what the step did could not be added to ${marker}: ${err.code || err.message}`);
    }
  }
  return summary;
}

/**
 * The movie half: every folder the last scan published without a video, that
 * holds none now and has no gap record, starts its gap at this scan.
 *
 * A folder its row published a video for is left to its own scan, which knows
 * the files that went. One that holds a video now is left to it as well.
 *
 * @param {Object} params
 * @param {string} params.moviesDir - the movie library's directory
 * @param {Array<{name: string, urls?: Object}>} params.movies - the rows as
 *        the last scan left them (getExistingMovies), read before this scan
 *        writes any
 * @returns {Promise<{at: string, recorded: number, failed: number, skipped: number}|null>}
 */
export function recordUnseenMovieGapsOnce({ moviesDir, movies }) {
  return oncePerLibrary({
    libraryDir: moviesDir,
    library: 'movies',
    step: UNSEEN_MOVIE_GAPS_STEP,
    unit: 'movie folder(s)',
    rows: () => movies,
    run: async (rows, now, folders) => {
      const recorded = [];
      const failed = [];
      const skipped = [];
      for (const movie of rows) {
        const published = publishedVideoPrints(movie.urls?.sources, Boolean(movie.urls?.mp4));
        if (!Array.isArray(published) || published.length > 0) continue;
        if (!folders.has(movie.name)) {
          skipped.push(`${movie.name} (its folder is not there)`);
          continue;
        }
        try {
          const dir = join(moviesDir, movie.name);
          if ((await fs.readdir(dir)).some(isVideoFile)) continue;
          const outcome = await recordUnseenGap({ dir, now });
          if (outcome === 'recorded') recorded.push(movie.name);
          else if (outcome === 'failed') failed.push(movie.name);
          else if (outcome === 'no-sidecar') skipped.push(`${movie.name} (no sidecar that can be read)`);
        } catch (err) {
          skipped.push(`${movie.name} (${err.code || err.message})`);
        }
      }
      return { recorded, failed, skipped };
    },
  });
}

/** Whether a show's folder holds a video file, in the folder or one level down (its season folders). */
async function showFolderHoldsVideo(dir) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (entry.isFile() && isVideoFile(entry.name)) return true;
    if (entry.isDirectory() && (await fs.readdir(join(dir, entry.name))).some(isVideoFile)) return true;
  }
  return false;
}

/**
 * The episode half: every episode a show's sidecar knows, that the show's row
 * does not publish and that has no gap record, starts its gap at this scan.
 *
 * The row is the last scan's account of which episodes the show holds. An
 * episode whose file landed since that scan is given a record too, and the
 * next scan that processes the show ends it without an arrival: the file
 * landed before the gap began (isVideoArrival). The same holds for a file
 * that is in the show's folder where the scan does not publish it, for as
 * long as the file itself is not moved.
 *
 * Two kinds of show are left as they are, because their row does not say
 * which episodes they lack: one whose row cannot name its episodes
 * (publishedOf answers null), and one whose row publishes no episode at all
 * while its folder holds a video (files outside a season folder, a row that
 * could not be read back). Every episode such a show has would be taken for
 * one it lacks.
 *
 * @param {Object} params
 * @param {string} params.tvDir - the TV library's directory
 * @param {(show: Object) => (Map<string, unknown>|null)} params.publishedOf
 *        The tv scanner's publishedEpisodeVideos, passed in because the
 *        scanner imports this module.
 * @returns {Promise<{at: string, recorded: number, failed: number, skipped: number}|null>}
 */
export function recordUnseenEpisodeGapsOnce({ tvDir, publishedOf }) {
  return oncePerLibrary({
    libraryDir: tvDir,
    library: 'tv',
    step: UNSEEN_EPISODE_GAPS_STEP,
    unit: 'episode(s)',
    rows: getExistingTVShows,
    run: async (shows, now, folders) => {
      const recorded = [];
      const failed = [];
      const skipped = [];
      for (const show of shows) {
        if (!folders.has(show.name)) {
          skipped.push(`${show.name} (its folder is not there)`);
          continue;
        }
        try {
          const dir = join(tvDir, show.name);
          const published = publishedOf(show);
          if (!published) {
            skipped.push(`${show.name} (its row cannot say which episodes it holds)`);
            continue;
          }
          if (published.size === 0 && (await showFolderHoldsVideo(dir))) {
            skipped.push(`${show.name} (its row publishes none of the videos its folder holds)`);
            continue;
          }
          const outcome = await recordUnseenEpisodeGaps({ dir, published, now });
          if (!outcome) {
            skipped.push(`${show.name} (no sidecar that can be read)`);
            continue;
          }
          for (const key of outcome.recorded) recorded.push(`${show.name} ${key}`);
          for (const key of outcome.failed) failed.push(`${show.name} ${key}`);
        } catch (err) {
          skipped.push(`${show.name} (${err.code || err.message})`);
        }
      }
      return { recorded, failed, skipped };
    },
  });
}
