import { promises as fs } from 'fs';
import { join, normalize, extname, basename } from 'path';
import pLimit from 'p-limit';
import { createCategoryLogger } from '../../../lib/logger.mjs';
import {
  resolveMediaIdentity,
  repointMediaIdentity,
  episodeMediaId,
  episodeSeenKey,
  recordEpisodeChanges,
  isVideoArrival,
  publishedVideoPrints,
  videoReturnGraceMs,
} from '../../../utils/mediaIdentity.mjs';
import { currentPayloadSignature } from '../../../lib/payloadVersion.mjs';
import {
  fileExists,
  getStoredBlurhash,
  deriveEpisodeTitle,
  calculateDirectoryHash,
  getLastModifiedTime,
  stripVideoExtension,
  VIDEO_EXTENSIONS
} from '../../../utils/utils.mjs';
import { isVideoFile } from '../../../utils/mediaResolution.mjs';
import { buildVideoSources, publishableSources } from './video-sources.mjs';
import { syncChapterFile } from '../../../chapter-generator.mjs';
import { parseSubtitleFilename } from './subtitle-filename.mjs';
import {
  getExistingTVShows,
  getExistingTVShowHashes,
  getMissingMediaData,
  saveTVShow,
  removeTVShow,
  markMediaAsMissingData,
  clearMissingMediaData,
  RETRY_INTERVAL_HOURS,
  getEpisodeRetryRows,
  recordEpisodeAttempt,
  clearEpisodeRetry,
  clearEpisodeRetryForShow,
  getShowDetailsChecks,
  recordShowDetailsCheck,
  clearShowDetailsCheck,
  getSeasonDetailsChecks,
  recordSeasonDetailsChecks,
  clearSeasonDetailsChecks,
  recordMediaIdentity,
  createIdentityClaims
} from '../data-access/scanner-repository.mjs';
import { deleteHashesForMedia, generateTVShowHashes } from '../../../sqlite/metadataHashes.mjs';
import { getTVShowByName } from '../../../sqliteDatabase.mjs';
import { refreshMissingEpisodes, isFrozenReason } from '../../../lib/metadataGenerator.mjs';
import { refreshShowDetails } from '../../../lib/showDetailsRefresh.mjs';
import { refreshDueSeasons } from '../../../lib/seasonDetailsRefresh.mjs';
import { loadTmdbConfig, getTmdbConfigFilePath, isUpdateAllowed, hasMetadataOverrideKey } from '../../../utils/tmdbConfig.mjs';
import { resolveCooldownAction } from './cooldown-policy.mjs';
import { detectBackdropFocal } from '../../../utils/backdropFocalDetector.mjs';
import {
  iterateConventions,
  resolveImage,
  imageHashFromMtimeMs,
  imageHashesFromResolved,
  kindHasBlurhash,
} from './image-conventions.mjs';
import {
  locateCreditsSidecar,
  showCreditsNeedReread,
  episodeCreditsFileName,
  CREDITS_FILE_NAME,
} from './credits-sidecar.mjs';
import { recordUnseenEpisodeGapsOnce } from './unseen-gaps.mjs';

const logger = createCategoryLogger('tv-scanner');

// How deep `calculateDirectoryHash` recurses into each show directory.
// 2 catches "season folder added/removed" and "a file dropped at the show
// root or season root" — the cheapest depth that still detects the changes
// a sysadmin would expect to trigger a re-scan. Movie scanner uses the
// utility's default (5); TV defaults shallower because shows have far more
// nested content (per-episode subtitle files etc.) that doesn't warrant a
// scanner re-pass on its own. Override with `TV_DIR_HASH_MAX_DEPTH=N` if you
// want movie-style symmetry.
const TV_DIR_HASH_MAX_DEPTH = (() => {
  const raw = parseInt(process.env.TV_DIR_HASH_MAX_DEPTH ?? '2', 10);
  if (Number.isNaN(raw)) return 2;
  return Math.max(0, Math.min(5, raw));
})();

// How many shows one scan may ask TMDB about with nothing on disk calling for
// it (refreshDetailsIfDue). Each is due once a day and a scan runs every few
// minutes, so a small number gets through a library and no scan waits on many.
const DETAILS_REFRESHES_PER_SCAN = 5;

// The same for seasons (refreshSeasonsIfDue). Most are due every 60 days, so
// what this number sets is how soon a library gets its first pass: 700 seasons
// in under four hours of scans.
const SEASON_REFRESHES_PER_SCAN = 10;

/**
 * Process show assets (poster, logo, backdrop)
 * @param {string} showPath - Path to show directory
 * @param {string} encodedShowName - URL-encoded show name
 * @param {string} prefixPath - URL prefix path
 * @param {string} basePath - Base path for media files
 * @returns {Promise<Object>} Object containing asset URLs and flags
 */
/**
 * Discover poster / backdrop / logo for a show, build their URLs + blurhash
 * refs, and flag any that are missing OR stale (older than `tmdb.config`).
 *
 * @param {Object} opts
 * @param {string} opts.showPath
 * @param {string} opts.showName - For structured logging only
 * @param {string} opts.encodedShowName
 * @param {string} opts.prefixPath
 * @param {string} opts.basePath
 * @param {Date|null} [opts.tmdbConfigLastModified=null] - mtime of the show's
 *   tmdb.config. An image with mtime < this counts as missing (the user has
 *   edited config since we last wrote the image). Pass null when the show
 *   has no tmdb.config.
 * @param {boolean} [opts.refreshAllowed=true] - Whether a stale image can be
 *   refreshed (`isUpdateAllowed`). A frozen show's stale art is still flagged,
 *   but logged at debug: nothing acts on it, and at info a show frozen after
 *   its art was written logged the same lines every tick.
 */
async function processShowAssets({
  showPath,
  showName,
  encodedShowName,
  prefixPath,
  basePath,
  fileSet = null,
  tmdbConfigLastModified = null,
  refreshAllowed = true,
}) {
  // Per-kind outputs. The frontend reads each from its dedicated DB column
  // (poster / posterBlurhash / logo / backdrop / backdropBlurhash), so they
  // must stay as discrete fields rather than collapsing into a map. A logo
  // has no blurhash (kindHasBlurhash).
  const outputs = {
    poster:   { url: '', blurhash: '' },
    backdrop: { url: '', blurhash: '' },
    logo:     { url: '' },
  };

  // Per-kind resolveImage() results (file path + mtime + cache-bust hash). Fed
  // to the DB so *_file_path / *_hash come from the same stat that built the URL.
  const resolved = { poster: null, backdrop: null, logo: null };

  // Tracks whether any of poster / logo / backdrop are missing on disk.
  // Returned to the scanner as `missingImages` so it can apply a different
  // retry policy than the metadata-missing case (image downloads are
  // typically transient and should retry every scan tick).
  let missingImages = false;

  for (const [imageKey, convention] of iterateConventions('tv')) {
    const r = await resolveImage({ dirPath: showPath, fileSet, convention });
    if (!r) {
      missingImages = true;
      continue;
    }

    // Staleness: tmdb.config is newer than the image, meaning the user
    // edited config (or it was otherwise touched) since this image was
    // written. Flag it so the scanner gate triggers a refresh — but do NOT
    // discard the file we just resolved. Flagging for refresh and throwing
    // away the current art are separate concerns, and conflating them breaks
    // two ways:
    //   - `update_metadata: false` freezes the TMDB download that would
    //     satisfy the flag, so the image is dropped every tick forever and
    //     the show renders with no poster at all (observed on a library
    //     whose tmdb.config files were all written after the artwork).
    //   - even with updates allowed, blanking leaves the show art-less for
    //     the window between detection and a successful download.
    // The movie scanner already behaves this way: `checkTMDBImagesNeeded`
    // only *detects* staleness, and URL building is a separate pass that
    // keeps serving what is on disk. Reuses the resolver's single stat
    // (`r.mtime`) — no extra syscall.
    if (tmdbConfigLastModified && tmdbConfigLastModified > r.mtime) {
      logger[refreshAllowed ? 'info' : 'debug']('scanner: tmdb.config newer than asset, flagging for refresh', {
        'media.name': showName,
        'media.type': 'tv',
        'image.type': imageKey,
        'image.path': r.path,
      });
      missingImages = true;
    }

    resolved[imageKey] = r;
    outputs[imageKey].url = `${prefixPath}/tv/${encodedShowName}/${r.fileName}?hash=${r.hash}`;
    // A logo gets no blurhash, even when an older sidecar is still on disk.
    // SVGs can't be encoded as raster blurhashes; everything else can.
    if (kindHasBlurhash(imageKey) && r.ext !== 'svg') {
      outputs[imageKey].blurhash = await getStoredBlurhash(r.path, basePath);
    }
  }

  return {
    poster:           outputs.poster.url,
    posterBlurhash:   outputs.poster.blurhash,
    logo:             outputs.logo.url,
    backdrop:         outputs.backdrop.url,
    backdropBlurhash: outputs.backdrop.blurhash,
    missingImages,
    resolved,
  };
}

