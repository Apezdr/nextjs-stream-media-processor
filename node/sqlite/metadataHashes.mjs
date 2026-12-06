import { createHash } from 'crypto';
import { createCategoryLogger } from '../lib/logger.mjs';
import { withRetry, withDb, withWriteTx, getMovies, getTVShows, getTVShowByName } from '../sqliteDatabase.mjs';
import { getAutoCaptionsConfigCached } from '../components/caption-generator/data-access/caption-config.mjs';

const logger = createCategoryLogger('metadataHashes');

// Current version of the hash data structure
export const HASH_DATA_VERSION = 1;

/**
 * Per-item hashes are computed at scan time and stored in SQLite. Auto-caption
 * stubs, however, are injected at READ time from `app_config.autoCaptions` —
 * so a stored hash never reflects the stub state. Without this mix-in, toggling
 * `autoCaptions.enabled` or adding a language would not invalidate any per-item
 * hash, and Next.js's hash-skip optimisation would silently swallow the change.
 *
 * The fix: derive a deterministic fingerprint from the current autoCaptions
 * config state and combine it with each stored hash before returning. Toggling
 * the flag or changing the language list now naturally invalidates all hashes
 * for one sync cycle (after which they stabilise again until the next change).
 *
 * `stubRule` is the same lever for a change in WHICH titles get a stub under
 * an unchanged config. Rule 2: only a title whose video has an audio track
 * tagged with the caption's language (caption-stubs.mjs). Without the bump the
 * titles that lost their stub would keep it in every consumer for ever, their
 * stored hashes not having moved. Raise it whenever that rule changes.
 */
const AUTO_CAPTION_STUB_RULE = 2;

async function getAutoCaptionsContextHash() {
  try {
    const config = await getAutoCaptionsConfigCached();
    const sortedLangs = Array.isArray(config?.languages)
      ? [...config.languages].map(String).sort()
      : [];
    const fingerprint = JSON.stringify({
      enabled: Boolean(config?.enabled),
      languages: sortedLangs,
      stubRule: AUTO_CAPTION_STUB_RULE,
    });
    return createHash('sha1').update(fingerprint).digest('hex');
  } catch (err) {
    logger.warn(`autoCaptions context hash unavailable: ${err.message} — using stable fallback`);
    return 'autoCaptions-unavailable';
  }
}

function mixAutoCaptionsHash(baseHash, contextHash) {
  if (!baseHash) return baseHash;
  return createHash('sha1').update(`${baseHash}:${contextHash}`).digest('hex');
}

/**
 * Initialize the metadata_hashes table in the database
 * @param {Object} db - SQLite database connection
 */
