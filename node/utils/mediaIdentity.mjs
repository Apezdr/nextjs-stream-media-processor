// utils/mediaIdentity.mjs
//
// Stable identity for a piece of content — the key watch history joins on.
//
// The design has exactly two constraints, and they rule out everything else:
//
//   1. It must survive a database refresh. An infra event must never orphan a
//      user's progress, so SQLite cannot be the source of truth.
//   2. It must not depend on a service the operator may not have configured.
//      tmdb.config is optional, so TMDB cannot be the anchor.
//
// What is left is the media volume itself — the only store whose loss is
// unrecoverable anyway, and the one this repo already uses for per-title state
// (.info, tmdb.config, metadata.json).
//
// So the id is DERIVED from the library-relative folder path, then PERSISTED to
// a sidecar beside the media. Derivation makes it self-healing: delete the
// sidecar and it comes back identical. Persistence makes it rename-proof: the
// sidecar moves with the folder, so a rename does not repoint identity the way
// pure path-derivation would.
//
//   | Change                                   | Survives |
//   |------------------------------------------|----------|
//   | Remux .mkv -> .mp4, re-encode in place   | yes — identity is folder-level
//   | Add / remove a container                 | yes
//   | Episode file rename                      | yes — episode id is showId + s##e##
//   | DB drop / rebuild / refresh              | yes — sidecars are read back
//   | Folder rename                            | yes — the sidecar travels with it
//   | Sidecar deleted, folder unchanged        | yes — re-derives identically
//   | Sidecar deleted AND folder renamed       | NO  — the one accepted gap
//   | TMDB re-points, or was never configured  | yes — no TMDB dependency
//
// The folder is the unit of content, so a Theatrical cut and a Director's cut
// in separate folders correctly keep separate resume positions.
//
// The same sidecar is also the durable answer to "when did this enter the
// library": `firstSeen` for the folder, plus an `episodes` map (s##e## ->
// timestamp) for a show, because episodes have no sidecar of their own. Both are
// published as mediaIdentity.firstSeen and both follow the primarySource rule —
// SEEDED ONCE, NEVER RECOMPUTED. That is the entire point: a file's mtime moves
// on a quality upgrade and is preserved-old on many downloads, so it cannot rank
// "recently added". A date pinned at first sight, and immune to everything that
// later happens to the file, can.
//
// One thing does move it: an ARRIVAL. A movie folder (or an episode) that held
// no video for longer than the grace period, and then holds a video it did not
// hold before, has arrived again, and is dated the scan that finds the video.
// Without this a folder whose only file was deleted the day it came kept that
// day's date when the real file landed six weeks later. The sidecar records
// the gap while it lasts (`videoGone` for a movie folder, `episodesGone` per
// episode: when the video was first found missing, and the name and size of
// each file that went), which is how a return is told from an arrival.
//
// The date moves on evidence and on nothing less. A gap is recorded only by
// the scan that sees it start, from the files the row published the scan
// before; a record is trusted only while that row agrees with it; the gap is
// measured to the moment the new file landed on disk, not to the scan that
// found it; and it ends in an arrival only when the row agrees the folder was
// empty. So a gap no scan saw the start of, a sidecar restored from a backup,
// a rebuilt database and a processor that was down while a file was swapped
// all leave the date where it was.
//
// One kind of gap nobody saw start is recorded all the same, once per
// library: a title that is without a video and without a record at the scan
// that runs the unseen-gaps step (media-scanner/domain/unseen-gaps.mjs) has
// its gap started at that scan, with nothing lost. Without that, the titles
// the rule was written for would never have a record in a library that is
// older than the rule. Nothing says which file went from such a title, so
// the same file copied back to it after the grace period is an arrival too.
//
// A movie whose date an arrival moved states the date it replaced in its
// sidecar (`arrivalReplaced`) and publishes it beside the new one
// (mediaIdentity.replacedFirstSeen), from the scan that moved it until the
// folder is next found without a video, so a consumer can tell a date this
// processor has just moved from one it merely holds.
//
//   | Change                                   | firstSeen |
//   |------------------------------------------|-----------|
//   | File replaced / upgraded / re-encoded    | unchanged (a swap is shorter than the grace period)
//   | Episode file renamed                     | unchanged — keyed by coordinate
//   | New episode added to an existing show    | new key dated now; siblings and show unchanged
//   | Video gone, a DIFFERENT file after the grace period | dated the scan that finds it (old date kept in previousFirstSeen / episodesReplaced)
//   | New folder with no video, its first video after the grace period | dated the scan that finds it
//   | Video gone, the SAME file back (same size; a mount that returned, a restore) | unchanged, however long it was gone
//   | Video gone and back within the grace period, however late a scan finds it | unchanged
//   | A gap no scan saw the start of           | unchanged (except the gaps the unseen-gaps step starts, once per library)
//   | Sidecar deleted                          | restored from the SQLite-cached date (firstSeenHint)
//   | Sidecar unwritable / unreadable          | published as null, never a per-pass "now"

import { promises as fs } from 'fs';
import { join } from 'path';
import { createHash } from 'crypto';
import { createCategoryLogger } from '../lib/logger.mjs';

const logger = createCategoryLogger('media-identity');

export const IDENTITY_SIDECAR = '.mediaid.json';
export const IDENTITY_SIDECAR_VERSION = 1;
export const IDENTITY_PREFIX = 'mid:';