/**
 * Process show metadata
 * @param {string} showPath - Path to show directory
 * @param {string} encodedShowName - URL-encoded show name
 * @param {string} prefixPath - URL prefix path
 * @returns {Promise<Object>} Object containing metadata URL and content
 */
/**
 * Discover and load metadata.json for a show; flag it as missing if absent
 * OR stale (older than `tmdb.config`).
 *
 * @param {Object} opts
 * @param {string} opts.showPath
 * @param {string} opts.showName - For structured logging only
 * @param {string} opts.encodedShowName
 * @param {string} opts.prefixPath
 * @param {Date|null} [opts.tmdbConfigLastModified=null] - See processShowAssets.
 * @param {boolean} [opts.refreshAllowed=true] - Whether the metadata gate can
 *   act on staleness (updates allowed, or metadata overrides to apply); the
 *   log goes to debug when it can't, as in processShowAssets.
 */
async function processShowMetadata({
  showPath,
  showName,
  encodedShowName,
  prefixPath,
  tmdbConfigLastModified = null,
  refreshAllowed = true,
}) {
  let metadataUrl = '';
  let metadata = '';
  // Returned to the scanner as `missingMetadata` so it can apply the 24h
  // cooldown to metadata-lookup failures while letting image failures
  // retry every tick.
  let missingMetadata = false;
  // True specifically when tmdb.config is newer than metadata.json (an id/config
  // edit), as opposed to a plain absent file. The scanner uses this to force a
  // full per-show refresh so seasons/episodes repull for the changed id — a
  // normal scan's existence/age gates would otherwise leave them on the old id.
  let staleByConfig = false;

  const metadataFilePath = join(showPath, 'metadata.json');
  const exists = await fileExists(metadataFilePath);

  if (!exists) {
    missingMetadata = true;
  } else if (tmdbConfigLastModified) {
    const mtime = await getLastModifiedTime(metadataFilePath);
    if (mtime && tmdbConfigLastModified > mtime) {
      logger[refreshAllowed ? 'info' : 'debug']('scanner: tmdb.config newer than metadata.json, marking missing', {
        'media.name': showName,
        'media.type': 'tv',
        'metadata.path': metadataFilePath,
      });
      missingMetadata = true;
      staleByConfig = true;
    }
  }

  // Read the existing metadata.json whenever the file is PRESENT — even when it's
  // flagged stale-by-config or the show is update-disabled. Only a genuinely
  // absent file leaves these empty. Otherwise the scanner persists a blank
  // metadata column (and a content-less show hash) for valid-but-frozen/stale
  // shows the generator won't (re)write — e.g. `update_metadata: false`.
  if (exists) {
    try {
      metadata = JSON.stringify(JSON.parse(await fs.readFile(metadataFilePath, 'utf8')));
      metadataUrl = `${prefixPath}/tv/${encodedShowName}/metadata.json`;
    } catch (err) {
      logger.warn('scanner: metadata.json present but unparseable, storing stat marker', {
        'media.name': showName,
        'media.type': 'tv',
        error: err.message,
      });
      // Parity with movie-scanner's fingerprint fallback chain: degrade to a
      // stable serialized {mtime,size} marker rather than ''. The TV upsert
      // always rewrites (P-2), so an empty string here would blank a
      // previously-good tv_shows.metadata and collapse the show hash to a
      // content-less value on one corrupt write; the marker keeps the hash
      // advancing (file changed) without destroying the stored content signal.
      try {
        const st = await fs.stat(metadataFilePath);
        metadata = JSON.stringify({ _stat: { mtimeMs: st.mtimeMs, size: st.size } });
      } catch {
        // file vanished between read and stat — leave metadata empty
      }
    }
  }

  return { metadataUrl, metadata, missingMetadata, staleByConfig };
}

/**
 * Process episode subtitles
 * @param {string} seasonPath - Path to season directory
 * @param {string} episode - Episode filename
 * @param {string} encodedShowName - URL-encoded show name
 * @param {string} encodedSeasonName - URL-encoded season name
 * @param {string} prefixPath - URL prefix path
 * @param {Object} langMap - Language code mapping
 * @param {string[]} seasonFiles - Pre-read directory listing for the season (avoids redundant readdir)
 * @returns {Promise<Object>} Subtitles object
 */
async function processEpisodeSubtitles(seasonPath, episodeFiles, encodedShowName, encodedSeasonName, prefixPath, langMap, seasonFiles) {
  const subtitles = {};
  const subtitleFiles = seasonFiles;

  // Was `episode.replace('.mp4', '')` — a no-op for any other container, which
  // left the test as startsWith('Show.S01E01.mkv') and silently attached ZERO
  // subtitles to every non-mp4 episode. No error, no log, sidecars sitting
  // right next to the file. Strip the REAL extension, and accept a stem from
  // any of this episode's containers.
  const stems = [...new Set(episodeFiles.map(stripVideoExtension))];

  for (const subtitleFile of subtitleFiles) {
    if (subtitleFile.endsWith('.srt') && stems.some(stem => subtitleFile.startsWith(stem))) {
      const parsed = parseSubtitleFilename(subtitleFile, langMap);
      if (!parsed) continue;

      subtitles[parsed.subtitleKey] = {
        url: `${prefixPath}/tv/${encodedShowName}/${encodedSeasonName}/${encodeURIComponent(subtitleFile)}`,
        srcLang: parsed.langCode,
        autoGenerated: parsed.isAutoGenerated,
        lastModified: (await fs.stat(join(seasonPath, subtitleFile))).mtime.toISOString()
      };
    }
  }
  
  return subtitles;
}

/**
 * Process a single episode
 * @param {string} episode - Episode filename
 * @param {string} seasonPath - Path to season directory
 * @param {string} showName - Show name
 * @param {string} encodedShowName - URL-encoded show name
 * @param {string} encodedSeasonName - URL-encoded season name
 * @param {string} seasonNumber - Season number (padded)
 * @param {string} prefixPath - URL prefix path
 * @param {string} basePath - Base path for media files
 * @param {Object} langMap - Language code mapping
 * @param {string[]} seasonFiles - Pre-read directory listing for the season
 * @returns {Promise<Object|null>} Episode data object or null if processing fails
 */
/**
 * When this episode first entered the library, from the show sidecar's
 * per-episode map. Episodes have no sidecar of their own, so the date lives
 * beside the show's identity and is SEEDED ONCE: a coordinate already in the
 * map keeps its date through remuxes, upgrades and renames.
 *
 * A new coordinate is dated `tracker.now` and queued in `tracker.added`; the
 * caller persists the batch after every season has been walked. When the show
 * has no durable sidecar the answer is null — the value is folded into the
 * episode hash, so an unpersisted date would move that hash on every rebuild.
 *
 * The one thing that moves a date is an ARRIVAL: a coordinate the sidecar
 * records as holding no video (`tracker.gone`), which the show's row did not
 * publish last scan either (`tracker.published`), found with a file that is
 * not one of those that went, after the grace period (isVideoArrival). It is
 * dated `tracker.now` and queued in `tracker.arrived`; a video that is back
 * and is not an arrival is queued in `tracker.back`, which only ends its gap.
 * A record for an episode the row DID publish is not that episode's gap (a
 * sidecar restored from a backup), and without a row there is nothing to
 * confirm it; both end the gap and move nothing.
 *
 * A coordinate found in a second season folder as well ("Season 1" beside
 * "Season 01") is never an arrival: which of the two files is the episode is
 * not something to move a date on, and the season tasks run in no fixed
 * order. An arrival decided on the first folder's file is taken back
 * (`tracker.undone`, which the caller writes back into what it publishes).
 *
 * @param {Array<{name: string, size: number|null, landedAt?: number}>} [videos]
 *        The episode's files now (isVideoArrival).
 */
function resolveEpisodeFirstSeen(tracker, seasonNumber, episodeNumber, videos = []) {
  if (!tracker) return null;
  const key = episodeSeenKey(seasonNumber, episodeNumber);
  tracker.seen.add(key);
  if (tracker.known[key]) {
    const gone = tracker.gone[key];
    if (gone && tracker.durable) {
      if (!tracker.settled.has(key)) {
        tracker.settled.add(key);
        const rowWasEmpty = Boolean(tracker.published) && !tracker.published.has(key);
        if (rowWasEmpty && isVideoArrival(gone, videos, { now: tracker.now, graceMs: tracker.graceMs })) {
          tracker.replaced[key] = tracker.known[key];
          tracker.known[key] = tracker.now;
          tracker.arrived[key] = tracker.now;
        } else {
          tracker.back.push(key);
        }
      } else if (tracker.arrived[key]) {
        tracker.undone[key] = tracker.replaced[key];
        tracker.known[key] = tracker.replaced[key];
        delete tracker.arrived[key];
        delete tracker.replaced[key];
        tracker.back.push(key);
      }
    }
    return tracker.known[key];
  }
  if (!tracker.durable) return null;
  tracker.known[key] = tracker.now;
  tracker.added[key] = tracker.now;
  return tracker.now;
}