export async function initializeMetadataHashesTable(db) {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS metadata_hashes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      media_type TEXT NOT NULL,
      title TEXT NOT NULL,
      season_number TEXT,
      episode_key TEXT,
      hash TEXT NOT NULL,
      content_hash TEXT,
      last_modified TIMESTAMP,
      hash_generated TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      data_version INTEGER NOT NULL,
      UNIQUE(media_type, title, season_number, episode_key)
    );

    CREATE INDEX IF NOT EXISTS idx_metadata_hashes_lookup ON metadata_hashes(media_type, title, season_number, episode_key);
    CREATE INDEX IF NOT EXISTS idx_metadata_hashes_modified ON metadata_hashes(last_modified);
  `);

  // Idempotent migration for installs created before content_hash existed.
  // SQLite throws "duplicate column name" if the column is already present — swallow that.
  try {
    await db.exec(`ALTER TABLE metadata_hashes ADD COLUMN content_hash TEXT`);
  } catch (err) {
    if (!/duplicate column name/i.test(err?.message || '')) throw err;
  }

  // One-time cleanup of historical duplicate rows. Before storeHash switched to
  // delete-then-insert, null-keyed rows (movies + show-level) never deduped and
  // accumulated one row per regeneration. GROUP BY treats NULLs as a single
  // group (unlike UNIQUE), so MAX(id) keeps the most recently written row per
  // logical key and discards the rest. Idempotent: a no-op once collapsed.
  const dupCleanup = await db.run(`
    DELETE FROM metadata_hashes
    WHERE id NOT IN (
      SELECT MAX(id) FROM metadata_hashes
      GROUP BY media_type, title, season_number, episode_key
    )
  `);
  if (dupCleanup?.changes) {
    logger.info(`Metadata hashes: collapsed ${dupCleanup.changes} duplicate row(s)`);
  }

  logger.info('Metadata hashes table initialized');
}

/**
 * Deterministic JSON serialization: sorts object keys at EVERY nesting level and
 * includes ALL keys. Mirrors `JSON.stringify` semantics otherwise — honors
 * `toJSON` (e.g. Date), drops `undefined`/function/symbol-valued object keys, and
 * emits `null` for those in arrays.
 *
 * This replaces the previous `JSON.stringify(data, Object.keys(data).sort())`,
 * whose second argument is an array *replacer* (a key allowlist), NOT a key sort.
 * JSON.stringify applies that allowlist at every level, so nested keys absent from
 * the top-level list were silently stripped — notably `urls.poster`/`urls.backdrop`/
 * `urls.logo` in movie hashes. The result: a movie image swap (incl. svg→png) never
 * moved its metadata hash, so the frontend sync gate skipped it forever and the new
 * image never propagated. Sorting recursively here keeps determinism without
 * dropping any field.
 *
 * @param {*} value - The value to serialize
 * @returns {string|undefined} - Stable JSON string, or undefined for values JSON omits
 */
function stableStringify(value) {
  // Honor toJSON (Date, etc.) exactly like JSON.stringify does.
  if (value !== null && typeof value === 'object' && typeof value.toJSON === 'function') {
    value = value.toJSON();
  }
  const t = typeof value;
  if (t === 'undefined' || t === 'function' || t === 'symbol') return undefined;
  if (value === null || t !== 'object') return JSON.stringify(value); // string/number/boolean/null
  if (Array.isArray(value)) {
    return '[' + value.map((el) => stableStringify(el) ?? 'null').join(',') + ']';
  }
  const parts = [];
  for (const key of Object.keys(value).sort()) {
    const serialized = stableStringify(value[key]);
    if (serialized === undefined) continue; // drop undefined/function/symbol-valued keys, like JSON.stringify
    parts.push(JSON.stringify(key) + ':' + serialized);
  }
  return '{' + parts.join(',') + '}';
}

/**
 * Generate a deterministic hash for an object. Every field (including nested keys
 * like `urls.logo`) contributes, so image/asset changes move the hash.
 * @param {Object} data - The data to hash
 * @returns {string} - The hash value
 */
export function generateHash(data) {
  return createHash('sha1').update(stableStringify(data)).digest('hex');
}

/**
 * Store or update a hash in the database
 * @param {Object} db - SQLite database connection
 * @param {string} mediaType - 'movies' or 'tv'
 * @param {string} title - Movie or TV show title
 * @param {string|null} seasonNumber - Season number or null for movies/show-level
 * @param {string|null} episodeKey - Episode key (SxxExx) or null for movies/seasons/show-level
 * @param {string} hash - The calculated hash value
 * @param {string} lastModified - ISO timestamp of when the source content was last modified
 * @param {string|null} [contentHash=null] - Aggregate hash of child content (used only for
 *   show-level rows: SHA1 of sorted per-episode hashes). Invalidates when any video file changes,
 *   letting the Next.js client detect video-file swaps without TMDB metadata edits.
 */
export async function storeHash(db, mediaType, title, seasonNumber, episodeKey, hash, lastModified, contentHash = null) {
  try {
    // Delete-then-insert instead of INSERT ... ON CONFLICT.
    //
    // The table declares UNIQUE(media_type, title, season_number, episode_key),
    // but SQLite treats NULLs as DISTINCT in UNIQUE constraints. Movie and
    // show-level rows carry NULL season_number AND episode_key, so they never
    // conflict — every call INSERTed a brand-new duplicate row, and the table
    // accumulated dozens of rows per movie (the bulk endpoint then served a
    // nondeterministic one). DELETE with `IS ?` is null-safe and collapses any
    // pre-existing duplicates for this key before inserting the fresh row, so
    // exactly one row per logical key survives.
    //
    // Atomicity: inside withWriteTx (e.g. updateAllMovieHashes) the two
    // statements commit together. In the bare-call paths (scanner, route) they
    // run as separate autocommits; node-sqlite3 serializes statements on the
    // singleton connection and a given title isn't hashed concurrently, so a
    // race is improbable — and self-healing regardless, since the next call's
    // DELETE removes any stray duplicate.
    await withRetry(() =>
      db.run(
        `DELETE FROM metadata_hashes
         WHERE media_type = ? AND title = ? AND season_number IS ? AND episode_key IS ?`,
        [mediaType, title, seasonNumber, episodeKey]
      )
    );
    await withRetry(() =>
      db.run(
        `INSERT INTO metadata_hashes
          (media_type, title, season_number, episode_key, hash, content_hash, last_modified, data_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [mediaType, title, seasonNumber, episodeKey, hash, contentHash, lastModified, HASH_DATA_VERSION]
      )
    );
    logger.debug(`Stored hash for ${mediaType}/${title}${seasonNumber ? '/' + seasonNumber : ''}${episodeKey ? '/' + episodeKey : ''}`);
  } catch (error) {
    logger.error(`Error storing hash: ${error.message}`);
    throw error;
  }
}