/** How long a folder or an episode must have held no video before a new file is an arrival. */
export const VIDEO_RETURN_GRACE_HOURS_DEFAULT = 24;

let warnedGraceValue = null;

/**
 * The grace period, in milliseconds (VIDEO_RETURN_GRACE_HOURS, default 24).
 *
 * It has to outlast a library manager's upgrade, which deletes the old file
 * before the new one is in place: 11 minutes for an 89 GB remux on the host
 * this was measured on. Shorter than that and every upgrade a scan catches
 * mid-swap is an arrival.
 *
 * @param {Object} [env]
 * @returns {number}
 */
export function videoReturnGraceMs(env = process.env) {
  const raw = env.VIDEO_RETURN_GRACE_HOURS;
  const fallback = VIDEO_RETURN_GRACE_HOURS_DEFAULT * 60 * 60 * 1000;
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const hours = Number(raw);
  if (!Number.isFinite(hours) || hours < 0) {
    if (warnedGraceValue !== raw) {
      warnedGraceValue = raw;
      logger.warn(
        `VIDEO_RETURN_GRACE_HOURS=${JSON.stringify(raw)} is not a number of hours; ` +
        `using ${VIDEO_RETURN_GRACE_HOURS_DEFAULT}`
      );
    }
    return fallback;
  }
  return hours * 60 * 60 * 1000;
}

/**
 * Derive the id for a library-relative path.
 *
 * Separators are normalised to '/' so a Windows scanner and a Linux scanner
 * derive the SAME id for the same title — this repo runs on both, and an id
 * that differed by platform would fork watch history on a host migration.
 *
 * @param {string} libraryRelativePath - e.g. 'movies/Dune (2021)' or 'tv/Breaking Bad'
 * @returns {string} 'mid:' + 16 hex chars
 */
export function deriveMediaId(libraryRelativePath) {
  const normalized = String(libraryRelativePath).replace(/\\/g, '/').replace(/\/+$/, '');
  const digest = createHash('sha256').update(normalized, 'utf8').digest('hex');
  return `${IDENTITY_PREFIX}${digest.slice(0, 16)}`;
}

/**
 * Episode id: the show's id plus the season/episode coordinate.
 *
 * Deliberately NOT derived from the episode's filename — filenames change on
 * remux and re-release, and an episode's identity should not.
 *
 * @param {string} showId - The show folder's media id
 * @param {string|number} season
 * @param {string|number} episode
 * @returns {string} e.g. 'mid:3e88b1049fc7a2d1:s01e03'
 */
export function episodeMediaId(showId, season, episode) {
  const ss = String(parseInt(season, 10)).padStart(2, '0');
  const ee = String(parseInt(episode, 10)).padStart(2, '0');
  return `${showId}:s${ss}e${ee}`;
}

/**
 * Recover the on-disk basename from a published media URL.
 *
 * Used to seed primarySource from a row's already-stored URL, so a title keeps
 * publishing the same file it published before this ran. Round-trips exactly:
 * the URLs are built with encodeURIComponent over the basename, so decoding the
 * last path segment returns the original name.
 *
 * @param {string|null|undefined} url
 * @returns {string|null}
 */