/**
 * Put back what is on disk for episodes whose first-seen change could not be
 * persisted, so the payload never carries a date the next rebuild would
 * contradict: null for a new coordinate, the old date for an arrival.
 */
function clearUndurableEpisodeDates(seasonsObj, added, replaced = {}) {
  for (const seasonData of Object.values(seasonsObj)) {
    for (const episodeData of Object.values(seasonData?.episodes || {})) {
      const identity = episodeData?.mediaIdentity;
      if (!identity?.id) continue;
      const key = identity.id.split(':').pop();
      if (added[key]) identity.firstSeen = null;
      else if (replaced[key]) identity.firstSeen = replaced[key];
    }
  }
}

/**
 * The episodes a stored show row publishes, by coordinate (episodeSeenKey),
 * each with the name and size of its files (publishedVideoPrints). The value
 * is null, "published, but not enough is on record to know the files again",
 * for an episode with a file whose size is not on record, and for a
 * coordinate two season folders both publish ("Season 1" beside "Season 01"):
 * no gap is started on a null, so nothing is ever decided on either.
 *
 * @param {Object|null|undefined} show - the stored row (getTVShowByName)
 * @returns {Map<string, Array<{name: string, size: number}>|null>|null} null
 *   when there is no row, or the row publishes an episode without an identity:
 *   it cannot then say which coordinates it holds, and nothing is decided on it.
 */
export function publishedEpisodeVideos(show) {
  if (!show) return null;
  const published = new Map();
  for (const seasonData of Object.values(show.seasons || {})) {
    for (const episodeData of Object.values(seasonData?.episodes || {})) {
      const id = episodeData?.mediaIdentity?.id;
      if (typeof id !== 'string') return null;
      const key = id.split(':').pop();
      published.set(
        key,
        published.has(key) ? null : publishedVideoPrints(episodeData.sources, Boolean(episodeData.videoURL))
      );
    }
  }
  return published;
}

async function processEpisode(episodeFiles, seasonPath, showName, encodedShowName, encodedSeasonName, seasonNumber, prefixPath, basePath, langMap, seasonFiles, showMediaId = null, episodeSeen = null, managedFilenamesForShow = null) {
  // episodeFiles holds EVERY file for this one episode, ordered by container
  // priority. pickPrimarySource chooses which publishes as videoURL (the one
  // Sonarr tracks, else the best); the rest ride along in sources[].
  const episode = episodeFiles[0];

  let derivedEpisodeName = deriveEpisodeTitle(episode);

  // Extract episode number
  const episodeNumberMatch = episode.match(/S\d+E(\d+)/i);
  const episodeNumber = episodeNumberMatch ? episodeNumberMatch[1] : (episode.match(/\d+/) || ['0'])[0];

  if (!episodeNumber || !seasonNumber) {
    logger.warn(`Could not extract episode or season number from ${episode}, skipping.`);
    return null;
  }

  const paddedEpisodeNumber = episodeNumber.padStart(2, '0');
  const episodeKey = `S${seasonNumber}E${paddedEpisodeNumber}`;

  const managedFilenames =
    episodeFiles.length > 1 && managedFilenamesForShow ? await managedFilenamesForShow() : null;

  const { sources, primary, fileLengths, fileDimensions } = await buildVideoSources({
    videoFiles: episodeFiles,
    dir: seasonPath,
    managedFilenames,
    urlFor: (filename) =>
      `${prefixPath}/tv/${encodedShowName}/${encodedSeasonName}/${encodeURIComponent(filename)}`,
    // basename(seasonPath) is the real folder name on disk, which is what the
    // transcoder must be handed — not the padded season number.
    libraryRelativeDir: `tv/${showName}/${basename(seasonPath)}`,
  });

  if (!primary) {
    logger.warn(`No resolvable video source for ${showName} ${episodeKey}, skipping.`);
    return null;
  }

  const info = primary._info;

  // The episode's files as the gap rule reads them (isVideoArrival). When each
  // file landed is read only for a coordinate the sidecar records as gone,
  // the one time it is used. A file that cannot be read then is left without
  // a size, which is never an arrival.
  const episodeVideos = sources.map(source => ({ name: source.filename, size: source.size }));
  if (showMediaId && episodeSeen?.gone?.[episodeSeenKey(seasonNumber, episodeNumber)]) {
    for (const video of episodeVideos) {
      try {
        video.landedAt = (await fs.stat(join(seasonPath, video.name))).ctimeMs;
      } catch (err) {
        video.size = null;
        logger.warn(`Could not read ${join(seasonPath, video.name)}: ${err.code || err.message}`);
      }
    }
  }

  const episodeData = {
    _id: info?.uuid,
    // Stable identity: the show's id plus the season/episode coordinate.
    // Deliberately not derived from the filename — filenames change on remux
    // and re-release, and an episode's identity must not.
    mediaIdentity: showMediaId
      ? {
          id: episodeMediaId(showMediaId, seasonNumber, episodeNumber),
          scheme: 'mid',
          firstSeen: resolveEpisodeFirstSeen(episodeSeen, seasonNumber, episodeNumber, episodeVideos),
        }
      : null,
    filename: primary.filename,
    videoURL: primary.url,
    sources: publishableSources(sources),
    // Describe the PRIMARY source, which is what videoURL points at.
    jitEligible: primary.jitEligible,
    jitUrl: primary.jitUrl,
    mediaLastModified: primary.mediaLastModified,
    hdr: info?.hdr || null,
    mediaQuality: info?.mediaQuality || null,
    additionalMetadata: info?.additionalMetadata || {},
    episodeNumber: parseInt(episodeNumber, 10),
    derivedEpisodeName: derivedEpisodeName,
    length: fileLengths[primary.filename] ?? null,
    dimensions: fileDimensions[primary.filename] ?? null
  };

  // Handle thumbnail
  const thumbnailPath = join(seasonPath, `${episodeNumber} - Thumbnail.jpg`);
  if (await fileExists(thumbnailPath)) {
    const thumbnailStats = await fs.stat(thumbnailPath);
    const thumbnailImageHash = imageHashFromMtimeMs(thumbnailStats.mtimeMs);

    episodeData.thumbnail = `${prefixPath}/tv/${encodedShowName}/${encodedSeasonName}/${encodeURIComponent(
      `${episodeNumber} - Thumbnail.jpg`
    )}?hash=${thumbnailImageHash}`;
    
    const blurhash = await getStoredBlurhash(thumbnailPath, basePath);
    if (blurhash) {
      episodeData.thumbnailBlurhash = blurhash;
    }
  }

  // Handle episode metadata. Append an mtime content-version token (same scheme
  // as the thumbnail above) so the URL changes when the episode metadata file
  // changes. This cache-busts the frontend's URL-keyed metadata fetch AND moves
  // the episode hash, which folds in episodeData.metadata (this URL string).
  const episodeMetadataPath = join(seasonPath, `${episodeNumber}_metadata.json`);
  if (await fileExists(episodeMetadataPath)) {
    const episodeMetadataStats = await fs.stat(episodeMetadataPath);
    const episodeMetadataHash = imageHashFromMtimeMs(episodeMetadataStats.mtimeMs);

    episodeData.metadata = `${prefixPath}/tv/${encodedShowName}/${encodedSeasonName}/${encodeURIComponent(
      `${episodeNumber}_metadata.json`
    )}?hash=${episodeMetadataHash}`;
  }

  // The episode's credits sidecar, named after the same episode number as its
  // metadata file. Absence is read off the season listing; never parsed.
  const creditsFileName = episodeCreditsFileName(episodeNumber);
  episodeData.credits = await locateCreditsSidecar({
    listing: seasonFiles,
    dir: seasonPath,
    fileName: creditsFileName,
    url: `${prefixPath}/tv/${encodedShowName}/${encodedSeasonName}/${encodeURIComponent(creditsFileName)}`,
    libraryRelativePath: `tv/${showName}/${basename(seasonPath)}/${creditsFileName}`,
  });

  // Handle chapters: kept in step with the primary video (chapter-generator.mjs),
  // before the show's finalHash, which covers chapters/.
  const chaptersPath = join(
    seasonPath,
    'chapters',
    `${showName} - S${seasonNumber}E${paddedEpisodeNumber}_chapters.vtt`
  );

  await syncChapterFile(chaptersPath, join(seasonPath, primary.filename));

  if (await fileExists(chaptersPath)) {
    episodeData.chapters = `${prefixPath}/tv/${encodedShowName}/${encodedSeasonName}/chapters/${encodeURIComponent(
      `${showName} - S${seasonNumber}E${paddedEpisodeNumber}_chapters.vtt`
    )}`;
  }

  // Process subtitles. Matched against EVERY container's stem, not just the
  // primary's: a season holding both "Ep.mkv" and "Ep.1080p.mp4" can carry
  // sidecars named after either.
  const subtitles = await processEpisodeSubtitles(
    seasonPath,
    episodeFiles,
    encodedShowName,
    encodedSeasonName,
    prefixPath,
    langMap,
    seasonFiles
  );

  if (Object.keys(subtitles).length > 0) {
    episodeData.subtitles = subtitles;
  }

  return {
    episodeKey,
    episodeData,
    length: fileLengths[primary.filename] ?? null,
    dimensions: fileDimensions[primary.filename] ?? null
  };
}