/**
 * Get a hash from the database
 * @param {Object} db - SQLite database connection
 * @param {string} mediaType - 'movies' or 'tv'
 * @param {string} title - Movie or TV show title
 * @param {string|null} seasonNumber - Season number or null for movies/show-level
 * @param {string|null} episodeKey - Episode key (SxxExx) or null for movies/seasons/show-level
 * @returns {Promise<Object|null>} - The hash record or null if not found
 */
export async function getHash(db, mediaType, title, seasonNumber = null, episodeKey = null) {
  try {
    return await withRetry(() =>
      db.get(
        `SELECT * FROM metadata_hashes
         WHERE media_type = ? AND title = ? AND season_number IS ? AND episode_key IS ?
         ORDER BY hash_generated DESC LIMIT 1`,
        [mediaType, title, seasonNumber, episodeKey]
      )
    );
  } catch (error) {
    logger.error(`Error getting hash: ${error.message}`);
    throw error;
  }
}

/**
 * Get all hashes for a specific media type
 * @param {Object} db - SQLite database connection
 * @param {string} mediaType - 'movies' or 'tv'
 * @returns {Promise<Object>} - Object with media type hash and title-level hashes
 */
export async function getMediaTypeHashes(db, mediaType) {
  try {
    // Check if we need to generate hashes first
    if (mediaType === 'movies') {
      // Check if we have any movie hashes
      const movieHashCount = await withRetry(() => 
        db.get(
          `SELECT COUNT(*) as count 
           FROM metadata_hashes 
           WHERE media_type = 'movies' AND season_number IS NULL AND episode_key IS NULL`
        )
      );
      
      // If no movie hashes exist, generate them — full-library pass (no
      // sinceTimestamp). Passing the db handle here used to land in the
      // sinceTimestamp parameter, turning the bootstrap into a silent no-op
      // (Invalid Date filtered every row out); updateAllMovieHashes opens its
      // own write transaction and never needed the handle.
      if (movieHashCount.count === 0) {
        logger.info('No movie hashes found, generating them now');
        await updateAllMovieHashes();
      }
    } else if (mediaType === 'tv') {
      // Check if we have any TV show hashes
      const tvHashCount = await withRetry(() => 
        db.get(
          `SELECT COUNT(*) as count 
           FROM metadata_hashes 
           WHERE media_type = 'tv' AND season_number IS NULL AND episode_key IS NULL`
        )
      );
      
      // If no TV show hashes exist, generate them — full-library pass (no
      // sinceTimestamp; see the movie bootstrap note above).
      if (tvHashCount.count === 0) {
        logger.info('No TV show hashes found, generating them now');
        await updateAllTVShowHashes();
      }
    }
    
    // Get all title-level hashes for this media type. ORDER BY hash_generated
    // ASC so that if any duplicate rows still exist (e.g. a race before the
    // next storeHash collapses them), the most-recently-generated row wins the
    // `hashesMap[title] = ...` overwrite below — deterministic, never an
    // arbitrary stale row.
    const titleHashes = await withRetry(() =>
      db.all(
        `SELECT title, hash, content_hash, last_modified, hash_generated
         FROM metadata_hashes
         WHERE media_type = ? AND season_number IS NULL AND episode_key IS NULL
         ORDER BY hash_generated ASC`,
        [mediaType]
      )
    );

    const autoCaptionsContext = await getAutoCaptionsContextHash();

    // Format the result as a map of titles to hashes. contentHash is included
    // when present (TV shows, post-migration); null for movies and pre-migration rows.
    // Both fields are mixed with the autoCaptions context so the Next.js
    // hash-skip can detect config changes (see getAutoCaptionsContextHash docs).
    const hashesMap = {};
    for (const record of titleHashes) {
      hashesMap[record.title] = {
        hash: mixAutoCaptionsHash(record.hash, autoCaptionsContext),
        contentHash: mixAutoCaptionsHash(record.content_hash, autoCaptionsContext),
        lastModified: record.last_modified,
        generated: record.hash_generated
      };
    }
    
    // Calculate a hash of all title hashes to represent the entire media type
    const mediaTypeHash = generateHash(hashesMap);
    
    return {
      hash: mediaTypeHash,
      titles: hashesMap,
      generated: new Date().toISOString()
    };
  } catch (error) {
    logger.error(`Error getting media type hashes: ${error.message}`);
    throw error;
  }
}