export function filenameFromUrl(url) {
  if (typeof url !== 'string' || !url) return null;
  const withoutQuery = url.split('?')[0];
  const segment = withoutQuery.split('/').pop();
  if (!segment) return null;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function isValidSidecar(data) {
  return (
    data &&
    typeof data === 'object' &&
    data.v === IDENTITY_SIDECAR_VERSION &&
    typeof data.id === 'string' &&
    data.id.startsWith(IDENTITY_PREFIX)
  );
}

/**
 * Read the identity sidecar from a media folder.
 *
 * @param {string} dir - Absolute path to the movie or show folder
 * @returns {Promise<{data: object|null, unreadable: boolean}>}
 *   `unreadable` distinguishes "no sidecar yet" (normal, we write one) from
 *   "a sidecar exists but we cannot trust it" (we must NOT overwrite it).
 */
export async function readIdentitySidecar(dir) {
  const path = join(dir, IDENTITY_SIDECAR);
  let raw;
  try {
    raw = await fs.readFile(path, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { data: null, unreadable: false };
    logger.warn(`identity sidecar unreadable at ${path}: ${err.code || err.message}`);
    return { data: null, unreadable: true };
  }

  try {
    const data = JSON.parse(raw);
    if (!isValidSidecar(data)) {
      logger.warn(
        `identity sidecar unreadable at ${path}: unexpected shape or version (v=${data?.v})`
      );
      return { data: null, unreadable: true };
    }
    return { data, unreadable: false };
  } catch (err) {
    logger.warn(`identity sidecar unreadable at ${path}: ${err.message}`);
    return { data: null, unreadable: true };
  }
}

/**
 * Write the identity sidecar. Best-effort by design.
 *
 * A read-only or failing media volume must not fail a scan — the derived id is
 * still correct for an unrenamed folder, so we log and carry on rather than
 * making identity depend on write access.
 *
 * @returns {Promise<boolean>} whether the write landed
 */
async function writeIdentitySidecar(dir, data) {
  const path = join(dir, IDENTITY_SIDECAR);
  try {
    await fs.writeFile(path, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    return true;
  } catch (err) {
    logger.warn(`identity sidecar write failed at ${path}: ${err.code || err.message}`);
    return false;
  }
}

/**
 * Resolve the identity of a media folder, establishing it if absent.
 *
 * @param {Object} params
 * @param {string} params.dir                   - Absolute folder path
 * @param {string} params.libraryRelativePath   - e.g. 'movies/Dune (2021)'
 * @param {string|null} [params.primarySourceHint]
 *        Filename to record as the primary source when establishing identity.
 *        Seeded from the row's ALREADY-STORED url so existing titles keep
 *        publishing the same URL — see the note below.
 * @param {string|null} [params.firstSeenHint]
 *        A previously published first-seen timestamp (the SQLite cache of this
 *        sidecar). Used ONLY when a sidecar has to be established or is missing
 *        its firstSeen, so a deleted sidecar self-heals to the date consumers
 *        already hold instead of re-dating the title to "now".
 * @param {string[]|null} [params.videoFiles]
 *        Basenames of the video files in the folder now, for a folder that is
 *        ONE title (a movie). Null means the caller did not look (a show
 *        folder, whose videos are tracked per episode): the gap record is then
 *        left exactly as it is.
 * @param {{videos: Array<{name: string, size: number}>|null}|null} [params.lastPublished]
 *        What the folder's row published before this scan: the name and size
 *        of each video (publishedVideoPrints), [] when it published none, null
 *        when it published some whose size is not on record. Null (the
 *        default) when the folder has no row. The gap is only ever started,
 *        and only ever ended in an arrival, on what the last scan published:
 *        see videoPresenceChange.
 * @param {number} [params.graceMs] - see videoReturnGraceMs
 * @param {string} [params.now] - ISO timestamp (injectable for tests)
 * @returns {Promise<{id: string, firstSeen: string, durableFirstSeen: string|null,
 *                    replacedFirstSeen: string|null,
 *                    primarySource: string|null, episodes: Object<string,string>,
 *                    episodesGone: Object<string,{since: string, lost: Array}>,
 *                    arrived: boolean,
 *                    origin: 'sidecar'|'established'|'derived-unwritable'}>}
 *   `durableFirstSeen` is the first-seen timestamp ONLY when it is known to be
 *   on disk. It is what gets PUBLISHED: the value is folded into the metadata
 *   hash, so a per-pass `now` from a folder whose sidecar cannot be written
 *   would move that hash on every rebuild. Stable null beats a flapping date.
 *   `replacedFirstSeen` is the date the folder's last arrival replaced, for a
 *   movie folder that holds a video and has not been found without one since
 *   (the sidecar's `arrivalReplaced`, as it is on disk); null otherwise. It
 *   is published beside firstSeen, and it is how a consumer tells a date the
 *   processor has just MOVED from one it merely holds: a consumer that keeps
 *   an earlier date of its own must not take a later firstSeen without it.
 *   Two things about where it lives:
 *    - it is in the sidecar, written in the same write as the moved date, so
 *      a scan that fails between that write and saving the row does not lose
 *      it: the next scan reads it back;
 *    - it is not `previousFirstSeen`, which is a record that never ends. The
 *      statement ends the first time the folder is found without a video. One
 *      that outlived its gap would hand an old arrival to whatever later swap
 *      a consumer happened to see the folder empty in.
 *   `episodes` is the per-episode first-seen map (see episodeSeenKey) and
 *   `episodesGone` the episodes it knows that hold no video (recordEpisodeChanges).
 *   `arrived` is true when this call moved firstSeen because a video arrived.
 */
export async function resolveMediaIdentity({
  dir,
  libraryRelativePath,
  primarySourceHint = null,
  firstSeenHint = null,
  videoFiles = null,
  lastPublished = null,
  graceMs = videoReturnGraceMs(),
  now = new Date().toISOString(),
}) {
  const derivedId = deriveMediaId(libraryRelativePath);
  const { data, unreadable } = await readIdentitySidecar(dir);
  const seededFirstSeen = isIsoTimestamp(firstSeenHint) ? firstSeenHint : now;

  if (data) {
    // Honour the stored id. This is what makes a rename survivable, and it is
    // why the id is NEVER recomputed once written.
    //
    // primarySource is only filled in when it is missing — the plan's rule is
    // "seeded once, never recomputed". Rewriting it whenever the priority order
    // would pick differently is exactly how a title's published URL, and with
    // it the legacy watch-history key, would drift. firstSeen follows the same
    // rule: backfilled once when absent, and moved afterwards only by an
    // arrival (see the table at the top of this file).
    const needsPrimarySource = !data.primarySource && primarySourceHint;
    const needsFirstSeen = !isIsoTimestamp(data.firstSeen);
    const presence = await videoPresenceChange({
      dir,
      data,
      videoFiles,
      lastPublished,
      rowFirstSeen: firstSeenHint,
      graceMs,
      now,
    });

    if (needsPrimarySource || needsFirstSeen || presence) {
      const updated = {
        ...data,
        ...(needsPrimarySource ? { primarySource: primarySourceHint } : {}),
        ...(needsFirstSeen ? { firstSeen: seededFirstSeen } : {}),
      };
      if (presence) {
        if (presence.startGap) updated.videoGone = presence.startGap;
        if (presence.endGap) delete updated.videoGone;
        if (presence.endArrival) delete updated.arrivalReplaced;
        if (presence.arrived) {
          // The moved date, the record of the one it replaced, and the
          // statement that it was moved go to disk in this one write.
          if (isIsoTimestamp(data.firstSeen)) {
            updated.previousFirstSeen = [...isoListOf(data.previousFirstSeen), data.firstSeen];
            updated.arrivalReplaced = data.firstSeen;
          } else {
            delete updated.arrivalReplaced;
          }
          updated.firstSeen = now;
        }
      }
      const wrote = await writeIdentitySidecar(dir, updated);
      // What is on disk now. A write that did not land leaves the old date
      // there, and that is the one to publish. An arrival whose write did not
      // land is not made later: the row saved by this scan holds the video,
      // so the next scan that reads the folder finds the gap record not
      // agreed with and ends it (videoPresenceChange). The date stays put.
      const onDisk = wrote ? updated : data;
      const firstSeenOnDisk = wrote ? updated.firstSeen : needsFirstSeen ? null : data.firstSeen;
      const arrived = Boolean(presence?.arrived && wrote);
      // A statement this scan ended is not published even if the write that
      // ends it did not land; nor is one beside an arrival that did not land.
      const statementEnded = Boolean(presence?.endArrival || (presence?.arrived && !wrote));
      if (arrived) {
        logger.info(
          `identity: a video arrived in ${data.derivedFrom ?? dir}, which held none since ` +
          `${data.videoGone.since}; first seen ${data.firstSeen ?? 'unset'} -> ${now}`
        );
      }
      return {
        id: updated.id,
        firstSeen: firstSeenOnDisk ?? updated.firstSeen,
        durableFirstSeen: firstSeenOnDisk,
        replacedFirstSeen: statementEnded ? null : arrivalReplacedOf(onDisk, videoFiles),
        primarySource: updated.primarySource ?? null,
        episodes: episodeSeenMapOf(updated),
        episodesGone: episodeGoneMapOf(updated),
        arrived,
        origin: 'sidecar',
      };
    }

    return {
      id: data.id,
      firstSeen: data.firstSeen,
      durableFirstSeen: data.firstSeen,
      replacedFirstSeen: arrivalReplacedOf(data, videoFiles),
      primarySource: data.primarySource ?? null,
      episodes: episodeSeenMapOf(data),
      episodesGone: episodeGoneMapOf(data),
      arrived: false,
      origin: 'sidecar',
    };
  }

  // A sidecar that exists but cannot be trusted is NOT overwritten — the file
  // may be recoverable, and clobbering it would destroy the only durable copy
  // of an id that watch history depends on. Derive for this pass instead.
  if (unreadable) {
    return {
      id: derivedId,
      firstSeen: now,
      durableFirstSeen: null,
      replacedFirstSeen: null,
      primarySource: primarySourceHint,
      episodes: {},
      episodesGone: {},
      arrived: false,
      origin: 'derived-unwritable',
    };
  }

  // A folder met without a video starts its gap here when what went is known:
  // nothing, for a folder with no row (it is new, a placeholder), or the files
  // its row published (its sidecar was deleted). A folder whose row was
  // already without a video has a gap this scan did not see the start of.
  const freshGap =
    Array.isArray(videoFiles) && videoFiles.length === 0
      ? gapStartOf(lastPublished, now, { firstSight: lastPublished === null })
      : null;
  const fresh = {
    v: IDENTITY_SIDECAR_VERSION,
    id: derivedId,
    derivedFrom: String(libraryRelativePath).replace(/\\/g, '/'),
    primarySource: primarySourceHint,
    firstSeen: seededFirstSeen,
    previousIds: [],
    ...(freshGap ? { videoGone: freshGap } : {}),
  };

  const wrote = await writeIdentitySidecar(dir, fresh);
  if (wrote) {
    logger.info(`identity established for ${fresh.derivedFrom}: ${derivedId}`);
  }

  return {
    id: derivedId,
    firstSeen: seededFirstSeen,
    durableFirstSeen: wrote ? seededFirstSeen : null,
    replacedFirstSeen: null,
    primarySource: primarySourceHint,
    episodes: {},
    episodesGone: {},
    arrived: false,
    origin: wrote ? 'established' : 'derived-unwritable',
  };
}

function isIsoTimestamp(value) {
  return typeof value === 'string' && value.length > 0 && !Number.isNaN(Date.parse(value));
}

function isoListOf(value) {
  return Array.isArray(value) ? value.filter(isIsoTimestamp) : [];
}

/**
 * The name and size of each video in a list, which is what tells one file from
 * another: a library manager may give every release of a title the same name,
 * and two encodes do not share a size. Entries without both are dropped.
 *
 * @param {Array<{name?: string, filename?: string, size?: number}>} videos
 * @returns {Array<{name: string, size: number}>}
 */
export function videoPrintsOf(videos) {
  if (!Array.isArray(videos)) return [];
  const prints = [];
  for (const video of videos) {
    const name = video?.name ?? video?.filename;
    if (typeof name !== 'string' || name === '' || !Number.isFinite(video?.size)) continue;
    prints.push({ name, size: video.size });
  }
  return prints;
}

/**
 * What a row published for one title, as the prints a gap record keeps.
 *
 * @param {Array<{filename?: string, size?: number}>|undefined} sources - the row's sources
 * @param {boolean} publishedAny - whether the row published a video at all
 * @returns {Array<{name: string, size: number}>|null} the print of every
 *   video; [] when it published none; null when it published a video whose
 *   name or size is not on record, which is not enough to tell it from
 *   another when it comes back.
 */
export function publishedVideoPrints(sources, publishedAny = false) {
  const list = Array.isArray(sources) ? sources : [];
  if (list.length === 0) return publishedAny ? null : [];
  const prints = videoPrintsOf(list);
  return prints.length === list.length ? prints : null;
}

/** A stored gap record, or null when there is none or it cannot be read. */
function goneRecordOf(value) {
  if (!value || typeof value !== 'object' || !isIsoTimestamp(value.since)) return null;
  return { since: value.since, lost: videoPrintsOf(value.lost) };
}

/**
 * The date a movie folder's last arrival replaced, as its sidecar states it,
 * or null: the folder holds no video now (or is not one the caller looked
 * into), the sidecar makes no such statement, or the statement is not earlier
 * than the date it sits beside and so cannot be what that date replaced.
 *
 * @param {Object} data - the sidecar as it is on disk
 * @param {string[]|null} videoFiles - the folder's video files now
 * @returns {string|null}
 */
function arrivalReplacedOf(data, videoFiles) {
  if (!Array.isArray(videoFiles) || videoFiles.length === 0) return null;
  const replaced = data?.arrivalReplaced;
  if (!isIsoTimestamp(replaced) || !isIsoTimestamp(data.firstSeen)) return null;
  return Date.parse(replaced) < Date.parse(data.firstSeen) ? replaced : null;
}

/**
 * The record that starts a gap, or null when this scan cannot start one.
 *
 * A gap is started only when what went is KNOWN: the files the last scan
 * published, each with a name and a size. That is what later tells the same
 * file coming back from a different one arriving, so a gap whose start was not
 * seen (the row was already without a video, or there is no row to say) is
 * not recorded, and the video that ends it moves nothing. The gap that
 * starts here with nothing lost is a folder's first sight: a new folder with
 * no video in it yet. (The unseen-gaps step starts gaps with nothing lost
 * too, once per library, and not through this function.)
 *
 * @param {{videos: Array|null}|null} lastPublished
 * @param {string} now
 * @param {{firstSight?: boolean}} [options]
 */
function gapStartOf(lastPublished, now, { firstSight = false } = {}) {
  const lost = lastPublished ? lastPublished.videos : null;
  if (Array.isArray(lost) && lost.length > 0) return { since: now, lost: videoPrintsOf(lost) };
  return firstSight ? { since: now, lost: [] } : null;
}

/**
 * Whether the videos found where there were none are an ARRIVAL: the gap
 * outlasted the grace period and none of the files is one that went missing.
 *
 * The gap runs from the scan that found the folder empty to the moment the
 * first of the files there now LANDED (`landedAt`, the file's change time:
 * a copy, a move and a hard link all set it, and nothing a download preserves
 * can). Not to the scan that found the file: a processor that was down for
 * two days after it caught an upgrade mid-swap would otherwise measure a
 * two-day gap around an eleven-minute one. It also means a file that was
 * already there before the gap began (another disk mounted in its place) is
 * never an arrival. A file with no landing time is taken to have landed now.
 *
 * The same file back is a return, however long it was away: a mount that came
 * back, a restore from backup. Dating those "now" would put every title on a
 * disk that was offline for two days at the top of Recently Added. "The same
 * file" is one of the same SIZE, whatever it is called now: two encodes do
 * not share a byte count, and a restore or a library manager may rename. A
 * file whose size could not be read may be one of the lost ones, so it is
 * never an arrival, whatever the record lost: the date moves on evidence, not
 * on the lack of it.
 *
 * @param {{since: string, lost: Array<{name: string, size: number}>}|null} gone
 * @param {Array<{name: string, size: number|null, landedAt?: number}>} videos
 *        The videos there now; `landedAt` in ms since the epoch.
 * @param {Object} when
 * @param {string} when.now - ISO timestamp
 * @param {number} when.graceMs
 * @returns {boolean}
 */
export function isVideoArrival(gone, videos, { now, graceMs }) {
  const record = goneRecordOf(gone);
  if (!record || !Array.isArray(videos) || videos.length === 0) return false;
  let endedAt = Date.parse(now);
  for (const video of videos) {
    if (Number.isFinite(video?.landedAt)) endedAt = Math.min(endedAt, video.landedAt);
  }
  const goneFor = endedAt - Date.parse(record.since);
  if (Number.isNaN(goneFor) || goneFor < graceMs) return false;
  // Before anything the record lost is looked at: a file that could not be
  // read has no size and no landing time, and a record that lost nothing
  // would otherwise take it for an arrival dated this scan.
  if (videos.some(video => !Number.isFinite(video?.size))) return false;
  return !videos.some(video => record.lost.some(lost => lost.size === video.size));
}

/**
 * What this scan's video files do to a movie folder's gap record.
 *
 * The record is trusted only as far as the row agrees with it. The row is
 * what the LAST scan published, and it is checked at both ends of a gap and
 * at every scan in between:
 *
 *  - a folder found without a video whose row published one starts its gap at
 *    this scan, from the row's prints (gapStartOf). A record already in the
 *    sidecar is not this gap's, whatever it says: the row published a video
 *    after it was written (a sidecar restored from a backup, or a gap whose
 *    end could not be written), so it is replaced, or dropped when this scan
 *    cannot start one. Kept, its old start would turn the next upgrade a scan
 *    caught mid-swap into an arrival;
 *  - a folder found without a video whose row published none is in the gap
 *    its record describes, and the record stands;
 *  - a folder with no row has nothing to vouch for a record that names files
 *    (the database was rebuilt), and loses it. A record with nothing lost
 *    stands: no row is needed to say what it lost. A new folder gets one at
 *    first sight, and it is what is left when that first scan failed before
 *    it saved the row (the unseen-gaps step writes such records too, once
 *    per library);
 *  - the gap ends in an arrival only when the row published none (and see
 *    isVideoArrival). A record beside a row that published a video is ended
 *    and moves nothing.
 *
 * A video that cannot be read (its size, when it landed) ends the gap without
 * an arrival. Keeping the record instead would date the arrival at whichever
 * later scan next read the folder, which is not when the title arrived.
 *
 * The sidecar's statement that its date was moved (`arrivalReplaced`, see
 * resolveMediaIdentity) ends with the next gap. It is dropped by the scan
 * that finds the folder without a video, whether or not that scan can start a
 * gap record, and by a gap that ends without an arrival. If the write that
 * drops it does not land, the next scan with a video drops it instead: a
 * statement beside a row that was saved without a video is older than the
 * gap that row recorded, with one exception. A row that still carries exactly
 * the date the statement says was replaced belongs to an arrival whose scan
 * failed before it saved the row, and there the statement stands.
 *
 * @param {Object} params
 * @param {string|null} params.rowFirstSeen - the date the row carries
 * @returns {Promise<null|{startGap?: Object, endGap?: boolean, arrived?: boolean,
 *   endArrival?: boolean}>} null when nothing changes; otherwise the gap record
 *   to store or that the stored one goes, whether the folder's date moves, and
 *   whether the statement about its last arrival ends.
 */
async function videoPresenceChange({ dir, data, videoFiles, lastPublished, rowFirstSeen, graceMs, now }) {
  if (!Array.isArray(videoFiles)) return null;
  const gone = goneRecordOf(data.videoGone);
  const hasRecord = data.videoGone !== undefined;
  const statesArrival = data.arrivalReplaced !== undefined;
  const rowWasEmpty = Array.isArray(lastPublished?.videos) && lastPublished.videos.length === 0;

  if (videoFiles.length === 0) {
    const firstSightRecord = Boolean(gone) && gone.lost.length === 0 && lastPublished === null;
    if (gone && (rowWasEmpty || firstSightRecord)) return statesArrival ? { endArrival: true } : null;
    const startGap = gapStartOf(lastPublished, now);
    if (!startGap && !hasRecord && !statesArrival) return null;
    return { ...(startGap ? { startGap } : { endGap: hasRecord }), endArrival: statesArrival };
  }

  if (!gone) {
    const staleStatement = statesArrival && rowWasEmpty && rowFirstSeen !== data.arrivalReplaced;
    // A record that cannot be read says nothing; drop it so it is not read again.
    if (!hasRecord && !staleStatement) return null;
    return { endGap: hasRecord, endArrival: staleStatement };
  }

  if (!rowWasEmpty) return { endGap: true };

  const videos = [];
  let readable = true;
  for (const name of videoFiles) {
    try {
      const stat = await fs.stat(join(dir, name));
      videos.push({ name, size: stat.size, landedAt: stat.ctimeMs });
    } catch (err) {
      readable = false;
      logger.warn(`identity: could not read ${join(dir, name)}: ${err.code || err.message}`);
    }
  }
  const arrived = readable && isVideoArrival(gone, videos, { now, graceMs });
  if (!arrived) {
    // Said once, when a gap long enough to have been an arrival ends without
    // one, so "why was this title not re-dated" has an answer in the log.
    const goneForMs = Date.parse(now) - Date.parse(gone.since);
    if (goneForMs >= graceMs) {
      logger.info(
        `identity: ${data.derivedFrom ?? dir} holds a video again, ${(goneForMs / 3600000).toFixed(1)} h after ` +
        `it was found without one, and keeps its date: ` +
        (readable
          ? 'a file there is one that went, or landed within the grace period'
          : 'a file there could not be read')
      );
    }
  }
  return { endGap: true, arrived, endArrival: !arrived && statesArrival };
}

/**
 * Move a folder's pinned primary source.
 *
 * The one exception to "seeded once, never recomputed": when the library
 * manager tracks a different file than the pin, the pin follows it. Otherwise a
 * manager outage would hand the title back to the leftover the pin still names,
 * and its URL would flip between the two files.
 *
 * @param {Object} params
 * @param {string} params.dir           absolute folder path
 * @param {string} params.primarySource filename the sidecar should name
 * @returns {Promise<boolean>} whether the sidecar now names primarySource
 */
export async function setPrimarySource({ dir, primarySource }) {
  if (!primarySource) return false;
  const { data } = await readIdentitySidecar(dir);
  if (!data) return false;
  if (data.primarySource === primarySource) return true;
  const wrote = await writeIdentitySidecar(dir, { ...data, primarySource });
  if (wrote) {
    logger.info(
      `identity primary source moved for ${data.derivedFrom ?? dir}: ` +
      `${data.primarySource ?? 'none'} -> ${primarySource}`
    );
  }
  return wrote;
}

function episodeSeenMapOf(data) {
  const map = data?.episodes;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return {};
  return Object.fromEntries(Object.entries(map).filter(([, v]) => isIsoTimestamp(v)));
}

/**
 * Key of one episode inside a show sidecar's `episodes` first-seen map.
 *
 * The same coordinate the episode id uses, so the map and the id can never
 * disagree about which episode they describe.
 *
 * @returns {string} e.g. 's01e03'
 */
export function episodeSeenKey(season, episode) {
  const ss = String(parseInt(season, 10)).padStart(2, '0');
  const ee = String(parseInt(episode, 10)).padStart(2, '0');
  return `s${ss}e${ee}`;
}

/**
 * Persist newly observed episodes into a show sidecar's first-seen map.
 *
 * Episodes have no sidecar of their own, so "when did this episode enter the
 * library" lives beside the show's identity. Same discipline as primarySource:
 * SEEDED ONCE, NEVER RECOMPUTED — an existing key is never overwritten here,
 * and a key is never removed. (An episode that was gone and has ARRIVED again
 * is re-dated through recordEpisodeChanges, which this is the adding half of.)
 *
 * @param {Object} params
 * @param {string} params.dir - Absolute show folder path
 * @param {Object<string,string>} params.added - key (episodeSeenKey) -> ISO timestamp
 * @returns {Promise<boolean>} whether every added key is now on disk
 */
export async function recordEpisodesFirstSeen({ dir, added }) {
  return recordEpisodeChanges({ dir, added });
}

function episodeGoneMapOf(data) {
  const map = data?.episodesGone;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return {};
  const records = {};
  for (const [key, value] of Object.entries(map)) {
    const record = goneRecordOf(value);
    if (record) records[key] = record;
  }
  return records;
}

// Sorted so the file is diff-stable regardless of scan concurrency order.
function sortedByKey(map) {
  return Object.fromEntries(Object.entries(map).sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * Persist what one scan learned about a show's episodes, in ONE sidecar write.
 *
 * Episodes have no sidecar of their own, so a show's sidecar carries, per
 * coordinate (episodeSeenKey):
 *
 *  - `episodes`: when the episode entered the library. A key is never removed.
 *  - `episodesGone`: the episodes in that map that hold no video, each with
 *    when it was first found missing and the files that went (name and size).
 *    This is the episode's gap record, the same one a movie folder keeps as
 *    `videoGone`; isVideoArrival reads both.
 *  - `episodesReplaced`: the date an arrival replaced, kept for the record.
 *
 * @param {Object} params
 * @param {string} params.dir - Absolute show folder path
 * @param {Object<string,string>} [params.added]
 *        New coordinates and their dates. A coordinate already in the map
 *        keeps its date.
 * @param {Object<string,string>} [params.arrived]
 *        Coordinates whose video arrived after a gap (isVideoArrival) and the
 *        date they now carry. Overwrites the date and ends the gap.
 * @param {string[]} [params.back]
 *        Coordinates whose gap ends without an arrival, the date staying as it
 *        is: the video is back, or the record is one nothing vouches for.
 * @param {Object<string,{since: string, lost: Array}>} [params.gone]
 *        Coordinates whose gap STARTS at this scan. It replaces a record
 *        already there: the caller passes a coordinate only when its row
 *        published it last scan, so a record that is there is not this gap's.
 *        A coordinate that is still in the gap it has is simply not passed.
 * @returns {Promise<boolean>} whether everything asked for is now on disk
 */
export async function recordEpisodeChanges({ dir, added = {}, arrived = {}, back = [], gone = {} }) {
  const addedEntries = Object.entries(added || {}).filter(([, v]) => isIsoTimestamp(v));
  const arrivedEntries = Object.entries(arrived || {}).filter(([, v]) => isIsoTimestamp(v));
  const goneEntries = Object.entries(gone || {})
    .map(([key, value]) => [key, goneRecordOf(value)])
    .filter(([, record]) => record);
  const backKeys = Array.isArray(back) ? back : [];
  if (addedEntries.length + arrivedEntries.length + goneEntries.length + backKeys.length === 0) return true;

  const { data } = await readIdentitySidecar(dir);
  // No trustworthy sidecar to extend (unreadable, or the establish write
  // failed). The caller must then publish null rather than an undurable date.
  if (!data) return false;

  const episodes = episodeSeenMapOf(data);
  const episodesGone = episodeGoneMapOf(data);
  const replaced = { ...(data.episodesReplaced && typeof data.episodesReplaced === 'object' ? data.episodesReplaced : {}) };
  let changed = false;

  for (const [key, value] of addedEntries) {
    if (episodes[key]) continue;
    episodes[key] = value;
    changed = true;
  }
  for (const [key, value] of arrivedEntries) {
    if (episodes[key] && episodes[key] !== value) replaced[key] = episodes[key];
    if (episodes[key] !== value) {
      episodes[key] = value;
      changed = true;
    }
    if (episodesGone[key]) {
      delete episodesGone[key];
      changed = true;
    }
  }
  for (const key of backKeys) {
    if (!episodesGone[key]) continue;
    delete episodesGone[key];
    changed = true;
  }
  for (const [key, record] of goneEntries) {
    episodesGone[key] = record;
    changed = true;
  }
  if (!changed) return true;

  const next = { ...data, episodes: sortedByKey(episodes) };
  if (Object.keys(episodesGone).length > 0) next.episodesGone = sortedByKey(episodesGone);
  else delete next.episodesGone;
  if (Object.keys(replaced).length > 0) next.episodesReplaced = sortedByKey(replaced);
  return writeIdentitySidecar(dir, next);
}

/**
 * @removeAtVersion 1.1.0 The gap records of a library from before the arrival
 * rule; delete this function, recordUnseenEpisodeGaps, the scanners'
 * domain/unseen-gaps.mjs with its two calls, and their tests when the version
 * reaches 1.1.0.
 *
 * Start the gap of a movie folder that is without a video and without a
 * record at the scan that runs the unseen-gaps step: a gap no scan saw the
 * start of, recorded all the same, once per library, by unseen-gaps.mjs.
 *
 * It starts now, with nothing lost, because nothing says when the video went
 * or which file it was. So the first video to land in the folder after the
 * grace period is an arrival whatever it is, the file that went included:
 * that is the price of recording a gap without its start, and why no scan
 * does it again after this one. A folder that has a record keeps it.
 *
 * @param {Object} params
 * @param {string} params.dir - Absolute movie folder path
 * @param {string} [params.now] - ISO timestamp (injectable for tests)
 * @returns {Promise<'recorded'|'kept'|'no-sidecar'|'failed'>} `no-sidecar`
 *   also for one that cannot be read; `failed` when the write did not land.
 */
export async function recordUnseenGap({ dir, now = new Date().toISOString() }) {
  const { data } = await readIdentitySidecar(dir);
  if (!data) return 'no-sidecar';
  if (goneRecordOf(data.videoGone)) return 'kept';
  const wrote = await writeIdentitySidecar(dir, { ...data, videoGone: { since: now, lost: [] } });
  return wrote ? 'recorded' : 'failed';
}

/**
 * @removeAtVersion 1.1.0 The episode half of recordUnseenGap; delete with it.
 *
 * The same for a show: every episode its sidecar knows, that its row does not
 * publish and that has no gap record, starts its gap now with nothing lost.
 * An episode the row publishes, and one already in a recorded gap, are left
 * as they are.
 *
 * @param {Object} params
 * @param {string} params.dir - Absolute show folder path
 * @param {{has: (key: string) => boolean}} params.published
 *        The coordinates the show's row publishes (the tv scanner's
 *        publishedEpisodeVideos). A show whose row cannot say is not passed.
 * @param {string} [params.now] - ISO timestamp (injectable for tests)
 * @returns {Promise<{recorded: string[], failed: string[]}|null>} the
 *   coordinates that now have a record they did not have, and the ones whose
 *   record could not be written (all of them or none: it is one sidecar
 *   write). Null when the show has no sidecar that can be read, so nothing
 *   says which episodes it knows.
 */
export async function recordUnseenEpisodeGaps({ dir, published, now = new Date().toISOString() }) {
  const { data } = await readIdentitySidecar(dir);
  if (!data) return null;
  const inGap = episodeGoneMapOf(data);
  const unseen = Object.keys(episodeSeenMapOf(data))
    .filter(key => !published.has(key) && !inGap[key])
    .sort();
  if (unseen.length === 0) return { recorded: [], failed: [] };
  const wrote = await recordEpisodeChanges({
    dir,
    gone: Object.fromEntries(unseen.map(key => [key, { since: now, lost: [] }])),
  });
  return wrote ? { recorded: unseen, failed: [] } : { recorded: [], failed: unseen };
}

/**
 * Re-point a folder's identity to a freshly derived id.
 *
 * Used when a folder is found carrying an id another folder already owns — the
 * usual cause is a copied folder bringing a cloned sidecar with it. The
 * displaced id is recorded in previousIds so the change is auditable and the
 * frontend can re-join history if it needs to.
 *
 * @returns {Promise<string>} the new id
 */
export async function repointMediaIdentity({ dir, libraryRelativePath, now = new Date().toISOString() }) {
  const { data } = await readIdentitySidecar(dir);
  const newId = deriveMediaId(libraryRelativePath);

  const previousIds = Array.isArray(data?.previousIds) ? [...data.previousIds] : [];
  if (data?.id && data.id !== newId && !previousIds.includes(data.id)) {
    previousIds.push(data.id);
  }

  await writeIdentitySidecar(dir, {
    v: IDENTITY_SIDECAR_VERSION,
    id: newId,
    derivedFrom: String(libraryRelativePath).replace(/\\/g, '/'),
    primarySource: data?.primarySource ?? null,
    firstSeen: data?.firstSeen ?? now,
    previousIds,
    // A repoint changes WHICH id the folder answers to, not when its episodes
    // entered the library — dropping the map here would re-date every episode.
    ...(Object.keys(episodeSeenMapOf(data)).length > 0 ? { episodes: episodeSeenMapOf(data) } : {}),
    // Nor does it change whether the folder holds a video: a gap that is
    // dropped here could never end in an arrival.
    ...(goneRecordOf(data?.videoGone) ? { videoGone: goneRecordOf(data.videoGone) } : {}),
    ...(isoListOf(data?.previousFirstSeen).length > 0 ? { previousFirstSeen: isoListOf(data.previousFirstSeen) } : {}),
    ...(isIsoTimestamp(data?.arrivalReplaced) ? { arrivalReplaced: data.arrivalReplaced } : {}),
    ...(Object.keys(episodeGoneMapOf(data)).length > 0 ? { episodesGone: episodeGoneMapOf(data) } : {}),
    ...(data?.episodesReplaced && typeof data.episodesReplaced === 'object'
      ? { episodesReplaced: data.episodesReplaced }
      : {}),
  });

  return newId;
}