/**
 * Process a single season
 * @param {Object} season - Season directory entry
 * @param {string} showPath - Path to show directory
 * @param {string} showName - Show name
 * @param {string} encodedShowName - URL-encoded show name
 * @param {string} prefixPath - URL prefix path
 * @param {string} basePath - Base path for media files
 * @param {Object} langMap - Language code mapping
 * @returns {Promise<Object|null>} Season data object or null if no episodes
 */
async function processSeason(season, showPath, showName, encodedShowName, prefixPath, basePath, langMap, showMediaId = null, episodeSeen = null, managedFilenamesForShow = null) {
  if (!season.isDirectory()) return null;

  const seasonName = season.name;
  const encodedSeasonName = encodeURIComponent(seasonName);
  const seasonPath = join(showPath, seasonName);
  const seasonNumberMatch = seasonName.match(/\d+/);
  const seasonNumber = seasonNumberMatch ? seasonNumberMatch[0].padStart(2, '0') : '00';

  const episodes = await fs.readdir(seasonPath);
  // Any supported container. isVideoFile already excludes Tdarr's in-progress
  // transcodes, which are valid containers an extension filter would accept.
  const validEpisodes = episodes.filter(isVideoFile).sort((a, b) => {
    const rank =
      VIDEO_EXTENSIONS.indexOf(extname(a).toLowerCase()) -
      VIDEO_EXTENSIONS.indexOf(extname(b).toLowerCase());
    return rank !== 0 ? rank : a.localeCompare(b);
  });

  if (validEpisodes.length === 0) return null;

  // Group every container for the same episode under one key BEFORE processing.
  //
  // Without this, a season holding both "S01E01.mp4" and "S01E01.mkv" produces
  // two results that write to the same seasonData.episodes key, so the last one
  // by iteration order wins — and which one that is flips with readdir order,
  // making the episode's published URL and identity flap on every scan. The
  // list is in container-priority order; processEpisode picks the primary.
  const episodeGroups = new Map();
  for (const filename of validEpisodes) {
    const match = filename.match(/S\d+E(\d+)/i);
    const number = match ? match[1] : (filename.match(/\d+/) || ['0'])[0];
    const key = `S${seasonNumber}E${String(number).padStart(2, '0')}`;
    if (!episodeGroups.has(key)) episodeGroups.set(key, []);
    episodeGroups.get(key).push(filename);
  }

  const seasonData = {
    episodes: {},
    lengths: {},
    dimensions: {},
    seasonNumber: parseInt(seasonNumber, 10)
  };

  // Handle season poster
  const seasonPosterPath = join(seasonPath, 'season_poster.jpg');
  if (await fileExists(seasonPosterPath)) {
    const seasonPosterStats = await fs.stat(seasonPosterPath);
    const seasonPosterImageHash = imageHashFromMtimeMs(seasonPosterStats.mtimeMs);

    seasonData.season_poster = `${prefixPath}/tv/${encodedShowName}/${encodedSeasonName}/season_poster.jpg?hash=${seasonPosterImageHash}`;
    
    const blurhash = await getStoredBlurhash(seasonPosterPath, basePath);
    if (blurhash) {
      seasonData.seasonPosterBlurhash = blurhash;
    }
  }

  // Process each episode ONCE, with all of its containers (pass seasonFiles =
  // episodes to avoid a redundant readdir per episode)
  for (const episodeFiles of episodeGroups.values()) {
    const episodeResult = await processEpisode(
      episodeFiles,
      seasonPath,
      showName,
      encodedShowName,
      encodedSeasonName,
      seasonNumber,
      prefixPath,
      basePath,
      langMap,
      episodes,
      showMediaId,
      episodeSeen,
      managedFilenamesForShow
    );

    if (episodeResult) {
      seasonData.episodes[episodeResult.episodeKey] = episodeResult.episodeData;
      seasonData.lengths[episodeResult.episodeKey] = episodeResult.length;
      seasonData.dimensions[episodeResult.episodeKey] = episodeResult.dimensions;
    }
  }

  return { seasonName, seasonData };
}

/**
 * A show's seasons in the order they are stored and published: by season
 * number, then by folder name.
 *
 * The season tasks run concurrently, so `seasonsObj` is filled in the order
 * they finish. The number alone ties for every folder without one
 * ("Specials", "Extras") and for "Season 0", and for "Season 1" next to
 * "Season 01"; a stable sort would keep the finish order for those, and the
 * stored seasons JSON would differ from one reprocess to the next, moving the
 * show's row, tv_shows' generation and the /media/tv ETag. The folder name
 * breaks every tie (the keys are unique), compared by code unit so the order
 * does not depend on the locale either.
 *
 * @param {Object<string, Object>} seasonsObj - Season folder name -> season data
 * @returns {Object<string, Object>}
 */
export function sortSeasons(seasonsObj) {
  const numberKey = (name) => name.match(/\d+/)?.[0].padStart(3, '0') || '000';
  return Object.fromEntries(
    Object.entries(seasonsObj).sort(([a], [b]) => {
      const byNumber = numberKey(a).localeCompare(numberKey(b));
      if (byNumber !== 0) return byNumber;
      return a < b ? -1 : a > b ? 1 : 0;
    })
  );
}

/**
 * Scan and process all TV shows in a directory
 * @param {Object} db - Database instance
 * @param {string} dirPath - Directory path to scan
 * @param {string} prefixPath - URL prefix path
 * @param {string} basePath - Base path for media files
 * @param {Object} langMap - Language code mapping
 * @param {boolean} isDebugMode - Debug mode flag
 * @param {Function} downloadTMDBImages - Function to download TMDB images
 * @param {Object} [options]
 * @param {Function} [options.onProgress] - Called as each show starts with
 *   { position, total, name }; position is 1-based. Must not throw.
 * @param {(libraryRelativePath: string) => Promise<Set<string>|null>} [options.managedFilesFor]
 *   Basenames the library manager tracks for a show, or null when unknown.
 * @returns {Promise<{titles: number, reprocessed: number, error: Error|null}>} -
 *   show folders seen, how many were processed rather than fast-skipped, and
 *   the error that stopped the pass, if any. The scan logs that error instead
 *   of throwing it, so this is the only place a caller can see it.
 */