/**
 * Get all season hashes for a specific TV show
 * @param {Object} db - SQLite database connection
 * @param {string} title - TV show title
 * @returns {Promise<Object>} - Object with show hash and season-level hashes
 */
export async function getShowHashes(db, title) {
  try {
    // Check if we need to generate hashes for this show
    const showHash = await getHash(db, 'tv', title);
    
    if (!showHash) {
      // If no show hash exists, generate it
      logger.info(`No hash found for TV show: ${title}, generating now`);
      const show = await getTVShowByName(title);
      
      if (show) {
        await generateTVShowHashes(db, show);
      } else {
        logger.warn(`TV show not found: ${title}`);
      }
    }
    
    // Get the updated show hash
    const updatedShowHash = await getHash(db, 'tv', title);
    
    // Get all season-level hashes for this show
    const seasonHashes = await withRetry(() =>
      db.all(
        `SELECT season_number, hash, last_modified, hash_generated
         FROM metadata_hashes
         WHERE media_type = 'tv' AND title = ? AND season_number IS NOT NULL AND episode_key IS NULL`,
        [title]
      )
    );

    const autoCaptionsContext = await getAutoCaptionsContextHash();

    // Format the result as a map of season numbers to hashes
    const seasonsMap = {};
    for (const record of seasonHashes) {
      seasonsMap[record.season_number] = {
        hash: mixAutoCaptionsHash(record.hash, autoCaptionsContext),
        lastModified: record.last_modified,
        generated: record.hash_generated
      };
    }

    return {
      hash: updatedShowHash ? mixAutoCaptionsHash(updatedShowHash.hash, autoCaptionsContext) : null,
      seasons: seasonsMap,
      generated: new Date().toISOString()
    };
  } catch (error) {
    logger.error(`Error getting show hashes: ${error.message}`);
    throw error;
  }
}

