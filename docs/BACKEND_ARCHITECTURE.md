# Backend Architecture — nextjs-stream-media-processor

The verified product-design reference for this backend: what each subsystem owns, the split between **ground truth** on disk and **derived state** in SQLite (plus a third MongoDB tier), and the full lifecycle of every **keypoint** — the entities the backend is responsible for keeping correct. It exists so that a maintainer changing one stage of a lifecycle can see every other stage that depends on it before shipping. A companion open-questions/decision log tracks everything known to be wrong, undecided, or deliberately accepted; decided-but-unshipped changes are labeled **"Decided 2026-07-07 — not yet implemented"** throughout and are *not* current behavior.

**Contents**

- [0. Purpose, scope, and status of existing documentation](#0-purpose-scope-and-status-of-existing-documentation)
- [1. Ground truth vs. derived state](#1-ground-truth-vs-derived-state)
- [2. System map](#2-system-map)
- [3. Keypoint lifecycle catalog](#3-keypoint-lifecycle-catalog)
- [4. Contracts & boundaries between subsystems](#4-contracts--boundaries-between-subsystems)
- [Appendix A — HTTP endpoint inventory](#appendix-a--http-endpoint-inventory)
- [Appendix B — `tmdb.config` field reference](#appendix-b--tmdbconfig-field-reference)
- [Appendix C — Glossary](#appendix-c--glossary)

## 0. Purpose, scope, and status of existing documentation

### 0.1 What this document is

This document is a verified description of the backend's intended product design: what each subsystem owns, the split between ground truth and derived state, and the full lifecycle of every **keypoint** — the entities this backend is responsible for keeping correct (movies and TV shows, seasons and episodes, `tmdb.config` files, `metadata.json` files, image files, SQLite rows, metadata hashes, and cooldown bookkeeping). It exists so that a maintainer changing one stage of a lifecycle can see every other stage that depends on it before shipping.

It describes the current code, in which all TMDB metadata and image work runs natively in Node (the earlier Python TMDB pipeline has been removed; the only Python left in the repo is the standalone `scripts/generate_poster_collage.py` utility, still scheduled from `node/app.mjs`). Every behavioral claim in this document was checked against the source tree it describes; claims are cited as a repo-relative path plus a function or symbol name, e.g. `node/lib/metadataGenerator.mjs` `generateForShow()`. Line numbers are deliberately never cited — they rot.

### 0.2 What this document is not

- **Not an API reference.** Endpoints are mentioned only where they define a contract or a lifecycle transition, plus a route-level inventory in Appendix A. There is no exhaustive request/response catalog here.
- **Not a deployment or operations guide.** Docker images, GPU builds, environment provisioning, and monitoring setup are out of scope (see `build-scripts-README.md` and `docs/OPENTELEMETRY_GUIDE.md`).
- **Not a changelog.** Historical fixes are referenced only when the scar tissue explains a current design rule.

### 0.3 How to read this document

**Ground-truth / derived-state tags.** Every keypoint in the lifecycle catalog carries one of two tags:

| Tag | Meaning |
|---|---|
| `ground truth` | Lives on the filesystem (media directories, `metadata.json`, `tmdb.config`, image files). Authoritative. Never reconstructed from SQLite. |
| `derived state` | Lives in SQLite. Rebuildable from disk; fed one-way from the filesystem, never the reverse. |

A small class of SQLite tables (retry cooldowns, bot action history) is tagged `derived state` but is genuinely **not** derivable from disk — the one real exception to the rebuildability rule. Each such case is flagged inline where it appears.

**Planned-change labels.** Design decisions that have been made but not yet shipped are labeled **"Decided 2026-07-07 (ID) — not yet implemented."** Anything carrying that label is *not* current behavior: the code still exhibits the pre-decision behavior until the label is removed from this document. The parenthesized IDs (`G-*`, `R-*`, `I-*`, `T-*`, `P-*`, `F-*`, `A-*`, `S-*`, `C-*`, `B-*`, `V-*`, `M-*`, `D-*`, `SEC-*`) are stable identifiers for individual reviewed findings and decisions and are used consistently throughout this document and its companion open-questions material.

**Tense convention.** Declarative present tense always means "what the checked-in code does today." Future or planned behavior only ever appears under a "Decided 2026-07-07 — not yet implemented" label.

**Terminology.** One term per concept, used consistently: **freeze** (the `update_metadata: false` switch — see Appendix C), **pristine base** (the raw pre-override TMDB snapshot — column and population shipped with Branch 1; its trust semantics remain planned), **ground truth**, and **derived state**.

### 0.4 Status of existing documentation

The repo carries earlier documentation of mixed reliability. The table below records, for each pre-existing file, whether it can still be trusted and what should happen to it. Verdicts: **accurate** (safe to rely on), **superseded** (replaced by this document or another; do not rely on it), **partially wrong** (contains claims contradicted by current code), **historical** (a closed incident or implementation log, correct for its time but not a living reference). File existence and each verdict's supporting claim were re-checked against the current tree.

| File | Verdict | Why | Recommended action |
|---|---|---|---|
| `docs/ENTERPRISE_SCANNER_ARCHITECTURE.md` | superseded | Describes a `media_scan_state` / rate-limiter / priority-queue scanner design that was never built — `media_scan_state` has zero occurrences anywhere under `node/`. | Delete or move to `docs/archive/` once this document lands. |
| `docs/TMDB_API.md` | partially wrong | Documents the media id as a path parameter (e.g. `GET /api/tmdb/details/:type/:id`), but the implemented routes in `node/routes/tmdb.mjs` are `/details/:type` etc., taking the id/name as query parameters. Also still references the removed Python scripts. | Rewrite against `node/routes/tmdb.mjs`, or archive. |
| `docs/TMDB_BLURHASH_ENHANCEMENT.md` | partially wrong | Still describes a Python blurhash path; blurhash generation is native Node (`node/utils/blurhashNative.mjs`). | Strip the Python references, then use as source material for the image-pipeline section. |
| `docs/TMDB_DATABASE_INITIALIZATION_FIX.md` | historical | Closed incident write-up. | Move to `docs/archive/`. |
| `docs/SESSION_CACHE_IMPLEMENTATION.md` | historical | Implementation log for shipped work; `docs/SESSION_CACHE.md` is the living reference. | Move to `docs/archive/`. |
| `docs/AUTHENTICATION_SYSTEM.md` | accurate | Live subsystem reference. | Link from this document; do not duplicate. |
| `docs/SESSION_CACHE.md` | accurate | Live subsystem reference. | Link; do not duplicate. |
| `docs/SYSTEM_STATUS.md` | accurate | Live subsystem reference. | Link; do not duplicate. |
| `docs/OPENTELEMETRY_GUIDE.md` | accurate | Live observability reference. | Link; do not duplicate. |
| `build-scripts-README.md` | accurate | Live build reference. | Link; do not duplicate. |
| `README.md` | partially wrong | The Windows local-development section still instructs installing MSVC build tools and `blurhash-python`; that pipeline is removed. `requirements.txt` is now scoped to the single remaining Python utility, `scripts/generate_poster_collage.py`. | Rewrite the local-setup section for the Node-native pipeline. |
| `plans/AIR_DATE_AWARE_EPISODE_BACKFILL.md` | accurate — shipped, mis-filed | Describes behavior that is live: the `episode_metadata_missing` cooldown table and backfill logic exist in `node/sqliteDatabase.mjs` and are driven from `node/components/media-scanner/domain/tv-scanner.mjs`. Sitting in `plans/` wrongly implies "not done yet." | Absorb into the keypoint lifecycle catalog; move the file to `plans/done/`. |
| `plans/ELIMINATE_SEASON_EPISODE_FILESYSTEM_IO.md` | accurate — shipped, mis-filed | The optimization it proposes is live: the `getTVShows()` read path in `node/sqliteDatabase.mjs` performs no `fs.stat` calls; image hashes are embedded into URLs at scan time by the TV scanner. | Absorb; move to `plans/done/`. |
| `plans/TV_METADATA_STALENESS_HARDENING.md` | accurate — backend phases shipped, mis-filed | Its backend phases are live: `generateTVShowHashes()` in `node/sqlite/metadataHashes.mjs` folds parsed metadata content into the show hash (Phase 1A); `getTVShows()` in `node/sqliteDatabase.mjs` cache-busts `metadata_path` with `directory_hash` (Phase 1B); episode metadata URLs carry a hash token at scan time in `node/components/media-scanner/domain/tv-scanner.mjs` (Phase 2A). Phases 1C/2B target the separate `nextjs-stream` frontend repo and are not verifiable from this tree. | Absorb the backend parts; move to `plans/done/` with a note that the frontend phases live in `nextjs-stream`. |
| `plans/BACKDROP_FOCAL_PLACEMENT.md` | partially wrong | Its library comparison rejects `@vladmandic/face-api` as archived and recommends alternatives — but the shipped detector, `node/utils/backdropFocalDetector.mjs`, loads its models from the `@vladmandic/face-api` package. | Correct the library-selection section to match the shipped choice, then fold in. |
| `plans/AUTO_GENERATED_CAPTIONS.md` | accurate — mostly shipped (~90%) | The bulk of the design is implemented: the `node/components/caption-generator/` component (domain, entry-points, data-access), `node/lib/whisper.mjs`, `node/routes/captions.mjs`, and unit tests all exist. This plan must not be bucketed with unbuilt plans. | Absorb the shipped parts into the captions subsystem section; track only the genuinely unshipped remainder as backlog. |
| `node/integrations/discord/MEDIA_ADMIN_COMMANDS_PLAN.md` | corrected (D-2, this branch) — now honestly labeled PROPOSAL/BACKLOG | Historically self-reported its 17-item checklist as 100% complete when only the `/tasks` command (plus the `getAdminByDiscordId()` helper) had shipped. The D-2 correction adds a status banner, marks each checklist item against git reality (1 ✅, 1 🟡, 15 ❌), and forbids citing the doc as shipped behavior. | None — keep as the design reference if Discord media administration is revisited. |
| `plans/OPENTELEMETRY_INSTRUMENTATION.md`, `plans/OTEL_QUICK_REFERENCE.md`, `plans/SQLITE_OPENTELEMETRY_INTEGRATION.md` | superseded | Replaced by `docs/OPENTELEMETRY_GUIDE.md`; observability plumbing is out of scope for this product-design document. | Leave in place or archive; do not fold in. |

## 1. Ground truth vs. derived state

The headline principle of this backend: **a small, well-defined set of files on disk is ground truth; almost everything else — SQLite rows, hashes, sidecars, cache directories — is derived state that can be rebuilt from it.** Data flows one way, from disk into the derived stores, never the reverse. Any future feature that would reconstruct `metadata.json`, `tmdb.config`, or a managed image from a database column is a presumptive architecture violation that needs explicit sign-off.

The principle has three deliberate qualifications, stated up front so nobody over-applies it:

1. **Not all filesystem content is ground truth.** Several on-disk locations are derived, disposable state (§1.2).
2. **Not all SQLite content is derived.** A small set of tables is genuinely non-derivable action history (Tier 5 in §1.3).
3. **A third, MongoDB-backed tier exists** that fits neither bucket and has its own rules (§1.4).

### 1.1 What ground truth is

Ground truth is the media library on disk, rooted at `BASE_PATH`:

- The media directory tree itself — a movie or show *exists* because its directory exists.
- Video/audio/subtitle files inside those directories.
- `metadata.json` per title (and per-season/per-episode metadata files) — the durable home of TMDB-derived, override-merged metadata.
- `tmdb.config` per title — operator intent: pinned `tmdb_id`, the `update_metadata` freeze flag, metadata/image overrides, `backdrop_focal`.
- Image files in their convention slots (poster/backdrop/logo, season posters, episode thumbnails).

Deleting derived state is always recoverable. Deleting ground truth is not: an accidentally deleted `tmdb.config` silently reverts the title to defaults (unpinned id, unfrozen, no overrides), and a deleted `metadata.json` on a *frozen* title is never rewritten (absent overrides — see the frozen-behavior matrix in the `metadata.json` entry of §3), because the freeze gate in `node/lib/metadataGenerator.mjs` (`isUpdateAllowed()` checked in `generateForShow()` / `generateForMovie()`) returns before any fetch would recreate it.

### 1.2 On-disk state that is NOT ground truth

The filesystem also hosts derived, disposable state. Deleting any of it costs only recompute time:

| Location | Contents | Rebuilt by |
|---|---|---|
| `cache/general`, `cache/video_clips`, `cache/spritesheet`, `cache/frames` (defined in `node/utils/utils.mjs`) | Clips, sprite sheets, frame extracts | On-demand clip/sprite/frame handlers; swept by the scheduled `clear*Cache()` and `sweepClipCache()` jobs in `node/app.mjs` |
| `.info` sidecar files (written by `node/infoManager.mjs`) | Cached mediainfo result, including the `uuid` (SHA-256 of the media header) that becomes the DB `_id` | Re-running mediainfo on the video file |
| `.blurhash` / blurhash sidecar files | Encoded blurhash per image | Re-encoding from the image file |

A reader who generalizes §1.1 to "everything on disk is sacred" would wrongly protect these; a reader who generalizes §1.3 to "everything outside `BASE_PATH` media folders is rebuildable" would be right about these but wrong about Tier 5 below.

### 1.3 SQLite: derived state, with named exceptions

SQLite is split across five physical files (`DB_PATHS` in `node/sqliteDatabase.mjs`): `media.db` (movies, tv_shows, cooldown tables, metadata_hashes; the retired blurhash_hashes table is dropped at startup by `dropRetiredTables()`), `process_tracking.db` (process_queue), `tmdb_cache.db` (tmdb_cache, tmdb_blurhash_cache), `discord_intros.db`, and `caption_checks.db` (caption_checks, caption_check_state).

The one-way flow is enforced structurally, not just by convention: every write to the `movies`/`tv_shows` tables goes through `node/components/media-scanner/data-access/scanner-repository.mjs` (`saveMovie()` / `saveTVShow()`), which is called only from the scanners. `node/app.mjs` imports `insertOrUpdateMovie` / `insertOrUpdateTVShow` from `node/sqliteDatabase.mjs` but never calls them — a dead import that corroborates the one-way direction rather than contradicting it.

Not all derived state is equally cheap to rebuild. The tiers:

| Tier | Rebuild cost | Examples |
|---|---|---|
| 0 | Directory listing | Show/movie existence |
| 1 | Single `fs.stat` | `directory_hash`, `poster_hash`/`poster_mtime` and siblings |
| 2 | Read + parse an existing file | `movies.metadata` / `tv_shows.metadata` (mirror `metadata.json`), `backdrop_focal` (mirrors `tmdb.config`), `metadata_hashes` rows (recomputed from row data — which since Branch 1 carries the `metadata.json` content fingerprint for both types — by `generateMovieHashes()` / `generateTVShowHashes()` in `node/sqlite/metadataHashes.mjs`) |
| 3 | Deterministic external-process compute, cached in a sidecar | `_id` (SHA-256 of the mediainfo header, via `node/infoManager.mjs`), blurhashes |
| 4 | Heavier or external-dependent compute | `backdrop_focal_suggested` (face-detection), `tmdb_cache` rows (network fetch) |
| 5 | **Not derivable — the genuine exceptions** | `missing_data_media`, `episode_metadata_missing`, `show_details_checks`, `movie_details_checks` and `season_details_checks` timestamps (scanner retry history), and `discord_intros` (bot action history — a user greeted once must not be greeted again), and `caption_checks` (what the check of new captions found, and since when it runs; losing it is harmless: checking starts over from that moment) |

Tier 5 is why "SQLite is a rebuildable cache" cannot be stated without qualification. Losing the cooldown tables is *harmless but real* (retries resume immediately instead of honoring cooldowns); losing `discord_intros` causes visible duplicate bot behavior. `process_queue` in `process_tracking.db` structurally resembles action history and was once suspected of belonging in this tier, but its lifecycle has since been traced end-to-end: it is disposable operational telemetry — losing it costs nothing but progress-display history (see the process-tracking entry in §3) — so it does not merit the Tier-5 durability posture.

### 1.4 The third tier: MongoDB-backed state

The filesystem/SQLite duality omits a real tier: this backend also owns MongoDB state (connection helpers and the `app_config` index provisioning in `node/database.mjs`). It has three distinct sub-kinds with different risk profiles:

1. **Non-derivable identity/admin state.** The `Users` database (name overridable via `MONGODB_AUTH_DB`, read by both `getUsersDb()` and the Better Auth setup in `node/lib/auth.mjs` so the two always resolve the same database; `account` / `user` collections, Better Auth schema) links Discord OAuth accounts to admin users; `getAdminByDiscordId()` in `node/database.mjs` reads it to authorize Discord bot commands. This repo only reads these collections — they are written by the frontend — but nothing in either repo can regenerate them.
2. **Self-healing config that silently reverts to defaults if lost.** `app_config.settings` holds named settings documents. Both `checkAutoSync()` in `node/database.mjs` and the autoCaptions config reader in `node/components/caption-generator/data-access/caption-config.mjs` *insert the default document if none exists*. Convenient for first boot, dangerous afterward: if these documents are ever lost, the system does not fail — it quietly resumes with defaults, discarding whatever the operator had configured. **Implemented (M-4, this branch):** the durability posture is documented in README ("MongoDB durability & backups") and `.env.example` (MongoDB block) — `Users` and `app_config` are named as the collections the operator-confirmed external backup/snapshot policy must cover — and both seed sites emit a warn-level revert-detection audit line (grep marker `app_config.settings audit`): normal on a genuinely fresh install, a loss/revert signature on an established deployment. Deliberate setting *changes* are written by the frontend, so this backend can only witness the loss/reseed half; a full change-audit would live frontend-side.
3. **Dead legacy collections (provisioning removed).** Historically `initializeMongoDatabase()` in `node/database.mjs` provisioned `Media.Movies`, `Media.TV`, `Media.PlaybackStatus`, and `Cache.cacheEntries` on every startup (and `initializeIndexes()` built indexes on all four), yet no code in either repo read or wrote any of them — the live frontend data is the `Flat*` collections owned by the frontend's own sync. Implemented (Branch 12, per the M-3 decision): the provisioning is deleted and `initializeIndexes()` maintains only the `app_config.settings` unique index. Any of those four collections still present in a deployed Mongo instance are inert leftovers this backend never touches, safe to drop manually.

### 1.5 Three recovery levers — distinct, easy to conflate

Three operations all "make things fresh again" and are routinely confused. They act on different layers:

1. **Delete `media.db` → full *derived-state* rebuild.** Accepted, bounded-cost recovery: the next scan repopulates every row from ground truth. Cost is paced by the scanners' sequential per-item processing, and the TMDB response cache lives in a *separate* file (`tmdb_cache.db`), so a `media.db` rebuild mostly hits the local cache rather than the TMDB API. Caveat from §1.3: this also destroys the Tier-5 cooldown rows that happen to live in `media.db`, so retry pacing resets (harmless); `discord_intros.db` and `process_tracking.db` are untouched.
2. **Full *ground-truth* rebuild: no route since P2.** `GET /rescan/tmdb` ran `runDownloadTmdbImages({ fullScan: true })` over the whole library (wipe the managed images, re-download them, rewrite `metadata.json` from a fresh TMDB fetch, frozen titles still skipped). It had no caller and no request in 30 days and was removed in P2; the per-item lever below is the way to force a refresh now. It rewrote ground truth itself, orthogonal to lever 1.
3. **Per-item `tmdb.config` edit → single-item force-refresh.** Touching a title's `tmdb.config` makes its mtime newer than `metadata.json`/images; the scanners detect this as `staleByConfig` (`checkTMDBImagesNeeded()` in `node/components/media-scanner/domain/movie-scanner.mjs`, with the symmetric TV path in `tv-scanner.mjs`) and pass `fullScan: staleByConfig` for **that item only**, triggering the same wipe-and-repull the removed lever 2 ran library-wide, scoped to one title. This is the intended remediation for a wrong TMDB auto-match: pin the correct `tmdb_id` and the old id's images are wiped rather than stranded (the downloader's existence check would otherwise keep them). The full state machine is in §3 (movie / TV show entry).

> **Why the pristine-base snapshot is a SQLite column, not a file.**
> Decided 2026-07-07; the column and its population shipped with Branch 1: the "pristine base" snapshot of TMDB's raw, pre-override response is stored as a SQLite column (`pristine_metadata`, on both `movies` and `tv_shows`) rather than a new on-disk file. This is a direct application of §1's principle, not an afterthought: the snapshot is a cache of TMDB's raw response — a derived artifact, so it belongs in the derived store — while ground truth already has a home in `metadata.json`. Adding a second ground-truth file would have created a second thing to back up, reconcile, and reason about; adding a column just makes the derived store richer. (Full lifecycle, including the still-unshipped Branch 2 trust semantics: the pristine-base entry at the end of §3.)

## 2. System map

One entry per subsystem. Each entry states what the subsystem owns (its exclusive responsibility), what it deliberately does not own (responsibilities that look like they might belong here but are placed elsewhere on purpose), and its key files. Paths are repo-relative; cite functions by name, not line number.

### 2.1 Media scanner

**Owns:** Filesystem diffing (directory hashing, presence/mtime checks), gate computation for when a title needs TMDB work, dispatch to the metadata generator, and all DB persistence of scan results via the repository layer. The scanner computes disk-state booleans (missing metadata, missing images, config-edit staleness) and hands the decision of *what to fetch* down a layer.

**Does not own:** TMDB schema knowledge. The scanner is forbidden from interpreting `metadata.json` content or knowing TMDB field names — schema awareness lives in the metadata generator and image downloader. Two deliberate, bounded exceptions exist (opaque canonicalization of `metadata.json` into the fingerprint the scanner persists to the `metadata` column — `movie-scanner.mjs` since Branch 1, `tv-scanner.mjs` `processShowMetadata()` before it — so metadata edits move the frontend-facing hash, plus a single-field `id` extraction for episode backfill); both are pinned in §4.1 and neither inspects individual TMDB fields to branch on. Since Branch 1 the scanner also carries the generator-returned raw pre-override TMDB payload (`pristineMetadata`) to `saveMovie()`/`saveTVShow()` as an opaque pass-through — it never parses it. The scanner also does not own the freeze decision (`update_metadata: false`) — that gate is enforced by the generator (see 2.2). Where the scanner calls a path that can independently write to TMDB-derived state (the air-date-aware episode backfill), it threads the freeze flag through explicitly: both `backfillMissingEpisodes` call sites in `node/components/media-scanner/domain/tv-scanner.mjs` compute `isUpdateAllowed(tmdbConfig)` and pass it in, and the parameter defaults to `false` (fail closed) so a future call site that forgets it gets no backfill rather than a freeze bypass.

**Key files:**
- `node/components/media-scanner/index.mjs` — component public surface
- `node/components/media-scanner/entry-points/scanner-controller.mjs`
- `node/components/media-scanner/domain/movie-scanner.mjs`, `node/components/media-scanner/domain/tv-scanner.mjs` — the two scan loops
- `node/components/media-scanner/domain/image-conventions.mjs` — image filename conventions the scanner recognizes
- `node/components/media-scanner/domain/subtitle-filename.mjs` — subtitle filename parsing
- `node/components/media-scanner/domain/credits-sidecar.mjs` — the credits sidecar locator (list, size-check, read, hash; never parsed; see the credits sidecar entry in §3), and `library-credits.mjs`, the scan tick's step for the library root's one
- `node/components/media-scanner/data-access/scanner-repository.mjs` — `saveMovie`, `saveTVShow`, `removeMovie`, `removeTVShow`, plus cooldown bookkeeping (`markMediaAsMissingData`, `recordEpisodeAttempt`, `clearEpisodeRetry`)

### 2.2 Metadata generator

**Owns:** TMDB fetch orchestration, override merging, the freeze gate, image-reconcile triggers, and the season/episode walk. The `MetadataGenerator` class in `node/lib/metadataGenerator.mjs` is where `update_metadata: false` is actually enforced: both `generateForShow` and `generateForMovie` check `isUpdateAllowed(tmdbConfig)` before any TMDB write. The air-date-aware episode re-pull (`refreshMissingEpisodes`, exported from the same file) owns all schema/air-date/cooldown-policy decisions for episode backfill; the scanner only hands it candidates.

**Does not own:** Raw HTTP, caching, and retry against TMDB (that is the API boundary, 2.4). Disk-staleness detection (that is the scanner, 2.1). Direct DB reads for prior state — the scanner passes previous file paths down so the generator stays DB-agnostic.

**Key files:**
- `node/lib/metadataGenerator.mjs` — `MetadataGenerator` class (`generateForShow`, `generateForMovie`, `generateImages`), `refreshMissingEpisodes`
- `node/lib/showDetailsRefresh.mjs`, `node/lib/movieDetailsRefresh.mjs`, `node/lib/seasonDetailsRefresh.mjs` — keeping a show's or a film's details, and a show's episodes, current when nothing on disk changes (§3 Movie / TV show, §3 Episode). `node/lib/detailsRefresh.mjs` holds what they share: the comparison, and the fetch and rewrite of a title's details

### 2.3 `tmdb.config` module

**Owns:** All interpretation of per-title `tmdb.config` files. `node/utils/tmdbConfig.mjs` is the only legal reader/writer of that file's schema: load/save (`loadTmdbConfig`, `saveTmdbConfig`), validation and defaults (`validateTmdbConfig`), the freeze predicate (`isUpdateAllowed` — `update_metadata !== false`, defaulting to allowed), override accessors (`getMetadataOverrides`, `applyMetadataOverrides`, and the presence-based opt-in check `hasMetadataOverrideKey` — the single source of truth for "is this title override-managed", G-2), the id ratchet and its provenance rule (`updateTmdbConfigWithId` for the name search — add-only, stamps `tmdb_id_source: auto`; `pinTmdbIdentity` / `resolveIdentityPin` for identity providers — a provider may replace an `auto` or provider-owned pin, never a `manual` one; `getIdentityProvenance` for the "id with no source reads as manual" rule; `stampProvenanceForOperatorWrite` for the admin PUT, which marks an added or changed id `manual`), the season links (`getSeasonLinks`; `resolveSeasonSource`, which says where on TMDB one season of a show is; and `getSeasonFolders`, the seasons whose files are in another show's folder), and path resolution (`getTmdbConfigFilePath`). Every other subsystem must go through these exports rather than hand-parsing the JSON. The precedence table lives on `resolveIdentityPin`'s doc comment and in `node/integrations/identity/README.md`; it is pinned row by row in `tests/unit/utils/tmdbConfig-identity.test.mjs`.

**Does not own:** Deciding *when* the config is stale (scanner) or *what* to do about overrides (generator).

**Dead code note:** `getOverride(config, field)` is exported from `node/utils/tmdbConfig.mjs` but has zero callers anywhere in the codebase (re-verified against the current tree). Image override lookups happen through other paths.

**Key files:**
- `node/utils/tmdbConfig.mjs`

### 2.4 TMDB API boundary

**Owns:** The single request/cache/retry chokepoint for TMDB HTTP traffic in `node/utils/tmdb.mjs`: response caching (default TTL 1440 hours / 60 days, backed by the `tmdb_cache.db` SQLite file), retry/backoff logic (429 rate-limits plus transient network errors and 5xx responses — T-5, Branch 7), a process-wide request-concurrency ceiling every caller draws from (`TMDB_REQUEST_CONCURRENCY`, default 8 — T-4b, with a per-collection fan-out cap layered under it, T-4a), ETag-based conditional revalidation (T-1), by-id vs. by-name lookup semantics, and response aggregation helpers (collections, cast, trailers). `forceRefresh` bypasses the response cache read. The whole pipeline is native Node; the former Python TMDB scripts are removed.

**Does not own:** Deciding when to fetch (generator) or what the results mean for disk state (generator/downloader).

**Accepted posture — no circuit breaker (T-7, decided 2026-07-07).** There is deliberately no circuit breaker for a sustained TMDB outage. Protection is layered instead: per-request retry/backoff in this boundary, plus the per-title 24-hour `missing_data_media` cooldown at the scanner — so each in-flight title fails once and goes quiet rather than hammering a down API. This is accepted on the assumption that TMDB outages stay rare and short; revisit only if an observed incident leaves scan duration unacceptable now that the T-4/T-5 client-hardening fixes have landed (Branch 7).

**Key files:**
- `node/utils/tmdb.mjs` — fetch/cache/retry core plus aggregation helpers (`fetchEnhancedCollectionData`, `aggregateCollectionData`, etc.)
- `node/routes/tmdb.mjs` — authenticated proxy routes (`/api/tmdb/*`) exposing search/details/cast/images/collection endpoints, plus admin cache-stats and cache-refresh endpoints

### 2.5 Image and blurhash pipeline

**Owns:** Image filename conventions on disk, existence-check-gated downloads, blurhash sidecar generation, and backdrop focal-point detection. The downloader (`node/utils/imageDownloader.mjs`: `downloadImage`, `downloadImageWithBlurhash`, `downloadMediaImages`, `downloadSeasonPoster`, `downloadEpisodeThumbnail`) is deliberately a dumb existence-check writer on the top-level poster/backdrop/logo path (`downloadImage` / `downloadMediaImages`): there it has no staleness logic of its own, and the generator alone decides when to delete a file so the downloader is forced to re-fetch. The one grandfathered exception is `downloadSeasonPoster()`, which carries its own age-based TTL check inside the downloader (§4.3). There are three independent blurhash entry points: (1) the scanner's sidecar pipeline (`getStoredBlurhash()` through `node/utils/blurhashNative.mjs` with the worker pool in `node/lib/blurhash-pool.mjs`), plus the once-per-process startup healing pass over the same function (`node/lib/blurhashHealing.mjs`; the scheduled sweep and its `blurhash_hashes` table were removed in P2); (2) blurhash generated at image-download time (`generateImageBlurhash` in `node/utils/imageDownloader.mjs`); (3) blurhash embedded into cached TMDB API responses (`node/utils/tmdbBlurhash.mjs`, cached via `node/sqlite/tmdbBlurhashCache.mjs`). **Implemented (B-2b, this branch):** all three draw their encode sizes from the single policy module `node/utils/blurhashSizePolicy.mjs` — a zero-behavior-change unification (same effective sizes as before, now single-sourced). The two sidecar writers share one table (via `sidecarBlurhashSizeForImageType()` / `sidecarBlurhashSizeForFilename()`: backdrops/thumbnails `small`, posters `medium`, logos `large`), and the TMDB-proxy pipeline's per-context sizes are the named `TMDB_PROXY_BLURHASH_SIZES` constants, with its **details/collection posters at `large` documented as a deliberate divergence** from the sidecar `medium` (browse/search preview art vs. library storage) rather than drift. Changing any value in that module is a policy change with invalidation costs: an existing sidecar is never re-encoded (the movies-only `BLURHASH_GENERATION_VERSION` regen path went with the `blurhash_hashes` table in P2), so the affected `.blurhash` files have to be deleted, after which the scanners write them again on their next pass over each folder (a deleted sidecar moves the directory hash) and the startup healing pass writes any that are still missing; and the size-keyed tmdb blurhash cache rows are orphaned; the module doc and its freeze-tests enforce that. The `.blurhash` sidecar lifecycle these pipelines feed is cataloged in §3. Backdrop focal detection lives in `node/utils/backdropFocalDetector.mjs` (`detectBackdropFocal`, face-api based).

**Does not own:** Staleness decisions (generator) or which conventions count as managed slots at scan time (`node/components/media-scanner/domain/image-conventions.mjs`, owned by the scanner component).

**Key files:**
- `node/utils/imageDownloader.mjs`
- `node/utils/blurhashNative.mjs`, `node/lib/blurhash-pool.mjs`
- `node/utils/tmdbBlurhash.mjs`
- `node/utils/backdropFocalDetector.mjs`
- `node/sqlite/tmdbBlurhashCache.mjs`

### 2.6 SQLite persistence

**Owns:** Five physical database files and their schemas, declared in `node/sqliteDatabase.mjs`: `media.db` (main movies/TV tables plus metadata hashes), `process_tracking.db` (the process/step queue behind the `/processes` endpoints, managed by `node/sqlite/processTracking.mjs`), `tmdb_cache.db` (the TMDB response cache), `discord_intros.db` (Discord introduction-DM history, `node/sqlite/discordIntros.mjs`), and `caption_checks.db` (the check of new captions, `node/sqlite/captionChecks.mjs`). Access goes through `initializeDatabase(dbType)` / `releaseDatabase(db)`.

**Does not own:** Ground truth. The movies/TV tables are derived state mirroring the filesystem — the DB is a one-way sink and is never used to reconstruct `metadata.json`, `tmdb.config`, or images (see §1). The exceptions that are genuinely non-derivable are the bookkeeping tables (retry cooldowns and Discord intro history); the process-tracking queue, by contrast, is disposable operational telemetry (see the process-tracking entry in §3). Note that not all backend state is SQLite: a MongoDB tier (via `node/lib/mongo.mjs` and `node/database.mjs`) holds the auto-sync gate, the auto-captions config, and the Discord-user-to-admin linkage (see 2.7, 2.10, 2.12).

**Key files:**
- `node/sqliteDatabase.mjs`
- `node/sqlite/metadataHashes.mjs`, `node/sqlite/tmdbBlurhashCache.mjs`, `node/sqlite/processTracking.mjs`, `node/sqlite/discordIntros.mjs`, `node/sqlite/captionChecks.mjs`

### 2.7 Frontend sync

**Owns:** The hash-gating contract — this backend's only observable interface into frontend behavior. Hash rows live in `media.db` (`node/sqlite/metadataHashes.mjs`) and are served by `node/routes/metadataHashes.mjs` (`/api/metadata-hashes/:mediaType`, per-title and per-season variants). The push side is `autoSync` in `node/app.mjs`: after a media-list generation it POSTs to the frontend's `/api/authenticated/admin/sync` webhook, gated by a Mongo-backed `autoSync` setting read through `node/database.mjs`.

**Does not own:** Anything about how the frontend parses `metadata.json` beyond the documented hash-input fields. The backend must not encode assumptions about frontend internals; the contract is the hash surface plus the sync webhook (§4.7).

**Key files:**
- `node/sqlite/metadataHashes.mjs`
- `node/routes/metadataHashes.mjs`
- `node/app.mjs` — `autoSync` and the scheduled `Metadata Hashes Update` job
- `node/database.mjs` — Mongo settings reads (auto-sync gate)

### 2.8 Admin and API surface

**Owns:** Operator-facing mutation and read endpoints. The admin router (`node/routes/admin.mjs`, mounted at `/api/admin` by `node/routes/index.mjs`) covers subtitle saves, per-title `tmdb.config` updates, and related metadata mutations. All user-supplied title/show-name path segments in these handlers pass through `safeJoin` in `node/routes/admin.mjs`, which rejects `..` traversal after `decodeURIComponent` (shipped fix, SEC-1). Top-level operational routes live in `node/app.mjs`: `/media/movies`, `/media/tv`, `/media/scan` and `/processes`; the admin log reader is `/api/logs` in `node/routes/logs.mjs`.

**Does not own:** The work itself — handlers delegate to the scanner, generator, and cache modules.

**Known sharp edges (current behavior):** The config-update endpoint is a full-file replace with no server-side merge — deliberate and load-bearing (A-2; see the warning block in §4.6). The manual `/media/scan` route only scans movies — it calls `generateListMovies` with no TV equivalent (S-3; see §4.7).

**Key files:**
- `node/routes/admin.mjs` — `safeJoin` plus subtitle/config/metadata mutation handlers
- `node/routes/index.mjs` — router assembly (`/api`, `/api/admin`, `/api/tmdb`, Discord events)
- `node/app.mjs` — top-level media/scan/rescan/process/log routes

### 2.9 Scheduling and concurrency

**Owns:** Cron cadence and concurrency guarantees — **only for the paths that go through the task manager.** `node/lib/taskManager.mjs` defines the `TaskType` priority enum, per-type `concurrencyLimits` (e.g. one scan, one blurhash, one cache cleanup at a time), and `exclusiveGroups` that keep media scans, metadata hashing, and blurhash work mutually exclusive — the sole exclusivity group since S-4 removed the `[DOWNLOAD, CACHE_CLEANUP]` pairing (poster-collage generation, the only `DOWNLOAD` caller, shares no files or tables with the cache sweeps it was serializing). Jobs are scheduled with `node-schedule` in `node/app.mjs` and wrapped in `enqueueTask`. The one `TaskType.BLURHASH` task is the startup blurhash healing pass, enqueued once after the startup scan (the scheduled blurhash sweep was removed in P2); the type carries a concurrency limit of 1 (shipped fix, S-1).

**Does not own — and this is the honest limit of its guarantees:**
- **On-demand reads bypass it.** The media-listing endpoints read the tables directly. The two scans outside the tick do not: `POST /media/scan` and the scan the `/media/tv` and `/media/movies` payload loaders run when their table is empty are `MEDIA_SCAN` tasks (`node/lib/libraryScanTask.mjs`), so neither overlaps a scan tick, the healing pass or the metadata-hash update; each waits for them, then runs. Both are reached from a request, never from inside a task; code inside a task that holds the scan group runs them in place (`isInsideTaskExcluding()` in `taskManager.mjs`), as waiting there would never end. Until P3 both called the scanners directly (S-2). (S-2, decided 2026-07-07, was to gate the write-heavy admin metadata routes through the task manager; those routes were removed in P2.)

(A second historical limit was closed by V-1 in Branch 11: the frames/spritesheet/clips cleanups used to be scheduled *twice* in `node/app.mjs` — once through the `CACHE_CLEANUP` gate at module level and again inside `scheduleTasks()` calling the clear functions directly, outside all concurrency and exclusivity guarantees. The ungated duplicates are deleted; every cleanup now runs exactly once, through the gate, and a comment in `scheduleTasks()` warns against re-adding a direct one.)

**Key files:**
- `node/lib/taskManager.mjs` — `TaskType`, `concurrencyLimits`, `exclusiveGroups`, `enqueueTask`
- `node/app.mjs` — all `scheduleJob` registrations and `scheduleTasks()`

### 2.10 Subtitles, chapters, and captions

**Owns:** Subtitle filename parsing at scan time, chapter VTT generation, and just-in-time Whisper-based caption generation. Chapter generation is `generateChapters` in `node/chapter-generator.mjs`, run by the scanners; the VTT files are served by the file server as static files under `/movies/...` and `/tv/...` (the on-demand `/chapters/*` routes were removed in P2). Auto-captions are the `caption-generator` component: config comes from MongoDB (`getAutoCaptionsConfig` in `node/components/caption-generator/data-access/caption-config.mjs`, reading the `app_config` database), stubs are injected at scan time (`domain/caption-stubs.mjs`), and generation runs through `entry-points/caption-controller.mjs` with Whisper plumbing in `node/lib/whisper.mjs`. Caption jobs enqueue under `TaskType.CAPTION_GENERATE` (limit 1). The audio a caption is transcribed from is chosen by language tag (`domain/audio-track.mjs`): a track tagged with the caption's language, or none, in which case no caption is made (`NoCaptionAudioError`, a 422 from the routes, and not counted as an engine failure in the health snapshot). A track with no language tag does not count: nothing identifies it as English. Commentary and audio-description tracks are passed over while the file has an ordinary track. ffmpeg is never left to pick: it takes the file's default track (else the one with the most channels), which on a film whose default is a foreign dub is the dub. The same question decides what is OFFERED: `caption-stubs.mjs` adds the pending "Auto Generated" entry only to a title whose recorded audio (`additionalMetadata.audio`, read through `tracksFromScanMetadata`) has such a track, so a title with no recorded audio list gets none until a scan records it. Because that rule lives outside the stored hashes, it is part of the autoCaptions hash fingerprint (`AUTO_CAPTION_STUB_RULE` in `node/sqlite/metadataHashes.mjs`); raising it moves every hash once so consumers re-read which titles have the entry. Captions made before the track was chosen are found by `auditAutoCaptions` (`domain/caption-audit.mjs` decides, the controller acts): a caption whose video is gone or has no audio in its language is removed, one made from the wrong track of a video that has the right one is queued again in place. It reports only, unless called with `apply` and a `madeBefore` moment; a caption written after that moment is taken to have been made from a chosen track.

The Whisper model is the admin's choice (`autoCaptions.model`, picked in the frontend's settings). `domain/caption-models.mjs` is the list on offer, with each model's download size, memory need and whether it knows only English; `GET /api/captions/health` publishes it with what this server makes of each (`problem`, `warning`, `installed`). To offer another model, add it there: the frontend shows whatever is reported. Three rules follow from the model, and `getAutoCaptionsConfig` applies the first two for every reader (stubs, hashes, cache keys, jobs): an English-only model (`.en`) offers English alone; a server that cannot run the model (on the CPU, it needs more than the container's memory limit) offers no language; and `prepareCaptionModel`, run every minute, downloads a configured model that is missing, so neither a new choice nor a new container makes the first viewer wait. A failed download is tried again after ten minutes.

**The check of new captions** (`node/components/caption-check/`) compares caption files that others put beside a video with that video, and reports the ones that look wrong. It changes and removes nothing. It is off until `app_config.settings` holds `{ name: 'captionCheck', value: { enabled: true } }`, which the frontend's settings page writes. `checkNewCaptions` runs every five minutes over the captions the scanner recorded (`listCaptionsSince` in `node/sqlite/libraryCaptions.mjs`): those written after the check was turned on (`since`), once they have been left alone for ten minutes, because a downloader may still be re-timing them. The captions this server makes itself (`.auto.srt`) are left out.

- *A caption in a language the film speaks* is compared with the sound. Samples of 30 s, spread over the film, are transcribed with the time of every word (`transcribeWords`); each run of three words is looked up in the whole caption, and where most runs of a sample agree on one offset, that is how late the caption is there (`domain/speech-match.mjs`). Six samples are enough when all of them fit; otherwise six more are taken, and where the film has little speech, up to six at the caption's wordiest moments (`domain/sample-plan.mjs`). When the words are not found, or are heard where the caption has none, the film's other tracks in the language are listened to as well before that is held against the caption: a track with a narrator describing the picture is not always marked as one.
- *A caption in another language* is compared by timing alone with a caption of the same video that has passed the sound check (`domain/timing-match.mjs`): people speak when they speak, whatever the language. Without one it stays `unchecked`, and is looked at again when one passes.
- *The verdict* (`domain/verdict.mjs`) follows from the offsets: `fits`, `other-text` (another film or episode, or a commentary), `other-cut` (the offset changes along the way), `speed` (made for another frame rate), `shifted`, `incomplete`, or `too-little` speech to tell. Off by less than two seconds fits. The words of a dub differ from its captions, so words that do not match only count against the title's original language.

It uses the model and threads of the `autoCaptions` settings, and works whether or not auto-captions are on. Each caption is a task of its own under `TaskType.CAPTION_GENERATE`, so somebody waiting for a caption waits for one check at most. A check that breaks down is tried three times. What is found is on record per file in `caption_checks.db` and served by `GET /api/captions/checks`.

**Does not own:** Video/audio transcoding (2.11) or subtitle file placement decisions during scans (scanner domain, `subtitle-filename.mjs`).

**Key files:**
- `node/chapter-generator.mjs`
- `node/components/caption-generator/` — `index.mjs`, `data-access/caption-config.mjs`, `domain/` (audio-extractor, audio-track, caption-audit, caption-models, caption-stubs, srt-postprocess, target-resolver), `entry-points/caption-controller.mjs`
- `node/components/caption-check/` — `index.mjs`, `data-access/check-config.mjs`, `domain/` (caption-text, sample-plan, speech-match, timing-match, verdict), `entry-points/caption-checker.mjs`
- `node/sqlite/captionChecks.mjs`, `node/sqlite/libraryCaptions.mjs`
- `node/lib/whisper.mjs`
- `node/routes/captions.mjs` — caption track/job/health/checks routes
- `node/components/media-scanner/domain/subtitle-filename.mjs`

### 2.11 Video / HLS / transcode / sprite-frame cache pipeline — *shallow-surveyed*

> This subsystem has not been deep-surveyed to the same standard as the others; the entry below is verified at the route/file/cleanup level only. Internal sprite/frame cache-key behavior and the process-queue lifecycle have not been traced end-to-end. Treat "Owns" here as a directory of where things live, not a verified contract. The exception is the clip path: `/videoClip` was rebuilt and traced end to end on 2026-10-04, and the "Video clips" paragraph below describes verified behavior.

**Owns:** Video clip extraction, frame extraction, spritesheet + VTT thumbnail-track generation, and the disk caches behind all of it. Full-length playback and transcoding moved to the JIT transcoder (`jit-transcoder` repo); the old `/video/...` routes, `handleVideoRequest` and `generateFullTranscode` were removed on 2026-10-04 (no consumer in the frontend or TV app; the production transcode cache was empty). Clips are `/videoClip/...` (`handleVideoClipRequest` in `node/videoHandler.mjs`, produced by `transcodeClip` / `copyOriginalClip` in `node/ffmpeg/clipEncode.mjs`); frames are `/frame/...`; spritesheets and their VTT tracks are `/spritesheet/...` and `/vtt/...`, registered by `createSpriteRoutes` in `node/sprite-route.mjs` with generation logic in `node/sprite.mjs`; the route layer (`node/sprite-route.mjs`) writes step-by-step progress into the process-tracking queue via `onProgress` callbacks it passes into the generation functions.

Four cache directories are declared in `node/utils/utils.mjs`: `general`, `spritesheet`, `frames`, and `video_clips`. Scheduled cleanup covers all of them. The video clips go by last use (`sweepClipCache()` in `node/utils/clipCache.mjs`, every 10 minutes): an encoded clip 30 days after it, an original-quality copy (`-original.mp4`) 48 hours after it. Then, while the directory is over `VIDEO_CLIP_CACHE_MAX_GB` (default 10), it removes copies first, because they are large and quick to make again, and encoded clips after them, the one used longest ago first in each case, and never one used in the last 10 minutes. The fifth, `video_transcode`, and its 4:15 AM sweep went with the full-transcode path (removed 2026-10-04); a leftover `cache/video_transcode` directory on disk can be deleted by hand. Every cleanup is scheduled exactly once, at module level, through the task-manager gate (V-1 — see 2.9). The video-clips cache key carries the source file's `info.uuid` identity component (V-3 applied the same to the since-removed full-transcode key), and `getInfo()` in `node/infoManager.mjs` regenerates a `.info` sidecar whose recorded source size/mtime no longer matches the file on disk (V-4) — so replacing a video in place rotates the uuid and the uuid-keyed clip cache goes stale correctly.

**Video clips (rebuilt 2026-10-04).** Every clip is an MP4 with the index at the front (faststart), the one container all four clients play: desktop browsers, Safari on iPhone, ExoPlayer on Android TV, AVPlayer on Apple TV. There are two kinds:

- **The encoded clip** (the default; what the web app requests). H.264 High 8-bit 4:2:0 + AAC stereo, fitted inside 1280x720 without enlarging, made in one ffmpeg pass (`-ss` before `-i`, then decode and encode), so it starts on the requested frame. `?quality=max|high|medium|low` (default `high`) trades size for picture: `max` is 1080p at two to four times the bytes, for a clip that fills a television, `medium` is about half the bytes of `high` in the same 720p box, `low` about a fifth at 480p. The levels are named, not encoder numbers, and live in `CLIP_QUALITIES` in `node/ffmpeg/clipEncode.mjs`; each is cached as its own file. `?codec=av1` asks for the same clip as AV1 (same container, audio and levels), which is 20-40% smaller for a browser that can play it; a page lists the AV1 URL first and the plain URL second. AV1 is made in software by libsvtav1. An Intel GPU's encoder (`av1_qsv`) is opt-in, per request with `?encoder=gpu` or by default with `VIDEO_CLIP_AV1_ENCODER=gpu`, and always falls back to software when the GPU is missing or its encode fails (a failed GPU encode is not retried for ten minutes). Each encoder is probed once per process with a one-frame encode; `codec=av1` on a server where neither works is a 400, as it was before AV1 was an option, which is what sends a browser on to its H.264 source. A URL that names an encoder gets that encoder's clip; one that does not takes whichever AV1 clip is cached. HDR10, HLG and Dolby Vision Profile 5 are tone-mapped to BT.709 by libplacebo where the host has a working Vulkan device, otherwise HDR10/HLG by a zscale chain on the CPU (Profile 5 then keeps its base-layer colors, as stills and sprites do). The encoder is always libx264: the hardware-encoder selection (`hardwareAcceleration.mjs`, `encoderConfig.mjs`, VP9/WebM on Arc) was removed, because its output did not play on every client and its per-profile settings had never reached ffmpeg.
- **The original-quality clip** (`?useOriginalVideo=true`; what the TV app requests). The source video stream is copied when it is SDR and 8-bit H.264 or 8/10-bit HEVC (tagged `hvc1`), and the audio is re-encoded to AAC stereo. An HEVC clip carries its parameter sets both in the header and ahead of every keyframe, wherever the source keeps them: some releases list none in the header, and copied as it is ffmpeg turns that header into an empty `hvcC` box no player opens. ffmpeg cannot write that shape in one step (its muxer takes the sets out of the stream for `hvc1`), so the clip is muxed as `hev1` and relabelled in place by `relabelAsHvc1` (`node/ffmpeg/hevcSampleEntry.mjs`), which refuses a clip whose header is incomplete or whose track has more than one sample entry (the source's header changes partway, and nothing ffmpeg writes after that point can be decoded). Every copy is then opened with ffprobe and its first picture decoded before it is cached, because ffmpeg exits 0 on such a clip. A copy can only start on a keyframe, so it starts on the last one at or before the requested time (found with ffprobe), and both streams start there. HDR is never copied: a banner clip in HDR makes a TV switch its whole output to HDR and back, with a black screen each time. That includes sources that may be HDR without a transfer tag that says so: any BT.2020 video, and Dolby Vision whose own record names an HDR10 or HLG base. Any other source (HDR, AV1, VP9, 10-bit H.264, Dolby Vision that needs its RPU), and any copy that fails, gets the encoded clip instead, which is SDR and, unless the URL names a level, at `max`: a television shows 720p visibly soft; a copy that failed is not attempted again for ten minutes.

A clip carries one audio track. It is the file's first, unless the deployment names a language with `PREFERRED_AUDIO_LANGUAGE` and the file has an ordinary (not commentary, not audio-description) track tagged with it; `clipAudioTrack` in `node/videoHandler.mjs` reads that from the `.info` sidecar every request already loads, using `node/utils/audioTracks.mjs` (shared with the caption generator). The track's position is part of the cache filename when it is not the first (`-a2`), so clips made before, and clips of every title the setting does not affect, keep their files.

A clip is written to a `.part` temp file in the cache directory and renamed into place when ffmpeg exits cleanly (and, for a copy, the clip has been opened), so a cache file that exists is always complete; `.part` files left by an interrupted encode are removed at startup, before the server listens. Requests for a clip that is not cached share one job per clip (`node/utils/clipJobs.mjs`): the first starts it and the rest wait for the same finished file. Encodes, on the CPU or the GPU, run at most `VIDEO_CLIP_CONCURRENCY` at a time (default: one per eight logical CPUs, between 2 and 4); copies have their own lane of 2, because the TV app allows a clip ten seconds to become playable. A queued job is dropped if every client waiting for it disconnects before it starts; a started job always finishes and is cached. A cache hit is served without probing the source, except that `?useOriginalVideo=true` has to probe a source (once per process) to learn that it is not copied before it looks for the encoded clip. Responses support single byte ranges (including suffix ranges), `If-None-Match` / `If-Modified-Since` and `If-Range` (`node/utils/rangeFile.mjs`). Limits: 600 s for an encoded clip, 120 s for an original-quality one. Every clip has its access time stamped each time it is served, `HEAD` requests included, so the sweep above counts from its last use even on a `relatime` or `noatime` mount. Cache filenames carry `info.uuid`, the start and end, and a version (`node/videoHandler.mjs`: `VIDEO_CLIP_VERSION` for encoded clips, `ORIGINAL_CLIP_VERSION` for copies), which must be bumped whenever the bytes of that kind of clip would change.

**Does not own:** Media metadata or images (scanner/generator), caption generation (2.10).

**Key files:**
- `node/videoHandler.mjs` — `handleVideoClipRequest`
- `node/ffmpeg/` — `clipEncode.mjs` (how both kinds of clip are made; the ffmpeg command lines), `hevcSampleEntry.mjs` (the header of an HEVC copy), `ffmpeg.mjs`, `ffprobe.mjs`, `dolbyVision.mjs` (libplacebo: Profile 5 RPU reshape for frames, sprites and clips, and HDR tone-mapping for clips)
- `node/utils/clipJobs.mjs` (one job per clip, bounded concurrency), `node/utils/clipCache.mjs` (how long a clip is kept), `node/utils/rangeFile.mjs` (range and conditional responses), `node/utils/clipCodec.mjs` (the `?codec=` and `?encoder=` parameters and `VIDEO_CLIP_AV1_ENCODER`)
- `node/sprite.mjs`, `node/sprite-route.mjs` — `createSpriteRoutes`
- `node/utils/utils.mjs` — cache directory constants and all `clear*Cache` functions
- `node/sqlite/processTracking.mjs` — progress queue surfaced at `/processes`

### 2.12 Discord bot integration — live, shipped subsystem

This is real, working functionality today — distinct from `node/integrations/discord/MEDIA_ADMIN_COMMANDS_PLAN.md`, a mostly-unbuilt design proposal (roughly one of its seventeen items shipped; since the D-2 correction the doc says so itself, with a status banner and an honest per-item checklist). Do not read the plan document as a description of current behavior.

**Owns:**
- **Webhook events endpoint:** `POST /api/discord/events` in `node/integrations/discord/routes.mjs`, registered with `express.raw` so the raw body is available for Ed25519 signature verification (`verifyKey` from `discord-interactions`, against `DISCORD_PUBLIC_KEY`; missing or bad signatures get 401). The global JSON body parser (`createGlobalJsonParser()` in `node/lib/requestBodyParsers.mjs`, mounted by `node/app.mjs`) explicitly skips this path so the raw body survives (shipped fix, D-1).
- **Bot with shipped slash commands:** `node/integrations/discord/bot.mjs` (`DiscordBotAdapter`) loads commands from `node/integrations/discord/commands/` — `ping`, `help`, `status`, and `tasks` — plus event handlers in `events/` (`ready`, `guildCreate`, `interactionCreate`) and introduction DMs (`utils/introductionDM.mjs`, history persisted in `discord_intros.db` via `node/sqlite/discordIntros.mjs`).
- **Mongo-backed admin linkage:** privileged interactions (e.g. the `tasks` command) call `getAdminByDiscordId` in `node/database.mjs`, which resolves the Discord user through the frontend's Better Auth `account` collection to a `user` document in the Mongo `Users` database and requires `role === "admin"`.
- **Outbound notifications:** `node/integrations/index.mjs` wires a webhook-based `DiscordAdapter` (`webhook.mjs`) and conditionally starts the bot when a `discord_bot` notification channel is configured via environment variables.

**Does not own:** Admin authorization data itself (that is the frontend's Mongo `Users` database — this backend only reads it), and the unshipped command suite described in the plan document.

**Key files:**
- `node/integrations/discord/routes.mjs` — `setupDiscordRoutes`, events endpoint + signature verification
- `node/integrations/discord/bot.mjs`, `node/integrations/discord/webhook.mjs`, `node/integrations/index.mjs`
- `node/integrations/discord/commands/` — `ping.mjs`, `help.mjs`, `status.mjs`, `tasks.mjs`
- `node/integrations/discord/events/` — `ready.mjs`, `guildCreate.mjs`, `interactionCreate.mjs`
- `node/database.mjs` — `getAdminByDiscordId`
- `node/sqlite/discordIntros.mjs`

### 2.13 Identity providers (Radarr / Sonarr) — shipped 2026-09-21

**Owns:** Asking external media managers for the exact TMDB id of every folder they manage, and reconciling those ids into `tmdb.config` so the name search never runs for managed content. `node/integrations/identity/` holds the provider contract (`provider.mjs` — `IdentityProvider`, claims keyed by library-relative path `movies/<folder>` / `tv/<folder>`), the registry (`registry.mjs` — `PROVIDER_CLASSES`, order = precedence; enabled purely by each provider's env), the per-tick index (`index-builder.mjs` — every provider pulled once in parallel, a failing provider contributes nothing, cross-provider disagreements kept), the reconciler (`reconciler.mjs` — walks the index, calls `pinTmdbIdentity` per folder, produces the report: written / conflicts / provider-only / unmanaged), the HTTP surface (`routes.mjs`) and the service app.mjs uses (`index.mjs` — `reconcileForTick`, `handleWebhook`, `getStatus`). The two shipped providers share an `*arr` base (`arr/arrProvider.mjs`: v3 API, `X-Api-Key`, optional root map, Webhook payload shape) with thin `radarr.mjs` / `sonarr.mjs` subclasses.

**When it runs (decoupled from the scan tick, 2026-09-22).** The service has its own job (`IDENTITY_RECONCILE_INTERVAL_SECONDS`, default 60, `0` = off, started from `app.listen` and stopped in `gracefulShutdown`) with reason `identity-tick`, plus forced runs at the top of `runGenerateList` (`scan-tick`), from `POST /api/identity/reconcile` (`manual`), and after any provider webhook that names a folder (`<provider>-webhook`). Unforced runs go through a change detector: each provider list is fingerprinted over `(path, tmdbId, hasFile)` in `index-builder.mjs` and the library's folder names in `reconciler.mjs`; if neither moved since the last real run the report keeps its `at` and gets a fresh `checkedAt` with `unchanged: true`, and nothing on disk is read or written. One provider failing on an unforced run leaves the last good report untouched (its failure is on `lastFetch.error`); a media type with no successful provider is reported as `covered: false` and never as unmanaged. A repair found outside the scan tick requests an early scan. The report publishes `checkedAt`, `checkedReason`, `unchanged`, and `staleAfterMs` (3 × the job interval) so a page judges freshness on the processor's own cadence. Provider-only rows also carry the provider's own availability verdict — `released` (Radarr `isAvailable`; Sonarr `status !== 'upcoming'`), `arrStatus` (the app's lifecycle word, verbatim) and `monitored` — all nullable, never guessed, so the admin page can distinguish "not released yet" from "released, not downloaded" from "not monitored"; `released` is folded into the change-detector fingerprint (it flips once, on release day), `monitored` and `arrStatus` deliberately are not. The same rows carry `art` (`{ poster, backdrop }`: the app's remote poster/fanart URLs from `images[].remoteUrl`, never its local `/MediaCover` paths; null when absent; not in the fingerprint), so the admin page can show artwork for titles that are not in the library.

**Claims without a TMDB id (2026-09-22).** A manager can know a folder without knowing its TMDB entity (Sonarr's TVDB→TMDB mapping is missing for some new shows). The *arr base emits such an item as an *unidentified* claim (`tmdbId: null`, `externalIds` non-empty); the index builder offers it to `integrations/identity/external-id-resolver.mjs`, which calls `findTmdbIdsByExternalId()` in `node/utils/tmdb.mjs` (TMDB `/find`, IMDb first then TVDB for tv, 24-hour cache) and promotes the claim when a source answers with exactly one entry (`resolvedVia`). The lookup fails closed, the same way for a movie and a series (2026-12-06): a source is asked only when the one before it answered that TMDB has no entry (an empty list, or TMDB's own 404); several entries for one id are never narrowed to the first, and the claim stays unidentified with `unresolved: { reason: 'ambiguous', via, candidates }` until one is pinned by hand; a lookup that fails, or answers with something that is not a `/find` result, is unknown for that pull and does not fall through to the next source (`unresolved: { reason: 'lookup-failed', via, error }`), so nothing is written and the next pull asks again. What still cannot be resolved is kept in `IdentityIndex.unidentifiedByPath` and reported under `managedUnidentified` with the folder's own pin (`localPin`, read through the config module) and `unresolved` (null when TMDB has no entry), never under `unmanaged`; the precedence rule is never offered a null id. `unresolved` is in the change-detector fingerprint (reason, source and candidates; not a failed lookup's error text). The TMDB client is imported lazily by the resolver so the identity package stays light for callers and tests that never see such a claim. The provider keeps reporting such a title without an id, so every pull resolves it again from the cache; the builder logs a resolution, the count of titles TMDB cannot resolve either, and (at warn) a title with several entries or a failed lookup, when each appears or changes and at debug when a pull only finds it again (the service hands it the `announced` map it keeps between builds; on production on 2026-12-06 one such series was costing 1,920 identical info lines a day). Motivation: on 2026-09-22 a Radarr fix during a ten-minute scan tick stayed invisible for nine minutes because the tick was the only thing that rebuilt the report.

**How a repair propagates without new scanner branches.** The reconciler also runs at the top of `runGenerateList`, before the scanners read anything. A `write` (id added or replaced) saves `tmdb.config` normally, so its mtime moves past `metadata.json`'s — exactly what the scanner already reads as an operator edit (`staleByConfig` → `fullScan: true` → generator force-refresh by the pinned id, old art wiped, new art pulled, hashes move, frontend resyncs). A `stamp` (provider agrees with an existing `auto` pin; only provenance changes) saves with `preserveMtime`, so bookkeeping never triggers that repull. `keep` and `conflict` write nothing.

**Webhook (push).** `POST /api/identity/webhook/:provider` accepts the provider's Webhook connection. The payload carries the same ids as the list endpoint, so the one folder it names is reconciled immediately and, for import/upgrade/rename/add events, the normal scan tick is started early (coalesced in app.mjs `requestEarlyScan`). Auth is the shared webhook id; because Radarr/Sonarr offer Basic credentials but no custom headers, the Basic password is lifted into `X-Webhook-ID` (`basicAuthToWebhookHeader`).

**Does not own:** The precedence rule (that is the `tmdb.config` module, §2.3/§4.6), episode numbering (still filename-derived), deletion of anything, or any frontend change (the sync already carries whatever id the processor decides).

**Failure posture:** a provider that is down yields no claims for that tick and a warning; if every provider fails the library is left untouched (`skipped: no-provider-data`). The reconciler never throws into the scan.

**Config:** `RADARR_URL` + `RADARR_API_KEY`, `SONARR_URL` + `SONARR_API_KEY`; optional `<PREFIX>_ROOT_MAP`, `<PREFIX>_TIMEOUT_MS`; `IDENTITY_UNSOURCED_PINS=manual|auto` (default `manual`: pins written before provenance existed are never overwritten, only reported). All unset = today's behaviour byte for byte.

**Key files:**
- `node/integrations/identity/README.md` — layout, precedence table, config, adding a provider
- `node/integrations/identity/provider.mjs`, `registry.mjs`, `index-builder.mjs`, `reconciler.mjs`, `routes.mjs`, `index.mjs`
- `node/integrations/identity/arr/arrProvider.mjs`, `radarr.mjs`, `sonarr.mjs`
- `node/utils/tmdbConfig.mjs` — `resolveIdentityPin`, `pinTmdbIdentity`, `getIdentityProvenance`, `stampProvenanceForOperatorWrite`
- `node/app.mjs` — `identityService`, `requestEarlyScan`, the `reconcileForTick()` call in `runGenerateList`

### 2.14 Alert intake — added 2026-11-04

**Owns:** Receiving other apps' alerts and relaying them as Discord DMs from this processor's bot (and to its Discord webhook channels), forward only. `node/integrations/alert-intake/`: one pure adapter per format in `adapters/` (`alertmanager` for Alertmanager, SigNoz and Grafana; `gotify`; `ntfy`; `generic`, our own JSON), each turning a request into normalized alerts (`alert.mjs`) or a typed rejection and shaping the replies its clients expect; the relay (`relay.mjs`: dedupe in `dedupe.mjs`, token buckets in `rateLimit.mjs`, held-alert summaries, a 30 s breaker after a failed send); the embeds (`embeds.mjs`, in the log alerts' style from `lib/alerts/embedStyle.mjs`, always inside Discord's limits); the Discord sink (`discordSink.mjs`, through NotificationManager's quiet `deliverDiscordEmbeds`); the routes (`routes.mjs`, mounted first in `routes/index.mjs` at `/api/alert-intake`). Setup and per-tool steps: `node/integrations/alert-intake/README.md`.

**Auth:** per-source keys in `ALERT_INTAKE_KEYS` (`source:key` entries; keys 32 to 256 of `A-Za-z0-9._-`; one bad entry leaves the intake answering 503 to every request and logs each problem at startup), read from wherever each format's clients put them (`auth.mjs`), matched by SHA-256 digest with `timingSafeEqual` against every key. The key is the auth over any URL; no network gating is assumed. No body byte is read before a key matches: the global JSON parser skips the prefix and each format reads its own body with its own limit.

**Delivery state follows the real send.** A request waits for its Discord send at most 10 s and answers 503 past that, never an early 200; a duplicate of an alert whose send is in flight waits for that send and answers with its result; an alert is remembered as sent only when its send settles OK; a failed send refunds its rate-cap tokens; one that called Discord and failed (refused, threw, never settled) also opens a 30 s breaker (new alerts answer 503 without a send), while "no target" and "bot not ready" don't. Held (rate-capped) alerts are never remembered as sent. Observers (v2's storage seam) see every alert before dedupe and the caps.

**No feedback loop.** Runtime lines go under the `alert-intake` category, which `lib/alerts/tally.mjs` `UNALERTED_CATEGORIES` counts but never fingerprints, so a failing relay can't become a log alert sent to Discord. Repeats are throttled to one line a minute. Startup problems go under `alert-intake-setup`, an ordinary category. The intake router answers every request that reaches it and every error raised inside it (its own 4-argument error middleware), so nothing from it reaches the app's error handlers. Middleware mounted ahead of it on the app still can: see the follow-up below.

**Does not own:** storage or the frontend's admin alerts (v2); Apprise, Slack- and Discord-compatible formats and Alertmanager's `/api/v2/alerts` (v1.1).

**Open follow-ups:** CORS runs before every route (`node/app.mjs` `configureCORS()`), and a request with a disallowed `Origin` reaches the app's error handler, which logs it at error level under `main`, on any path including the intake's. Pre-existing; any caller can trigger it, and 20 of one kind in 15 minutes is a critical log alert. Left as it is in this change, since it means reordering the global middleware.

**Key files:** `node/integrations/alert-intake/*`, `node/integrations/notificationChannels.mjs`, `node/integrations/index.mjs` (`deliverDiscordEmbeds`, `whenDiscordReady`), `node/lib/alerts/tally.mjs`, `node/lib/requestBodyParsers.mjs`.

## 3. Keypoint lifecycle catalog

This catalog covers every keypoint entity in two groups: **ground-truth entities first** (they live on the media filesystem and are the system's ground truth), then **derived-state entities** (SQLite rows, in-process registries, and temp/cache files). Every SQLite row describing a ground-truth entity is derived and rebuildable; when disk and database disagree, disk wins and the scanner's job is to make the database catch up. Each entry gives the entity's states, the transitions between them, and — critically — **which layer owns each gate**, because the freeze/retry bugs this codebase has already had all came from a gate living in the wrong layer or being bypassed by a side channel.

The recurring owner split, stated once here and referenced throughout:

- **Scanner** (`node/components/media-scanner/domain/movie-scanner.mjs`, `tv-scanner.mjs`) computes disk-state booleans (what is missing/stale) and decides *whether* to invoke the generator. It is deliberately blind to TMDB schema and to the freeze flag's meaning — it never makes TMDB calls itself.
- **Generator** (`node/lib/metadataGenerator.mjs`, class `MetadataGenerator`, with `node/lib/showDetailsRefresh.mjs` and `node/lib/movieDetailsRefresh.mjs` for the checks of a title's details and `node/lib/seasonDetailsRefresh.mjs` for a show's episodes) owns all TMDB fetches, all metadata.json/image writes, and enforces the freeze (`isUpdateAllowed`).
- **Repository** (`node/components/media-scanner/data-access/scanner-repository.mjs`) owns cooldown bookkeeping (the `missing_data_media`, `episode_metadata_missing`, `show_details_checks`, `movie_details_checks` and `season_details_checks` tables).

---

**Ground-truth entities** — the entries from here through the override entry live on the media filesystem.

### Movie / TV show (media directory)

The top-level entity is a directory under `movies/` or `tv/`. Its lifecycle:

```
Unseen ──► Fresh ──► (Images-missing | Metadata-missing | Config-edit-stale)* ──► Fresh
                └──► Frozen (operator-set, orthogonal to the above)
                └──► No-TMDB-match (currently collapses into Metadata-missing)
                └──► Removed
```

Each stale state is re-driven toward Fresh on scan ticks, gated as follows — with one structural asymmetry between the two scanners that shapes every retry row below. In `tv-scanner.mjs` `scanTVShows()`, the gate booleans (`missingImages`, `missingMetadata`) are computed on every tick *before* the unchanged-directory fast-skip, so the retry gates genuinely fire every tick. In `movie-scanner.mjs` `scanMovies()`, an existing movie whose directory hash is unchanged returns early *before* `checkTMDBImagesNeeded()` ever runs — and since `calculateDirectoryHash()` (`node/utils/utils.mjs`) hashes only entry names, sizes, and mtimes, a missing image or metadata file does not change the hash — so for movies the retry gates below are reachable only when the directory contents change (or `.info` regeneration forces processing — or, once per pre-Branch-1 row, the one-shot F-1 metadata-fingerprint backfill: the early return is skipped while `movies.metadata` is NULL and a `metadata.json` exists, converging after a single pass). All gates verified in current code:

| State | Detected by | Retry cooldown | Enforced in |
|---|---|---|---|
| Unseen / dir changed | `dirHashChanged` (stored directory hash differs or absent) | none — processed immediately | scanner |
| Images-missing | `missingImages` — any of poster/backdrop/logo absent or stale on disk | **none** for TV — retried every scan tick *while `isUpdateAllowed()`*; frozen titles are not re-offered on this branch (Branch 3). For movies, retried only when the movie is processed for another reason: `dirHashChanged`, or details that changed on TMDB | `tv-scanner.mjs` `processShowAssets()` (gate computed pre-skip every tick); `movie-scanner.mjs` `checkTMDBImagesNeeded()` (reached only past the unchanged-hash early return) |
| Metadata-missing | `missingMetadata` — `metadata.json` absent, or older than `tmdb.config` | **24 h** via `missing_data_media` (`RETRY_INTERVAL_HOURS` in `scanner-repository.mjs`) — the 24 h cycle is effective for TV; for movies the gate is unreachable while the directory hash is stable. The row is stamped **after a failed attempt** (Branch 3), not before the attempt. Frozen titles reach this branch only when `tmdb.config` carries metadata overrides | scanner gate + repository bookkeeping (`resolveCooldownAction` in `cooldown-policy.mjs`) |
| Config-edit-stale | `staleByConfig` — `tmdb.config` mtime newer than an *existing* `metadata.json` | none — fires once, self-limiting | scanner sets `fullScan: staleByConfig` → generator `forceRefresh` |
| Details may be out of date (TV only) | nothing on disk: the show is running, or was last looked at less than 90 days after its last episode | **24 h** per show via `show_details_checks`, at most 5 shows a scan | scanner `refreshDetailsIfDue()` on the fast-skip path → `showDetailsRefresh.mjs` `refreshShowDetails()` |
| Details may be out of date (films) | nothing on disk: time since the film was last compared with TMDB | by age since `release_date`: **24 h** up to 90 days, **7 days** up to a year, **60 days** after that, via `movie_details_checks`, at most 10 films a scan | scanner `refreshDetailsIfDue()` on the unchanged-directory path → `movieDetailsRefresh.mjs` `refreshMovieDetails()` |
| Episodes may be out of date (TV only) | nothing on disk: time since the season was last compared with TMDB's list | **24 h** for the newest season of a show that is not settled, **60 days** for any other, via `season_details_checks`, at most 10 seasons a scan | scanner `refreshSeasonsIfDue()` on the fast-skip path → `seasonDetailsRefresh.mjs` `refreshDueSeasons()` |
| Frozen | `update_metadata: false` in `tmdb.config` | n/a — generator early-returns; the scanners read the returned frozen reason and *clear* (no-overrides case) or 24h-pace (overrides case) the cooldown row | `metadataGenerator.mjs` `generateForShow()` / `generateForMovie()` via `isUpdateAllowed()`; scanner gate consults the flag for the images branch and the frozen-metadata branch (§4.2) |
| No-TMDB-match | typed `TmdbNoMatchError` from `tmdb.mjs` → generator returns `reason: 'no-match'` (G‑1b, Branch 3) | same as the metadata cooldown — 'no-match' and 'transient-error' are distinguishable in the return contract/logs but currently receive identical 24 h pacing | `tmdb.mjs` `fetchComprehensiveMediaDetails()` + generator failure classification |
| Removed | directory gone from disk | — | scanner `removeMovie()` / `removeTVShow()` |

Details per gate:

**Images-missing (no cooldown, freeze-aware — Branch 3).** The scanner deliberately exempts image failures from the 24 h cooldown on the theory that image-CDN failures are transient, but gates them on the freeze flag: `runDownloadTmdbImagesFlag = dirHashChanged || (missingImages && updateAllowed) || (missingMetadata && metadataGateAllowsRetry && (updateAllowed || hasOverrides))`. How often that formula is even evaluated differs by scanner. The TV scanner computes it on every tick — its fast-skip was deliberately restructured to run *after* the gate, precisely because the old movie-style hash-skip suppressed image-only retries (the comment in `tv-scanner.mjs` `scanTVShows()` records this). The movie scanner still has the pre-restructure shape: an unchanged-hash movie returns early before `checkTMDBImagesNeeded()`, and a permanently missing image never moves the directory hash, so after the first failed pass saves the post-attempt hash the movie is skipped on every subsequent tick — the image is retried only when the directory contents change. The old R‑2 consequence (a frozen TV show with a permanently missing image re-invoking the generator every tick forever) is fixed by the `updateAllowed` term: a frozen title is not re-offered on the images branch at all, and any unfreeze is picked up via `dirHashChanged` (the `tmdb.config` edit bumps its mtime).

**Metadata-missing (24 h cooldown).** The cooldown row in `missing_data_media` is stamped **after a failed attempt** (Branch 3, closing R‑1): the pre-attempt mark is gone, and the post-attempt bookkeeping — the shared `resolveCooldownAction()` in `node/components/media-scanner/domain/cooldown-policy.mjs` — decides from the generator's returned reason plus post-attempt disk state. Metadata still missing and the reason frozen with no overrides → the row is *cleared* (paused is not failing; the gate above will not re-offer the title anyway); still missing with overrides present, or any genuine failure (`'no-match'` / `'transient-error'`) → *marked*, so the 24 h cooldown now means confirmed failure; metadata and images both present → cleared; metadata present but images still missing → untouched (any existing row is irrelevant to the images path, which retries on its own `updateAllowed` gate). The 24 h *retry cycle* itself is real only for TV: the movie scanner consults `metadataGateAllowsRetry` only when the movie is processed at all, and the unchanged-hash early return short-circuits before that check — so a movie's failed metadata lookup is effectively retried once per directory-content change, with the `missing_data_media` row persisting but its 24 h gate unreachable while the hash is stable.

**Config-edit-stale.** An operator edit to `tmdb.config` (typically pinning a corrected `tmdb_id`) bumps the file's mtime past `metadata.json`'s. The scanner passes `fullScan: staleByConfig` into the generator invocation (`tv-scanner.mjs` and `movie-scanner.mjs`, symmetric), which becomes `forceRefresh: true` on the `MetadataGenerator`. `forceRefresh` bypasses every existence/age gate downstream: managed images are **wiped first** (`_wipeManagedImagesForForceRefresh()`) so the new id's art fully replaces the old id's, the TMDB response cache is bypassed, and season/episode files are re-pulled. The transition is self-limiting: the regenerated `metadata.json` is now newer than the config, so it does not re-fire.

**Details may be out of date (TV, checked daily).** Every other gate needs something on disk to change, and after a season's last file lands nothing does, while TMDB goes on adding that season's guest stars for weeks. So a show the scan would otherwise fast-skip is handed to `refreshShowDetails()` (`node/lib/showDetailsRefresh.mjs`), which decides from the details themselves whether to ask:

- *Which shows.* Any whose `status` is not `Ended` or `Canceled`, and an ended one until it has been looked at more than 90 days after `last_air_date`. That is measured from the last look, not from today, so a show nobody checked in those 90 days still gets its last one.
- *How often.* 24 h after TMDB last answered: the later of the file's `last_updated` (the generator's own fetch) and `show_details_checks.checked_at`. A failed attempt waits 24 h too, and ends the asking for that scan, so a TMDB outage costs a scan one show's retries. A scan asks about at most 5 shows (`DETAILS_REFRESHES_PER_SCAN`).
- *What is written.* `metadata.json`, with the overrides applied, and only when something besides `popularity`, `vote_average`, `vote_count`, `order` and `last_updated` differs. The figures move daily for every title and one added person renumbers everyone after them (a changed sequence of the cast still counts; the crew's does not, because TMDB lists a crew in no fixed sequence), and a rewrite moves the metadata URL's hash, so the frontend would store every running show again each day. A rewrite falls through to the inline rebuild + rehash, as a backfill does.
- *What is not touched.* Season posters and the show's art, which stay with the generator's own pass, and episodes, which have their own check (§3 Episode, mechanism i). A frozen show, one with no pinned `tmdb_id`, and a `metadata.json` that is absent or older than `tmdb.config`: writing the last would hide a config edit whose full refresh is still to come.
- *A removed entry.* A 404 is an answer, not a failure: the file stays, a warning names the title, and the scan goes on asking about others. For a show with season links the warning names the entry that is gone, which may be a linked one.

**Details may be out of date (films, checked by age).** The same gap, wider: a film's folder is usually finished the day it arrives, so nothing ever ran the generator again. A film whose directory is unchanged is handed to `refreshMovieDetails()` (`node/lib/movieDetailsRefresh.mjs`), which shares the comparison, the rewrite and the exclusions above with shows (`node/lib/detailsRefresh.mjs`). What differs:

- *How often.* TMDB fills in most of a film's credits around its release, so the wait grows with its age: 24 h until 90 days after `release_date` (and before it), 7 days until a year, 60 days after that or with no date. A failed attempt waits 24 h.
- *What it is counted from.* `movie_details_checks.checked_at` only. The file's `last_updated` says when it was written, and until this check existed that could be from a reply 60 days old, so every film without a row is compared once. That is a first pass over the library, at 10 films a scan (`DETAILS_REFRESHES_PER_SCAN`), one at a time though three films are in progress.
- *Art.* A refreshed film goes through the rest of the scan like any other processed one, so the generator is run when a poster, backdrop or logo is missing. With all three present it is not, and the files stay.

**Frozen (`update_metadata: false`).** The freeze is enforced primarily in the generator — the *first* effective check in both `generateForShow()` and `generateForMovie()`, before any TMDB fetch. The scanner's gate computation consults the flag in the two narrowed places §4.2 documents (the images-missing branch, and the frozen-with-no-overrides metadata branch), and its post-attempt cooldown bookkeeping branches on the generator's returned frozen reason via `isFrozenReason()`. Two nuances of the freeze as shipped:

1. *Overrides still apply while frozen.* Before returning, the frozen branch calls `_applyOverridesWhileFrozen()`: if `tmdb.config.metadata` overrides exist, they are merged onto whatever `metadata.json` currently holds (or onto `{}` if the file is absent) and written back **only if the merge changes the file** — repeated scan ticks are idempotent. Rationale: setting an override is the operator's own instruction, not the TMDB churn the freeze exists to stop. The return value distinguishes the cases (`reason: 'updates-disabled-overrides-applied'` vs `'updates-disabled'`).
2. *The episode-backfill side channel is fail-closed.* `tv-scanner.mjs` `backfillMissingEpisodes()` can trigger TMDB writes independently of the generator's top-level gate, so it takes an explicit `updateAllowed` parameter (computed by the caller via `isUpdateAllowed()`) and **defaults to `false`** — a future call site that forgets to pass it gets no backfill rather than a freeze bypass. Both current call sites (the fast-skip path and the post-save path) pass it. This is the general contract for any future scanner-invoked path that can reach TMDB: freeze-awareness must be threaded in explicitly, fail-closed (§4.2).

One sharp edge in the freeze flag itself: `tmdbConfig.mjs` `validateTmdbConfig()` coerces a non-boolean `update_metadata` value (e.g. the string `"false"`) to `true` with only a warning log. A typo'd freeze **fails open**.

**No-TMDB-match (G‑1a/G‑1b, shipped in Branch 3).** When no `tmdb_id` is pinned and the title search returns nothing (after a retry with the `(year)` suffix stripped), `tmdb.mjs` `fetchComprehensiveMediaDetails()` throws a typed `TmdbNoMatchError` (`code: 'no-match'`); network/HTTP/rate-limit failures stay generic `Error`s. The generator's catch classifies accordingly: `{ success: false, reason: 'no-match' | 'transient-error' }`. The scanners read the returned reason, so "operator froze it" (`'updates-disabled*'` → row cleared or 24h-paced, see above) is now distinguishable from a genuine failure. Within the failure class, `'no-match'` and `'transient-error'` are distinguishable in the contract and logs but **currently receive identical pacing** — both mark the 24 h cooldown row (a deliberately conservative choice: fast-retrying transients per tick would flood retries and error logs during a TMDB outage; differentiated pacing can be added later without another contract change).

**Removed.** After each scan pass, names present in the DB but absent on disk are deleted (`removeMovie()` / `removeTVShow()`), with a full cascade (R-4 + F-3, shipped in Branch 5): the `missing_data_media` cooldown row, the film's `movie_details_checks` row (`clearMovieDetailsCheck()`), the show's `episode_metadata_missing` rows (`clearEpisodeRetryForShow()`), its `show_details_checks` row (`clearShowDetailsCheck()`) and `season_details_checks` rows (`clearSeasonDetailsChecks()`), and the title's `metadata_hashes` rows (`deleteHashesForMedia()`) are cleared in the same loop — a same-named title re-added later starts clean instead of inheriting its predecessor's retry history or serving its frozen hash.

---

### Season

A season (`Season N/` directory under a show) has **no state machine of its own** — it is presence-only. Every time the parent show passes its gate and the generator runs, `processShowSeasons()` re-enumerates the season directories and `processSeason()` re-fetches each season's TMDB payload unconditionally (there is no season-level freshness check; the per-*episode* age gate inside is what bounds the work). The season poster is downloaded when TMDB offers one and the existing file is absent **or older than `SEASON_POSTER_REFRESH_DAYS`** (default 1 day) — the grandfathered downloader-side TTL described in §4.3; `downloadSeasonPoster()` also bumps the poster's mtime (`touchFile()`) on success, and `forceDownload` is additionally set on forceRefresh. A season therefore cannot be individually stale, frozen, or cooled down — it inherits everything from its parent show.

**Season links: one show made of several TMDB entries (T-9).** TMDB lists some shows that are one series here as a separate series per season. The `seasons` field of `tmdb.config` (Appendix B) says which TMDB season describes a season of ours, and three things go by it:

- *Requests.* `resolveSeasonSource()` answers where on TMDB a season is: where its link says, or the season of the same number in the show's own entry. Every request for a season or an episode takes its answer (the generator's walk, the comparison with the season list, the sparse backfill), so none of them can ask the wrong entry. What comes back is renumbered to our season by `fetchSeason()` / `fetchEpisode()` in `node/lib/seasonDetailsRefresh.mjs` before anything compares or stores it.
- *The show's details.* `fetchComprehensiveMediaDetails()` hands the show's own entry to `addLinkedSeasons()` (`node/utils/linkedSeasons.mjs`), which returns one set of details in the shape TMDB gives a show that is one series. The show's own entry still says what the show *is*: name, description, art, trailer, rating. What is *in* it is put together from its parts: the season list, the cast, the makers, genres and networks, the first and last dates, the counts, the score, and the status (running while any part is). The casts are interleaved by season, so no season's leads come after another's whole cast, and someone in several seasons is listed once with all their roles. A linked season carries `source: { tmdb_id, season_number }`, for whoever looks up more of it on TMDB.
- *Failures.* All or nothing. When one linked entry cannot be had, nothing is written, so a show never loses a season's cast to an outage.

A season is named by its link's `name`, else by TMDB, unless TMDB only calls it "Season N", "Miniseries" or "Limited Series": then by what follows the colon in its series' name.

The folder's number is the season's identity in all of this. Nothing in the library is renamed or moved, an identity provider goes on pinning the show's own `tmdb_id` without knowing about links, and an episode keeps its id.

**Season folders: one show made of several folders (T-10).** A link may also carry `folder`, the name of another show's folder, when that is where the season's files are. Its `season` then says where the season is in both places, because a show's folder numbers its seasons as its TMDB entry does.

- *Nothing below the wire knows.* Each folder is scanned, matched, refreshed and hashed as the show it is, and its `tv_shows` row holds its own seasons and no others. The row of the show with the links also has them in `season_folders` (JSON). NULL from a scan means `tmdb.config` could not be read, and the row keeps what it had: a typo does not take a show apart.
- *The shows are put together as `/media/tv` is built*, by `placeSeasonFolders()` (`node/utils/seasonFolders.mjs`), so also in its manifest and entries. The season is published under the show that links it, as `Season N` with `SxxEyy` keys of its number there. Everything about its files is as it was: URLs, ids, dates, captions. An episode's `mediaIdentity.id` therefore still names the folder and season it is in, which is what lets a client keep what it knows about the episode. A show with no season left is not published.
- *Every season is published exactly once.* A link that cannot be followed (no such folder or season, a number the show has in its own folder, a season another show already took) takes nothing, and is logged when it first happens. Only a folder's own seasons can be taken, never one it was given.
- *Asking for it.* A client asks for frames, sprites, clips and captions by what is published. `locateSeason()` (`node/lib/locateSeason.mjs`) turns that into the folder and season that have the files: as the `inSeasonFolder` middleware on every `/:showName/:season/...` route, so cache names stay those of the folder, and in the caption and subtitle-save paths. The old address goes on working.

Taking `folder` out puts both shows back in the listing as they were. The web app carries an episode's document with it both ways, by that id, but not what an admin wrote on the season or the show itself: those have no id of their own to go by. A combined season is seen by whoever may see the show it is listed with.

---

### Episode (per-episode metadata file + thumbnail)

Episodes have **two genuinely separate refresh mechanisms**. They share the write target (the per-episode metadata JSON in the season directory) but nothing else — different triggers, different gates, different bookkeeping. Treating them as variants of one system is how the freeze-bypass bug happened; do not conflate them.

#### Mechanism i — comparison with TMDB's season list

Lives in `node/lib/seasonDetailsRefresh.mjs`. TMDB's season list carries every episode in full, the same as the episode's own page, so one request says which of a season's files are out of date. `refreshEpisode()` compares one file with its entry in the list:

- *What counts as a difference.* Anything but `popularity`, `vote_average`, `vote_count`, `order`, `last_updated` and the sequence of a crew, as for a show's details. `still_path` counts only while the episode has no picture on disk: a picture already there is kept when TMDB chooses another.
- *What happens then.* The episode's own page is fetched past the stored reply, and the file is written only when that differs too. The page is fetched, not copied from the list, because it has the title and description in the configured language.
- *The picture.* Downloaded when there is none on disk, whether or not the details changed. A download manager deletes it together with the video it replaces, while the details survive.

Two callers, both behind the freeze:

- **A changed folder:** the generator's `processEpisode()`, for every episode it walks. An unchanged episode costs no request and no write. `forceRefresh` compares nothing, since the files may be another entity's: it fetches and rewrites every episode and its picture.
- **Nothing changed on disk:** the scanner's `refreshSeasonsIfDue()` on the fast-skip path, through `refreshDueSeasons()`. The newest season of a show that is not settled (as defined for the daily details check, §3 Show) is due every 24 h, any other every 60 days. A failed attempt waits 24 h. A scan asks about at most 10 seasons (`SEASON_REFRESHES_PER_SCAN`), and the first failure ends the asking for that scan, the show details check included. Paced by `season_details_checks`. A write triggers the inline rebuild + rehash. Like the details check, it leaves a show alone whose `metadata.json` is absent or older than `tmdb.config`.

An episode TMDB does not list is left as it is.

#### Mechanism ii — air-date-aware sparse backfill

Targets a different problem: an episode whose metadata file **exists but is thin** because TMDB hadn't filled it in yet at fetch time (common for just-aired episodes), or is complete but has **lost its picture**. Split across the two layers per the I/O contract:

- **Scanner side** (`tv-scanner.mjs` `backfillMissingEpisodes()`): zero-I/O candidate detection from presence flags already in the built seasons object — `ep.metadata && !ep.thumbnail` is the cheap proxy for both (an episode with nothing to repair has a downloaded thumbnail). Episodes with no metadata file at all are *not* candidates; those belong to the `dirHashChanged` full-generator path. Candidates are annotated with their cooldown `lastAttempt` from the `episode_metadata_missing` table and handed off. Runs from two call sites: the fast-skip path (so a stable show still gets backfill — with `tmdb.config` loaded lazily only when candidates could exist) and after the post-processing save. Both pass the freeze gate; the parameter fails closed (see above).
- **Generator side** (`metadataGenerator.mjs` `refreshMissingEpisodes()`): owns every schema decision. Re-reads the file and confirms actual sparseness (`isEpisodeMetadataSparse()` — thin when `name`, `overview`, or `still_path` is absent; locked definition). For a non-sparse file only the picture is missing: it is downloaded from the address in the file, at most once per `EPISODE_MISSING_RETRY_DAYS` while that fails, with no give-up window. For a sparse one the due-gate (`isEpisodeBackfillDue()`) requires: a known `air_date` (TBA episodes never poll), now within `EPISODE_MISSING_WINDOW_DAYS` (default **90 days**) of air date, and at least `EPISODE_MISSING_RETRY_DAYS` (default **3 days**) since `lastAttempt`. A due fetch bypasses the TMDB response cache (otherwise it would re-read the same cached sparse response forever) and **writes only on a non-sparse result** — a still-thin response stamps the cooldown but does not bump the file's mtime (so no false hash movement). Errors count as attempts so failures back off too.
- **Bookkeeping** (`scanner-repository.mjs` → `sqliteDatabase.mjs`): `episode_metadata_missing` is keyed `(show_name, season_number, episode_number)` with `air_date`, `last_attempt`, `attempts`. `recordEpisodeAttempt()` upserts on attempt; `clearEpisodeRetry()` deletes on resolution.

**Expired-row pruning (R‑3, shipped in Branch 3):** `refreshMissingEpisodes()` surfaces `expired: true` for a candidate past the give-up window (`isEpisodeBackfillExpired()` — `EPISODE_MISSING_WINDOW_DAYS` after a known air date), and `backfillMissingEpisodes()` in `tv-scanner.mjs` calls `clearEpisodeRetry()` for it — but **only when a cooldown row actually exists** (checked against the `lastAttemptOf` map already in scope): a permanently-thin old episode reports `expired` on every pass forever, and an unconditional DELETE would be a per-tick write-transaction no-op for each one. Return/count semantics are unchanged — `expired` increments neither `written` nor `retried`.

A backfill that actually writes an episode file on the fast-skip path triggers an inline season-rebuild + rehash so the fill-in reaches the frontend in one scan instead of two.

| | Mechanism i (comparison) | Mechanism ii (backfill) |
|---|---|---|
| Trigger | generator running anyway, or the season's check is due | file present, no picture on disk; a thin file also needs a known air date |
| Write policy | only on a real difference | only on non-sparse TMDB response, or a downloaded picture |
| Cooldown | 24 h or 60 days per season, `season_details_checks`; none when the folder changed | 3-day per-episode, `episode_metadata_missing` |
| Give-up | never | a thin file: 90 days after air date (row pruned when one exists — R‑3, shipped) |
| Freeze gate | inherited from `generateForShow()`; `refreshDueSeasons()` checks it itself | explicit `updateAllowed` param, fail-closed |

---

### `tmdb.config` file

Per-title operator control file, loaded exclusively through `node/utils/tmdbConfig.mjs` (`loadTmdbConfig()` / `saveTmdbConfig()` — no other module may hand-parse it). Field-by-field reference: Appendix B.

```
Absent (defaults) ──► Present, no id ──► Id-pinned ──► Frozen / Override-managed
        ▲                                   │                (orthogonal flags)
        │                                   ▼
        └──── accidental deletion ◄──── Edited (mtime bump → Config-edit-stale)
```

- **Absent.** `loadTmdbConfig()` returns `createDefaultConfig()` — `{ update_metadata: true, backdrop_focal: null }`. Everything runs on defaults: title-search auto-matching, no freeze, no overrides.
- **Id-pinned.** Either the operator writes `tmdb_id`, or the scanner-driven generator does it itself: when a title search succeeds, `updateTmdbConfigWithId()` persists the found id. Verified in current code: this function is still an **add-only one-way ratchet** — it writes `tmdb_id` only `if (!config.tmdb_id)` and never overwrites an existing one. The generator can therefore pin an id but can never change or unpin it; correcting a bad auto-match is always a manual config edit. The "already up to date" branch of `generateForShow()` (which needs an id for season processing) adopts the trusted id from the fresh `metadata.json` first and persists it through the same ratchet (G-3, shipped) — the unvalidated name-search-and-pin runs only as a last resort when the file carries no usable id.
- **Edited.** Any mtime bump makes the title Config-edit-stale (see the show/movie entry) on the next scan tick.
- **Validation coercions** (`validateTmdbConfig()`, applied on both load and save): non-integer/≤0 `tmdb_id` is silently deleted; non-boolean `update_metadata` is coerced to `true` (freeze fails open); invalid `backdrop_focal` values become `null`. Invalid JSON in the file is *not* coerced — `loadTmdbConfig()` throws, and the generator's catch turns the whole item into a failed generation until the file is fixed. Neither are season links that cannot be used, down to an unknown key in one: `InvalidTmdbConfigError`. A link dropped in silence would fill its season from the show's own entry, which is another story's. The TV scanner treats such a show as frozen for the pass, says why in a warning, and goes on with the others; the admin PUT answers 400 with the reason.
- **Terminal hazard — accidental deletion silently reverts to defaults.** Verified: there is no tombstone, backup, or warning path. On the next scan after `tmdb.config` disappears, `loadTmdbConfig()` returns defaults as if the file never existed: the pinned `tmdb_id` is gone (the generator falls back to first-result title search — potentially re-introducing the exact wrong match the pin existed to fix), `update_metadata: false` is gone (a frozen title silently thaws and TMDB churn resumes, overwriting whatever the freeze was protecting), and every `metadata` / `override_<kind>` override is gone (the next regeneration writes pure TMDB data; override-sourced images become stale-by-URL and get reconciled away in enforce mode). Nothing in the system can distinguish "operator deleted the config intentionally" from "file lost by accident". Treat `tmdb.config` files as operator data worth backing up; the system will not protect them.

---

### `metadata.json` file

The per-title TMDB payload snapshot (with overrides merged), written only by the generator.

```
Absent ──► Written (fresh fetch) ──► Stale (age > 24 h or config newer) ──► rewritten
                    │
                    └──► Frozen-untouched ──► Overridden-while-frozen (write on override change only)
```

- **Refresh triggers** (`node/utils/fileUtils.mjs` `shouldRefreshMetadata()`): file absent, file older than 24 hours (`maxAgeHours` default), or `tmdb.config` mtime newer than the file. Note the 24 h age trigger lives in the *generator's* check; the *scanner's* own `missingMetadata` boolean covers only absent-or-config-stale — a merely-old `metadata.json` is refreshed only when something else causes the generator to run.
- **Frozen behavior matrix.** Verified end-to-end in `generateForShow()` / `generateForMovie()` → `_applyOverridesWhileFrozen()`:

  | `metadata.json` | Overrides in config | Outcome while frozen |
  |---|---|---|
  | present | none / empty `{}` | untouched, forever |
  | present | present | overrides merged in; written only if the merge changes content |
  | **absent** | present | file **recreated containing only the override keys** — a partial, non-TMDB file that satisfies "metadata exists" |
  | **absent** | none | **never comes back** — see below |

- **Composite hazard — deleting `metadata.json` while frozen never gets it back (no overrides case).** Trace as of Branch 3: the deletion changes the directory hash, so the next tick processes the title and invokes the generator once; the freeze check runs **before** any fetch or write path, `_applyOverridesWhileFrozen()` finds no overrides and returns `applied: false`, and the generator exits with `reason: 'updates-disabled'` having touched nothing. The scanner's post-attempt bookkeeping sees frozen + still missing + no overrides and **clears** any cooldown row (paused is not failing), and the frozen-metadata gate (§4.2) does not re-offer the title — so the no-op fires once per directory change, not on a 24 h cycle. The title's DB row degrades to whatever can be derived without metadata, and the frontend loses the title's metadata at the next sync. This is the sharpest edge of "filesystem is ground truth + operator freeze": the freeze protects the *file*, but only if the file exists. Recovery is manual: either restore the file from backup or temporarily set `update_metadata: true` for one scan tick — either edit bumps `tmdb.config`'s mtime, flips `dirHashChanged`, and is picked up immediately with no stale cooldown in the way. The overrides variant is only partly better — the recreated file contains *only* the overridden keys, not the TMDB payload.

---

### Credits sidecar (`credits.json`, `<NN>_credits.json`)

A title's credits and licenses, in a file of its own beside its metadata. The contract (schema, validation, ownership, the frontend sync and the clients) is owned by the frontend: the frontend's `CREDITS_SIDECAR.md` (repo root). This entry is the processor's part of it.

| Title | File |
| --- | --- |
| Movie | `movies/<folder>/credits.json` |
| Show | `tv/<folder>/credits.json` |
| Episode | `<NN>_credits.json` in the season folder, `<NN>` exactly as the episode's `<NN>_metadata.json` is named (`processEpisode()`'s `episodeNumber`) |

**Discovery.** `node/components/media-scanner/domain/credits-sidecar.mjs` (`locateCreditsSidecar()`) is the only code that touches the file. Both scanners call it on every pass that reaches the save, outside the TMDB download block, so a frozen title (`update_metadata: false`, or an unparseable `tmdb.config` treated as frozen) publishes its credits all the same. Absence is read off the folder listing the scanner already holds (no stat for it). A listed file is opened, size-checked, read (never more than one byte past the cap) and hashed with SHA-256. The file is **never parsed**: like `metadata.json` (§4.1) the scanner has no schema awareness, and nothing else is hashed for it. The cap is **256 KiB** (262,144 bytes, `CREDITS_SIDECAR_MAX_BYTES`), the same on the frontend, checked on the size and again on the bytes read.

**The wire.** Each movie and show entry of `/media/movies` and `/media/tv`, and each episode inside a show's `seasons` (passed through `slimEpisode()` untouched), carries `credits`:

| Value | Meaning |
| --- | --- |
| `{ url: "<prefix>/…/credits.json?hash=<h>", hash: "<h>" }` | Read. `h` is the SHA-256 hex of the bytes. The URL follows each scanner's existing `encodeURIComponent` pattern for `metadata.json` |
| `{ absent: true }` | The listing has no such file: a confirmed absence |
| `{ error: "unreadable" \| "not-a-file" \| "too-large" \| "empty" }` | Listed, but its stat or read failed (EACCES, EIO, gone since the listing); not a regular file (a directory, a socket; never opened); over the cap; or 0 bytes. Not an absence ("Failed ≠ absent"); logged as a warn naming the library-relative path |
| no key | A row written before this existed (column NULL). Never `null` |

**Storage.** `movies.credits` and `tv_shows.credits` (JSON text); an episode's value lives in the show's `seasons` blob. `tv_shows.credits_retry` is 1 when the show's value or any episode's is `unreadable`. All in `CREATE TABLE` and in `migrateToSchemaParityColumns()`. Every reshaping reader (`getMovies`, `getMovieById`, `getMovieByName`, `getTVShows`, `getTVShowById`, `getTVShowByName`) carries `credits` parsed, null for a NULL column, and the builders (`lib/mediaPayload.mjs`) leave the key off for null. The value is not COALESCE-preserved: every save carries what this pass found, and a title whose listing failed never reaches the save, so its row keeps what it had.

**Change and retry.** A sidecar added, edited or removed is a file in the title folder (or a season folder, inside `TV_DIR_HASH_MAX_DEPTH`), so the directory hash moves, the title is reprocessed, and its entry, and with it its manifest title hash, moves. A stored `{ error: "unreadable" }` is read again on the next scan though the directory did not change: its fix (a permission change with chmod, a share that mounts again) moves the file's ctime, not its mtime or size, so the directory hash cannot see it. The movie scanner's unchanged-directory early return lets through a row whose `credits` is `unreadable` (`creditsNeedsReread()`), and the TV fast-skip lets through a show whose `credits_retry` is set, read by `getTVShowNamesAndHashes()` with the hashes (no full-row read per show per tick). Like a payload refresh, this bypasses the skip only and opens no TMDB gate. The movie upsert's change guard opens when the stored `credits` differs, so a value that reads now lands with the directory unchanged. It converges: once every such file reads, the save clears `credits_retry`. `not-a-file`, `too-large` and `empty` are **not** read again on an unchanged directory: they are pinned to the file system and fixed by replacing or editing the file, which moves the directory hash and brings the title back by itself, so a retry every scan would only repeat the title's whole reprocess (chapter probe and backdrop focal detection included). A file that stays unreadable (a permission never fixed, a dangling symlink) brings its title back every scan until it is fixed; the warn names it.

**Rollout.** `MEDIA_PAYLOAD_VERSION` 11 rewrites every row once: nothing on disk changes for a title without a sidecar, so only the bump publishes its `{ absent: true }`.

**Library scope.** `<library root>/credits.json` credits the shared assets outside any title folder (the poster collage, `poster_collage.jpg`, served at the file server root). Its contract is the "Library scope" section of the frontend's `CREDITS_SIDECAR.md` (repo root). The library root is `BASE_PATH`, the folder holding `movies/` and `tv/`; asset paths in the file are relative to it. The scan tick runs `scanLibraryCredits()` (`node/components/media-scanner/domain/library-credits.mjs`) once, before the movie and TV scans and apart from them, so it runs whatever they do. It lists the root itself (`locateLibraryCreditsSidecar()` in `credits-sidecar.mjs`) and hands the listing to the same locator; a root it cannot list is `{ error: "unreadable" }`, never `absent`, and so is a root that lists neither `movies` nor `tv` (the empty mount point an unmounted share leaves; the frontend deletes its stored library credits on `absent`). The value is recomputed on every tick (one listing, at most one small read), so it needs no retry flag, and it is stored in `library_state` (key `credits`; a `CREATE TABLE IF NOT EXISTS` in `initializeSchema()`). Both manifests, `GET /media/movies/manifest` and `GET /media/tv/manifest`, carry it as a top-level `"library": { "credits": <value> }` after `version` (`buildManifest()`), read from that row when a cache body is built (`readManifestLibrary()` in `node/lib/libraryCredits.mjs`), never from the disk. With no row yet there is no `library` key, which is what a processor without it sends too: unknown. `MANIFEST_FORMAT_VERSION` stays 2, since a reader ignores a key it does not know. The value is in the manifest bytes, so the manifest ETag moves with it; a manifest is built once per cache body, so each cache's data generation is its table's generation plus `library_state`'s (`mediaDataGeneration()`), and a tick that left the value as it was drops no body. `GET /media/<kind>` and the entries lines do not carry it and are byte-identical whatever it is. Only the scan tick reads it: `POST /media/scan` and the empty-table scans do not.

**The collage follows its credits.** The poster collage job (`runGeneratePosterCollage()` in `node/app.mjs`, run on start and at :12 and :42) goes through `runPosterCollage()` in `node/lib/posterCollage.mjs`. `POSTER_COLLAGE_ENABLED` set to false (or 0, off, no; read on every run, on when unset) turns it off: nothing runs and the existing `poster_collage.jpg` is left as it is. Otherwise `collageInputs()` reads one field of the library `credits.json`: the `derivedFrom[].libraryPath` of its asset with `path: "poster_collage.jpg"`. With no such file, `scripts/generate_poster_collage.py` uses every `movies/**/poster.jpg` and `tv/**/show_poster.jpg`, as before. With one that credits the collage, every input must be a safe library path (under `movies/` or `tv/`, no `..`) to an existing file, and the script gets them in `POSTER_COLLAGE_INPUTS` (a JSON array): it keeps the posters it finds in their disk order and drops the rest, so the same inputs make the same collage byte for byte, then adds any named input it did not find (a `.png` poster, say) in the order named. A credits file that cannot be read or parsed, has no collage asset, or names no input or a missing or unsafe one skips the rebuild with an error in the log; it never falls back to every poster. The script writes beside the collage (`.poster_collage.jpg.tmp`) and moves the file into place, and exits without writing when there is no poster at all (it used to crash). What the script prints goes to the processor's log under the category `python:GeneratePosterCollage`, stdout at info and stderr at warn, whatever `DEBUG` is set to: the runner (`runPython()` in `node/lib/processRunner.mjs`) has no log file of its own. This reads the credits file for the collage job only: the scanner stays schema-blind.

**Why `metadata_hashes` is untouched.** Per the contract, the frontend selects a title on the manifest's per-entry hash (`lib/mediaManifest.mjs`), not on `/api/metadata-hashes`; `credits` is part of the entry bytes, so that hash covers it with no change. The `metadata_hashes` movie, show and episode hashes do not include it and are deliberately not extended: a held branch removes that subsystem.

---

### Image files (poster / backdrop / logo, plus season posters and episode thumbnails)

The three top-level kinds are defined once in `node/components/media-scanner/domain/image-conventions.mjs` (canonical prefixes `poster`/`backdrop`/`logo` for movies, `show_*` for TV; accepted extensions per kind, `svg` for logos). The downloader (`node/utils/imageDownloader.mjs`) is deliberately dumb for these three top-level kinds: a plain existence check per target path, no staleness logic — **the generator alone decides when to delete a file so the downloader is forced to re-fetch** (§4.3; the season-poster and episode-thumbnail paths carry the grandfathered downloader-side TTLs described there).

```
Absent ──► Downloaded/managed (DB-tracked *FilePath) ──► Orphaned │ Stale-by-config │ Stale-by-source-URL ──► deleted (enforce) ──► re-downloaded
Manual/untracked ──► preserved ──────────────────────────────────────────────► force-wiped (forceRefresh only)
```

- **Managed vs manual.** A file is "managed" only if its path is recorded in the DB row's `posterFilePath`/`backdropFilePath`/`logoFilePath` columns — the scanner hands these to the generator as `previousPaths` precisely so the generator can distinguish files it wrote from files a human placed. Manual files at non-canonical names are never touched; a manual file at the *canonical* name survives reconcile (strict `previousPath === expectedPath` ownership check in `_reconcileImageOwnership()`) but **not** a forceRefresh (below).
- **Orphaned.** The previously-managed path differs from what the current effective URL would produce (e.g. an override URL's extension changed). Reconcile deletes the old file so the downloader writes the new one.
- **Stale-by-config.** The DB-tracked file matches the current expected path but its mtime predates the latest `tmdb.config` edit. Reconcile deletes it so the same filename is re-fetched fresh.
- **Stale-by-source-URL (I-3, implemented this branch).** The DB-tracked file matches the current expected path, but its recorded download provenance (`*_source_url` column) differs from the current effective URL — a genuine upstream TMDB art change (new CDN path, same extension) that both mtime-based checks are structurally blind to. Reconcile deletes it so the downloader re-fetches from the new URL; the re-download then records the new provenance, so the check self-converges. **Hard invariant:** a NULL stored provenance means "unknown — row predates I-3" and *skips* the comparison (it converges by adoption instead); treating NULL as a mismatch would judge the whole library stale on the first post-deploy pass. Same strict `previousPath === expectedPath` ownership precondition as the stale-by-config branch, and the same `SCANNER_RECONCILE_MODE` gate (dry-run by default until I-1 ships).
- **Reconcile mode.** Both deletions above run through `_safeUnlinkOwned()`, gated by the `SCANNER_RECONCILE_MODE` env: `off` (no-op), `dry-run` (log "would delete", touch nothing), `enforce` (actually unlink, including the `.blurhash` sidecar). Verified current default: **`dry-run`** — out of the box, orphan/stale images are logged but never remediated. Decided 2026‑07‑07 (I‑1, **not yet implemented**): the default flips to `enforce`, with `dry-run` becoming the opt-out.
- **Force-wiped.** On `forceRefresh` (config-edit-stale or an explicit full rescan), `_wipeManagedImagesForForceRefresh()` deletes **every accepted extension at every canonical prefix**, plus season posters (`processSeason()`) and episode thumbnails — via `_forceWipeImage()`, which is explicitly *not* gated by reconcile mode (operator intent overrides the cautious default) and also removes `.blurhash` sidecars. This wipe does not check DB ownership: a manual file sitting at a canonical name is deleted too (tracked as I‑2). Override-sourced art survives the cycle in effect — `override_<kind>` URLs win the precedence and are immediately re-downloaded after the wipe.
- **URL precedence** (verified in `_reconcileImageOwnership()` and the downloader): `override_<kind>` from `tmdb.config` beats the metadata `<kind>_path`. When the effective URL is empty (TMDB dropped the asset, no override), any previously-managed file is deliberately **preserved** and logged, per the "keep what was previously approved" rule.
- **Overrides are URL-only; local-art curation is direct file placement (decided 2026-07-07, I-7b).** `override_<kind>` values are resolved as TMDB CDN paths (or, once Branch 6 ships, full URLs); there is deliberately **no mechanism for an override to reference an admin-uploaded local file** — no uploads root, no copy-from-local branch — and none is planned absent a concrete non-filesystem curation surface (e.g. a Discord bot upload flow). The supported path for curating art on a title with no TMDB match is to **place the file directly at the convention filename** with no override set: a manual file at the canonical name survives reconcile (subject only to the force-wipe caveat above).

---

### `.blurhash` sidecar files

Every poster, backdrop, season poster and episode thumbnail may carry a `<image-path>.blurhash` sidecar holding its encoded blurhash. A logo gets none (owner decision, 2026-10-19: a logo is drawn with transparency over other art, so a blurred placeholder of it is of no use): `kindHasBlurhash()` in `node/components/media-scanner/domain/image-conventions.mjs` is the one rule, asked by both scanners, the downloader and the healing pass below, so no logo sidecar is written and neither `urls.logoBlurhash` (movies) nor `logoBlurhash` (shows) is published (`MEDIA_PAYLOAD_VERSION` 10 cleared the stored movie URLs). Logo sidecars written before that are left on disk: nothing reads them, and since nothing writes them any more they leave their folder's directory hash where it is (deleting one moves it once, which reprocesses that folder once). The cleanup paths below still remove one alongside its logo. These sidecars have their own entangled lifecycle because **two pipelines populate them and almost nothing cleans them up**:

1. **Download-inline** — `imageDownloader.mjs` `downloadImageWithBlurhash()` (a wrapper around the blurhash-unaware `downloadImage()`) generates the sidecar immediately after fetching an image (and deletes a pre-existing sidecar before any re-download so it regenerates from the new bytes).
2. **Scanner-lazy** — `node/utils/utils.mjs` `getStoredBlurhash()` generates a missing sidecar on demand whenever the scanners resolve an image during asset processing (`movie-scanner.mjs`, `tv-scanner.mjs` — show images, season posters, episode thumbnails), and the same pass publishes the blurhash URL of a sidecar it has just written. (Until P2 the movie scanner published only sidecars that existed before the pass; the directory hash stored afterwards included the new ones, so a folder that arrived with all its images and no sidecars never had its blurhash URLs sent.) This is how manually-placed images acquire sidecars.

A third pipeline, the blurhash-hashes sweep (`node/sqlite/blurhashHashes.mjs`, every 18 minutes and once at startup), was removed with the `/api/blurhash*` routes in P2: it walked DB-known image paths through the same `getStoredBlurhash()` and kept the `blurhash_hashes` bookkeeping table, which nothing read but those routes. A sidecar deleted out-of-band still comes back: the directory hash covers sidecar files, so the scanner reprocesses the folder and pipeline 2 regenerates it. Its retry of a generation that failed in a folder that has not changed since (no later scan revisits such a folder) is kept by the **startup healing pass** (`healMissingBlurhashSidecars()` in `node/lib/blurhashHealing.mjs`, enqueued by `app.mjs` once per process after the startup scan): it walks the images the rows publish a blurhash for (movie and show posters and backdrops, season posters, episode thumbnails; no logos), and for each non-SVG one with no sidecar calls `getStoredBlurhash()`, one image at a time, logging one line (`checked`, `generated`, `failed`). It runs as a `BLURHASH` task, which the task manager never runs beside a `MEDIA_SCAN`; the sidecars it writes move their folders' directory hashes, so the next scan publishes the URLs. The version-upgrade unlink below went with the sweep for good.

Cleanup paths: (a) `_safeUnlinkOwned()` removes the sidecar alongside its image — **only in reconcile `enforce` mode**, which is not the shipped default; (b) `_forceWipeImage()` removes it during a forceRefresh wipe; (c) the downloader's pre-re-download delete. (Until P2 the blurhash sweep also unlinked a movie poster/backdrop/logo sidecar whose `blurhash_hashes` row had a `generation_version` below `BLURHASH_GENERATION_VERSION`; there is no version-upgrade path now, so a sizing-policy change needs the affected sidecars deleted.) There is no orphan sweep: an image deleted by any path outside those three leaves its sidecar behind indefinitely. Under the current `dry-run` default, (a) never fires, so the practical cleanup surface is forceRefresh and re-download only. Decided 2026‑07‑07 (I‑1, **not yet implemented**): flipping the reconcile default to `enforce` makes (a) the normal path and closes most of the accumulation.

The `.blurhash` sidecars are also the *only* blurhash source the DB/frontend actually consumes. The fetch pipeline *can* embed TMDB-blurhash fields into its responses, but nothing scanner-side ever read them back, so since B-1 (Branch 10) the scanner-triggered `fetchComprehensiveMediaDetails()` calls in `node/lib/metadataGenerator.mjs` pass a hard `includeBlurhash: false` — regardless of the generator's `generateBlurhash` config flag, which continues to govern only the sidecar downloads. This also keeps scanner fetches on the plain TMDB cache key. The embedded enhancement remains available to the interactive `/api/tmdb/*` proxy routes, which request it explicitly via their `blurhash=true` query parameter.

---

### Override (`tmdb.config.metadata` / `override_<kind>`)

Operator-supplied field-level replacements, applied by the generator on every write path (fresh fetch, image-only refresh, and the frozen path via `_applyOverridesWhileFrozen()`).

- **Managed-or-not is presence; application is still truthiness (G‑2, shipped in Branch 2).** `hasMetadataOverrideKey()` in `tmdbConfig.mjs` is the single source of truth for "is this title override-managed": a present `metadata` key — even `{}` or `null` — is an explicit opt-in distinct from absence, and the scanners' frozen-metadata retry gate consumes it. Override *application* is unchanged for now: `getOverride()` returns `config["override_" + field] || null` (an empty-string image override is identical to no override), `getMetadataOverrides()` returns `config.metadata || null`, and a present-but-empty `{}` merges as a no-op. The presence signal becomes fully load-bearing when the pristine-base merge/revert semantics land — any new "override-managed?" check must call `hasMetadataOverrideKey()`, never truthiness or `Object.keys().length`.
- **Merge is shallow, and that is permanent.** `applyMetadataOverrides()` is a one-level spread: `{ ...tmdbData, ...overrides }`. Overriding *any* nested field replaces the **entire top-level key** — e.g. overriding one genre name means supplying the whole `genres` array; overriding a single `cast` entry means supplying the whole cast. Decided 2026‑07‑07 (G‑4): shallow one-level merge is an **accepted permanent limitation**, not a bug to fix — operators overriding structured fields must supply the complete top-level value. Document this in any operator-facing override guide; it is the single most common override-authoring mistake.
- **Overrides survive the events that reset everything else**: they apply during frozen state (their whole point), they re-apply after a forceRefresh wipe-and-repull, and `override_<kind>` image URLs win precedence over freshly-fetched TMDB paths. The one event they do *not* survive is `tmdb.config` deletion (see that entity's terminal hazard).

---

**Derived-state entities** — the remaining entries live in SQLite, in-process memory, or temp/cache directories. With two exceptions called out explicitly (cooldown rows and `discord_intros`), every one of them is **derived state**: deletable and rebuildable from the filesystem plus TMDB, never a source for reconstructing `metadata.json`, `tmdb.config`, or images.

| Entity | Store | Derivable? | Deletion path exists? |
|---|---|---|---|
| `movies` / `tv_shows` row | SQLite `main` | Yes (rebuilt by scan) | Yes — scan removal loop |
| TMDB cache row | SQLite `tmdb_cache` | Yes | Yes — probabilistic sweep |
| TMDB blurhash cache row | SQLite `tmdb_blurhash_cache` | Yes | **No live path** (helpers exist, zero callers) |
| `metadata_hashes` row | SQLite `main` | Yes (lazily regenerable) | Yes — removal-loop cascade (`deleteHashesForMedia`, Branch 5) |
| Cooldown rows (`missing_data_media`, `episode_metadata_missing`, `show_details_checks`, `season_details_checks`) | SQLite `main` | **No** — genuinely non-derivable | Partial (cleared on resolution; no removal cascade) |
| `process_queue` row | SQLite `processTracking` | Operational telemetry — fully disposable | No delete in production paths; upsert-bounded |
| In-memory task/job registries | Process memory | Disposable by design | Lost on restart |
| `discord_intros` row | SQLite `discordIntros` | **No** — records an external side effect | Manual helpers only |
| `caption_checks` row | SQLite `captionChecks` | **No** — but only a report | Deleted when its caption file is gone |
| Caption temp files | `CAPTIONS_TMP_DIR` | Yes | Per-job `finally` + startup orphan sweep |
| Chapter `.vtt` files | Media directories | Yes (from mp4 chapter atoms) | **None** — generated-if-absent, never invalidated |
| Pristine-base column (`pristine_metadata`) | SQLite `main` | Yes (from a genuine TMDB fetch) | Column + population shipped (Branch 1); trust/merge semantics decided — not yet implemented |

### DB row (`movies` / `tv_shows`)

*Nonexistent* → *inserted* → *updated* → *deleted* (directory removed from disk).

Owned exclusively by the repository layer (`node/components/media-scanner/data-access/scanner-repository.mjs`, delegating to `node/sqliteDatabase.mjs`). The two upserts are deliberately asymmetric:

- `insertOrUpdateMovie()` carries a change-guard: the `ON CONFLICT ... DO UPDATE` only fires when `directory_hash` moved, with two backfill escape hatches for rows written before a column existed (`backdrop_focal_suggested IS NULL`, and — Branch 1 — `movies.metadata IS NULL AND excluded.metadata IS NOT NULL`) — an unchanged movie is otherwise not rewritten. The metadata hatch is driven by a one-shot scanner-side backfill: `movie-scanner.mjs` skips its unchanged-directory early return once per row while `movies.metadata` is NULL and a `metadata.json` exists. The guard also opens on a changed payload signature and on a changed `credits` value (see the credits sidecar entry above).
- `insertOrUpdateTVShow()` has no `directory_hash` guard: it writes whatever it is given.
- Both skip an update that would store what the row already holds (a WHERE built from the same column list as the SET), so an identical write changes nothing, SQLite counts no change, and the table's generation (`getMediaTableGeneration`, read by the `/media/<kind>` cache) does not move. That drops no write.

Decided 2026-07-07 (P-2): the asymmetry is intentional, not an oversight — TV's shallower directory-hash depth plus the episode-backfill fall-through means a movies-style guard on TV could silently drop a real write. A "make it symmetric" refactor would reintroduce that bug.

Schema note: `tv_shows` has a `metadata TEXT` column carrying the show's metadata content; historically `movies` had no equivalent, which was the root cause of the movie hash-clobber defect (F-1, below) and one of the two pristine-base hazards (G-5, below). **Implemented (Branch 1):** one startup migration (`migrateToSchemaParityColumns()` in `node/sqliteDatabase.mjs`, ALTER TABLE ADD COLUMN only, idempotent) adds `movies.metadata` (F-1) plus `pristine_metadata` on both tables (G-5) plus the three I-3 `*_source_url` columns on both tables. **Implemented (I-3, this branch):** the `*_source_url` columns are populated and consumed — they record per-kind image download *provenance* (the URL the on-disk managed file was actually fetched from), carried opaquely from the generator's return (`sourceUrls`, like `pristineMetadata`) and COALESCE-preserved per column on both upserts; a `null` per-kind update means "no new information". Population happens on a real download (true provenance) or, once, by NULL-bootstrap adoption on a cache-hit (a pre-I-3 row adopts the current effective URL as assumed provenance — "unknown" converges by adoption, never by deletion). A stored non-NULL URL is deliberately never overwritten without a download, so a pending stale-by-URL mismatch survives dry-run reconcile passes. The movie upsert's change-guard carries three matching bootstrap escape hatches (`*_source_url IS NULL AND excluded IS NOT NULL`) so adoption lands on an unchanged directory and converged rows stop rewriting.

---

### TMDB cache row — the most defect-dense entity in the system

Table `tmdb_cache` (its own DB file, `tmdb_cache.db`; schema in `node/sqliteDatabase.mjs`): `cache_key` (UNIQUE), `endpoint`, `request_params`, `response_data`, `created_at`, `expires_at`, `last_accessed`, `etag` (added by T-1, Branch 7 — an idempotent ALTER converges pre-existing databases).

**Creation.** Every TMDB call flows through `node/utils/tmdb.mjs` `makeTmdbRequest()`. On a 200 response the (optionally blurhash-enhanced) payload is upserted via `setTmdbCache()` in `node/sqliteDatabase.mjs`, keyed by `md5(endpoint + sorted params)` — or, for blurhash-enhanced responses, a distinct plain-text key suffixed `_blurhash` (`node/utils/tmdbBlurhash.mjs` `generateBlurhashCacheKey()`). Reads (`getTmdbCache()`) filter on `expires_at > now`; `forceRefresh` bypasses the read but still writes back.

**TTL.** Uniform 60 days (`ttlHours = 1440` default in both `makeTmdbRequest()` and `setTmdbCache()`), across every endpoint — search, details, credits, images, episodes. Decided 2026-07-07 (T-2): the uniform TTL **stays**; endpoint-specific TTLs (e.g. shorter for rating-bearing details) were considered and rejected.

**A caller's own limit (`maxAgeHours`, decided 2026-12-27, T-2a).** The TTL says how long a reply is *kept*; `makeTmdbRequest()`'s `maxAgeHours` says how old a kept reply the caller accepts, and past it TMDB is asked again with the stored ETag. The row is stored for the full 60 days either way, so the ETag is there to ask with (a short TTL would let the sweep delete it) and rows stored before the limit existed are held to it too. Age is read from `last_accessed`, which only the upsert writes; `created_at` stays at the first store. Set by two callers. A show's or a film's own details, through `fetchComprehensiveMediaDetails()`: 24 h in `generateForShow()` and `generateForMovie()`, and 0 (no stored reply) on a forceRefresh and in the details checks. Season lists, through `getSeasonDetails()`: 24 h, and 0 on a forceRefresh. The user-facing routes set none, and an episode's page is always fetched past its stored reply (`forceRefresh`).

**Eviction.** One live path: a probabilistic sweep — each `makeTmdbRequest()` call has a 10% chance of fire-and-forget deleting all expired rows. (The admin `DELETE /api/tmdb/cache` and `DELETE /api/tmdb/cache/expired` routes were removed in P2.) No scheduled job.

**Conditional revalidation (T-1, implemented in Branch 7).** The formerly dead ETag plumbing is live end-to-end: `setTmdbCache()` takes the captured ETag as its 6th parameter and persists it into the `etag` column, and `makeTmdbRequest()` itself is the real caller — when a refetch is about to happen (row expired, older than the caller's `maxAgeHours`, or `forceRefresh` skipped the read) and no explicit `ifNoneMatch` was supplied, it looks the stored row up via `getTmdbCacheEntryAnyAge()` (an expiry-blind read added for exactly this) and sends its `etag` as `If-None-Match`. A 304 response then re-ups the stored row — same payload, same ETag, fresh TTL window — and returns it flagged `_notModified: true`, so freshness extends past the 60-day TTL without payload transfer. A 304 with no stored row (possible only with a caller-supplied `ifNoneMatch`) still falls through to the retry/error path.

**Cache-write telemetry (T-6, implemented in Branch 7).** `setTmdbCache()` returns an explicit `true`/`false` (success vs. invalid-TTL skip or caught error), and `withApiCacheSpan()` (`node/lib/apiTracer.mjs`) branches on `operation: 'SET'`: writes record `api.cache_write_success` instead of `api.cache_hit`, so read-side hit-ratio dashboards are no longer polluted by writes. For void writers that still flow through a SET span (e.g. the blurhash cache), only an explicit `false` counts as failure — they signal failure by throwing, which the span's error counter records.

**Admin cache routes: removed in P2.** `GET /api/tmdb/status`, `GET /api/tmdb/cache/stats`, `DELETE /api/tmdb/cache`, `DELETE /api/tmdb/cache/expired` and `POST /api/tmdb/cache/refresh` (the A-3 eager refetch) had no caller and no request in 30 days. Cached responses still expire by TTL, and a forceRefresh (a `tmdb.config` edit) refetches and re-caches its entries. The helpers behind those routes (`getTmdbCacheStats()`, `clearTmdbCache()`, `clearExpiredTmdbCache()`, `refreshTmdbCacheEntry()` in `node/sqliteDatabase.mjs`) were removed in P3; the probabilistic sweep runs its own `DELETE`.

---

### TMDB blurhash cache row

Table `tmdb_blurhash_cache` (co-located in `tmdb_cache.db`; `node/sqlite/tmdbBlurhashCache.mjs`): one row per TMDB image URL with its computed blurhash, 90-day TTL (`ttlHours = 2160` default in `cacheTmdbBlurhash()`), plus `last_accessed` refreshed at most every 6 hours on read.

*Absent* → *written on first blurhash computation* (`cacheTmdbBlurhashWithDb()`) → *logically expired* (reads filter `expires_at > now`) → **never physically deleted**.

Eviction was verified directly, since it had never been checked: **no eviction path is live.** Three deletion helpers exist — `clearExpiredTmdbBlurhashCache()` (TTL sweep), `cleanupOldTmdbBlurhashCache()` (LRU by `last_accessed`), `clearTmdbBlurhashCache()` (admin wipe) — and none has a single call site. `clearExpiredTmdbBlurhashCacheWithDb` is even imported by `node/utils/tmdbBlurhash.mjs` and then never invoked (a dead import). The `tmdb_cache` probabilistic sweep and the admin `DELETE /cache*` routes touch only the `tmdb_cache` table, never this one. Expired rows accumulate forever; growth is bounded only by the number of distinct TMDB image URLs ever blurhashed (rows are upserted by URL, so re-processing does not duplicate).

---

### Process-tracking queue (`process_queue` + in-memory task registry)

Two genuinely separate mechanisms share the "what is the backend doing right now" role:

**1. SQLite `process_queue`** (`node/sqlite/processTracking.mjs`, its own DB file). One row per `file_key` (UNIQUE), tracking `process_type` (`spritesheet`, `vtt`, `caption`, `library-scan`), step counters, `status`, a message, and `subject`: who the process is for, in words ("For All Mankind S01E01", "Logan (en)", "Movies"), written when the job is created and kept by later updates. Rows from before the column existed have a NULL subject.

*Absent* → *created/upserted* (`createOrUpdateProcessQueue()`, called from `node/sprite-route.mjs` for spritesheet/VTT jobs and `node/components/caption-generator/entry-points/caption-controller.mjs` `trackProcess()` for caption jobs) → *stepped* (`updateProcessQueue()`) → *finalized* (`finalizeProcessQueue()` → `completed` or `error`) → *interrupted* (startup: `node/app.mjs` calls `markInProgressAsInterrupted()`, flipping any `in-progress` row to `interrupted`).

Library scans write through `node/lib/scanProgress.mjs`, called from the `generateListMovies`/`generateListTV` wrappers in `node/app.mjs`: one row per library under a fixed key (`library_scan_movies`, `library_scan_tv`), upserted by every tick. The step counters count titles; the message names the current title while running ("Futurama (65 of 230 shows)") and summarizes the pass when done ("230 shows, 65 reprocessed, 17m 3s"). Progress writes are throttled to one per 2 s and chained, so the final write always lands last, and a failed write never fails the scan. `scanTVShows` logs its own errors instead of throwing, so it returns `{ titles, reprocessed, error }` and the row records a stopped pass as `error`.

There is **no deletion in any production path**: `resetProcessQueue()` and `removeInProgressProcesses()` exist (the latter is even imported by `app.mjs`) but are never called. Terminal rows persist indefinitely; growth is bounded because `file_key` upserts in place — one row per media item × process type, ever. Note the startup log line says "Process queue has been reset", which overstates what `markInProgressAsInterrupted()` does (it marks, it does not delete).

Read surface: `GET /processes` in `node/app.mjs`, behind `authenticateWebhookOrUser`, with optional `processType`/`status` filters. `GET /processes?active=true` returns only `in-progress` and `queued` rows (`getActiveProcesses()`); `interrupted` and `error` rows are history, so the admin panel's always-on Active Processes card polls this instead of the whole table.

**Tier, honestly:** this is *operational telemetry*, not durable state and not a real queue — nothing dequeues from it, and losing the file costs nothing but progress display history. It is the most disposable table in the system; it does not merit the non-derivable durability posture of the cooldown or intro tables.

**2. In-memory task manager** (`node/lib/taskManager.mjs`): `activeTasks`/`taskQueues` Maps plus a 3-entry-per-type completion history. This is the actual concurrency/scheduling mechanism (`enqueueTask()`, priority + concurrency limits + exclusivity groups). Purely process-local, lost on restart by design, surfaced read-only via `getTaskStatus()` (consumed by `node/routes/systemStatus.mjs` and the caption health endpoint). `TaskType.BLURHASH` exists in both the enum and the concurrency-limit map — the historical enqueue-under-nonexistent-type bug (S-1) is fixed.

---

### Cooldown / bookkeeping rows — the non-derivable exception

Five tables in the `main` DB, owned by the repository layer. These are the canonical exception to "SQLite is disposable": they encode when the scanner last attempted a retry, which cannot be reconstructed from disk or TMDB.

**`missing_data_media`** (show/movie-level metadata cooldown): *absent* → **marked on confirmed failure** (Branch 3, G-1a + R-1 + R-2) — the scanner invokes the generator first and stamps the row only when metadata is still missing afterward for a non-frozen reason (`resolveCooldownAction()` in `cooldown-policy.mjs`; frozen no-overrides outcomes *clear* instead) → *cooldown-active* (24h, `RETRY_INTERVAL_HOURS`) → *cleared* when both metadata and images resolve (clears are skipped when no row exists, avoiding no-op DELETEs). A row's presence now genuinely means "the last attempt failed".

**`episode_metadata_missing`** (air-date-aware sparse-episode backfill): *absent* → *inserted with attempt counter* → *retried every ≥3 days* (`EPISODE_MISSING_RETRY_DAYS`) → *cleared on resolution* (`clearEpisodeRetry`) → *given up* past 90 days after air date (`EPISODE_MISSING_WINDOW_DAYS` in `node/lib/metadataGenerator.mjs`; `isEpisodeBackfillExpired()` reports it terminally) — **given-up rows are pruned** (Branch 3, R-3): `refreshMissingEpisodes()` surfaces `expired: true` and the scanner clears the row, gated on the row actually existing so permanently-thin episodes don't cost a no-op DELETE per tick.

**`show_details_checks`** (daily check of a show's details): *absent* → *written at the first attempt*. `last_attempt` moves on every attempt and paces the next; `checked_at` moves only when TMDB answered, so an ended show whose last look failed is still owed one. A settled show's row simply stays.

**`movie_details_checks`** (comparison of a film's details with TMDB, by age): the same two dates, one row per film. No film is ever finished with, so rows stay until the film goes.

**`season_details_checks`** (comparison of a season's episodes with TMDB's list): the same two dates, one row per show and season, keyed `(show_name, season_number)`. No season is ever finished with, so rows stay until the show goes.

All five cascade on removal (R-4, shipped in Branch 5): the scanners' removal loops clear the title's `missing_data_media` row, a film's `movie_details_checks` row via `clearMovieDetailsCheck()`, and — for shows — every `episode_metadata_missing` row via `clearEpisodeRetryForShow()`, the `show_details_checks` row via `clearShowDetailsCheck()` and the `season_details_checks` rows via `clearSeasonDetailsChecks()`, alongside the `metadata_hashes` cascade. A same-named title re-added later starts with clean retry history.

---

### `discord_intros` row — non-derivable

Table in its own DB file (`node/sqlite/discordIntros.mjs`): one row per Discord `user_id` (UNIQUE) recording that an introduction DM was sent, with username, timestamp, and bot version.

Write side, verified in `node/integrations/discord/utils/introductionDM.mjs` `sendIntroductionDM()`: check `hasReceivedIntro()` → skip if present → send the DM via the Discord API → `recordIntroSent()` **only after a successful send**. Triggered from `node/integrations/discord/routes.mjs` `processUserAuthorization()` (the `APPLICATION_AUTHORIZED` webhook event) and from the bot runtime (`bot.mjs`).

This table is **genuinely non-derivable**: it records an external side effect (a DM that already landed in someone's inbox). Losing it does not lose data the system can refetch — it loses the *guard*, and every configured notify-user would receive a duplicate onboarding DM. Deletion exists only as manual helpers (`removeIntroRecord()`, `clearAllIntroRecords()`) with no route or scheduled caller; the documented resend procedure is a manual script (`WEBHOOK_EVENTS_SETUP.md`). Decided 2026-07-07 (P-3): the shared relaxed-durability SQLite posture is accepted even for this table — worst case is one duplicate DM, bounded and idempotency-guarded going forward.

---

### Caption temp files + in-memory dedupe registry + orphan sweep

All in `node/components/caption-generator/entry-points/caption-controller.mjs`.

**Temp files.** Each job derives a `sha1(videoPath)`-prefixed `.wav` and `.srt` in `CAPTIONS_TMP_DIR` (default `<cache>/captions`). Lifecycle: *created during `runJob()`* → *consumed* (post-processed SRT is atomically renamed into the media folder as the durable artifact) → *deleted in the job's `finally`* regardless of success. Only a crash mid-job can strand them. The check of new captions (2.10) puts its samples there too, as `check-<id>-<n>.wav`, under the same rules.

**In-memory registry.** `jobs` (jobId → state) and `dedupeIndex` (`videoPath::lang` → jobId) Maps. *Queued* → *running* → *succeeded/failed*; the dedupe entry is removed on terminal state, so a concurrent request for the same (video, language) joins the in-flight job instead of double-transcribing (`findInflightJob()`). Capped at 500 entries with LRU pruning of terminal jobs (`pruneJobsIfNeeded()`). Explicitly lost on restart by design — the `.auto.srt` on disk is the durable record, so re-enqueue is cheap and self-healing. Job status mirrors into `process_queue` (type `caption`) via best-effort `trackProcess()` writes that swallow SQLite errors.

**Startup orphan sweep.** `sweepOrphanTempFiles()` — invoked once from `node/app.mjs` startup — deletes any file in `CAPTIONS_TMP_DIR` older than 1 hour (`ORPHAN_AGE_MS`), reclaiming the crash-stranded case above. There is no recurring sweep; a long-lived process that crashes jobs *after* startup re-strands files until the next restart.

---

### Chapter `.vtt` files

Derived from mp4 chapter atoms (`chapterInfo()` in `node/ffmpeg/ffprobe.mjs` → `node/chapter-generator.mjs` `generateChapters()`, which returns VTT text and **never writes to disk itself**). Written into `chapters/` subdirectories alongside the media.

*Absent* → *generated* → **terminal**. There is no staleness or cleanup path anywhere: every writer is generate-if-absent, so a chapters file is never regenerated when its source mp4 is replaced, and never deleted when the media is removed.

Three generation entry points, with a critical asymmetry:

1. **Lazy, on first playback request** — `node/app.mjs` `handleChapterRequest()` → its local `generateChapterFileIfNotExists()`: probes `chapterInfo()`, generates, writes the file, serves it. Fully working, for movies and TV.
2. **TV scan-time pregeneration** — `tv-scanner.mjs` `generateChapterFileIfNotExists()`: probes, generates, `mkdir` + `writeFile`. Fully working.
3. **Movie scan-time pregeneration — fully working (C-1, implemented this branch).** `movie-scanner.mjs` `generateChapterFileIfNotExists()` now mirrors the TV helper: it probes `chapterInfo()`, and when the mp4 carries chapter atoms it creates the `chapters/` directory and writes the VTT file. (Historically this was a silent no-op — the call passed the `quietMode` boolean into `generateChapters`'s `chapterData` parameter, which short-circuited the probe and discarded the returned VTT while still burning a `getVideoDuration()` ffprobe per reprocess.) Movies without chapter atoms write nothing and keep relying on the lazy path (1). Two properties worth preserving: the write runs (via `processChapters()`) **before** `final_hash` is computed in `scanMovies()`, so the stored directory hash already includes the new VTT and pregeneration converges in one pass instead of re-triggering `dirHashChanged`; and pregeneration is **incremental only** — it fires on the reprocess path (new titles, changed directories), so already-stable movies keep using the lazy route until something else reprocesses them.

---

### `metadata_hashes` row

Table in the `main` DB (`node/sqlite/metadataHashes.mjs`): one row per logical key (`media_type`, `title`, `season_number`, `episode_key`) with `hash`, `content_hash` (show-level aggregate), `last_modified`, and `data_version`. This is the gate the frontend sync uses to skip unchanged items, so a wrong-but-stable hash means silently stale frontend data.

Lifecycle: *absent* → *generated* (scanner immediate path, scheduled sweep, or lazy read-side backfill) → *replaced* (delete-then-insert in `storeHash()`, which is what collapses the historical NULL-key duplicate rows) → *mixed at read time* with an autoCaptions-config fingerprint on most read paths (`mixAutoCaptionsHash()` in `getMediaTypeHashes()`, `getShowHashes()`, and `getSeasonHashes()` — the stored hash never reflects caption-stub state, so it is combined per-request; no route reads `getShowHashes()` or `getSeasonHashes()` since the per-title and per-season hash routes were removed (P2)) → deleted, in principle, by `deleteHashesForMedia()` — see F-3.

**What the TV hashes cover.** A consumer that skips unchanged shows on these hashes decides from two values only, the show `hash` and its `content_hash`; it never reads a season hash, and it skips an episode on that episode's hash. So every published field a consumer acts on has to be in one of those, or it cannot reach that consumer's normal sync. (The frontend skipped this way until it began fingerprinting the payload it applies; it still uses the movie hash to decide whether to refetch a movie's metadata file, and older frontend builds rely on all of them.)

- The show `hash` covers the show-level fields (metadata content, poster, logo, backdrop, identity, the season keys).
- The episode hash covers the episode entry (video URL, sources, JIT facts, `hdr`, `mediaQuality`, thumbnail, metadata, chapters, subtitles, identity) and what the probe reports about the file: `additionalMetadata`, and the episode's entries in the season's `lengths` and `dimensions` maps. Those can change with the file untouched (a re-probe after an `.info` version bump), so `mediaLastModified` does not stand in for them.
- `content_hash` aggregates the episode hashes **and the season hashes**. The season hash is where `season_poster` lives; before it joined the aggregate, a changed or removed season poster never reached a normal sync.

Rows written before these were added keep their old values until the show is next rescanned or swept; `data_version` is stored but nothing invalidates on it.

**Writers, and who is content-aware:**

- **Scanner immediate path (content-aware).** `movie-scanner.mjs` parses `metadata.json` into a canonical fingerprint string, persists it to `movies.metadata` via `saveMovie()`, then re-reads the row through `getMovieByName()` and hashes THAT (so its hash input is the column value verbatim); `tv-scanner.mjs` calls `generateTVShowHashes()` with the freshly saved show (whose `tv_shows.metadata` column carries content).
- **Scheduled sweep (content-aware for both types — F-1 fixed, Branch 1).** A cron at minutes 5/20/35/50 (`node/app.mjs`) runs `updateAllMovieHashes(sinceTimestamp)` / `updateAllTVShowHashes(sinceTimestamp)` with `sinceTimestamp = now − 16 min`, processing titles whose media mtime moved in that window. Both are content-aware: `getTVShows()` rows include `metadata`, and `getMovies()` rows now return `movies.metadata` verbatim, so both writers fold byte-identical content for the same on-disk state and cannot flip the stored hash back and forth. (Historically the movie sweep hashed `metadata: undefined` and could clobber the scanner's content-aware hash — the F-1 defect.) Expected one-time effect of the fix: titles whose stored hash was last written by the content-blind sweep re-sync once on their first content-aware pass; a one-shot scanner-side backfill (see the DB-row entry above) drives that pass proactively for pre-migration rows.
- **First-scan hash (F-2, shipped in Branch 4).** Both scanners now regenerate the stored hash **unconditionally** after every save on their full-process path — including a brand-new title's very first scan, so a new title reaches the bulk sync endpoint within one 3-minute scan tick instead of waiting on the sweep's 16-minute mtime lookback or a per-title GET. Unconditional (rather than the once-planned `dirHashChanged`-shaped gates) is deliberate: every pass that reaches the rehash point either inserted or rewrote the row, and a `dirHashChanged`-only gate would miss image-retry passes that change the row without the tick-start hash having moved — the post-download save makes the *next* tick's hash compare clean, so the pass that did the work is the only one that sees it.

**Read-side lazy generation.** All three fetch functions attempt backfill (only `getMediaTypeHashes()` is still reached from a route):

- `getShowHashes()` / `getSeasonHashes()` — on a missing row, regenerate via `generateTVShowHashes(db, show)`. Working.
- `getMediaTypeHashes()` (backs the bulk endpoint `GET /api/metadata-hashes/:mediaType`) — on an empty table, runs a full-library `updateAllMovieHashes()` / `updateAllTVShowHashes()` bootstrap. **Fixed (with Branch 1):** it previously passed the `db` handle into the functions' `sinceTimestamp` parameter, so the truthy object became an Invalid `Date`, every mtime comparison evaluated false, and the bootstrap silently processed zero rows.

**Dead `data_version` field (F-4).** `HASH_DATA_VERSION` is written into every row and **never read back or compared anywhere** — bumping it does nothing. The retired `blurhash_hashes` table had the working pattern (`shouldRegenerateBlurhash()` compared each row's `generation_version` against `BLURHASH_GENERATION_VERSION` and regenerated on mismatch; removed in P2). Decided 2026-07-07 (F-4): wire real version-based invalidation for `metadata_hashes` on that pattern — not yet implemented. (This exact gap has already caused one manual-resync incident when hashing logic changed.)

**Removal-loop deletion (F-3, shipped in Branch 5).** `deleteHashesForMedia()` is called from both scanners' removal loops, alongside the cooldown cascade — removed titles drop their hash rows immediately, so a same-named re-added title generates a fresh hash on its first scan (F-2) instead of serving the stale predecessor's.

---

### Pristine-base column — schema + population shipped (Branch 1); trust semantics decided, not yet implemented

This entry describes the converged pristine-base design. **Branch 1 is merged**: the `pristine_metadata` column exists on both tables and is faithfully populated from genuine fetches. Branch 2 as merged shipped the override *helpers* (G-2 presence-based opt-in, G-3 trusted-id adoption) only — the *trust/merge* lifecycle stages below (trusted-as-merge-base, forced-empty, by-id bootstrap) are **decided but not yet implemented**, with no branch currently scheduled. (Why it is a SQLite column rather than a file: the design note at the end of §1.5.)

A `pristine_metadata` column on **both** `movies` and `tv_shows`, holding the raw pre-override TMDB payload, to serve as the trusted merge base for override application:

*never-fetched* → *populated* — **shipped**: written **only** from a genuine TMDB fetch this invocation (`generateForMovie()` / `generateForShow()` return `pristineMetadata` — `tmdbData` serialized before `applyMetadataOverrides()` — and the scanners persist it opaquely through `saveMovie()`/`saveTVShow()`; a save without a fresh payload COALESCE-preserves the stored value), never re-synced from `metadata.json` content → *trusted as merge base* — **planned**: **iff** a `tmdb_id` is currently set in `tmdb.config` → *forced-empty* — **planned**: when the id is absent or cleared (the wrong-auto-match correction case: clearing the id must also distrust the base) → *bootstrapped* — **planned**: a one-time **by-id-only** fetch for existing libraries; never a by-name search.

Two hazards the design accounted for:

- **Movie/TV schema asymmetry (G-5) — resolved by Branch 1.** `tv_shows` already had a raw-content-adjacent `metadata` column; `movies` had neither it nor `pristine_metadata`. The shipped migration adds columns to both tables (with the F-1 `metadata` column and the I-3 `*_source_url` columns folded into the same migration to avoid a third ad hoc schema change).
- **Unvalidated-id trust leak from the "already up to date" branch (G-3) — resolved by Branch 2 (merged).** `node/lib/metadataGenerator.mjs` `generateForShow()` has a branch where show metadata is fresh but a TMDB id is still needed for season processing. It now adopts the trusted id from the fresh `metadata.json` (written by a previous full generation) and persists it via the add-only ratchet; the unvalidated **name search** (first result, no disambiguation) runs only as a last resort when the file carries no usable id — e.g. an override-only file recreated while frozen. The residual search fallback's auto-match risk is reduced by T-3's year heuristic (implemented this branch): `pickSearchResultByYear()` in `node/utils/tmdb.mjs` scores name-search results by the `(YYYY)` in the directory name — exact year first, then ±1 (regional/December-January straddle), then the popularity-sorted first result as before — always inside the `if (!id)` block, so the add-only id ratchet still confines it to never-matched titles, and it never manufactures a match for an empty result set.

One cross-cutting constraint bears repeating here (A-2, decided 2026-07-07): the config-update endpoint's full-replace-drops-omitted-keys behavior is the mechanism the override/pristine-base design relies on to express "revert this override". It must **not** be "fixed" into a merge-on-omit endpoint (see the warning block in §4.6).

## 4. Contracts & boundaries between subsystems

The rules below are hard contracts. Each one exists because a past bug (or a near-miss) showed what happens when it is violated, and each has an explicitly bounded list of known exceptions. A change that breaks one of these is not a refactor — it is an architecture change and needs explicit sign-off. Where a 2026-07-07 decision touches a contract, it is labeled; decided-but-unshipped changes are **not** current behavior.

### 4.1 Scanner ⇄ TMDB schema: the scanner does not know TMDB field names

**Contract.** The scanners (`node/components/media-scanner/domain/movie-scanner.mjs`, `node/components/media-scanner/domain/tv-scanner.mjs`) must never interpret TMDB schema — no field-name knowledge, no reading `metadata.json` *content* to make decisions. Scanner gates are computed only from file presence, mtimes, and cooldown rows. All TMDB-schema, air-date, and metadata-content decisions live in `node/lib/metadataGenerator.mjs` and `node/utils/imageDownloader.mjs`.

**Rationale.** The scanner is a filesystem-inventory layer. Keeping it schema-blind means a TMDB API/schema change is localized to the generator and downloader, and the scanner's retry gates stay explainable purely in terms of what is on disk.

**Blessed, bounded exceptions (the only two):**

1. **Opaque content reads for hash fingerprinting and persistence.** `movie-scanner.mjs` `scanMovies()` parses `metadata.json` into a canonically-serialized `metadataFingerprint` string (compact `JSON.stringify(JSON.parse(file))`, with a serialized `{mtimeMs, size}` stat marker as the unparseable-file fallback), persists it to `movies.metadata` via `saveMovie()`, and both movie-hash writers then consume the **stored column value verbatim** through the DB read-side view (`getMovieByName()` for the scanner's inline rehash, `getMovies()` for the scheduled sweep) — byte-identical input, so the two writers cannot oscillate (F-1). `tv-scanner.mjs` `processShowMetadata()` similarly parse-and-re-serializes the file into an opaque `metadata` string for the DB column and show hash (same stat-marker fallback for an unparseable-but-present file). In both cases the parse only normalizes bytes — no individual field is ever inspected or branched on.
2. **A single-field `id` extraction to seed episode backfill.** Both `backfillMissingEpisodes` call sites in `tv-scanner.mjs` read `JSON.parse(metadataResult.metadata)?.id` to obtain the TMDB id without an extra `tmdb.config` read. This is deliberately bounded to exactly one field; everything else about backfill (sparse-episode definition, air-date window, cooldown math, fetch) lives in `metadataGenerator.mjs` `refreshMissingEpisodes()`.

Anything outside these two shapes — a scanner branch that reads a TMDB field to decide behavior — is a contract violation, even if convenient.

### 4.2 Scanner ⇄ freeze switch: mostly freeze-blind gates, freeze-aware callees, fail-closed

**Contract (narrowed by Branch 3 — see below).** The scanner's *state detection* (`missingMetadata`, image staleness, cooldown math) stays **freeze-blind**: it never consults `update_metadata` to decide what is missing or stale. Enforcement of the freeze belongs to the generator — `metadataGenerator.mjs` `generateForShow()` / `generateForMovie()` both check `isUpdateAllowed(tmdbConfig)` and no-op TMDB writes when frozen. **However**, anything the scanner calls that can *independently* trigger a TMDB write must have freeze-awareness threaded in explicitly, and it must **fail closed** (no argument ⇒ no write). The same fail-closed doctrine covers an unreadable config: both scanners tolerate a `loadTmdbConfig()` parse failure per item (warn-and-continue, so one corrupt file cannot abort the pass or the removal loop) but substitute `update_metadata: false` — an unknown freeze state must not open TMDB write paths off assumed defaults.

**Shipped example (the template for future features).** `tv-scanner.mjs` `backfillMissingEpisodes(showName, showPath, tmdbConfig, seasons, now, updateAllowed = false)` — the parameter defaults to `false` and the function returns immediately unless the caller explicitly passes `isUpdateAllowed(...)`. Both call sites (the fast-skip path and the full-process path) compute and pass it. A future call site that forgets the argument gets zero backfill rather than silently re-pulling a frozen show.

**Rationale.** `update_metadata: false` is the operator's recovery tool after a bad TMDB auto-match. The episode-backfill feature originally bypassed it (fixed 2026-07-05): the top-level gate was frozen but a side channel kept writing TMDB data. Stated generally so the next scanner-adjacent TMDB writer does not reintroduce the same hole.

**Narrowed contract (R-2, shipped in Branch 3).** The scanners' *retry-gate decision* now consults the freeze flag in exactly two places, and their post-attempt bookkeeping consumes one generator-owned signal. The bounded list:

1. **Images-missing retry gate**: `missingImages && updateAllowed`. A frozen title with a permanently missing image (e.g. TMDB has no logo) is no longer re-offered to the generator every tick — the old R-2 unbounded round trip is gone. An unfreeze is picked up immediately because the `tmdb.config` edit bumps its mtime, flipping `dirHashChanged`, which bypasses every gate.
2. **Metadata-missing retry gate**: `missingMetadata && metadataGateAllowsRetry && (updateAllowed || hasOverrides)` where `hasOverrides = getMetadataOverrides(tmdbConfig) !== null`. A frozen title with metadata overrides still reaches the generator so `_applyOverridesWhileFrozen()` can run (and self-resolves by writing `metadata.json`); a frozen title with *no* overrides is deliberately not re-offered — its post-attempt bookkeeping clears the cooldown row (paused is not failing), so an ungated branch would otherwise loop the full per-title reprocess every tick. Config edits / unfreezes are again covered by `dirHashChanged`.
3. **Reason-string channel (post-attempt bookkeeping)**: the scanners branch on the generator's returned `reason` via `isFrozenReason()` exported from `metadataGenerator.mjs` (`'updates-disabled'` / `'updates-disabled-overrides-applied'`, exported as `REASON_UPDATES_DISABLED*` constants). This is a **contract, not drift**: the reason values are the generator's scanner-facing return contract and must only change in lockstep with `isFrozenReason()`. The mark/clear decision table itself lives in one shared place, `node/components/media-scanner/domain/cooldown-policy.mjs` `resolveCooldownAction()`, consumed by both scanners.

Everything else stays freeze-blind: `missingMetadata`/`missingImages` detection, `dirHashChanged`, `staleByConfig`, and the 24 h cooldown math never consult `update_metadata`. Any freeze-awareness beyond the three items above (plus the pre-existing `backfillMissingEpisodes` threading) is a contract violation requiring sign-off, exactly as before.

### 4.3 Generator ⇄ downloader: the downloader is a dumb existence-check writer

**Contract.** `node/utils/imageDownloader.mjs` never decides whether a file is *stale*. `downloadImage()` / `downloadMediaImages()` do an existence check (`pathExists`) plus retries, concurrency limiting, and blurhash sidecars — nothing else. The generator alone forces a re-fetch, and it does so by **deleting the file first**: `metadataGenerator.mjs` `_wipeManagedImagesForForceRefresh()` (forceRefresh / `tmdb.config` id change) and `_reconcileImageOwnership()` (orphan/stale cleanup; modes `off` / `dry-run` / `enforce`, default `dry-run` via `SCANNER_RECONCILE_MODE`). Do not grow downloader-side staleness logic.

**Rationale.** "Is this file current" must have exactly one owner. Two independent staleness engines (generator deciding via config mtime / overrides, downloader deciding via its own TTL) would disagree, and the losing one silently wins whichever runs last.

**Known bounded exception (grandfathered, must not spread).** `downloadSeasonPoster()` carries its own age-based refresh check inside the downloader (`SEASON_POSTER_REFRESH_DAYS`). Season posters have no generator-side reconcile or override coverage, so the TTL lives where the download happens. `downloadEpisodeThumbnail()` had one too until 2026-12-27; a picture on disk is now kept unless forced. The top-level kinds (poster / backdrop / logo via `downloadMediaImages()`) are pure existence-check + `forceDownload`, and must stay that way. Decided 2026-07-07 (I-4) — not yet implemented: season posters and episode thumbnails gain the **full per-slot override + DB-tracked provenance model**, mirroring the top-level kinds; once that ships, this grandfathered TTL exception is expected to narrow or disappear rather than spread.

### 4.4 Generator ⇄ DB: the generator never queries the database

**Contract.** `metadataGenerator.mjs` has no database imports and performs no DB reads or writes. When the generator needs prior state (previously-managed image file paths, for orphan detection in reconcile), the **scanner** reads them from the DB row and hands them down — see the `previousPaths` objects built in `movie-scanner.mjs` `scanMovies()` and `tv-scanner.mjs`, threaded through `app.mjs` `runDownloadTmdbImages()` into `MetadataGenerator.generateImages()`. The same pattern runs in the write direction: the Branch 1 pristine-base population (`pristine_metadata`) is a **return value** — `generateForMovie()`/`generateForShow()` return the raw pre-override payload as `pristineMetadata` (non-null only when a genuine fetch ran that invocation) and the scanners persist it opaquely through `saveMovie()`/`saveTVShow()` — the generator still never touches SQLite.

**Rationale.** The generator is instantiated standalone by the admin routes (`routes/admin.mjs` creates `MetadataGenerator` instances with no scanner in sight) and must stay runnable that way. DB schema changes then never ripple into the generator, and the scanner remains the single component that owns SQLite access for the scan pipeline.

### 4.5 SQLite ⇄ filesystem: one-way sink, never a source

**Contract.** The SQLite tables are derived from disk plus TMDB — never the other way around. No feature may reconstruct `metadata.json`, `tmdb.config`, or image files *from DB column content*. The DB may inform **which** items to refresh (the fast-skip backfill path in `tv-scanner.mjs` walks DB-stored `dbShow.seasons` to find thin-episode candidates, and cooldown tables gate retry timing), but the bytes written to disk must always originate from a filesystem scan or a TMDB fetch, never from a DB column.

**Rationale.** The filesystem (plus TMDB as upstream) is ground truth; SQLite is derived, rebuildable state. The moment a DB column becomes a disk-write source, a DB rebuild is no longer safe and every DB bug becomes a potential disk-corruption bug.

**Enforcement clause.** Any proposed feature that writes disk state from a DB column is a presumptive architecture violation and requires explicit sign-off — it is not a judgment call an individual change gets to make in passing.

### 4.6 `tmdb.config` schema ⇄ everyone: only the config module interprets the file

**Contract.** Only `node/utils/tmdbConfig.mjs` parses, validates, or interprets `tmdb.config`. Every consumer goes through its exported accessors — `loadTmdbConfig()`, `saveTmdbConfig()`, `updateTmdbConfigWithId()`, `pinTmdbIdentity()`, `resolveIdentityPin()`, `getIdentityProvenance()`, `stampProvenanceForOperatorWrite()`, `isUpdateAllowed()`, `getSeasonLinks()`, `resolveSeasonSource()`, `getOverride()`, `applyMetadataOverrides()`, `getTmdbConfigFilePath()`. This holds in all live code paths today: `tv-scanner.mjs`, `metadataGenerator.mjs`, `routes/admin.mjs`, and `integrations/identity/reconciler.mjs` all import from the module rather than hand-parsing JSON. In particular the identity providers (§2.13) never see the file: they emit claims, and the precedence decision is this module's.

**Rationale.** The file's semantics (defaults injection, `tmdb_id` validation, `update_metadata` truthiness, `backdrop_focal` whitelist) are non-obvious; a second hand-rolled parser would drift from `validateTmdbConfig()` and the two would disagree about what "frozen" or "overridden" means.

**Dead-code hazard.** `movie-scanner.mjs` `extractTMDBId()` hand-parses `tmdb.config` directly, but has zero call sites. If it is ever revived it must be rewritten on top of the config module first; as written it violates this contract.

> **⚠️ Load-bearing sharp edge — do not "fix" (Decided 2026-07-07, A-2).**
> `PUT /api/admin/metadata/config` (`routes/admin.mjs`) is a **full-file replace**: `saveTmdbConfig()` writes exactly the validated client-supplied object, and any key the client omits is **dropped** from the file (only the two baseline defaults, `update_metadata: true` and `backdrop_focal: null`, are re-injected by `validateTmdbConfig()`). This is **intentional and load-bearing**: omit-to-drop is the planned override-revert mechanism for the pristine-base override design — removing an `override_*` or `metadata` key from the submitted config is how an operator expresses "revert this override to the TMDB base." It must **never** be converted to merge-on-omit / PATCH semantics; doing so would silently break override-revert with no obvious connection between the two changes. Clients that want to toggle one field must read-modify-write the whole object (`GET` then `PUT`). If single-field PATCH semantics are ever genuinely needed, they must be a **new, additive endpoint**, leaving this one untouched.

### 4.7 Backend ⇄ frontend: the contract is the hash surface plus the sync push

**Contract.** The only propagation contract with the nextjs-stream frontend is:

- the unauthenticated **hash surface** — `GET /api/metadata-hashes/:mediaType` (`routes/metadataHashes.mjs`); the per-title and per-season forms had no caller and were removed (P2);
- the webhook-or-admin-authenticated **list endpoints** — `GET /media/movies`, `GET /media/tv` (`app.mjs`), and their per-title views `GET /media/{movies,tv}/manifest` and `POST /media/{movies,tv}/entries` (`node/lib/mediaManifest.mjs`; not read by the frontend until it switches over to them);
- the outbound **sync push** — `autoSync()` in `app.mjs` POSTs to `${FRONT_END_1}/api/authenticated/admin/sync` with an `X-Webhook-ID` header, gated by the Mongo-backed `checkAutoSync()` setting.

The backend must not encode assumptions about frontend internals beyond the hash-input fields it already publishes; the frontend decides what to re-pull purely from hash movement.

**Related decisions:**

- **Decided 2026-07-07 (S-3) — not yet implemented:** `POST /media/scan` currently rescans **movies only** (`generateListMovies`). The decision is to **add the symmetric TV on-demand scan path** (routed through the task manager per S-2's gating decision). Frontend adoption is the part that stays open: the nextjs-stream frontend does not call these routes today, so both the movie and TV variants are documented as available-but-unadopted (TBD on the frontend side).
- **Decided 2026-07-07 (P-1a):** `getMovieById()` and `getTVShowById()` in `node/sqliteDatabase.mjs` have zero in-repo callers, and that is deliberate — the by-name/by-id getter pair mirrors the pattern used in the sister nextjs-stream frontend repo, and keeping both codebases on the same idiom makes them easier to reason about together (the by-id surface also stays ready-made). Treat them as a **maintenance contract, not dead code**: do not delete them, and any column added to the by-name getters' processing (image-hash cache-busting, metadata cache-busting, focal fields) must be mirrored into the by-id variants.

### 4.8 Caption concurrency: the task manager owns it

**Contract.** Caption generation concurrency is owned solely by the hardcoded limit in `node/lib/taskManager.mjs`: `concurrencyLimits[TaskType.CAPTION_GENERATE] = 1`. The check of new captions (2.10) runs under the same limit.

**Implemented (C-2, this branch):** the formerly dead `maxConcurrent` field is **removed** from the caption-config `DEFAULTS` in `node/components/caption-generator/data-access/caption-config.mjs` (nothing anywhere read it — it never fed the task manager despite appearing to be the tunable for exactly that), and `plans/AUTO_GENERATED_CAPTIONS.md` carries a correction where it claimed the wiring existed. A deployed Mongo `autoCaptions` doc that still contains the old field passes through `getAutoCaptionsConfig()`'s spread-merge harmlessly; nothing may start reading it. If per-deployment tuning is ever wanted, it must be built through a task-manager setter, never a second reader of a config field.

**Rationale.** A config field that looks authoritative but is ignored is worse than no field — an operator "tuning" it gets silent non-behavior, and a feature that wired it in *alongside* the hardcoded limit (rather than through the task manager's own setter) would create two owners.

### 4.9 Auth posture summary

The auth levels used throughout the endpoint inventory are defined in `node/middleware/auth.mjs` and `node/middleware/webhookAuth.mjs`; the canonical level table is in Appendix A. (One additional combination, `authenticateUser` + `requireFullAccess` — an authenticated non-limited user — exists in the middleware but appears on full-access user routes rather than anything in the inventory tables.)

Two decisions define the edges of this posture:

- **Decided 2026-07-07 (V-5) — accepted trust boundary:** the **absence of auth (and rate limiting) on ffmpeg-triggering generation routes** — frame extraction (`/frame/...` → `generateFrame`), on-demand clip serving (`/videoClip/...`), chapter generation, sprite/preview generation — is an **accepted, documented** trust boundary, not an oversight. Network-level protection (private deployment / reverse-proxy controls) is assumed. This extends the pre-existing unauthenticated-streaming-reads precedent to cover generation-triggering requests. Any future change that wants auth here is a posture change, not a bug fix.
- **Alert intake (§2.14):** `/api/alert-intake/*` is authenticated by per-source keys of its own (`ALERT_INTAKE_KEYS`), never by a webhook ID or a session; a key may not equal a `WEBHOOK_ID_<n>` or `SERVER_API_KEY` value. Gotify and ntfy senders may put the key in the query string, which the span and log scrubbers redact.
- **Decided 2026-07-07 (A-1) — implemented (Branch 9), then removed (P2):** `GET /rescan/tmdb` (`app.mjs`) triggered a full-library forceRefresh and was put behind `authenticateWebhookOrUser`. It had no caller and no request in 30 days, and P2 removed it.

## Appendix A — HTTP endpoint inventory

The HTTP surface is registered in two places:

1. **Directly on the Express app** in `node/app.mjs` (streaming, frames, chapters, clips, media listings, process tracking, logs, and the root health endpoint), plus the sprite/VTT router from `node/sprite-route.mjs` (`createSpriteRoutes()`) mounted with no path prefix.
2. **The modular `/api` router** built by `node/routes/index.mjs` `setupRoutes()`, which wraps every route in OpenTelemetry middleware and mounts: `node/routes/metadataHashes.mjs` and `node/routes/systemStatus.mjs` at `/api`; `node/routes/tmdb.mjs` at `/api/tmdb`; `node/routes/admin.mjs` at `/api/admin`; `node/routes/captions.mjs` at `/api` (it declares both `/captions/*` and `/admin/captions/*` paths itself); and `node/integrations/discord/routes.mjs` at `/api`.

A JSON body parser (`express.json({ limit: '30mb' })`) is applied globally through a conditional wrapper, `createGlobalJsonParser()` in `node/lib/requestBodyParsers.mjs`, which `node/app.mjs` mounts ahead of every route. It **skips `/api/discord/events`** — that route needs the raw, unparsed body for Discord webhook signature verification and applies its own `express.raw()` parser (D-1 fix, shipped). Any future body-consuming global middleware must preserve this carve-out. It also skips everything under `/api/alert-intake` (§2.14: each format reads its own body after the key matched), and `POST /media/tv/entries` and `POST /media/movies/entries` (compared lower-cased, without a trailing slash, as routing does). Those routes are mounted by `mountMediaEntriesRoute()` in the same module: auth first, then their own JSON parser with an 8 MB limit (`createEntriesBodyParser`, `node/lib/mediaManifest.mjs`), then the handler, so no entries body is read before auth. `node/tests/unit/lib/request-body-parsers.test.mjs` pins this wiring, and `node/tests/unit/app-request-body-wiring.test.mjs` pins, from `app.mjs`'s source, that no body parser is mounted ahead of the global one (but a Discord route's `express.raw()`) and that the entries routes are mounted only through `mountMediaEntriesRoute()`.

**Auth levels** (see `node/middleware/auth.mjs`, `node/middleware/webhookAuth.mjs`; posture decisions in §4.9):

| Level | Middleware | Meaning |
|---|---|---|
| none | — | No authentication of any kind (streaming/generation surface and the public hash surface). |
| user | `authenticateUser` | Valid frontend session (Bearer token or `nextjs-stream.session_token` cookie) validated against the frontend session store, with multi-tier caching; user must be approved or admin. |
| user + rate | `authenticateUser` + `createRateLimiter(800, 60000)` | As above, plus 800 requests/min per user. |
| webhook-or-admin | `authenticateWebhookOrUser` | Valid `x-webhook-id` header matched against `WEBHOOK_ID_*` env shared secrets (no DB hit), **or** a session belonging to an admin user. Non-admin users are rejected. Machine-to-machine sync surface. |
| admin | `authenticateUser` + `requireAdmin` | Authenticated session with the admin flag. |
| signature | route-internal | Discord Ed25519 request-signature verification against `DISCORD_PUBLIC_KEY` (not user auth). |

### A.1 Core app routes (`node/app.mjs`, `node/sprite-route.mjs`)

| Method | Path | Auth | Purpose | Notes |
|---|---|---|---|---|
| GET | `/` | none | Server info / welcome payload with endpoint catalog. | |
| GET | `/frame/movie/:movieName/:timestamp{.:ext}` | none | Extract (and cache) a single AVIF frame from a movie at a timestamp. | |
| GET | `/frame/tv/:showName/:season/:episode/:timestamp{.:ext}` | none | Same, for a TV episode. | |
| GET | `/spritesheet/movie/:movieName` | none | Serve (generating on demand) the scrub-preview spritesheet for a movie. | |
| GET | `/spritesheet/tv/:showName/:season/:episode` | none | Same, for a TV episode. | |
| GET | `/vtt/movie/:movieName` | none | Serve the WebVTT index for the movie spritesheet. | Delivery contract (2026-09-08): cached → `200 text/vtt`; not cached → generation starts in the background and the response is `202` with `Retry-After: 5` and `{status:"generating", step, totalSteps:3, progress (0..1 of the current step), message}` — every request while it runs gets the live progress, no socket is held; no video for the title or a probe failure (ffprobe cannot read it) → `404 {status:"unavailable"}`, the client stops asking; ffmpeg/avifenc exit → `502`, anything else → `500`, both `{status:"failed", message}`. A failure is remembered for `VTT_FAILURE_HOLD_MS` (default 60 s) and answered with its status; the first request after that retries from scratch. Progress is mirrored into `process_queue` (`<fileKey>_vtt` / `_spritesheet`, message carries the percentage). |
| GET | `/vtt/tv/:showName/:season/:episode` | none | Same, for a TV episode. | Same contract. |
| GET | `/videoClip/movie/:movieName` | none | Generate and serve a bounded video clip of a movie (`?start=&end=`, at most 600 s) as H.264 + AAC in MP4. `quality` is `high` (default), `medium` or `low`. `codec=av1` asks for AV1 instead of H.264 (`auto` and `h264` both mean H.264), and `encoder=gpu` or `software` says what makes an AV1 clip. `useOriginalVideo=true` asks for a copy of the source video instead (at most 120 s; falls back to the encoded clip when the source cannot be copied). An unknown `quality`, `codec` or `encoder` is a 400, as is `codec=av1` on a server that cannot make it. | See 2.11 "Video clips". |
| GET | `/videoClip/tv/:showName/:season/:episode` | none | Same, for a TV episode. | |
| GET | `/media/movies` | webhook-or-admin | List all movies from SQLite in name order (scanning first only if the table is empty, as a `MEDIA_SCAN` task that waits behind a running scan), with auto-caption stubs injected. The body is built once per change and cached (`node/lib/mediaPayloadCache.mjs`) with its gzip copy and a weak ETag hashed over the ordered per-title entry hashes; a matching `If-None-Match` gets a bodyless 304 whatever the request's `Cache-Control` says. The probe facts are trimmed to what the frontend reads (`node/lib/mediaPayload.mjs`). A movie's `urls.metadata` (and a show's `metadata` URL on `/media/tv`) ends in `?hash=<sha256 of the metadata.json content the row stores>` (`node/lib/metadataUrlHash.mjs`): the frontend sync refetches metadata when it moves, so it moves with the content only, not when another file lands in the folder. Before P3 it was the directory hash. | The writers of `movies` and `tv_shows` (`node/sqliteDatabase.mjs`) count the writes that changed a row of each table (`getMediaTableGeneration`); an upsert that would store what the row already holds does not run. At the end of a scan tick and after `POST /media/scan` a body is dropped only if its table's count moved since its build began, so a quiet tick keeps it; a scan that failed drops both. Also dropped when the autoCaptions settings change (polled every 30 s); a body older than 10 minutes is rebuilt on the next request. |
| GET | `/media/tv` | webhook-or-admin | Same, for TV shows; each episode's `additionalMetadata` is published as its `size` only, and its top-level `filename`, `length` and `dimensions` are not published (the primary source and the season's `lengths`/`dimensions` maps carry them; the stored row keeps them). | Same cache. |
| GET | `/media/movies/manifest` | webhook-or-admin | Per-title manifest of the cached `/media/movies` body (`node/lib/mediaManifest.mjs`): `{format, kind, version, titles: {<folder name>: {hash}}}`, `hash` being the first 16 hex digits of the SHA-1 of the title's entry bytes. Keyed by folder name, never mediaId. Weak ETag over the manifest bytes; a matching `If-None-Match` gets a bodyless 304 whatever the request's `Cache-Control` says; gzip copy built once per cache generation. | Built from the same cache generation as `GET /media/movies`. `format` (`MANIFEST_FORMAT_VERSION`, now 2) versions both the manifest and the entries lines: it is raised when the manifest's shape, the hash or the entries lines change. Format 2 added the entries' closing line. The manifest bytes begin with `format`, so its ETag (and an entries response's `X-Manifest-ETag`) also pins the format. Not read by the frontend yet (T4b). |
| GET | `/media/tv/manifest` | webhook-or-admin | Same, for TV; each title also carries `seasons: {<season key>: [<episode key>, ...]}`, exactly the keys of the `GET /media/tv` body, so pre-tag and cleanup can work from the manifest. | A show whose keys could not be read fails the manifest (500) rather than publish a show without seasons; `GET /media/tv` is unaffected. |
| POST | `/media/movies/entries` | webhook-or-admin | JSON body `{titles: [<folder name>, ...]}` or `{all: true}`; answers `application/x-ndjson`, one title per line: `{title, hash, entry}` (`entry` cut byte for byte from the cached body; `hash`, as in the manifest, covers exactly the bytes of `entry`) or `{title, missing: true}`; then the closing line `{"end":true,"count":N}`, N being the number of title lines sent, `missing` lines included (an empty list gets the closing line alone). Lines end with one 0x0A byte and are split on 0x0A only: JSON leaves U+2028 and U+2029 raw inside strings, and Node's `readline` splits on them. A response without the closing line, or whose count does not match the title lines read, failed (a stream that fails part-way is cut off before it); a reader applies none of a failed response's lines. List order as asked (repeats once), body order for `all`. `X-Manifest-ETag` / `X-Library-ETag` name the generation the lines come from. Streamed with backpressure, gzip when accepted. | Mounted by `mountMediaEntriesRoute()` (`node/lib/requestBodyParsers.mjs`): auth, then its own JSON parser, limit `ENTRIES_REQUEST_BODY_LIMIT` (8 MB); the global parser skips this path. A rebuild between a client's manifest and entries requests shows up as a hash mismatch on the line; one response never mixes generations. The contract is the header of `node/lib/mediaManifest.mjs`. |
| POST | `/media/tv/entries` | webhook-or-admin | Same, for TV. | Same. |
| POST | `/media/scan` | webhook-or-admin | Trigger an on-demand **movies-only** library scan (`generateListMovies`, which delegates to the scanner component's `scanMovies`), as a `MEDIA_SCAN` task: it waits behind a running scan tick, healing pass or metadata-hash update, then answers 200 once its scan is done (500 when it fails), so the answer can take as long as the running tick. | No TV equivalent exists. Decided 2026-07-07 (S-3) — not yet implemented: a symmetric TV path is to be added; frontend adoption of both variants is TBD (see §4.7). |
| GET | `/processes` | webhook-or-admin | List process-tracking queue entries; filterable by `processType` / `status` query params. | |

### A.2 `/api` core routes (`node/routes/metadataHashes.mjs`, `node/routes/systemStatus.mjs`, `node/routes/logs.mjs`)

| Method | Path | Auth | Purpose | Notes |
|---|---|---|---|---|
| GET | `/api/metadata-hashes/:mediaType` | none | All metadata hashes for `movies` or `tv` (the frontend's bulk sync poll). | |
| GET | `/api/system-status` | webhook-or-admin | CPU/memory/disk status snapshot with severity levels (a reading every ~60 s; answered from the last one while a new one is taken). | |
| GET | `/api/tasks` | webhook-or-admin | Task-manager status report (queues, running tasks, concurrency limits). | |
| GET | `/api/logs` | own-admin session (no webhook) | This process's log for the admin Logs page, read by `node/lib/logReader.mjs` from the rotating `logs/application-<date>.log[.N][.gz]` files: `{entries, older, newer, reset, truncated, scannedFrom, facets, span, areas}`. Filters: `only` / `hide` (comma-separated `area:<id>` tokens or category names; areas in `node/lib/logAreas.mjs`), `level` (least severe kept), `q`, `from` / `to` (ISO). Pages back with `before=<older>` and follows with `after=<newer>` (cursors `<date>.<index>:<byte offset>`). `facets` counts lines per category, level and in total within the range, from an in-memory per-file index (minute × category × level) that also lets a range skip whole files. | Reached only through the frontend's `/api/authenticated/admin/logs` proxy; no CORS headers. Until 2026-10 it had no auth and read only names ending in `.log`, so it served nothing once the live file rotated. `/api/logs/categories` (the in-memory registry of logger names, most of which never log) was dropped for `facets`. |
| GET | `/api/alerts` | own-admin session (no webhook) | This processor's log alerts (`node/lib/alerts/`): `{processorId, active, recent, checkedAt}`, firing plus resolved in the last day. Warn/error records carry a fingerprint `fp` (`node/lib/logFingerprint.mjs`); a tally transport counts them per minute and a manager checks the starter rules once a minute (recurring warning, error burst, new error, library-scan heartbeat, fingerprint flood, volume spike, secret in a log line, home frontend unreachable). State lives in this processor's own Mongo (`app_config.log_fingerprints`, one doc per fingerprint, 90-day TTL; `app_config.log_alerts`, removed 30 days after resolving), keyed by the processor ID in `node/db/processor-identity.json`. Alerts go by severity to Discord (the shared NotificationManager) and to the home frontend's admin notifications (`POST {FRONT_END_1}/api/authenticated/admin/log-alert` with `WEBHOOK_ID_1`); settings: `app_config.settings` name `logAlerting` (`node/lib/alerts/settings.mjs`). | FRONT_END_1 as the home frontend is today's architecture; the goal is a multi-server network where a server's own sysadmin routes alerts to paired frontends. A pairing key identifies a peer and is not admin access here, hence own-admin sessions on both routes. |

`POST /api/trigger-system-status` was removed in P3: its one caller, the Discord bot's `ServerApiClient.triggerStatusCheck()`, ran only from `getSystemStatus(true)`, which nothing called with `true`.

### A.3 `/api/tmdb` routes (`node/routes/tmdb.mjs`)

All user-facing routes here proxy the shared TMDB client in `node/utils/tmdb.mjs` (with its SQLite response cache) and take query parameters, not path parameters.

| Method | Path | Auth | Purpose | Notes |
|---|---|---|---|---|
| GET | `/api/tmdb/search/:type` | user + rate | Name search for `movie`/`tv` (`?query=`, `?page=`, `?blurhash=`). | Any other type answers 400 (`/search/collection` included, since its own route was removed in P2). |
| GET | `/api/tmdb/comprehensive/:type` | user + rate | Aggregated details+cast+images+videos+rating fetch by `?name=` or `?tmdb_id=`. | |
| GET | `/api/tmdb/details/:type` | user + rate | Details by `?tmdb_id=`. | |
| GET | `/api/tmdb/images/:type` | user + rate | Posters/backdrops/logos by `?tmdb_id=`. | |
| GET | `/api/tmdb/episode/images` | user + rate | Episode stills (`?tmdb_id=&season=&episode=`). | |
| GET | `/api/tmdb/collection` | user + rate | Collection details by `?tmdb_id=`; `?enhanced=true` fans out per-movie detail fetches. | |
| GET | `/api/tmdb/health` | none | TMDB route-module health check. | |

### A.4 `/api/admin` routes (`node/routes/admin.mjs`)

Every route in this module is `admin`. The title/name path segments in this module are joined onto `BASE_PATH` through the `safeJoin()` path-traversal guard (SEC-1 fix, shipped); traversal attempts return 400.

| Method | Path | Auth | Purpose | Notes |
|---|---|---|---|---|
| POST | `/api/admin/subtitles/save` | admin | Write edited subtitle content (WebVTT auto-converted to SRT) next to the media file. | |
| GET | `/api/admin/metadata/config` | admin | Read one title's `tmdb.config` (validated, with defaults applied). | Per-media resource; the historical name collision with the global status endpoint was resolved by renaming that side to `/api/tmdb/status` (A-4a), itself removed in P2. |
| PUT | `/api/admin/metadata/config` | admin | Replace one title's `tmdb.config` with the supplied object. | **Full-replace, no merge**: omitted keys are dropped. This is deliberate — it is the mechanism for reverting an override (A-2; see the warning block in §4.6) — and must not be "fixed" into merge-on-omit semantics. Season links that cannot be used answer 400 with the reason, and nothing is saved. |

### A.5 Captions routes (`node/routes/captions.mjs`)

| Method | Path | Auth | Purpose | Notes |
|---|---|---|---|---|
| GET | `/api/captions/track/movie/:title/:lang` | none to read; user to trigger | 302-redirect to an existing caption file, or report an in-flight job; if neither exists, requires an authenticated user (rate-limited) to enqueue generation. | Split-auth by design: reads are public, generation is not. 422 `NO_AUDIO_FOR_LANGUAGE` (with `audioLanguages` and `untaggedTracks`) when the file has no audio track tagged with that language. 400 `LANGUAGE_NOT_SUPPORTED_BY_MODEL` when the chosen model only knows English; 503 `MODEL_UNAVAILABLE` when this server cannot run it. |
| GET | `/api/captions/track/tv/:show/:lang/:season/:episode` | none to read; user to trigger | Same, for a TV episode. | |
| GET | `/api/captions/jobs/:jobId` | none | Poll a caption job's status. | Job IDs are `cap-<ms timestamp>-<8 random hex chars>` (~32 bits of entropy) — hard to enumerate over HTTP but not full UUIDs; the unauthenticated poll relies on that plus the jobs map being small and short-lived. |
| GET | `/api/captions/health` | webhook-or-admin | Caption engine state, queue, and the models an admin can choose from. | `status`: `disabled`, `unavailable`, `preparing` (the model is being downloaded), `degraded` or `ready`, with the reason in `statusReason`. `models[]` is what the frontend's picker shows. Never cached. |
| GET | `/api/captions/checks` | webhook-or-admin | What the check of new captions found: `enabled`, `since`, `problem` (why nothing can be checked now), `waiting`, `counts`, and `items[]`, every caption that does not simply fit. | An item's `wouldReject` is true when the caption was found to be wrong and false when it could not be checked. Report only. Never cached. |
| POST | `/api/admin/captions/generate` | admin (+ rate limit) | Manually enqueue a caption-generation job (optional `force`). | Same 422 as the track route. |
| POST | `/api/admin/captions/audit` | admin | Report the auto-captions on disk that are orphaned, have no audio in their language, or were made from the wrong track. Body `{ "apply": true, "madeBefore": "<ISO date-time>" \| "start" }` removes the first two kinds and queues the third again. | Reports only without `apply: true`; `apply` without `madeBefore` is a 400. `"start"` is this process's start time, right for the first run after the deploy that introduced track selection. |

### A.6 Discord integration (`node/integrations/discord/routes.mjs`)

| Method | Path | Auth | Purpose | Notes |
|---|---|---|---|---|
| POST | `/api/discord/events` | signature | Discord webhook events endpoint (PING, `APPLICATION_AUTHORIZED` → intro DM, `APPLICATION_DEAUTHORIZED`), with in-memory event-ID idempotency. | **Raw-body requirement:** verification calls `verifyKey()` over the exact request bytes. The route uses `express.raw({ type: 'application/json' })`, and the global JSON parser (`createGlobalJsonParser()`, `node/lib/requestBodyParsers.mjs`, mounted by `node/app.mjs`) explicitly skips this path (D-1 fix, shipped). |

### A.7 Identity providers (`node/integrations/identity/routes.mjs`, mounted at `/api` from `node/app.mjs`)

| Method | Path | Auth | Purpose | Notes |
|---|---|---|---|---|
| POST | `/api/identity/webhook/:provider` | webhook id (header **or** Basic password) or admin | A provider's Webhook connection (Radarr/Sonarr `Download`, `Rename`, `MovieAdded`/`SeriesAdd`, …). Reconciles the named folder, requests an early scan for import-like events. | 404 for an unknown/unconfigured provider, 400 for an unrecognized payload. Never deletes. |
| GET | `/api/identity/status` | webhook id or admin | Providers (redacted), last index summary, config errors, recent webhook events. | |
| GET | `/api/identity/report` | webhook id or admin | Last reconcile report: written, conflicts (manual vs provider), provider-only, managed-unidentified (provider knows the folder, nobody knows the TMDB id; carries `externalIds` and `localPin`), unmanaged, provider disagreements, errors (each list capped at 200), plus `checkedAt` / `checkedReason` / `unchanged` / `staleAfterMs`. | 202 until the first reconcile has run; `{ enabled: false }` when no provider is configured. `reason` ∈ `scan-tick`, `manual`, `identity-tick`, `<provider>-webhook`. |
| POST | `/api/identity/reconcile` | webhook id or admin | Run a full reconcile now (forced past the change detector) and return the report. | Shares one run with a concurrent tick or job pass. |

### A.8 Alert intake (`node/integrations/alert-intake/routes.mjs`, mounted at `/api/alert-intake` by `node/routes/index.mjs`)

| Method | Path | Auth | Purpose | Notes |
|---|---|---|---|---|
| POST, PUT | `/api/alert-intake/alertmanager` | intake key (Bearer, or Basic password) | The Alertmanager webhook payload (Alertmanager, SigNoz, Grafana). | 1 MiB; 200 with counts. |
| POST | `/api/alert-intake/gotify/message` | intake key (`?token=`, `X-Gotify-Key`, Bearer) | Gotify's push API. | 64 KiB; 200 with Gotify's message object; Gotify's error shape. |
| POST, PUT | `/api/alert-intake/ntfy`, `/api/alert-intake/ntfy/:topic` | intake key (`?authorization=` / `?auth=`, Bearer, Basic) | ntfy's JSON publish to the root, and topic publish. | 64 KiB; 200 with ntfy's message; ntfy's error shape. |
| POST | `/api/alert-intake/generic` | intake key (Bearer, Basic) | Our own JSON. | 64 KiB; strict: an unknown field is a 400. |

All: 404 when `ALERT_INTAKE_KEYS` is unset; 503 when misconfigured, with no Discord channel, while the bot logs in, while a send is still in progress, or while the breaker is open; 502 when Discord refused the message. 401 and 413 close the connection.

## Appendix B — `tmdb.config` field reference

A `tmdb.config` file is an optional per-title JSON file in the title's media directory (`node/utils/tmdbConfig.mjs` `getTmdbConfigFilePath()`). `loadTmdbConfig()` returns defaults when the file is absent, and `validateTmdbConfig()` spreads the parsed file over the defaults — so **unknown keys are preserved verbatim**, and only the fields below get active validation. `saveTmdbConfig()` runs the same validation before writing. A deleted `tmdb.config` silently reverts the title to defaults (unfrozen, no pinned id, no overrides — the terminal hazard detailed in the §3 `tmdb.config` entry).

| Field | Type | Default | Effect |
|---|---|---|---|
| `update_metadata` | boolean | `true` | **The freeze switch.** `isUpdateAllowed()` treats anything other than exactly `false` as allowed. When `false`, `MetadataGenerator.generateForShow()`/`generateForMovie()` return early (`reason: 'updates-disabled'`, or `'updates-disabled-overrides-applied'` when a pending override still had to be applied) and no TMDB fetch or `metadata.json` write occurs. Non-boolean values are coerced to `true` with a warning. The freeze is reversible, not a tombstone — flipping it back resumes normal refresh. |
| `tmdb_id` | positive integer | *(absent)* | **The trust anchor**: pins which TMDB entity this directory is. Set by an operator, written once by the pipeline after a name-search match (`updateTmdbConfigWithId()` only ever *adds* an id — a search never overwrites any pin), or written/replaced by an identity provider (`pinTmdbIdentity()`, governed by `tmdb_id_source` below). Changing it marks the title stale-by-config and forces a force-refresh repull (managed images wiped, then re-downloaded) — which is also how a provider repair propagates. Invalid values (non-integer, ≤ 0) are deleted by the validator. In the pristine-base design (the `pristine_metadata` column and its population shipped with Branch 1; trust semantics decided, not yet implemented), the pristine-base snapshot is trusted as a merge base *iff* an id is currently set. |
| `tmdb_id_source` | token: `manual` \| `auto` \| a provider name (`radarr`, `sonarr`) | *(absent)* | **Who pinned `tmdb_id`** (§2.13). `manual` — a human; nothing automated may change the id. `auto` — the name search; any identity provider may replace it (the wrong-match repair). A provider name — that provider owns it and may change it; another provider may too. **Absent with an id present reads as `manual`** (`getIdentityProvenance()`), so every pin written before this field existed is protected by default; `IDENTITY_UNSOURCED_PINS=auto` widens that reading for a deliberate one-time repair pass. The admin PUT marks an id it added or changed `manual` (`stampProvenanceForOperatorWrite()`), so a hand correction is never undone. Dropped by the validator when there is no `tmdb_id` or the value is not a plain token. A provenance-only change (`stamp`) is written with the mtime preserved so it never triggers a repull. |
| `metadata` | object | *(absent)* | **The metadata override block.** `applyMetadataOverrides()` spreads it over the TMDB response — a **shallow one-level merge**: overriding any nested field replaces the entire top-level key. Decided 2026-07-07 (G-4): shallow merge is the accepted permanent contract; document, don't deep-merge. Key *presence* (even as `{}`) is an explicit "override-managed" opt-in via `hasMetadataOverrideKey()` (G-2, shipped) — the scanners' frozen-metadata gate consumes it; the merge itself still produces identical output for `{}` and absent until the pristine-base merge/revert semantics land. Fields inside it named `<kind>_path` (e.g. `poster_path`) also act as the middle tier of the image-URL precedence below. |
| `override_poster`, `override_backdrop`, `override_logo` | string | *(absent)* | **Per-image override.** Highest tier of the effective image-URL precedence: `override_<kind>` > `metadata.<kind>_path` > TMDB response value. Since Branch 6 (I-5), both consumers — `node/utils/imageDownloader.mjs` `downloadMediaImages()` and `node/lib/metadataGenerator.mjs` `_reconcileImageOwnership()` — resolve through the one shared `resolveEffectiveImageUrl()` in `node/components/media-scanner/domain/image-conventions.mjs`, so the reconcile step's predicted destination and the downloader's written destination cannot diverge. The value may be a bare TMDB CDN path (`/abc.jpg`, prefixed with the CDN base) **or** a full URL, which passes through verbatim (I-7a — the downloader previously prefixed unconditionally, mangling full external URLs). Override-sourced art survives a force-refresh wipe because it is re-fetched immediately after. The `getOverride()` accessor in `node/utils/tmdbConfig.mjs` is the resolver's override lookup (it gained its first caller with this change). |
| `backdrop_focal` | `'left'` \| `'right'` \| `'center'` \| `'center-left'` \| `'center-right'` \| `null` | `null` | **Manual backdrop focal point.** Mirrored by the scanners into the `backdrop_focal` DB column and exposed to the frontend as `backdropFocal`. The validator accepts every value the auto-detector (`node/utils/backdropFocalDetector.mjs` `detectBackdropFocal()`) can produce — the `center-left`/`center-right` variants were added by I-6a (Branch 6); unknown values still reset to `null` with a warning. |
| `seasons` | object | *(absent)* | **Season links (T-9), TV only.** The seasons of this show that another TMDB entry describes, keyed by the season as this library numbers it (the folder's number): `"seasons": { "3": { "tmdb_id": 33, "season": 1, "name": "Salt and Ash" } }`. `tmdb_id` and `season` say where the season is on TMDB; `name` is optional and wins over TMDB's. `folder` is optional too: the name of another show's folder, when the season's files are there; `season` is then its number in that folder as well (T-10). A season without a link comes from the show's own entry. Anything wrong here is refused, not dropped, unknown keys included (§3 `tmdb.config`, validation). Editing it is a config edit like any other: the show is repulled in full, its managed images wiped first. What it does is in §3 Season. |

**Not a `tmdb.config` field, but adjacent:** `backdrop_focal_suggested` is the *auto-detected* focal point, computed by the scanner from the backdrop image and stored only in SQLite (`backdrop_focal_suggested` column), exposed as `backdropFocalSuggested`. Both values are exposed raw with no backend-side resolution, and — decided 2026-07-07 (I-6b) — **that stays the contract**: precedence is deliberately the frontend's to resolve (manual-wins is the recommended convention), which keeps an accept/reject-suggestion UI possible. No backend effective-value computation is planned.

**Full-replace contract (A-2):** `PUT /api/admin/metadata/config` replaces the whole file with the validated request payload; omitting a key deletes it, which is exactly how an override is *reverted*. This is load-bearing and must not be converted to merge-on-omit semantics — see the A-2 warning block in §4.6.

## Appendix C — Glossary

- **Freeze** — `update_metadata: false` in a title's `tmdb.config`. A reversible halt to all TMDB fetches and `metadata.json` writes for that title, enforced primarily one layer below the scanner in `MetadataGenerator`; the scanners' retry gates additionally consult the flag in the two narrowed places §4.2 lists (Branch 3). Overrides still apply while frozen (`reason: 'updates-disabled-overrides-applied'`). Not a "no TMDB match" marker — the generator's returned `reason` distinguishes frozen (`'updates-disabled'` / `'updates-disabled-overrides-applied'`, tested via `isFrozenReason()` in `metadataGenerator.mjs`) from `'no-match'` and `'transient-error'`, and the scanners' cooldown bookkeeping (`resolveCooldownAction()` in `cooldown-policy.mjs`) branches on it: a frozen no-overrides title *clears* its cooldown row rather than marking one (paused is not failing).

- **Two-gate retry model** — the scanner's TMDB-retry decision in `node/components/media-scanner/domain/movie-scanner.mjs` / `tv-scanner.mjs`: the **metadata gate** (missing `metadata.json` → retry only after the 24 h cooldown in `missing_data_media`, because a lookup failure isn't worth retrying every 3-minute tick) and the **images gate** (missing image files → retry with no cooldown, because image failures are typically transient). A directory-hash change forces a retry regardless of either gate. The gates run at their stated cadence only in the TV scanner, which computes them every tick before its unchanged-hash fast-skip; the movie scanner early-returns on an unchanged directory hash *before* either gate is evaluated, so for movies both gates fire only when the directory contents change. Both gates are freeze-aware (Branch 3): the images gate opens only while `isUpdateAllowed()`, and the metadata gate re-offers a frozen title only when `tmdb.config` carries metadata overrides — the narrowed contract in §4.2. The cooldown row is stamped after a confirmed failure, not before the attempt (`resolveCooldownAction()` in `cooldown-policy.mjs`).

- **Pristine base** — a SQLite column (`pristine_metadata`, on both `movies` and `tv_shows`) holding the raw, pre-override TMDB response for a title. *Schema + population shipped (Branch 1)*: populated only by a genuine fetch (never re-synced from `metadata.json`), preserved through saves that fetched nothing. *Trust semantics planned (decided 2026-07-07, not yet implemented)*: trusted as the merge base for override application iff `tmdb_id` is currently set, and forced empty when the id is cleared (the wrong-auto-match correction path). Lives in SQLite rather than a file because it is derived state — a cache of TMDB's response — not ground truth.

- **Content-aware vs. content-blind hash** — a metadata hash is *content-aware* when the `metadata.json` content is folded into its input, so TMDB-content edits move the hash and propagate to the frontend; *content-blind* when computed from a row carrying no metadata content. **Since Branch 1 (F-1) both movie-hash writers are content-aware**: the scanner persists a canonical fingerprint to `movies.metadata` and both the inline rehash (`getMovieByName()`) and the scheduled `updateAllMovieHashes()` sweep (`getMovies()`) hash the stored column verbatim — the sweep can no longer clobber a fresh content-aware hash with a content-blind one. TV show hashes were already content-aware in both paths via `tv_shows.metadata`.

- **Reconcile modes** — `SCANNER_RECONCILE_MODE` env var gating `MetadataGenerator._reconcileImageOwnership()` deletions across its three triggers (orphan, stale-by-config, and — since I-3, this branch — stale-by-source-URL): `off` (never delete), `dry-run` (log "would delete", touch nothing), `enforce` (actually unlink the flagged file plus its `.blurhash` sidecar so the downloader re-fetches). Current default is `dry-run`; unknown values fall back to `dry-run`. Decided 2026-07-07 (I-1): flip the default to `enforce` with a startup log line announcing the active mode — not yet implemented. The force-refresh wipe (`_forceWipeImage()`) deliberately bypasses this gate entirely: an id change is explicit operator intent.

- **Managed vs. manual image files** — a *managed* file is one the pipeline wrote itself: its path is DB-tracked and matches what the current effective URL would produce (`previousPath === expectedPath` in `_reconcileImageOwnership()`). Only managed files are ever deleted by reconcile. A *manual* file is user-placed art whose name/extension doesn't match the current expected target (or was never DB-tracked) — reconcile preserves it forever. The one exception is force-refresh, which wipes **every** file in every conventional image slot regardless of tracking (I-2 — accepted behavior: an id change means the old art is wrong; overrides survive because they are re-fetched after the wipe).

- **Ground truth vs. derived state** — the filesystem (media directories, `metadata.json`, `tmdb.config`, image files) is ground truth; SQLite is derived, rebuildable state fed one-way from disk. Deleting the media DB rebuilds the derived state; a `tmdb.config` edit rebuilds one title's ground truth (the library-wide `GET /rescan/tmdb` was removed in P2). Exceptions that are *not* derivable and must be treated as real state: the cooldown/bookkeeping tables (`missing_data_media`, `episode_metadata_missing`, `show_details_checks`) and Discord bot history — plus the non-media cache directories (frames, spritesheets, clips, transcodes), which are on the filesystem but are derived, disposable state, not ground truth.

- **Track A / Track B** — the two-lane remediation plan for the 2026-07 backend gaps triage. **Track A** = immediate hotfixes shipped directly off `main`, all three of which are present in the current tree: SEC-1 (`safeJoin()` path-traversal guard in `node/routes/admin.mjs`), S-1 (`TaskType.BLURHASH` enum fix for the scheduled blurhash job in `node/app.mjs`), and D-1 (the conditional `express.json` wrapper that skips `/api/discord/events`). **Track B** = thirteen theme-grouped branches of decided changes (schema parity, scanner cooldown fixes, reconcile/override consolidation, TMDB client hardening, route hardening, etc.) — all landed: Branches 1–12 are merged to `main` (one named merge commit each), and Branch 13 (the Discord webhook signature fix, D-1) was promoted into Track A and shipped (retained in the numbering for traceability). The decided S-4 exclusivity-pairing removal shipped as its planned post-Branch-11 follow-up merge. Every remaining item referenced in this document is labeled "Decided 2026-07-07 — not yet implemented" and describes *future* behavior, not the current tree.