export async function scanTVShows(db, dirPath, prefixPath, basePath, langMap, isDebugMode, downloadTMDBImages, { onProgress = () => {}, managedFilesFor = null } = {}) {
  const shows = await fs.readdir(dirPath, { withFileTypes: true });
  const missingDataMedia = await getMissingMediaData();
  const now = new Date();

  // Lightweight hash lookup — avoids loading full show data with seasons/images
  const existingShowHashes = await getExistingTVShowHashes();
  const hashMap = new Map(existingShowHashes.map(s => [s.name, s.directory_hash]));
  const signatureMap = new Map(existingShowHashes.map(s => [s.name, s.payload_signature]));
  // The published first-seen date per show, so a deleted sidecar self-heals to
  // the date consumers already hold instead of re-dating the show to this scan.
  const firstSeenMap = new Map(existingShowHashes.map(s => [s.name, s.first_seen ?? null]));
  // Shows whose stored credits value, their own or an episode's, is
  // `unreadable` (creditsNeedsReread).
  const creditsRetryMap = new Map(existingShowHashes.map(s => [s.name, s.credits_retry === 1]));
  const existingShowNames = new Set(existingShowHashes.map(s => s.name));

  // Once per library, before this scan writes a row: the episodes a show's
  // sidecar knows, that its row does not publish and that have no gap record,
  // are given one, so their return can be an arrival (unseen-gaps.mjs). Never
  // throws.
  await recordUnseenEpisodeGapsOnce({ tvDir: dirPath, publishedOf: publishedEpisodeVideos });

  // When TMDB was last asked about each show's details, and how many more
  // shows this scan may ask about.
  const detailsChecks = await getShowDetailsChecks();
  let detailsRefreshesLeft = DETAILS_REFRESHES_PER_SCAN;
  const seasonChecks = await getSeasonDetailsChecks();
  let seasonRefreshesLeft = SEASON_REFRESHES_PER_SCAN;

  // Bounded concurrency for season processing (moderate load — not unbounded)
  const seasonLimit = pLimit(3);

  // Per-scan identity claims. Scoped to this run so a stale index row from an
  // earlier pass (i.e. a rename) is not mistaken for a duplicate folder.
  const identityClaims = createIdentityClaims();

  // Progress for the admin process list (lib/scanProgress.mjs).
  const total = shows.filter(show => show.isDirectory()).length;
  let started = 0;
  let reprocessed = 0;
  let failure = null;

  try {
    for (let index = 0; index < shows.length; index++) {
      const show = shows[index];

      // Debug: one line per title per scan was ~99% of the prod log (DEBUG is on
      // there); the scan's own summary line says how it went.
      logger.debug(`Processing show: ${show.name}: ${index + 1} of ${shows.length}`);

      if (!show.isDirectory()) continue;
      onProgress({ position: ++started, total, name: show.name });

      const showName = show.name;
      existingShowNames.delete(showName);

      // The files Sonarr tracks for this show, asked for only when an episode
      // has more than one file to choose between, and at most once per scan.
      let managedForShow = null;
      const managedFilenamesForShow = managedFilesFor
        ? () => (managedForShow ??= Promise.resolve(managedFilesFor(`tv/${showName}`)).catch(() => null))
        : null;
      const encodedShowName = encodeURIComponent(showName);
      const showPath = normalize(join(dirPath, showName));

      // Detect whether the directory contents changed since last scan. This
      // was previously an unconditional `continue` that skipped EVERYTHING
      // when the hash matched — but that suppressed image-only retries when
      // the dir was unchanged. Now `dirHashChanged` is a gate signal (joined
      // with `missingImages` / `missingMetadata`), and the cheap fast-skip
      // moved to AFTER the gate is computed.
      const currentHash = await calculateDirectoryHash(showPath, TV_DIR_HASH_MAX_DEPTH);
      const storedHash = hashMap.get(showName);
      const dirHashChanged = !storedHash || storedHash !== currentHash;

      if (storedHash && dirHashChanged) {
        logger.info(`Directory hash changed for ${showName}, reprocessing.`);
      }

      // Stable content identity for the show. Episode ids derive from it plus
      // the season/episode coordinate, so episodes keep identity through file
      // renames and remuxes without a sidecar each.
      const showIdentity = await resolveMediaIdentity({
        dir: showPath,
        libraryRelativePath: `tv/${showName}`,
        firstSeenHint: firstSeenMap.get(showName) ?? null,
      });
      let showMediaId = showIdentity.id;
      const showClaim = await recordMediaIdentity(db, identityClaims, {
        mediaId: showMediaId,
        mediaType: 'tv',
        mediaName: showName,
      });
      if (showClaim.conflict) {
        showMediaId = await repointMediaIdentity({
          dir: showPath,
          libraryRelativePath: `tv/${showName}`,
        });
        await recordMediaIdentity(db, identityClaims, { mediaId: showMediaId, mediaType: 'tv', mediaName: showName });
        logger.warn(`identity repointed for tv/${showName}: ${showIdentity.id} -> ${showMediaId}`);
      }

      const allItems = await fs.readdir(showPath, { withFileTypes: true });
      const seasonFolders = allItems.filter(
        item => item.isDirectory() && item.name.startsWith('Season')
      );
      const sortedSeasonFolders = seasonFolders.sort((a, b) => {
        const aNum = parseInt(a.name.replace('Season', ''));
        const bNum = parseInt(b.name.replace('Season', ''));
        return aNum - bNum;
      });
      const otherItems = allItems.filter(item => !seasonFolders.includes(item));
      const seasons = [...sortedSeasonFolders, ...otherItems];

      // Show-level image discovery resolves against this in-memory listing (the
      // same readdir that drove `seasons`) — no extra syscall, and a single
      // shared snapshot so processShowAssets stops sweeping the directory itself.
      const showFileSet = new Set(allItems.map(item => item.name));

      // tmdb.config mtime drives the staleness check inside processShowAssets
      // / processShowMetadata. Compute it once per show; null when the file
      // doesn't exist (no overrides ever set), which makes the staleness
      // check a no-op for that show.
      const tmdbConfigPath = getTmdbConfigFilePath(showPath);
      const tmdbConfigLastModified = (await fileExists(tmdbConfigPath))
        ? await getLastModifiedTime(tmdbConfigPath)
        : null;

      // Load the config content once per show (missing file → defaults with
      // update_metadata: true). Reused by the retry gate, the backdrop-focal
      // read, and both episode-backfill call sites below.
      // loadTmdbConfig THROWS on unparseable JSON — tolerate it per show
      // (warn-and-continue, matching the old fast-skip behavior) so one
      // corrupt config can't abort every subsequent show plus the removal
      // loop. Fail CLOSED on the freeze flag (§4.2): an unreadable config
      // means the freeze state is unknown, so no TMDB write paths (images
      // gate, episode backfill) may open off assumed defaults.
      let tmdbConfig;
      try {
        tmdbConfig = await loadTmdbConfig(tmdbConfigPath);
      } catch (err) {
        logger.warn(`Unusable tmdb.config for ${showName}, treating as frozen this pass: ${err.message}`);
        tmdbConfig = { update_metadata: false, backdrop_focal: null };
      }
      const updateAllowed = isUpdateAllowed(tmdbConfig);
      // Presence-based opt-in (G-2): a present `metadata` key — even `{}` —
      // means "override-managed"; only an absent key closes the frozen
      // branch of the metadata gate below.
      const hasOverrides = hasMetadataOverrideKey(tmdbConfig);

      // Process show assets (poster / logo / backdrop)
      const assetsResult = await processShowAssets({
        showPath,
        showName,
        encodedShowName,
        prefixPath,
        basePath,
        fileSet: showFileSet,
        tmdbConfigLastModified,
        refreshAllowed: updateAllowed,
      });
      const missingImages = assetsResult.missingImages;

      // Process metadata. `let` because we adopt the post-generation result
      // below (the first read happens before the generator rewrites the file).
      let metadataResult = await processShowMetadata({
        showPath,
        showName,
        encodedShowName,
        prefixPath,
        tmdbConfigLastModified,
        refreshAllowed: updateAllowed || hasOverrides,
      });
      const missingMetadata = metadataResult.missingMetadata;

      // Compute the retry gate. The 24h cooldown (RETRY_INTERVAL_HOURS)
      // applies ONLY to the metadata-missing path — that represents a TMDB
      // *lookup* failure not worth fast-retrying. Image-download failures
      // bypass the cooldown because they're typically transient (image CDN
      // flake, network glitch). See
      // https://learn.microsoft.com/en-us/azure/architecture/best-practices/transient-faults
      const missingDataShow = missingDataMedia.find(media => media.name === showName);
      const metadataGateAllowsRetry =
        !missingDataShow ||
        ((now - new Date(missingDataShow.lastAttempt)) / (1000 * 60 * 60)) >= RETRY_INTERVAL_HOURS;

      // Freeze-aware retry gates (Branch 3, §4.2 narrowed contract):
      //  - images-missing consults the freeze flag so a frozen show with a
      //    permanently missing image (e.g. TMDB has no logo) can't re-invoke
      //    the generator every tick forever.
      //  - metadata-missing opens for a frozen show ONLY when tmdb.config
      //    carries metadata overrides — the one frozen case with real work
      //    to do (_applyOverridesWhileFrozen), and it self-resolves by
      //    writing metadata.json. A frozen show with no overrides is left
      //    alone: since the post-attempt bookkeeping clears (not marks) its
      //    cooldown row, an ungated branch would re-run the whole show every
      //    tick forever. A config edit / unfreeze is still picked up
      //    immediately — any tmdb.config write bumps its mtime, which flips
      //    dirHashChanged and that term bypasses everything.
      // A payload-shape change (new field, or the JIT toggle flipping) alters
      // nothing on disk, so dirHashChanged cannot see it and the fast-skip
      // below would skip this show forever. TV has no needsInfoRegeneration
      // equivalent, so this signature comparison is the ONLY convergence driver
      // for shows. Settles in one pass: saveTVShow stores the new signature.
      const payloadSignature = currentPayloadSignature();
      const storedSignature = signatureMap.get(showName);
      const needPayloadRefresh = storedHash != null && storedSignature !== payloadSignature;
      if (needPayloadRefresh) {
        logger.info(
          `media pivot: reprocessing ${showName} for payload signature ` +
          `${storedSignature ?? 'none'} -> ${payloadSignature}`
        );
      }

      // A stored `unreadable` credits value (the show's or an episode's) is
      // read again though nothing on disk moved, as a payload refresh is: it
      // bypasses the fast-skip only, and touches no TMDB gate. Converges when
      // every such file reads: the save then clears credits_retry.
      const needCreditsReread = storedHash != null && creditsRetryMap.get(showName) === true;
      if (needCreditsReread && !dirHashChanged) {
        logger.info(`Reprocessing ${showName} to read its credits sidecars again`);
      }

      // NOTE: needPayloadRefresh is deliberately NOT folded into this flag.
      // It gates TMDB image downloads as well as reprocessing, and a payload
      // bump touches no images — folding it in would fire a library-wide TMDB
      // image pull on the convergence pass. It only bypasses the fast-skip.
      let runDownloadTmdbImagesFlag =
        dirHashChanged ||
        (missingImages && updateAllowed) ||
        (missingMetadata && metadataGateAllowsRetry && (updateAllowed || hasOverrides));

      // Fast-skip: nothing changed on disk AND nothing's missing AND we
      // aren't due for a metadata-cooldown retry. Equivalent to the old
      // unconditional hash-skip, just applied AFTER the gate so the
      // image-only retry path isn't suppressed when the dir is unchanged.
      let detailsRefresh = null;
      if (!runDownloadTmdbImagesFlag && !needPayloadRefresh && !needCreditsReread) {
        // Nothing on disk says so, but TMDB may know more about this show than
        // it did. The first failure ends it for this scan: with TMDB down every
        // show would wait out its retries in turn. A metadata.json that is
        // missing, or older than tmdb.config, is the gate's above: writing it
        // here would hide a config edit whose full refresh is still to come.
        if (detailsRefreshesLeft > 0 && !missingMetadata) {
          detailsRefresh = await refreshDetailsIfDue({
            showName, showPath, tmdbConfig, now,
            metadata: metadataResult.metadata,
            check: detailsChecks.get(showName),
          });
          if (detailsRefresh?.attempted) {
            detailsRefreshesLeft--;
            if (!detailsRefresh.answered) detailsRefreshesLeft = seasonRefreshesLeft = 0;
          }
          if (detailsRefresh?.changed) {
            metadataResult = await processShowMetadata({
              showPath, showName, encodedShowName, prefixPath, tmdbConfigLastModified, refreshAllowed: updateAllowed,
            });
          }
        }

        // Thin episodes on an otherwise-stable show still need re-checking — the
        // full-process path only runs the backfill when the show is reprocessed for
        // some other reason, which is exactly when it's least needed. Run it here
        // off the STORED seasons (no FS reprocess). The zero-I/O proxy keeps a
        // complete show to one read + an in-memory walk; the generator owns the
        // schema / air-date / cooldown decisions.
        let episodesWritten = 0;
        try {
          const tmdbId = metadataResult.metadata ? JSON.parse(metadataResult.metadata)?.id : null;
          if (tmdbId) {
            const dbShow = await getTVShowByName(showName);
            if (dbShow?.seasons) {
              // tmdb.config content + updateAllowed are hoisted once per show
              // (top of the iteration) — reuse them, zero new I/O here.
              episodesWritten += await backfillMissingEpisodes(showName, showPath, { ...tmdbConfig, tmdb_id: tmdbId }, dbShow.seasons, new Date(), updateAllowed);

              // Complete episodes may be out of date too. Same limits as the
              // details check above, for the same reasons.
              if (seasonRefreshesLeft > 0 && !missingMetadata) {
                const outcomes = await refreshSeasonsIfDue({
                  showName, showPath, tmdbConfig, now,
                  metadata: metadataResult.metadata,
                  seasons: dbShow.seasons,
                  checks: seasonChecks.get(showName),
                  limit: seasonRefreshesLeft,
                });
                seasonRefreshesLeft -= outcomes.length;
                if (outcomes.some((outcome) => !outcome.answered)) detailsRefreshesLeft = seasonRefreshesLeft = 0;
                for (const { written } of outcomes) episodesWritten += written;
              }
            }
          }
        } catch (err) {
          logger.warn(`Episode refresh (fast-skip) failed for ${showName}: ${err.message}`);
        }

        if (!episodesWritten && !detailsRefresh?.changed) {
          // Nothing rewritten → genuine fast-skip.
          logger.debug(`No changes detected in ${showName}, skipping processing.`);
          continue;
        }

        // An episode's file or picture was written, or the show's metadata.json was
        // refreshed. Fall through to the normal season-rebuild + saveTVShow +
        // generateTVShowHashes below so the new metadata + hash land THIS pass —
        // the frontend then picks it up on the next sync instead of waiting for a
        // later scan to notice the changed files via dirHashChanged. The TMDB image-download block is skipped (its
        // flag is still false); only the cheap rebuild + rehash runs. Fires only
        // when a fill-in actually landed (rare), so the extra work is bounded.
        logger.info(`scanner: TMDB metadata updated for ${showName}, reprocessing inline to refresh hashes`, {
          'media.name': showName, 'media.type': 'tv',
          'episodes.written': episodesWritten, 'details.refreshed': Boolean(detailsRefresh?.changed),
        });
      }
      reprocessed++;

      // Raw pre-override TMDB payload (G-5), carried opaquely from the
      // generator's result (or the details refresh above) to saveTVShow. Stays
      // null when no download ran or when the generator performed no genuine
      // show-level fetch (frozen / already-fresh / error) — the upsert's
      // COALESCE then carries the previously stored value forward instead of
      // nulling it.
      let pristineMetadata = detailsRefresh?.pristineMetadata ?? null;

      // Per-kind image source-URL provenance updates (I-3), carried opaquely
      // from the generator's result to saveTVShow. Null (whole object or per
      // kind) means "no new information" — the upsert COALESCE-preserves the
      // stored value per column.
      let sourceUrls = null;

      // Download TMDB images if needed. The bypass log is emitted AFTER
      // the download attempt, conditional on actual work having happened
      // — items where TMDB has nothing to offer for the missing slot
      // become silent no-ops, which keeps the log channel clean for
      // genuine retry activity.
      if (runDownloadTmdbImagesFlag) {
        // Pull the previously-managed file paths from the DB so the
        // reconcile step in MetadataGenerator can detect orphans (the path
        // we'd write now differs from the path we wrote last time). One
        // extra DB read per affected show — cheap, and only on gate trigger.
        // `getExistingTVShowHashes()` (used for the iteration) only carries
        // name+hash; we need the full row for the *FilePath columns.
        const existingShow = await getTVShowByName(showName);
        const previousPaths = existingShow ? {
          poster:   existingShow.posterFilePath || null,
          backdrop: existingShow.backdropFilePath || null,
          logo:     existingShow.logoFilePath || null,
        } : null;
        // Stored download provenance for the reconcile step's
        // stale-by-source-url check (I-3). NULL per kind = "unknown"
        // (pre-I-3 row) — the generator skips the comparison and adopts.
        const previousSourceUrls = existingShow ? {
          poster:   existingShow.posterSourceUrl || null,
          backdrop: existingShow.backdropSourceUrl || null,
          logo:     existingShow.logoSourceUrl || null,
        } : null;
        // A tmdb.config edit (id change) forces a full per-show refresh so the
        // generator bypasses the season-poster/thumbnail/episode-metadata
        // existence/age gates and repulls everything for the new id — a normal
        // scan only refreshes the show level. Self-limiting: after regeneration
        // metadata.json is newer than the config, so this won't re-fire.
        const downloadResult = await downloadTMDBImages({
          showName,
          previousPaths,
          previousSourceUrls,
          fullScan: metadataResult.staleByConfig,
        });

        // Opaque pass-through (§4.1): the scanner never parses this payload —
        // schema awareness stays in MetadataGenerator. Non-null only when the
        // generator's genuine show-level fetch branch ran this invocation.
        pristineMetadata = downloadResult?.pristineMetadata ?? null;

        // Opaque pass-through too (I-3): per-kind download provenance the
        // generator decided this invocation. The scanner never inspects the
        // URLs.
        sourceUrls = downloadResult?.sourceUrls ?? null;

        // Post-condition observability: only log when the images-only
        // bypass produced real download or failure events. cache-hit /
        // no-url outcomes are uninteresting at the scanner level.
        const summary = downloadResult?.imageSummary;
        const didWork =
          summary &&
          ((summary.downloaded ?? 0) > 0 || (summary.failed ?? 0) > 0);
        if (didWork && missingImages && !missingMetadata && !dirHashChanged) {
          logger.info('scanner: images-only retry performed work', {
            'media.name': showName,
            'media.type': 'tv',
            imageSummary: summary
          });
        }

        // Retry fetching assets after download. Re-enumerate the show dir —
        // a re-pull may have written a new image (or changed its extension),
        // so the retry resolution must see the current contents. Pass the same
        // tmdbConfigLastModified — downloadMediaImages may have written fresh
        // images whose mtime is now newer than tmdb.config, but the threshold
        // itself hasn't moved.
        const retryItems = await fs.readdir(showPath, { withFileTypes: true });
        const retryFileSet = new Set(retryItems.map(item => item.name));
        const retryAssetsResult = await processShowAssets({
          showPath,
          showName,
          encodedShowName,
          prefixPath,
          basePath,
          fileSet: retryFileSet,
          tmdbConfigLastModified,
          refreshAllowed: updateAllowed,
        });
        Object.assign(assetsResult, retryAssetsResult);

        const retryMetadataResult = await processShowMetadata({
          showPath,
          showName,
          encodedShowName,
          prefixPath,
          tmdbConfigLastModified,
          refreshAllowed: updateAllowed || hasOverrides,
        });

        // Cooldown bookkeeping, decided AFTER the attempt from the generator's
        // returned reason plus the post-attempt disk state. The full decision
        // table lives in resolveCooldownAction (cooldown-policy.mjs); clears
        // are skipped when no row exists (missingDataShow was null) to avoid
        // a no-op DELETE per tick.
        const cooldownAction = resolveCooldownAction({
          metadataStillMissing: retryMetadataResult.missingMetadata,
          imagesStillMissing: retryAssetsResult.missingImages,
          frozen: isFrozenReason(downloadResult?.reason),
          hasOverrides,
        });
        if (cooldownAction === 'mark') {
          await markMediaAsMissingData(showName);
        } else if (cooldownAction === 'clear' && missingDataShow) {
          await clearMissingMediaData(showName);
        }

        // Adopt the post-generation metadata. The initial processShowMetadata
        // ran BEFORE the generator (re)wrote metadata.json — when tmdb.config
        // was newer it returned empty `metadata`. Persisting that empty value
        // would leave tv_shows.metadata blank, defeating the content-folded
        // show hash (it couldn't see the metadata change). retryMetadataResult
        // reflects the freshly-written file.
        metadataResult = retryMetadataResult;
      }

      // Per-episode first-seen tracker for this show. `known` starts as the
      // sidecar's map; processEpisode dates unseen coordinates `now` and queues
      // them in `added`, persisted in ONE sidecar write after the seasons below.
      // The sidecar is excluded from the directory hash (HASH_EXCLUDED_FILES),
      // so that write cannot make the next scan think the show changed.
      //
      // The same tracker carries the episodes the sidecar records as holding no
      // video (`gone`), and what this scan finds about them: `arrived` (dated
      // now, the date it replaced in `replaced`) and `back` (gap over, date
      // kept). `seen` is every coordinate found, so the ones the sidecar knows
      // and this scan did not find can have their gap started below.
      // `published` is what the show's row held before this scan (it is saved
      // further down); a gap starts and ends against it. It is read only for
      // a show that has a gap to end, and below for one that has one to start.
      const hasGaps = Object.keys(showIdentity.episodesGone).length > 0;
      const episodeSeen = {
        known: { ...showIdentity.episodes },
        added: {},
        gone: { ...showIdentity.episodesGone },
        published: hasGaps ? publishedEpisodeVideos(await getTVShowByName(showName)) : null,
        seen: new Set(),
        settled: new Set(),
        arrived: {},
        replaced: {},
        undone: {},
        back: [],
        graceMs: videoReturnGraceMs(),
        now: new Date().toISOString(),
        durable: showIdentity.origin !== 'derived-unwritable',
      };

      // Process seasons with bounded concurrency
      const seasonsObj = {};
      await Promise.all(
        seasons.map(season => seasonLimit(async () => {
          const seasonResult = await processSeason(
            season,
            showPath,
            showName,
            encodedShowName,
            prefixPath,
            basePath,
            langMap,
            showMediaId,
            episodeSeen,
            managedFilenamesForShow
          );
          
          if (seasonResult) {
            seasonsObj[seasonResult.seasonName] = seasonResult.seasonData;
          }
        }))
      );

      // An arrival that a second season folder took back (see
      // resolveEpisodeFirstSeen): the episode built from the first folder's
      // file already carries the moved date, so put the date it had back.
      if (Object.keys(episodeSeen.undone).length > 0) {
        clearUndurableEpisodeDates(seasonsObj, {}, episodeSeen.undone);
      }

      // Episodes the sidecar knows that this scan did not find (every season
      // was walked above, so a coordinate not seen holds no video the scan
      // can publish). The row is what the last scan published, and what is
      // done with each depends on it, as for a movie folder
      // (utils/mediaIdentity.mjs, videoPresenceChange):
      //  - the row did not publish it either: it is in the gap its record
      //    describes, if it has one, and nothing changes. Without a record
      //    nothing says when it went, and its return moves nothing (the
      //    unseen-gaps step gives such an episode a record, once per library);
      //  - the row published it: its gap starts now, with the files the row
      //    names. A record it already had is not this gap's (a restored
      //    sidecar, or a gap whose end could not be written) and is replaced,
      //    or dropped when the row cannot name the files;
      //  - there is no row to ask: a record nothing vouches for is dropped.
      const goneNow = {};
      const unvouched = [];
      if (episodeSeen.durable) {
        const unseen = Object.keys(episodeSeen.known).filter(key => !episodeSeen.seen.has(key));
        if (unseen.length > 0) {
          const published = hasGaps
            ? episodeSeen.published
            : publishedEpisodeVideos(await getTVShowByName(showName));
          for (const key of unseen) {
            const hasRecord = Boolean(episodeSeen.gone[key]);
            if (published && !published.has(key)) continue;
            const lost = published?.get(key);
            if (Array.isArray(lost) && lost.length > 0) goneNow[key] = { since: episodeSeen.now, lost };
            else if (hasRecord) unvouched.push(key);
          }
        }
      }

      // Persist what this scan learned, in one write. If it does not land,
      // publish what is on disk for exactly those episodes: null for a new
      // one, the old date for an arrival. A date that is not on disk would be
      // re-minted by the next rebuild and flap the episode hash.
      const gapsEnded = [...episodeSeen.back, ...unvouched];
      const episodeChanges =
        Object.keys(episodeSeen.added).length +
        Object.keys(episodeSeen.arrived).length +
        gapsEnded.length +
        Object.keys(goneNow).length;
      if (episodeChanges > 0) {
        const persisted = await recordEpisodeChanges({
          dir: showPath,
          added: episodeSeen.added,
          arrived: episodeSeen.arrived,
          back: gapsEnded,
          gone: goneNow,
        });
        if (!persisted) {
          logger.warn(`episode first-seen dates not persisted for tv/${showName}; publishing what is on disk`);
          clearUndurableEpisodeDates(seasonsObj, episodeSeen.added, episodeSeen.replaced);
        } else {
          for (const [key, date] of Object.entries(episodeSeen.arrived)) {
            logger.info(
              `identity: a video arrived for tv/${showName} ${key}, which held none since ` +
              `${episodeSeen.gone[key].since}; first seen ${episodeSeen.replaced[key]} -> ${date}`
            );
          }
        }
      }

      const sortedSeasons = sortSeasons(seasonsObj);

      // The show's credits sidecar, found apart from the TMDB work above, so a
      // frozen show publishes it too. Absence is read off the show listing
      // that drove `seasons`; the file is never parsed.
      const showCredits = await locateCreditsSidecar({
        listing: showFileSet,
        dir: showPath,
        fileName: CREDITS_FILE_NAME,
        url: `${prefixPath}/tv/${encodedShowName}/${encodeURIComponent(CREDITS_FILE_NAME)}`,
        libraryRelativePath: `tv/${showName}/${CREDITS_FILE_NAME}`,
      });

      // File paths + cache-bust hashes come from the SAME resolve that built the
      // show-asset URLs (processShowAssets → resolveImage: one set lookup + one
      // stat per kind). URL filename, *_file_path, and *_hash cannot diverge.
      const posterFilePath = assetsResult.resolved.poster?.path ?? null;
      const logoFilePath = assetsResult.resolved.logo?.path ?? null;
      const backdropFilePath = assetsResult.resolved.backdrop?.path ?? null;
      const imageHashes = imageHashesFromResolved(assetsResult.resolved);

      // Calculate final directory hash after all processing (files may have been created).
      // Use the same depth as the initial check so the stored hash compares
      // apples-to-apples on the next scan.
      const finalHash = await calculateDirectoryHash(showPath, TV_DIR_HASH_MAX_DEPTH);

      // Manual focal override comes from the tmdb.config hoisted at the top of
      // the per-show iteration — the generator only ever writes tmdb_id back,
      // so backdrop_focal can't have moved since that read.
      const manualFocal = tmdbConfig.backdrop_focal ?? null;
      const backdropFocalSuggested = backdropFilePath ? await detectBackdropFocal(backdropFilePath) : null;

      // Save to database
      await saveTVShow(
        showName,
        metadataResult.metadata,
        metadataResult.metadataUrl,
        assetsResult.poster,
        assetsResult.posterBlurhash,
        assetsResult.logo,
        // logoBlurhash: a logo has no blurhash, and /media/tv does not
        // publish the column.
        null,
        assetsResult.backdrop,
        assetsResult.backdropBlurhash,
        sortedSeasons,
        posterFilePath,
        backdropFilePath,
        logoFilePath,
        basePath,
        finalHash,
        manualFocal,
        backdropFocalSuggested,
        imageHashes,
        pristineMetadata,
        sourceUrls,
        showMediaId,
        // The DURABLE date only — see the matching note in movie-scanner.mjs.
        showIdentity.durableFirstSeen,
        showCredits,
        showCreditsNeedReread(showCredits, sortedSeasons)
      );

      // Immediately regenerate the metadata hash using the fresh data just saved.
      // The scheduled hash job filters by episode mtime and would miss changes where
      // only tmdb.config or images changed, so we generate here to avoid the gap.
      // Unconditional (F-2, shipped in Branch 4): the old `if (storedHash)` gate
      // skipped brand-new shows, so their first hash waited for the sweep or a
      // per-title GET. (A dirHashChanged-only gate would be wrong too — an
      // images-retry pass can change the row without the tick-start hash having
      // moved, and the post-download save makes the NEXT tick's hash compare
      // clean, so this tick is the only one that sees the change.)
      const freshShow = await getTVShowByName(showName);
      if (freshShow) {
        await generateTVShowHashes(db, freshShow);
      }

      // Air-date-aware backfill of thin episode metadata. Runs AFTER finalHash
      // is stored, so any rewrite is picked up by the next scan's dirHashChanged
      // path (seasons JSON rebuilt → fresh URL token → episode hash moves → resync).
      try {
        const tmdbId = metadataResult.metadata ? JSON.parse(metadataResult.metadata)?.id : null;
        if (tmdbId) {
          // updateAllowed is hoisted once per show — same update_metadata gate
          // the generator itself enforces in generateForShow.
          await backfillMissingEpisodes(showName, showPath, { ...tmdbConfig, tmdb_id: tmdbId }, sortedSeasons, new Date(), updateAllowed);
        }
      } catch (err) {
        logger.warn(`Episode metadata backfill skipped for ${showName}: ${err.message}`);
      }
    }

    // Remove TV shows from the database that no longer exist in the file
    // system. Cascade (R-4 + F-3, Branch 5): clear the show's cooldown row,
    // its per-episode backfill rows, the records of when TMDB was last asked
    // about it and its seasons, and its stored metadata hashes too — a same-named show
    // re-added later must start clean, not inherit its predecessor's retry
    // history or serve its frozen hash.
    for (const showName of existingShowNames) {
      await removeTVShow(showName);
      await clearMissingMediaData(showName);
      await clearEpisodeRetryForShow(showName);
      await clearShowDetailsCheck(showName);
      await clearSeasonDetailsChecks(showName);
      await deleteHashesForMedia(db, 'tv', showName);
    }
  } catch (error) {
    logger.error('Error during database update: ' + error);
    failure = error;
  }

  return { titles: total, reprocessed, error: failure };
}