/**
 * Get all episode hashes for a specific season of a TV show
 * @param {Object} db - SQLite database connection
 * @param {string} title - TV show title
 * @param {string} seasonNumber - Season number
 * @returns {Promise<Object>} - Object with season hash and episode-level hashes
 */
export async function getSeasonHashes(db, title, seasonNumber) {
  try {
    // Check if we need to generate hashes for this season
    const seasonHash = await getHash(db, 'tv', title, seasonNumber);
    
    if (!seasonHash) {
      // If no season hash exists, generate it
      logger.info(`No hash found for season ${seasonNumber} of ${title}, generating now`);
      const show = await getTVShowByName(title);
      
      if (show) {
        // Check if this season exists
        const seasonKey = `Season ${seasonNumber}`;
        if (show.seasons[seasonKey]) {
          await generateTVShowHashes(db, show);
        } else {
          logger.warn(`Season ${seasonNumber} not found for TV show: ${title}`);
        }
      } else {
        logger.warn(`TV show not found: ${title}`);
      }
    }
    
    // Get the updated season hash
    const updatedSeasonHash = await getHash(db, 'tv', title, seasonNumber);
    
    // Get all episode-level hashes for this season
    const episodeHashes = await withRetry(() =>
      db.all(
        `SELECT episode_key, hash, last_modified, hash_generated
         FROM metadata_hashes
         WHERE media_type = 'tv' AND title = ? AND season_number = ? AND episode_key IS NOT NULL`,
        [title, seasonNumber]
      )
    );

    const autoCaptionsContext = await getAutoCaptionsContextHash();

    // Format the result as a map of episode keys to hashes. Episode hashes are
    // the gate that EpisodeSyncService.ts:106 uses to skip per-episode work, so
    // mixing the autoCaptions fingerprint here is what actually unblocks the
    // auto-stub from reaching MongoDB on a config toggle.
    const episodesMap = {};
    for (const record of episodeHashes) {
      episodesMap[record.episode_key] = {
        hash: mixAutoCaptionsHash(record.hash, autoCaptionsContext),
        lastModified: record.last_modified,
        generated: record.hash_generated
      };
    }

    return {
      hash: updatedSeasonHash ? mixAutoCaptionsHash(updatedSeasonHash.hash, autoCaptionsContext) : null,
      episodes: episodesMap,
      generated: new Date().toISOString()
    };
  } catch (error) {
    logger.error(`Error getting season hashes: ${error.message}`);
    throw error;
  }
}

/**
 * Generate and store hashes for a movie
 * @param {Object} db - SQLite database connection
 * @param {Object} movie - Movie data
 */