/**
 * Bring one show's details up to date when that is due, and record the attempt.
 * What "due" means, and all reading of the details, is refreshShowDetails'; it
 * also holds the `update_metadata` freeze.
 *
 * @returns {Promise<Object|null>} refreshShowDetails' outcome, or null when the
 *   check itself broke: that costs this show its check, never the scan.
 */
async function refreshDetailsIfDue({ showName, ...opts }) {
  try {
    const outcome = await refreshShowDetails({ showName, ...opts });
    if (outcome.attempted) await recordShowDetailsCheck(showName, outcome);
    return outcome;
  } catch (err) {
    logger.warn(`Show details check failed for ${showName}: ${err.message}`);
    return null;
  }
}

/**
 * The seasons of a stored show that TMDB can be asked about: numbered folders,
 * with the episodes published from each.
 *
 * @param {string} showPath - absolute path to the show directory
 * @param {Object} seasons - seasonName -> seasonData
 */
function numberedSeasons(showPath, seasons) {
  return Object.entries(seasons || {}).flatMap(([seasonName, seasonData]) => {
    const seasonNumber = seasonName.match(/\d+/);
    if (!seasonNumber) return []; // non-numeric folder (e.g. "Specials")
    return [{
      seasonNumber: parseInt(seasonNumber[0], 10),
      seasonPath: join(showPath, seasonName),
      episodes: Object.values(seasonData.episodes || {}).filter((ep) => ep.episodeNumber != null),
    }];
  });
}

/**
 * Bring the episodes of a show's due seasons up to date, and record which
 * seasons were asked about. What "due" means, and all reading of the details,
 * is refreshDueSeasons'; it also holds the `update_metadata` freeze.
 *
 * @returns {Promise<Array<{seasonNumber: number, answered: boolean, written: number}>>}
 */
async function refreshSeasonsIfDue({ showName, showPath, seasons, ...opts }) {
  const outcomes = await refreshDueSeasons({
    showName,
    seasons: numberedSeasons(showPath, seasons).map(({ episodes, ...season }) => ({
      ...season, episodeNumbers: episodes.map((ep) => ep.episodeNumber),
    })),
    ...opts,
  });
  if (outcomes.length > 0) await recordSeasonDetailsChecks(showName, outcomes);
  return outcomes;
}

// ── Air-date-aware episode-metadata backfill ──────────────────────────────────
// An additive trigger (beside refreshSeasonsIfDue) that re-pulls thin per-episode
// metadata once it's likely available upstream, and fetches a picture that is
// missing though the details name one. The scanner does only cheap, schema-free
// work here — a zero-I/O proxy to spot candidates and cooldown-table
// bookkeeping. ALL metadata-content / TMDB-schema / air-date decisions live in
// MetadataGenerator.refreshMissingEpisodes (scanner I/O contract). See
// plans/AIR_DATE_AWARE_EPISODE_BACKFILL.md.
//
// Respects the same update_metadata freeze as the rest of the pipeline (see
// isUpdateAllowed in generateForShow/generateForMovie): both call sites below
// pass it in, so a show frozen via tmdb.config gets zero backfill activity.