export async function generateMovieHashes(db, movie) {
  try {
    // Extract relevant fields for hashing. `metadata` carries the
    // movies.metadata column value VERBATIM: the scanner's canonically
    // serialized metadata.json fingerprint (compact JSON.stringify of the
    // parsed file, or a serialized {mtime,size} fallback marker — the
    // canonical serialization lives in movie-scanner.mjs). Without it the
    // hash only advances on mp4 mtime changes, so TMDB-id edits never
    // propagate to client caches. Both callers must feed the DB read-side
    // view (scanner: getMovieByName after saveMovie; scheduled sweep:
    // getMovies) so their inputs are byte-identical — hashing any in-memory
    // scanner object here would reintroduce the F-1 hash oscillation.
    const hashableData = {
      _id: movie._id,
      name: movie.name,
      urls: movie.urls,
      hdr: movie.hdr,
      mediaQuality: movie.mediaQuality,
      metadataUrl: movie.metadataUrl,
      metadata: movie.metadata,
      // Identity lives OUTSIDE `urls`, so it was the one published movie field
      // no hash covered: an identity-only change (a repoint, or firstSeen
      // landing) could never reach a hash-gated consumer. Both values come from
      // the DB read-side view like everything else here, and firstSeen is the
      // durable sidecar date or null — never a per-pass timestamp.
      // replacedFirstSeen is folded in only when set, as it is published: a
      // key with a null value here would move every movie's hash once.
      mediaIdentity: {
        id: movie.media_id ?? null,
        firstSeen: movie.first_seen ?? null,
        ...(movie.first_seen_replaced ? { replacedFirstSeen: movie.first_seen_replaced } : {}),
      },
      // Stable null fallback, NOT a fresh timestamp: this value is folded
      // into the hash, so a per-call `new Date()` would move the stored hash
      // on every regeneration for rows without a media mtime (no mp4 found /
      // getInfo failed) and force pointless frontend resyncs.
      lastModified: movie.urls?.mediaLastModified || null
    };
    
    // Generate hash
    const hash = generateHash(hashableData);
    
    // Store the hash
    await storeHash(
      db, 
      'movies', 
      movie.name, 
      null, 
      null, 
      hash, 
      hashableData.lastModified
    );
    
    logger.debug(`Generated hash for movie: ${movie.name}`);
  } catch (error) {
    logger.error(`Error generating movie hash for ${movie.name}: ${error.message}`);
  }
}

/**
 * Generate and store hashes for a TV show and its seasons/episodes
 * @param {Object} db - SQLite database connection
 * @param {Object} show - TV show data
 */
export async function generateTVShowHashes(db, show) {
  try {
    // Generate show-level hash (metadata content + asset paths — TMDB edits).
    // Folds the parsed metadata.json *content* in (mirrors generateMovieHashes)
    // so a content change (e.g. tmdb_id edit with unchanged images) moves the
    // hash. metadata_path is intentionally omitted: it's a constant locator that
    // adds nothing once content is folded in, and including it would absorb the
    // serve-time directory_hash cache-bust (getTVShows*), polluting this hash
    // with every directory change and blurring the showHash/contentHash split.
    const showHashableData = {
      name: show.name,
      metadata: show.metadata,
      poster: show.poster,
      logo: show.logo,
      backdrop: show.backdrop,
      // Show-level identity is published on /media/tv; fold it in so it can
      // converge on a hash-gated consumer (same rule as the episode hash below).
      mediaIdentity: { id: show.media_id ?? null, firstSeen: show.first_seen ?? null },
      seasonKeys: Object.keys(show.seasons)
    };

    const showHash = generateHash(showHashableData);

    // Accumulate episode hashes across all seasons so we can compute a show-level
    // contentHash at the end. This gives the Next.js client a signal that
    // invalidates when any video file changes (same mtime/URL inputs that drive
    // the per-episode hash below), complementing the TMDB-metadata-only showHash.
    const episodeHashes = [];
    // Season hashes join the contentHash too. A consumer that skips unchanged
    // shows decides from the show hash and the contentHash alone — it never
    // reads a season hash — and `season_poster` is in neither of those. A
    // changed or removed season poster therefore never reached its normal sync.
    const seasonHashes = [];

    // Generate and store season-level hashes
    for (const [seasonName, seasonData] of Object.entries(show.seasons)) {
      // Extract season number from name (e.g., "Season 1" -> "1")
      const seasonNumber = seasonName.replace(/Season\s+/i, '');

      // Generate season-level hash
      const seasonHashableData = {
        seasonNumber: seasonData.seasonNumber,
        season_poster: seasonData.season_poster,
        episodeKeys: Object.keys(seasonData.episodes)
      };

      const seasonHash = generateHash(seasonHashableData);
      seasonHashes.push(`${seasonName}:${seasonHash}`);

      // Store season-level hash
      await storeHash(
        db,
        'tv',
        show.name,
        seasonNumber,
        null,
        seasonHash,
        new Date().toISOString()
      );

      // Generate and store episode-level hashes
      for (const [episodeKey, episodeData] of Object.entries(seasonData.episodes)) {
        // Generate episode-level hash
        // The frontend's incremental sync is gated on these hashes: an episode
        // whose hash has not moved is skipped entirely, whatever else changed
        // in its payload. So every field the payload publishes and a consumer
        // acts on MUST be folded in here, or that field can never converge.
        //
        // mediaIdentity / sources / jitEligible / jitUrl were emitted for a
        // release without being hashed, which meant TV clients would never see
        // them and — worse — flipping the JIT toggle off could not propagate to
        // episodes. Movies were unaffected because generateMovieHashes folds
        // `urls` wholesale, which is where their copies live.
        //
        // sources[] ordering is deterministic (VIDEO_EXTENSIONS priority, then
        // filename), so including it cannot make this hash flap.
        const episodeHashableData = {
          _id: episodeData._id,
          mediaIdentity: episodeData.mediaIdentity,
          filename: episodeData.filename,
          videoURL: episodeData.videoURL,
          sources: episodeData.sources,
          jitEligible: episodeData.jitEligible,
          jitUrl: episodeData.jitUrl,
          mediaLastModified: episodeData.mediaLastModified,
          hdr: episodeData.hdr,
          mediaQuality: episodeData.mediaQuality,
          thumbnail: episodeData.thumbnail,
          metadata: episodeData.metadata,
          chapters: episodeData.chapters,
          subtitles: episodeData.subtitles,
          // What the probe says about the file. A consumer stores these (size,
          // duration, dimensions), and they can change with the file left as
          // it is — a re-probe after an .info version bump corrects them — so
          // mediaLastModified does not stand in for them. The length and
          // dimensions are published in the season's maps, keyed by episode.
          additionalMetadata: episodeData.additionalMetadata,
          length: seasonData.lengths?.[episodeKey],
          dimensions: seasonData.dimensions?.[episodeKey]
        };

        const episodeHash = generateHash(episodeHashableData);
        episodeHashes.push(episodeHash);

        // Store episode-level hash
        await storeHash(
          db,
          'tv',
          show.name,
          seasonNumber,
          episodeKey,
          episodeHash,
          episodeData.mediaLastModified || new Date().toISOString()
        );
      }
    }

    // Deterministic aggregate — sort before hashing so season/episode iteration
    // order doesn't affect the result.
    const contentHash = generateHash({
      episodes: episodeHashes.slice().sort(),
      seasons: seasonHashes.slice().sort()
    });

    // Store show-level hash with its aggregated contentHash. Must run AFTER the
    // episode loops so contentHash is available.
    await storeHash(
      db,
      'tv',
      show.name,
      null,
      null,
      showHash,
      new Date().toISOString(),
      contentHash
    );

    logger.debug(`Generated hashes for TV show: ${show.name}`);
  } catch (error) {
    logger.error(`Error generating TV show hashes for ${show.name}: ${error.message}`);
  }
}

/**
 * Get movies modified since a specific timestamp
 * @param {string} sinceTimestamp - ISO timestamp to filter by
 * @returns {Promise<Array>} - Array of movies modified since the timestamp
 */
export async function getMoviesModifiedSince(sinceTimestamp) {
  try {
    const allMovies = await getMovies();
    
    // Filter movies that have been modified since the timestamp
    return allMovies.filter(movie => {
      const mediaLastModified = movie.urls?.mediaLastModified;
      return mediaLastModified && new Date(mediaLastModified) >= new Date(sinceTimestamp);
    });
  } catch (error) {
    logger.error(`Error getting movies modified since ${sinceTimestamp}: ${error.message}`);
    throw error;
  }
}

/**
 * Update hashes for all movies in the database. Opens its own write
 * transaction — callers pass at most a sinceTimestamp, never a db handle.
 * @param {string} [sinceTimestamp] - Optional timestamp to filter movies modified since
 */