/**
 * End-of-scan hook: hand episodes that have details but no picture to the
 * generator, for an air-date-aware re-pull of a thin one and the picture of a
 * complete one, then persist the per-episode cooldown from what it did.
 *
 * Performance: a fully-complete show does only an in-memory walk and returns
 * before any DB/FS work — the pre-filter `ep.metadata && !ep.thumbnail` lets
 * complete episodes (which have a downloaded thumbnail) fall through with zero
 * I/O. Scope: pure missing-file episodes (no per-episode JSON) are left to the
 * existing `dirHashChanged` generator path; this targets "file present but TMDB
 * was thin at fetch time" and "picture deleted since".
 *
 * @param {string} showName
 * @param {string} showPath - absolute path to the show directory
 * @param {Object} tmdbConfig - the show's tmdb.config, with its id
 * @param {Object} seasons  - the built sortedSeasons (seasonName -> seasonData)
 * @param {Date}   now
 * @param {boolean} [updateAllowed=false] - `isUpdateAllowed(tmdbConfig)` for this
 *   show, computed by the caller (which already owns tmdb.config I/O). Mirrors the
 *   gate MetadataGenerator.generateForShow/generateForMovie enforce for the rest of
 *   the TMDB pipeline — an operator-frozen show (`update_metadata:false`, e.g.
 *   after a bad auto-match) must not have episodes silently re-pulled via this
 *   side channel. Defaults to `false` (fail closed): a future call site that
 *   forgets to pass it gets no backfill rather than reproducing this bug.
 */
async function backfillMissingEpisodes(showName, showPath, tmdbConfig, seasons, now, updateAllowed = false) {
  if (!updateAllowed) return 0;

  // 1. Zero-I/O pre-filter from presence flags already on episodeData.
  const candidates = [];
  for (const { seasonNumber, seasonPath, episodes } of numberedSeasons(showPath, seasons)) {
    for (const ep of episodes) {
      // Complete-looking (has file + thumbnail) or no file at all → skip, no I/O.
      if (!ep.metadata || ep.thumbnail) continue;
      candidates.push({ seasonNumber, episodeNumber: ep.episodeNumber, seasonPath });
    }
  }
  if (candidates.length === 0) return 0; // healthy show: nothing beyond the in-memory walk

  // 2. Annotate each candidate with its cooldown state (DB), then hand off — the
  //    generator owns the sparse check, air_date read, due-gate, and fetch.
  const rows = await getEpisodeRetryRows(showName);
  const lastAttemptOf = new Map(rows.map((r) => [`${r.seasonNumber}|${r.episodeNumber}`, r.lastAttempt]));
  for (const c of candidates) {
    c.lastAttempt = lastAttemptOf.get(`${c.seasonNumber}|${c.episodeNumber}`) ?? null;
  }

  const outcomes = await refreshMissingEpisodes(tmdbConfig, candidates, { now, showName });

  // 3. Persist the cooldown purely from the generator's outcomes (no schema here).
  //    A fresh WRITE (details or picture) resolves the episode → clear any
  //    cooldown row so it doesn't linger forever. An EXPIRED episode (past the
  //    give-up window — the backfill will never retry it) gets its row pruned too,
  //    but only when a row actually exists: `expired` stays true forever for a
  //    permanently-thin old episode (TMDB has no still), so an unconditional
  //    DELETE would be a per-tick write-transaction no-op for every such episode.
  //    Only a fetch that came back still thin (or failed) stamps the cooldown to
  //    back off for EPISODE_MISSING_RETRY_DAYS.
  let written = 0, retried = 0;
  for (const o of outcomes) {
    if (o.written ||
        (o.expired && lastAttemptOf.has(`${o.seasonNumber}|${o.episodeNumber}`))) {
      await clearEpisodeRetry(showName, o.seasonNumber, o.episodeNumber);
      if (o.written) written++;
    } else if (o.attempted) {
      await recordEpisodeAttempt(showName, o.seasonNumber, o.episodeNumber, o.airDate);
      retried++;
    }
  }
  if (written || retried) {
    logger.info('scanner: episode metadata backfill pass', {
      'media.name': showName, 'media.type': 'tv', written, retried,
    });
  }

  // Count of episodes (re)written this pass. The fast-skip caller uses this to
  // decide whether to reprocess the show inline (rebuild seasons + rehash) so a
  // fill-in reaches the frontend in one scan instead of two.
  return written;
}