export async function updateAllMovieHashes(sinceTimestamp = null) {
  return withWriteTx("main", async (db) => {
    try {
      // Get movies to process - either all movies or only recently modified ones
      const movies = sinceTimestamp
        ? await getMoviesModifiedSince(sinceTimestamp)
        : await getMovies();
      
      if (movies.length === 0) {
        logger.info('No movies to update metadata hashes for');
        return;
      }
      
      logger.info(`Updating hashes for ${movies.length} movies${sinceTimestamp ? ` modified since ${sinceTimestamp}` : ''}`);
      
      for (const movie of movies) {
        await generateMovieHashes(db, movie);
      }
      
      logger.info('Movie hashes update completed successfully');
    } catch (error) {
      logger.error(`Error updating movie hashes: ${error.message}`);
      throw error;
    }
  });
}

/**
 * Get TV shows with episodes modified since a specific timestamp
 * @param {string} sinceTimestamp - ISO timestamp to filter by
 * @returns {Promise<Array>} - Array of TV shows with modified episodes
 */
export async function getTVShowsModifiedSince(sinceTimestamp) {
  try {
    const allShows = await getTVShows();
    
    // Filter shows that have episodes modified since the timestamp
    return allShows.filter(show => {
      // Check any episode in any season for modification
      for (const seasonName in show.seasons) {
        const season = show.seasons[seasonName];
        for (const episodeKey in season.episodes) {
          const episode = season.episodes[episodeKey];
          const mediaLastModified = episode.mediaLastModified;
          if (mediaLastModified && new Date(mediaLastModified) >= new Date(sinceTimestamp)) {
            return true; // This show has at least one modified episode
          }
        }
      }
      return false; // No episodes were modified
    });
  } catch (error) {
    logger.error(`Error getting TV shows modified since ${sinceTimestamp}: ${error.message}`);
    throw error;
  }
}

/**
 * Update hashes for all TV shows in the database. Opens its own per-show
 * write transactions — callers pass at most a sinceTimestamp, never a db handle.
 * @param {string} [sinceTimestamp] - Optional timestamp to filter shows modified since
 */
export async function updateAllTVShowHashes(sinceTimestamp = null) {
  try {
    // Get shows to process - either all shows or only those with recently modified episodes
    const shows = sinceTimestamp
      ? await getTVShowsModifiedSince(sinceTimestamp)
      : await getTVShows();
    
    if (shows.length === 0) {
      logger.info('No TV shows to update metadata hashes for');
      return;
    }
    
    logger.info(`Updating hashes for ${shows.length} TV shows${sinceTimestamp ? ` modified since ${sinceTimestamp}` : ''}`);
    
    // Process each show in its own write transaction
    for (const show of shows) {
      try {
        await withWriteTx("main", async (db) => {
          await generateTVShowHashes(db, show);
        });
        
        logger.debug(`Processed TV show: ${show.name}`);
      } catch (error) {
        logger.error(`Error processing TV show ${show.name}: ${error.message}`);
        // Continue with next show even if this one fails
      }
    }
    
    logger.info('TV show hashes update completed');
  } catch (error) {
    logger.error(`Error updating TV show hashes: ${error.message}`);
  }
}

/**
 * Delete all metadata hash rows for a media item.
 * Call this when the scanner detects a directory change so the next scheduled
 * hash update regenerates fresh hashes for that item.
 * @param {Object} db - SQLite database connection
 * @param {string} mediaType - 'movies' or 'tv'
 * @param {string} title - Movie or TV show title
 */
export async function deleteHashesForMedia(db, mediaType, title) {
  await withRetry(() =>
    db.run(
      `DELETE FROM metadata_hashes WHERE media_type = ? AND title = ?`,
      [mediaType, title]
    )
  );
  logger.debug(`Invalidated metadata hashes for ${mediaType}/${title}`);
}
